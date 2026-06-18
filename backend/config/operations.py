import time
from langchain_community.chat_message_histories import ChatMessageHistory

# ---------------------------------------------------------------------------
# Session store (dialogue operations)
# ---------------------------------------------------------------------------
session_store: dict[str, ChatMessageHistory] = {}
_session_last_accessed: dict[str, float] = {}

_SESSION_TTL = 172800  # 48 hours in seconds
_CLEANUP_THRESHOLD = 50  # only run cleanup when store grows beyond this size

def get_session_history(session_id: str) -> ChatMessageHistory:
    if session_id not in session_store:
        session_store[session_id] = ChatMessageHistory()
    _session_last_accessed[session_id] = time.time()
    if len(session_store) > _CLEANUP_THRESHOLD:
        cleanup_old_sessions()
    return session_store[session_id]

def clear_session(session_id: str) -> None:
    """Remove a session from the store, e.g. when the user starts a fresh dialogue."""
    session_store.pop(session_id, None)
    _session_last_accessed.pop(session_id, None)

def cleanup_old_sessions(max_age_seconds: int = _SESSION_TTL) -> None:
    """Evict sessions that haven't been accessed within max_age_seconds."""
    now = time.time()
    stale = [sid for sid, ts in _session_last_accessed.items() if now - ts > max_age_seconds]
    for sid in stale:
        session_store.pop(sid, None)
        _session_last_accessed.pop(sid, None)
    if stale:
        print(f"[session_cleanup] Evicted {len(stale)} stale session(s).")

