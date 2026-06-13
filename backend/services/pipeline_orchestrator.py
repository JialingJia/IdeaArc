"""
pipeline_orchestrator.py — Autonomous (LLM-driven) scaffolding pipeline.

This is the single engine that lets an LLM play the human's role in IdeaTracker: given
one rough idea it (a) selects which scaffolding functions to apply, (b) configures each,
(c) arranges/executes their order, producing a developed research idea.

Two consumers share this engine via an `emit(event)` callback:
  - the SSE endpoint (backend/api/routes_pipeline.py) yields each event to the live UI,
  - the eval runner (backend/eval/run_pipeline_eval.py) collects events into logs.
This guarantees the live run and the evaluation run use identical orchestration.

Model separation: the EXECUTOR (every dispatch_operation call that runs a scaffolding
function) uses the shared text_agent.llm — pinned to Qwen, the fixed "worker". The
PLANNER/CONTROLLER uses a separately-injected `planner_llm` so it can be a different
model, isolating planning/orchestration ability in evaluation.

Two planning modes (mirroring how a human can work):
  - plan   : single-shot planner fixes the whole ordered step list over the ORIGINAL idea
             text; frame/distill still generate-then-select at execution time.
  - iterative: a controller sees each step's output and chooses the next function, free to
             target newly generated text in the evolving document.

Per-step execution mirrors `executeStep` in src/hooks/usePipelineRunner.ts (the source of
truth for every operation's userInput/context payloads) but calls dispatch_operation
in-process, and renders section HTML with the ported helpers in pipeline_render.py.
"""
import json
import re
import time
import uuid

from langchain_core.messages import SystemMessage, HumanMessage
from langchain_core.output_parsers import StrOutputParser

import agents.text_agent as text_agent
from agents.text_agent import clean_json_string
from config.operations import OPERATION_CONFIG
from services.operation_service import dispatch_operation
from services.pipeline_render import (
    markdown_to_html,
    transform_citations,
    strip_legacy_refs_blocks,
    filter_cited_references,
    merge_references,
    build_section_html,
)

VALID_TYPES = {"frame", "distill", "elaborate", "synthesize", "critique", "infer"}
VALID_INFERENCE = {"research_questions", "hypotheses", "methodology", "contributions"}
MAX_ITERATIVE_STEPS = 8

# ---------------------------------------------------------------------------
# Planner / controller LLM helper (uses the injected planner_llm, NOT the shared
# module-level text_agent._run_chain which is the fixed Qwen executor).
# ---------------------------------------------------------------------------
def _run_planner_chain(planner_llm, system_prompt: str, human_prompt: str) -> str:
    messages = [SystemMessage(content=system_prompt), HumanMessage(content=human_prompt)]
    result = planner_llm.invoke(messages)
    return StrOutputParser().invoke(result)


def _parse_json(raw: str):
    return json.loads(clean_json_string(raw))


def _emit(emit, event_type: str, **data):
    if emit:
        try:
            emit({"type": event_type, **data})
        except Exception as e:
            print(f"[orchestrator] emit failed for {event_type}: {e}")


# ---------------------------------------------------------------------------
# Personas
# ---------------------------------------------------------------------------
_CONFIG_SCHEMA_DOC = (
    "Each step's 'config' object depends on its 'functionType':\n"
    "- frame:      { \"preferredType\": one of gap|tension|anomaly|design, \"refinement\": short guidance string }\n"
    "- distill:    { \"domainHint\": primary domain string, \"conceptGuidance\": what concepts to keep, \"appendExplanations\": true }\n"
    "- elaborate:  { \"motivation\": what to expand and why, \"useLiterature\": true }\n"
    "- critique:   { \"criteria\": [ { \"name\": short label, \"description\": what to judge } ] (2-4 items) }\n"
    "- synthesize: { \"sourceStepIndices\": [0-based indices of EARLIER steps to combine], \"direction\": synthesis goal }\n"
    "- infer:      { \"inferenceTypes\": subset of [research_questions, hypotheses, methodology, contributions], \"direction\": focus }\n"
)

