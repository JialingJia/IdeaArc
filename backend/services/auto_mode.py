"""Decisions for auto mode, where the scaffolds run without the user invoking each one.

The run loop lives in the frontend (src/autoRun.ts) and executes the ordinary
scaffold operations. These operations only make the choices a person would
otherwise make in between:

    auto-brief  which idea the user means, and what they want done with it
    auto-next   which scaffold to run next, and what it should focus on
    auto-pick   which of a scaffold's generated options to take
    auto-judge  which criteria the idea meets, given a critique of it, and whether it
                is stronger than the best earlier version

An unusable model answer raises, so the caller can retry instead of silently
continuing on a made-up decision.
"""

import json

from agents.text_agent import _run_chain, parse_llm_json


# An idea at least this long is improved as a current version, not treated as a rough thought.
WRITTEN_UP_WORDS = 80


def _steps_text(steps: list) -> str:
    if not steps:
        return "None yet."
    return "\n\n".join(
        f"{i}. {s.get('move')} (picked: {s.get('pick') or 'nothing specific'})\n{s.get('result') or ''}"
        for i, s in enumerate(steps, start=1)
    )


def _brief(persona: str, data: dict) -> dict:
    request = str(data.get("request") or "").strip()
    messages = [m for m in data.get("messages") or [] if isinstance(m, dict)]
    chat = "\n\n".join(
        f"[{i}] {'Author' if m.get('role') == 'user' else 'Assistant'}: {m.get('text') or ''}"
        for i, m in enumerate(messages, start=1)
    )
    out = parse_llm_json(_run_chain(
        persona,
        f"Chat so far, oldest first:\n{chat or 'Empty.'}\n\n"
        f"Author's latest request:\n{request or '(empty)'}\n\nReturn the JSON object now.",
        status="Finding the idea…",
    ), expect=dict)
    if not isinstance(out, dict):
        raise ValueError(f"auto-brief returned no object: {out!r:.200}")
    number = out.get("message")
    source = number - 1 if type(number) is int and 1 <= number <= len(messages) else None
    # A whole message is copied here rather than by the model, so it stays word for word.
    idea = str(out.get("idea") or "").strip()
    if source is not None and (out.get("whole") is True or not idea):
        idea = str(messages[source].get("text") or "").strip()
    if not idea:
        raise ValueError(f"auto-brief found no idea: {out!r:.200}")
    return {
        "idea": idea,
        "source": source,
        "direction": str(out.get("direction") or "").strip(),
        "title": str(out.get("title") or "").strip(),
        "developed": len(idea.split()) >= WRITTEN_UP_WORDS,
    }


def _next_move(persona: str, data: dict) -> dict:
    allowed = data.get("allowed") or []
    weakness = data.get("weakness") or {}
    prompt = (
        f"Original idea:\n{data.get('idea', '')}\n\n"
        f"Current full version:\n{data.get('draft') or 'Not written yet.'}\n\n"
        f"Moves already run:\n{_steps_text(data.get('steps') or [])}\n\n"
    )
    if weakness:
        prompt += (
            f"Weakness to fix now ({weakness.get('criterion')}): {weakness.get('weakness')}\n"
            "Choose the move most likely to fix it. If a move was already tried for this same "
            "weakness and did not fix it, choose a different one.\n\n"
        )
    prompt += f"Allowed moves: {json.dumps(allowed)}\nReturn the JSON object now."
    out = parse_llm_json(_run_chain(persona, prompt, status="Choosing the next move…"), expect=dict)
    if not isinstance(out, dict) or out.get("move") not in allowed:
        raise ValueError(f"auto-next returned no allowed move: {out!r:.200}")
    return {
        "move": out["move"],
        "steer": str(out.get("steer") or "").strip(),
        "reason": str(out.get("reason") or "").strip(),
    }


def _pick(persona: str, data: dict) -> dict:
    options = data.get("options") or []
    limit = max(1, int(data.get("max") or 1))
    listed = "\n".join(f"{i}. {o}" for i, o in enumerate(options))
    prompt = (
        f"Idea:\n{data.get('idea', '')}\n\n"
        f"Goal of this step: {data.get('goal') or 'develop the idea'}\n\n"
        f"{data.get('question') or 'Which option is best?'}\nOptions:\n{listed}\n\n"
        f"Pick {'exactly 1' if limit == 1 else f'between 1 and {limit}'}. Return the JSON object now."
    )
    out = parse_llm_json(_run_chain(persona, prompt, status="Choosing an option…"), expect=dict)
    raw = out.get("picks") if isinstance(out, dict) else None
    picks: list = []
    for p in raw if isinstance(raw, list) else []:
        if isinstance(p, int) and not isinstance(p, bool) and 0 <= p < len(options) and p not in picks:
            picks.append(p)
    if not picks:
        raise ValueError(f"auto-pick returned no usable option: {out!r:.200}")
    return {"picks": picks[:limit], "reason": str(out.get("reason") or "").strip()}


def _judge(persona: str, data: dict) -> dict:
    criteria = data.get("criteria") or []
    earlier = data.get("earlier") or ""
    prompt = (
        (f"Earlier version, for comparison only:\n{earlier}\n\n" if earlier else "")
        + f"Idea to judge (current version):\n{data.get('draft', '')}\n\n"
        f"Critique of the idea:\n{data.get('critique', '')}\n\n"
        f"Criteria: {json.dumps(criteria)}\nReturn the JSON object now."
    )
    out = parse_llm_json(_run_chain(persona, prompt, status="Checking the idea…"), expect=dict)
    found = {}
    for v in (out.get("verdicts") if isinstance(out, dict) else None) or []:
        if isinstance(v, dict) and isinstance(v.get("pass"), bool):
            found[str(v.get("criterion") or "").strip().lower()] = v
    verdicts = []
    for c in criteria:
        v = found.get(c["name"].lower())
        # A criterion without a verdict must not count as met.
        if v is None:
            raise ValueError(f"auto-judge gave no verdict for {c['name']}")
        verdicts.append({
            "criterion": c["name"],
            "pass": v["pass"],
            "weakness": "" if v["pass"] else str(v.get("weakness") or "").strip(),
        })
    stronger = out.get("stronger")
    if earlier and not isinstance(stronger, bool):
        raise ValueError("auto-judge did not compare the versions")
    return {"verdicts": verdicts, "stronger": stronger if earlier else True}


AUTO_OPERATIONS = {"auto-brief": _brief, "auto-next": _next_move, "auto-pick": _pick, "auto-judge": _judge}


def run_auto_operation(operation: str, cfg: dict, user_input: dict) -> dict:
    return {"output": AUTO_OPERATIONS[operation](cfg["persona"], user_input or {}), "refs": "", "paperIds": []}