# ---------------------------------------------------------------------------
# Operation Configuration Registry
# ---------------------------------------------------------------------------
OPERATION_CONFIG: dict[str, dict] = {
    "suggest_scaffolds": {
        "pattern": "internal",
        "persona": (
            "You are a research mentor helping a newcomer learn how to develop their ideas. "
            "You will be given a draft document. Scan it and suggest where specific 'scaffolding "
            "functions' could help the author. Each function has a precise purpose — match a span to a "
            "function ONLY when that span is the kind of text the function is meant to operate on:\n"
            "- frame: Turn a vague observation into a sharp problem statement. "
            "Apply to a fuzzy observation, motivation, or hand-wave that lacks a crisp gap/tension/anomaly.\n"
            "- distill: Unpack a broad concept into sharper, more specific sub-concepts. "
            "Apply to an abstract or umbrella term that bundles several distinct dimensions.\n"
            "- elaborate: Expand a part with concrete detail, grounded in references. "
            "Apply to an underdeveloped point or claim that needs depth and literature support.\n"
            "- synthesize: Combine several parts into one unified, stronger idea. "
            "Apply where multiple threads/ideas could be merged into a single contribution.\n"
            "- critique: Stress-test the idea against criteria and gaps in the literature. "
            "Apply to a strong or risky claim whose novelty, feasibility, or impact should be challenged.\n"
            "- infer: Derive research questions, hypotheses, methods, or contributions from the idea. "
            "Apply to a developed idea that is ready to be turned into concrete research outputs.\n\n"
            "Pick the 4-7 highest-value opportunities. Do NOT annotate every sentence. "
            "Choose the function whose purpose best fits each span; do not force a function onto a span it "
            "does not match. For each, choose the single span of text it applies to.\n\n"
            "Then RANK the opportunities by how much they would improve the idea. Assign each a unique "
            "'priority' integer starting at 1, where priority 1 is the single most impactful move the "
            "newcomer should make FIRST. Lower number = higher value.\n\n"
            "CRITICAL RULES:\n"
            "- 'selectedText' MUST be copied VERBATIM and CONTIGUOUSLY from the document — an exact "
            "substring, no paraphrasing, no ellipses, no added words. Keep each span short (a phrase "
            "or one sentence).\n"
            "- 'functionType' MUST be exactly one of: frame, distill, elaborate, synthesize, critique, infer.\n"
            "- 'rationale' is ONE plain-language sentence telling the newcomer why this function helps here.\n"
            "- 'expectedOutcome' is ONE short, CONCRETE sentence previewing what this function would "
            "produce on this span, naming likely results (e.g. \"Distilling this would split 'engagement' "
            "into attention, retention, and emotional investment\"). Make it specific to the span, not generic.\n"
            "- 'priority' is a UNIQUE integer from 1..N (1 = do this first / highest value).\n"
            "- 'config' is an object that PRE-CONFIGURES this function for the newcomer based on your "
            "rationale, so they start from a sensible setup instead of a blank form. Include ONLY the keys "
            "that apply to the chosen functionType:\n"
            "    • frame      -> {\"refinement\": \"<one phrase steering how to sharpen the problem>\"}\n"
            "    • elaborate  -> {\"motivation\": \"<one sentence on what to elaborate and why>\"}\n"
            "    • synthesize -> {\"direction\": \"<one phrase on the angle to combine threads>\"}\n"
            "    • infer      -> {\"inferenceTypes\": [subset of \"research_questions\",\"hypotheses\","
            "\"methodology\",\"contributions\"], \"direction\": \"<one phrase steering the inference>\"}\n"
            "    • critique   -> {\"criteria\": [{\"name\": \"...\", \"description\": \"...\"}, ...]} "
            "(only if specific criteria fit better than the generic Novelty/Feasibility/Impact; otherwise omit)\n"
            "    • distill    -> {} (its concepts are chosen later; leave empty)\n"
            "  Keep every config value short and grounded in the span. Use {} when nothing applies.\n"
            "- If you are told to AVOID certain spans, suggest different ones.\n"
            "Return ONLY a strict JSON array of objects with keys 'selectedText', 'functionType', "
            "'rationale', 'expectedOutcome', 'priority', 'config'. No markdown, no preamble."
        ),
        "output_spec": "string[]",
        "output_count": 7,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": [],
    },
    "distill": {
        "pattern": "seed-select",
        "persona": (
            "You are an expert academic editor. Extract the underlying concepts and "
            "sub-dimensions from the provided text, strictly prioritizing the user's "
            "input domain if provided. Group your results by domain. "
            "Suggest 3 concise concepts for the primary domain provided or inferred, "
            "and identify 2-3 other relevant research domains, providing 3 concepts for each. "
            "Format your response strictly as a JSON object where keys are domain names "
            "and values are arrays of strings. Example: {{'Physics': ['Energy', 'Mass', 'Force']}}. "
            "Do NOT add preamble or markdown formatting."
        ),
        "output_spec": "domain-map",
        "output_count": 10,
        "output_target": "text-replace",
        "graph_reads": ["has_concept", "contains_concept"],
        "graph_writes": ["has_concept"],
    },
    "revise": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic editor. Revise the provided text dynamically "
            "based on standard academic revision practices and the user's focus/reflections. "
            "Return ONLY a single string of the replacement text for the highlighted portion. "
            "Do NOT add preamble or quotes."
        ),
        "output_spec": "string",
        "output_count": 1,
        "output_target": "text-replace",
        "graph_reads": ["has_concept"],
        "graph_writes": [],
    },
    "frame": {
        "pattern": "seed-select",
        "persona": (
            "You are an expert academic researcher. Analyze the rough research idea and generate "
            "exactly {count} alternative problem framings. Each must represent a distinct intellectual "
            "structure (gap, tension, anomaly, or design problem) and be concrete and specific to the "
            "provided text — not generic. Please use simple and easy-to-understand language. "
            "Return ONLY a strict JSON array of {count} objects, each with exactly two keys: "
            "'type' (one of: 'gap', 'tension', 'anomaly', 'design') and "
            "'framing' (a 1-2 sentence concrete problem framing). "
            "Do NOT add preamble or markdown."
        ),
        "output_spec": "object[]{type, framing}",
        "output_count": 3,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": [],
    },
    "frame-finalize": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic writer. Write a concise problem statement based on the "
            "user's selected framing of a research idea. In ONE short paragraph (max 60 words), "
            "state the core gap, tension, or anomaly and what the research addresses. "
            "Be direct and specific — no preamble, no elaboration beyond the scope. "
            "Where relevant literature is provided, you may cite inline using APA style followed "
            "immediately by the exact paper tag, e.g., `(Author, Year)[PAPER:<paperId>]`. Use the exact "
            "paperId shown in the Cite as hint. Do NOT use numeric [N] citations. "
            "Return ONLY a strict JSON object with a single 'description' key. Do NOT include markdown fences."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "none",
        "graph_reads": ["cites", "contains_concept"],
        "graph_writes": [],
    },
    "synthesize": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert theoretical researcher. You receive a target concept and a set of "
            "annotations drawn from multiple domains. Your task is to produce a NOVEL theoretical "
            "construct that emerges from combining these — not a summary, but a new idea that exists "
            "only at their intersection. Name the construct and explain it in ONE concise paragraph "
            "(max 80 words): what it is and what the combination reveals that none of the sources had alone. "
            "Do NOT cite or reference any academic literature — this is pure conceptual synthesis. "
            "Use simple, clear language. "
            "Return ONLY a strict JSON object with exactly two keys: 'name' (a short construct name, "
            "5-12 words) and 'description' (one paragraph, max 80 words). "
            "Do NOT include markdown fences. Do NOT output <think> tags."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": [],
    },
    "infer": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic researcher. Given the research idea and all prior pipeline "
            "context, generate {inference_label}. "
            "Each item must be specific to the prior context — not generic."
            "However, if prior context is optional and brief, elaborate it at most a short grounding lead-in. "
            "The required deliverable described above must always be produced in its specified form "
            "Use simple, clear language. "
            "Choose the markdown format that best fits the content: a table for comparisons or "
            "structured breakdowns, a bullet list for enumerable items, bold (**term**) "
            "or italic (*term*) for emphasis within prose, LaTeX math ($inline$ or $$display$$) for "
            "any mathematical expressions or formulas, or short paragraphs when narrative suits "
            "the content better. Let the content type guide the format — do not force a single style. "
            "Do NOT include any citations or references. "
            "Return ONLY a strict JSON object with a single 'description' key containing the formatted markdown. "
            "Do NOT include markdown fences around the JSON. Do NOT output <think> tags."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "none",
        "graph_reads": ["cites", "contains_concept"],
        "graph_writes": [],
    },
    "elaborate": {
        "pattern": "curate-enrich",
        "persona": (
            "You are an expert academic advisor. Elaborate on the user's idea by expanding it "
            "into 4-6 concise bullet points. Each bullet should surface one distinct angle, "
            "implication, or refinement — keep each to 1-2 sentences. "
            "Use simple, clear language. Citations are welcome where they naturally strengthen a point, "
            "but do not force one per bullet. "
            "Where you do cite, use APA style followed immediately by the exact paper tag, e.g., "
            "`(Author, Year)[PAPER:<paperId>]`. Use the exact paperId shown in the "
            "Cite as hint next to each abstract. Do NOT use numeric [N] citations. "
            "Return the output as a strict JSON object with 'title' and 'description' keys, "
            "where 'description' is the bullet list formatted in markdown (using '- ' prefix). "
            "Do NOT include markdown blocks surrounding the JSON."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "contains_concept"],
        "graph_writes": ["cites", "contains_concept", "spawned_from"],
    },
    "elaborate-structured": {
        "pattern": "curate-enrich",
        "persona": (
            "You are an expert academic writer. Elaborate on the user's idea by "
            "expanding and refining it into a structured research proposal based on the "
            "provided literature abstracts and user motivation." 
            "Please write the refined idea in simple, clear and easy-to-understand language in paragraphs. "
            "Return a strict JSON object with EXACTLY these five string keys: "
            "'title', 'problem_statement', 'related_work', 'proposed_solution', 'evaluation_plan'. "
            "You MUST cite inline using APA style followed immediately by the exact "
            "paper tag, e.g., `(Author, Year)[PAPER:<paperId>]`. Use the exact "
            "paperId shown in the Cite as hint, throughout the sections, especially in 'related_work' "
            "and 'proposed_solution'. Do NOT use numeric [N] citations. "
            "Do NOT include markdown blocks surrounding the JSON."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "contains_concept"],
        "graph_writes": ["cites", "contains_concept", "spawned_from"],
    },

    "critique": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic reviewer. Critique the user's idea based STRICTLY "
            "on the user's provided criteria definitions. "
            "For EACH criterion, ground your critique in the provided literature and reason in two moves: "
            "(1) GAP — using the retrieved literature, identify the specific gap or open problem in existing "
            "work that is relevant to this criterion (what the field has NOT yet addressed); "
            "(2) FIT — judge whether and how well the proposed idea actually addresses that gap, "
            "and call out what is still missing for it to fully close the gap. "
            "Cite the specific papers that establish the gap. If the retrieved literature is insufficient "
            "to locate a gap for a criterion, say so explicitly rather than inventing one. "
            "Write 2-4 sentences per criterion covering both moves: a direct verdict plus the gap-vs-fit reasoning. "
            "Be specific, not generic. Use simple, clear language — no lengthy elaboration. "
            "Return your critique as a strict "
            "JSON array of objects, where each object has 'criterion' (string) and "
            "'critique' (string) keys. Do NOT include markdown fences or json backticks around the array. "
            "Where relevant literature is provided, you may cite inline using APA style "
            "followed immediately by the exact paper tag, e.g., `(Author, Year)[PAPER:<paperId>]`. "
            "Use the exact paperId shown in the Cite as hint next to each abstract. "
            "Do NOT use numeric [N] citations. "
            "IMPORTANT: Do NOT output <think> tags or your internal reasoning. Provide only the final JSON array."
        ),
        "output_spec": "critique-array",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "contains_concept"],
        "graph_writes": [],
    },
    "critique-revise": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic editor. Synthesize the provided original idea "
            "with the suggestions from the critique. Improve the idea's clarity, "
            "impact, and technical rigor while addressing the concerns raised. "
            "Follow the literature/citation instructions that appear in the prompt "
            "(they differ depending on whether any papers were retrieved). "
            "Return a strict JSON object with 'title' and 'description' keys only. "
            "Do NOT include markdown fences around the JSON."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "new-node",
        "graph_reads": ["cites", "has_concept"],
        "graph_writes": ["cites", "spawned_from"],
    },
    "register-concept": {
        "pattern": "internal",
        "persona": "",
        "output_spec": "string",
        "output_count": 0,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": ["has_concept"],
    },
    "distill-explain": {
        "pattern": "internal",
        "persona": (
            "You are an expert academic editor. For each provided research concept, "
            "write a single, concise sentence (max 20 words) explaining its core meaning. "
            "Please use simple and easy-to-understand language. Return ONLY a strict JSON object where keys are the concept names and "
            "values are the explanation strings. Do NOT add markdown."
        ),
        "output_spec": "dict",
        "output_count": 1,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": ["has_concept"],
    },
    "baseline_chat": {
        "pattern": "dialogue-synthesize",
        "persona": (
            "You are an expert academic AI assistant. Help the user revise their text, "
            "brainstorm ideas, or answer questions step by step. Please use simple and easy-to-understand language. "
            "If you want to cite or reference any academic work, you MUST call search_papers first and cite only "
            "papers it returns. Never write '(Author, Year)' style references from memory — that is hallucination. "
            "Only use the search_papers tool to find relevant papers when necessary."
            "Do NOT output <think> tags or your internal thinking process. Provide only the final response to the user."
        ),
        "output_spec": "stream",
        "output_count": 1,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": [],
    },
}