PLANNER_PERSONA = (
    "You are a research mentor who designs an ordered pipeline of scaffolding functions to "
    "develop a rough research idea into a strong one, WITHOUT any human in the loop. You both "
    "choose the functions and CONFIGURE each one.\n\n"
    "The six scaffolding functions:\n"
    "- frame: Turn a vague observation into a sharp problem statement.\n"
    "- distill: Unpack a broad concept into sharper sub-concepts.\n"
    "- elaborate: Expand a part with concrete detail, grounded in literature.\n"
    "- synthesize: Combine several earlier parts into one unified, stronger idea.\n"
    "- critique: Stress-test the idea against criteria and gaps in the literature.\n"
    "- infer: Derive research questions, hypotheses, methods, or contributions.\n\n"
    "Design a sensible ORDER (typically frame/distill early to sharpen the problem and "
    "concepts, elaborate/critique in the middle, synthesize/infer late to consolidate and "
    "produce research outputs). Pick 4-7 steps total. A 'synthesize' step's sourceStepIndices "
    "must reference only EARLIER steps.\n\n"
    "For each step provide: 'functionType' (exactly one of the six), 'selectedText' (a span "
    "copied VERBATIM and CONTIGUOUSLY from the idea — an exact substring, no paraphrasing/"
    "ellipses; keep it short), 'rationale' (one sentence), and 'config'.\n\n"
    + _CONFIG_SCHEMA_DOC
    + "\nReturn ONLY a strict JSON object: { \"steps\": [ { functionType, selectedText, "
    "rationale, config } ] }. No markdown, no preamble."
)

CONTROLLER_PERSONA = (
    "You are a research mentor developing a rough idea step by step. At each turn you see the "
    "CURRENT document (original idea plus everything generated so far) and the history of steps "
    "already applied. Decide the SINGLE next scaffolding function to apply, or stop.\n\n"
    "The six functions: frame (sharpen problem), distill (unpack concept), elaborate (expand "
    "with literature), synthesize (combine earlier parts), critique (stress-test), infer "
    "(derive questions/hypotheses/methods/contributions).\n\n"
    "IMPORTANT: 'selectedText' may target ANY span in the CURRENT document — including text "
    "generated by a previous step — not only the original idea. Copy it VERBATIM and "
    "CONTIGUOUSLY (exact substring, short).\n\n"
    "Stop when the idea is well developed (problem framed, concepts sharpened, elaborated, "
    "critiqued, and research outputs derived) or after enough steps.\n\n"
    + _CONFIG_SCHEMA_DOC
    + "\nReturn ONLY a strict JSON object, either:\n"
    "  { \"stop\": true, \"reason\": \"...\" }  to finish, or\n"
    "  { \"functionType\": ..., \"selectedText\": ..., \"rationale\": ..., \"config\": {...} }  for the next step.\n"
    "No markdown, no preamble."
)


# ---------------------------------------------------------------------------
# Planner (single-shot)
# ---------------------------------------------------------------------------
def plan_pipeline(idea: dict, planner_llm=None) -> list:
    """Produce a fixed, ordered list of configured steps over the original idea text."""
    planner_llm = planner_llm or text_agent.llm
    human = (
        f"Rough research idea:\n"
        f"Title: {idea.get('title', '')}\n"
        f"Description: {idea.get('description', '')}\n\n"
        "Return the JSON pipeline plan now."
    )
    raw = _run_planner_chain(planner_llm, PLANNER_PERSONA, human)
    try:
        data = _parse_json(raw)
    except Exception as e:
        print(f"[plan_pipeline] JSON parse failed: {e}\nRaw: {raw[:400]}")
        return []
    steps = data.get("steps", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
    return [_coerce_step(s) for s in steps if _coerce_step(s)]


def _coerce_step(s) -> dict:
    if not isinstance(s, dict):
        return None
    ft = (s.get("functionType") or "").strip().lower()
    if ft not in VALID_TYPES:
        return None
    return {
        "id": uuid.uuid4().hex[:8],
        "functionType": ft,
        "selectedText": (s.get("selectedText") or "").strip(),
        "rationale": (s.get("rationale") or "").strip(),
        "config": s.get("config") if isinstance(s.get("config"), dict) else {},
    }


# ---------------------------------------------------------------------------
# Auto-select concepts for distill (replaces the human's manual pick)
# ---------------------------------------------------------------------------
def _auto_select_concepts(planner_llm, domain_map: dict, guidance: str) -> list:
    # Flatten the domain -> [concepts] map.
    all_concepts = []
    for domain, concepts in (domain_map or {}).items():
        if isinstance(concepts, list):
            all_concepts.extend([c for c in concepts if isinstance(c, str)])
    if not all_concepts:
        return []
    system = (
        "You are selecting the most useful concepts to keep for developing a research idea. "
        "Given a list of candidate concepts and optional guidance, return ONLY a strict JSON "
        "array of the 3-5 concepts (exact strings from the list) most worth keeping."
    )
    human = f"Guidance: {guidance or 'pick the most central, specific concepts'}\nCandidates: {json.dumps(all_concepts)}"
    try:
        picked = _parse_json(_run_planner_chain(planner_llm, system, human))
        chosen = [c for c in picked if c in all_concepts]
        if chosen:
            return chosen[:5]
    except Exception as e:
        print(f"[_auto_select_concepts] fallback (parse failed): {e}")
    # Fallback: first domain's concepts (the primary domain per the distill persona).
    first_domain = next(iter(domain_map.values()), [])
    return [c for c in first_domain if isinstance(c, str)][:3] if isinstance(first_domain, list) else all_concepts[:3]


# ---------------------------------------------------------------------------
# Per-step executor — mirrors executeStep in usePipelineRunner.ts
# ---------------------------------------------------------------------------
def _execute_one_step(graph, idea, step, node_id, prior_outputs_text, state, emit, planner_llm):
    """
    Run one configured step. `state` carries cross-step accumulators:
      state['refs'] : running merged reference list (mirrors tab.references)
      state['records'] : list of prior step records (for synthesize source mapping)
    Returns a result dict { sectionHtml, plainText, refsStructured, paperIds } or None.
    """
    ft = step["functionType"]
    selected_text = step["selectedText"]
    config = step["config"] or {}
    node_content = {"title": idea.get("title", ""), "description": idea.get("description", "")}
    existing_refs = state["refs"]

    _emit(emit, "step_start", stepId=step["id"], functionType=ft,
          selectedText=selected_text, config=config)

    # ---- DISTILL (two-phase: generate concepts -> auto-select -> finalize) ----
    if ft == "distill":
        cfg = OPERATION_CONFIG["distill"]
        initial = dispatch_operation(
            graph, "distill", cfg, node_content, selected_text,
            {"nodeId": node_id, "subOperation": "initial", "userReflections": config.get("domainHint", "")},
            {}, node_id,
        )
        domain_map = initial.get("output", {}) if isinstance(initial, dict) else {}
        _emit(emit, "step_options", stepId=step["id"], options=domain_map)

        concepts = _auto_select_concepts(planner_llm, domain_map, config.get("conceptGuidance", ""))
        step["config"]["selectedConcepts"] = concepts
        step["options"] = domain_map
        _emit(emit, "step_selected", stepId=step["id"], selection={"selectedConcepts": concepts})
        if not concepts:
            return None

        append_expl = config.get("appendExplanations", True)
        refs_structured = []
        if append_expl:
            final = dispatch_operation(
                graph, "distill", cfg, node_content, selected_text,
                {"nodeId": node_id, "subOperation": "finalize", "selectedConcepts": concepts,
                 "appendExplanations": True, "theoreticalFrameworks": {}},
                {}, node_id,
            )
            explanations = (final.get("output") or {}).get("explanations", {}) if isinstance(final, dict) else {}
            refs_structured = final.get("refsStructured", []) if isinstance(final, dict) else []
            all_refs = merge_references(existing_refs, refs_structured)
            result_text = "\n\n".join(
                f"**{c}**: {explanations[c]}" if explanations.get(c) else c for c in concepts
            )
            html = strip_legacy_refs_blocks(transform_citations(markdown_to_html(result_text), all_refs))
        else:
            all_refs = existing_refs
            html = f"<p>{', '.join(concepts)}</p>"
        section = build_section_html(ft, selected_text, html)
        state["refs"] = all_refs
        return {"sectionHtml": section, "plainText": ", ".join(concepts),
                "paperIds": [], "refsStructured": filter_cited_references(html, all_refs)}

    # ---- FRAME (two-phase: generate framings -> select by type -> finalize) ----
    if ft == "frame":
        cfg = OPERATION_CONFIG["frame"]
        initial = dispatch_operation(
            graph, "frame", cfg, node_content, selected_text,
            {"subOperation": "initial"}, {}, node_id,
        )
        framings = initial.get("output", []) if isinstance(initial, dict) else []
        if not framings:
            return None
        _emit(emit, "step_options", stepId=step["id"], options=framings)

        preferred = (config.get("preferredType") or "").strip().lower()
        sel_idx = next((i for i, o in enumerate(framings)
                        if isinstance(o, dict) and o.get("type", "").lower() == preferred), 0)
        selected = framings[sel_idx]
        step["config"]["selectedIndex"] = sel_idx
        step["options"] = framings
        _emit(emit, "step_selected", stepId=step["id"],
              selection={"selectedIndex": sel_idx, **(selected if isinstance(selected, dict) else {})})

        final = dispatch_operation(
            graph, "frame-finalize", OPERATION_CONFIG["frame-finalize"], node_content, selected_text,
            {"priorStepOutputs": prior_outputs_text},
            {"selectedFraming": selected.get("framing", ""), "framingType": selected.get("type", ""),
             "refinement": config.get("refinement", ""), "nodeId": node_id},
            node_id,
        )
        output = final.get("output", {}) if isinstance(final, dict) else {}
        refs_structured = final.get("refsStructured", []) if isinstance(final, dict) else []
        all_refs = merge_references(existing_refs, refs_structured)
        html = strip_legacy_refs_blocks(transform_citations(f"<p>{output.get('description', '')}</p>", all_refs))
        section = build_section_html(ft, selected_text, html)
        state["refs"] = all_refs
        return {"sectionHtml": section, "plainText": output.get("description", ""),
                "paperIds": final.get("paperIds", []), "refsStructured": filter_cited_references(html, all_refs)}

    # ---- ELABORATE ----
    if ft == "elaborate":
        final = dispatch_operation(
            graph, "elaborate", OPERATION_CONFIG["elaborate"], node_content, "",
            {"articleIds": [], "motivation": config.get("motivation", ""),
             "selectedText": selected_text, "priorStepOutputs": prior_outputs_text},
            {"nodeId": node_id}, node_id,
        )
        output = final.get("output", {}) if isinstance(final, dict) else {}
        refs_structured = final.get("refsStructured", []) if isinstance(final, dict) else []
        all_refs = merge_references(existing_refs, refs_structured)
        built = f"<p>{output.get('description', '')}</p>"
        for key, heading in (("problem_statement", "Problem Statement"), ("related_work", "Related Work"),
                             ("proposed_solution", "Proposed Solution"), ("evaluation_plan", "Evaluation Plan")):
            if output.get(key):
                built += f"<h4>{heading}</h4><p>{output[key]}</p>"
        html = strip_legacy_refs_blocks(transform_citations(built, all_refs))
        section = build_section_html(ft, selected_text, html)
        state["refs"] = all_refs
        return {"sectionHtml": section, "plainText": output.get("description", ""),
                "paperIds": final.get("paperIds", []), "refsStructured": filter_cited_references(html, all_refs)}

    # ---- CRITIQUE ----
    if ft == "critique":
        criteria = config.get("criteria", [])
        final = dispatch_operation(
            graph, "critique", OPERATION_CONFIG["critique"], node_content, "",
            {"criteria": criteria, "priorStepOutputs": prior_outputs_text},
            {"nodeId": node_id}, node_id,
        )
        output = final.get("output") if isinstance(final, dict) else None
        refs_structured = final.get("refsStructured", []) if isinstance(final, dict) else []
        all_refs = merge_references(existing_refs, refs_structured)
        if isinstance(output, list):
            parts = []
            for i, c in enumerate(output):
                crit_def = criteria[i] if i < len(criteria) else {}
                desc = f"<p><em>{crit_def.get('description')}</em></p>" if crit_def.get("description") else ""
                parts.append(f"<h4>{c.get('criterion', 'Criterion')}</h4>{desc}<p>{c.get('critique', '')}</p>")
            out_html = "".join(parts)
        else:
            out_html = f"<p>{(output or {}).get('description', json.dumps(output))}</p>"
        html = strip_legacy_refs_blocks(transform_citations(out_html, all_refs))
        section = build_section_html(ft, selected_text, html)
        state["refs"] = all_refs
        return {"sectionHtml": section, "plainText": "Critique complete",
                "paperIds": final.get("paperIds", []), "refsStructured": filter_cited_references(html, all_refs)}

    # ---- SYNTHESIZE ----
    if ft == "synthesize":
        indices = config.get("sourceStepIndices", [])
        records = state["records"]
        source_annotations = []
        for idx in indices:
            if isinstance(idx, int) and 0 <= idx < len(records):
                r = records[idx]
                source_annotations.append({
                    "functionType": r["functionType"], "selectedText": r["selectedText"],
                    "options": r.get("options"), "config": r.get("config", {}),
                })
        if not source_annotations:
            print(f"[orchestrator] synthesize step {step['id']} has no valid source steps")
            return None
        final = dispatch_operation(
            graph, "synthesize", OPERATION_CONFIG["synthesize"], node_content, selected_text,
            {"sourceAnnotations": source_annotations, "direction": config.get("direction", ""),
             "priorStepOutputs": prior_outputs_text},
            {}, node_id,
        )
        output = final.get("output", {}) if isinstance(final, dict) else {}
        name_heading = f"<p><strong>{output.get('name')}</strong></p>" if output.get("name") else ""
        html = strip_legacy_refs_blocks(transform_citations(f"{name_heading}<p>{output.get('description', '')}</p>", existing_refs))
        section = build_section_html(ft, selected_text, html)
        return {"sectionHtml": section,
                "plainText": f"{output.get('name', '')}: {output.get('description', '')}",
                "paperIds": [], "refsStructured": []}

    # ---- INFER (one dispatch per inference type, mirrors frontend loop) ----
    if ft == "infer":
        types = [t for t in config.get("inferenceTypes", []) if t in VALID_INFERENCE]
        if not types:
            return None
        direction = config.get("direction", "")
        combined_html, combined_text, all_paper_ids = "", "", []
        running_refs = list(existing_refs)
        for inference_type in types:
            final = dispatch_operation(
                graph, "infer", OPERATION_CONFIG["infer"], node_content, selected_text,
                {"inferenceType": inference_type, "direction": direction, "priorStepOutputs": prior_outputs_text},
                {"nodeId": node_id}, node_id,
            )
            output = final.get("output", {}) if isinstance(final, dict) else {}
            refs_structured = final.get("refsStructured", []) if isinstance(final, dict) else []
            running_refs = merge_references(running_refs, refs_structured)
            all_paper_ids += final.get("paperIds", []) if isinstance(final, dict) else []
            label = " ".join(w.capitalize() for w in inference_type.split("_"))
            html = strip_legacy_refs_blocks(transform_citations(markdown_to_html(output.get("description", "")), running_refs))
            combined_html += f"<h4>{label}</h4>{html}"
            combined_text += f"{label}:\n{output.get('description', '')}\n\n"
        section = build_section_html(ft, selected_text, combined_html)
        state["refs"] = running_refs
        return {"sectionHtml": section, "plainText": combined_text.strip(),
                "paperIds": all_paper_ids, "refsStructured": filter_cited_references(combined_html, running_refs)}

    return None


def _collect_prior_outputs_text(records: list) -> str:
    parts = []
    for r in records:
        if r.get("plainText"):
            label = r["functionType"].capitalize()
            parts.append(f"=== {label} ===\n{r['plainText']}")
    return "\n\n".join(parts)


def _run_step_and_record(graph, idea, step, node_id, state, emit, planner_llm):
    """Execute one step, emit lifecycle events, append to records + document."""
    prior_text = _collect_prior_outputs_text(state["records"])
    t0 = time.monotonic()
    error = ""
    result = None
    try:
        result = _execute_one_step(graph, idea, step, node_id, prior_text, state, emit, planner_llm)
    except Exception as e:
        error = str(e)
        print(f"[orchestrator] step {step['id']} ({step['functionType']}) failed: {e}")
    latency = round((time.monotonic() - t0) * 1000, 1)

    record = {
        "id": step["id"], "functionType": step["functionType"], "selectedText": step["selectedText"],
        "config": step["config"], "options": step.get("options"),
        "plainText": result["plainText"] if result else "", "latency_ms": latency, "error": error,
    }
    state["records"].append(record)

    if result:
        state["document"] += result["sectionHtml"]
        state["refs"] = merge_references(state["refs"], result.get("refsStructured", []))
        _emit(emit, "step_output", stepId=step["id"], functionType=step["functionType"],
              sectionHtml=result["sectionHtml"], plainText=result["plainText"],
              refsStructured=result["refsStructured"], paperIds=result["paperIds"])
    _emit(emit, "step_done", stepId=step["id"], error=error, latency_ms=latency)
    return result


# ---------------------------------------------------------------------------
# Mode: plan (single-shot) — fixed step list over the original idea text
# ---------------------------------------------------------------------------
def execute_plan(graph, idea, plan, node_id, emit=None, planner_llm=None):
    planner_llm = planner_llm or text_agent.llm
    state = {"refs": [], "records": [], "document": ""}
    _emit(emit, "plan", steps=[{k: s[k] for k in ("id", "functionType", "selectedText", "rationale", "config")} for s in plan])
    for step in plan:
        _run_step_and_record(graph, idea, step, node_id, state, emit, planner_llm)
    _emit(emit, "done", graphDelta=None)
    return {"plan": plan, "records": state["records"], "documentHtml": state["document"], "refs": state["refs"]}


# ---------------------------------------------------------------------------
# Mode: iterative — controller chooses each next step over the evolving document
# ---------------------------------------------------------------------------
def run_iterative(graph, idea, node_id, emit=None, planner_llm=None):
    planner_llm = planner_llm or text_agent.llm
    state = {"refs": [], "records": [], "document": ""}
    idea_text = f"Title: {idea.get('title','')}\nDescription: {idea.get('description','')}"

    for step_num in range(MAX_ITERATIVE_STEPS):
        history = [
            {"functionType": r["functionType"], "selectedText": r["selectedText"], "summary": (r["plainText"] or "")[:200]}
            for r in state["records"]
        ]
        # The controller sees the CURRENT document (original idea + generated sections).
        current_doc = idea.get("description", "") + "\n\n" + re.sub(r"<[^>]+>", " ", state["document"])
        human = (
            f"Rough idea:\n{idea_text}\n\n"
            f"Current document (original + generated so far):\n{current_doc.strip()}\n\n"
            f"Steps applied so far ({len(history)}): {json.dumps(history)}\n\n"
            f"Decide the next step (or stop). This is step {step_num + 1} of at most {MAX_ITERATIVE_STEPS}."
        )
        try:
            decision = _parse_json(_run_planner_chain(planner_llm, CONTROLLER_PERSONA, human))
        except Exception as e:
            print(f"[run_iterative] controller parse failed: {e}")
            break
        if not isinstance(decision, dict) or decision.get("stop"):
            break
        step = _coerce_step(decision)
        if not step:
            print(f"[run_iterative] invalid decision, stopping: {decision}")
            break
        _emit(emit, "step_decided", step={k: step[k] for k in ("id", "functionType", "selectedText", "rationale", "config")})
        _run_step_and_record(graph, idea, step, node_id, state, emit, planner_llm)

    _emit(emit, "done", graphDelta=None)
    return {"records": state["records"], "documentHtml": state["document"], "refs": state["refs"]}


# ---------------------------------------------------------------------------
# Unified entry point
# ---------------------------------------------------------------------------
def run(graph, idea, node_id, mode="plan", emit=None, planner_llm=None):
    """Run the autonomous pipeline in 'plan' or 'iterative' mode."""
    if mode == "iterative":
        return run_iterative(graph, idea, node_id, emit=emit, planner_llm=planner_llm)
    plan = plan_pipeline(idea, planner_llm=planner_llm)
    return execute_plan(graph, idea, plan, node_id, emit=emit, planner_llm=planner_llm)


# ---------------------------------------------------------------------------
# Smoke test:  python -m services.pipeline_orchestrator
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    import sys
    import os
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from dotenv import load_dotenv
    load_dotenv()
    from knowledge_graph import get_user_graph

    test_idea = {
        "title": "Adaptive caching for LLM agents",
        "description": (
            "LLM agents repeatedly call tools and re-read context, which is slow and costly. "
            "Maybe we can cache intermediate reasoning so agents reuse prior work across similar tasks."
        ),
    }
    mode = sys.argv[1] if len(sys.argv) > 1 else "plan"
    uid = "smoke-orchestrator"
    g = get_user_graph(uid)
    g.flush = lambda: None
    g.add_idea_node("smoke-node", title=test_idea["title"], description=test_idea["description"])

    events = []
    def collector(ev):
        events.append(ev)
        et = ev["type"]
        extra = ev.get("functionType", "") or ev.get("steps", "") or ""
        print(f"  emit: {et} {extra if isinstance(extra, str) else ''}".rstrip())

    print(f"=== Running mode={mode} ===")
    result = run(g, test_idea, "smoke-node", mode=mode, emit=collector)
    print(f"\nSteps run: {len(result['records'])}")
    for r in result["records"]:
        ok = "ERROR: " + r["error"] if r["error"] else f"{len(r['plainText'])} chars"
        print(f"  - {r['functionType']:11s} [{ok}] ({r['latency_ms']}ms)")
    print(f"\nDocument HTML length: {len(result['documentHtml'])}")
    print(f"References: {len(result['refs'])}")
