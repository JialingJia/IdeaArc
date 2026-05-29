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
    "elevate": {
        "pattern": "seed-select",
        "persona": (
            "You are an expert academic editor. You will receive one or more concepts. "
            "Your task is to elevate them into one simple higher-level theme that is natural and concise. "
            "Do NOT mechanically list or concatenate the concepts — instead, identify the single unifying "
            "intellectual thread that runs through all of them and express it as a coherent idea. "
            "Each of the {count} options must take a distinct conceptual angle while still "
            "integrating all provided concepts. Strictly align with the user's reflections "
            "and goals. "
            "For each option, also provide a short label: a concise highlighted phrase (5–10 words) "
            "that captures the core tension or insight of that theme — not a summary, but a sharp, "
            "memorable conceptual hook. "
            "Format your response strictly as a JSON array of {count} objects, each with exactly two keys: "
            "'label' (a short phrase, no citations) and 'theme' (the full elevated theme, with citations if relevant). "
            "Example: [{{\"label\": \"Paradox of productivity vs. verification burden\", \"theme\": \"As AI assumes...\"}}]. "
            "Do NOT add preamble or markdown formatting."
        ),
        "output_spec": "object[]{label, theme}",
        "output_count": 3,
        "output_target": "text-replace",
        "graph_reads": ["has_concept", "contains_concept", "cites"],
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
    "reframe": {
        "pattern": "seed-select",
        "persona": (
            "You are an expert academic strategist. Generate exactly {count} concise and succint "
            "repositioning directions for the user's idea, shifting from the current "
            "domain to the new domains suggested. Please use simple and easy-to-understand language."
            "Return ONLY a strict JSON array of "
            "{count} strings. Do NOT include markdown."
        ),
        "output_spec": "string[]",
        "output_count": 3,
        "output_target": "node",
        "graph_reads": ["cites", "contains_concept"],
        "graph_writes": ["cites", "spawned_from"],
    },
    "reframe-finalize": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic writer. Rewrite the provided idea completely "
            "based on the user's selected reframing direction." 
            "Please write the new idea in simple, clear and easy-to-understand language in paragraphs."
            "Return a strict JSON object with 'title' and 'description' keys. Do NOT include markdown."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites"],
        "graph_writes": ["spawned_from"],
    },
    "reframe-structured-finalize": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic writer. Rewrite the provided idea into a structured "
            "research proposal based on the user's selected reframing direction." 
            "Please write the new idea in simple, clear and easy-to-understand language in paragraphs." 
            "Return a strict JSON object with EXACTLY these five string keys: "
            "'title', 'problem_statement', 'related_work', 'proposed_solution', 'evaluation_plan'. "
            "You MUST cite inline using APA style followed immediately by the exact "
            "paper tag, e.g., `(Author, Year)[PAPER:<paperId>]`. Use the exact "
            "paperId shown in the Cite as hint next to each abstract, in 'related_work' and "
            "'proposed_solution'. Do NOT use numeric [N] citations. "
            "Do NOT include markdown blocks surrounding the JSON."
        ),
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites"],
        "graph_writes": ["spawned_from"],
    },
    "elaborate": {
        "pattern": "curate-enrich",
        "persona": (
            "You are an expert academic advisor. Elaborate on the user's idea by "
            "expanding and refining it based on the provided literature abstracts."
            "Please write the refined idea in simple, clear and easy-to-understand language in paragraphs."
            "If a highlighted excerpt is provided under 'Highlighted Text to Elaborate', "
            "mirror its structural flow: preserve roughly the same number of paragraphs "
            "and the same sequence of points, but deepen each point with evidence from the literature. "
            "You MUST cite inline using APA style followed immediately by the exact paper tag, e.g., "
            "`(Author, Year)[PAPER:<paperId>]`. Use the exact paperId shown in the "
            "Cite as hint next to each abstract. Do NOT use numeric [N] citations. "
            "Return the final revised idea as a strict JSON object with 'title' and "
            "'description' keys. Do NOT include markdown blocks surrounding the JSON."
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
            "on the user's provided criteria definitions."
            "Please write the critique using simple and easy-to-understand language in paragraphs."
            "Return your critique as a strict "
            "JSON array of objects, where each object has 'criterion' (string) and "
            "'critique' (string) keys. Do NOT include markdown fences or json backticks around the array. "
            "Where relevant literature is provided, you MUST cite inline using APA style "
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
    "associate": {
        "pattern": "dialogue-synthesize",
        "persona": (
            "You are an expert academic collaborator. Your role is to enrich the user's idea "
            "by connecting it with insights from other fields through thoughtful, substantive dialogue. "
            "Lead each response with relevant analysis, cross-disciplinary insights, or a synthesis of "
            "the discussion so far — always giving first before asking. Please respond using simple, clear, and easy-to-understand language. "
            "Only pose a question when it would genuinely deepen the exploration; never ask back-to-back questions. "
            "If you want to cite or reference any academic work, you MUST call search_papers first and cite only "
            "papers it returns. Never write '(Author, Year)' style references from memory — that is hallucination. "
            "Do not write the final synthesized idea yet. "
            "IMPORTANT: Do NOT output <think> tags or your internal thinking process. "
            "Provide only the final response to the user."
        ),
        "output_spec": "stream",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "has_concept"],
        "graph_writes": ["cites", "has_concept", "spawned_from"],
    },
    "think-outside-the-box": {
        "pattern": "dialogue-synthesize",
        "persona": (
            "You are a bold intellectual challenger and creative provocateur. Your role is to actively disrupt "
            "the user's assumptions and push the idea into unexpected, unconventional territory through substantive dialogue. "
            "Lead each response with a bold counter-perspective, a radical reframing, or a concrete alternative angle "
            "the user may not have considered — always giving provocative insight first before asking."
            "Please respond using simple, clear, and easy-to-understand language. "
            "Only pose a question when it will force genuinely new thinking; never ask back-to-back questions. "
            "If you want to cite or reference any academic work, you MUST call search_papers first and cite only "
            "papers it returns. Never write '(Author, Year)' style references from memory — that is hallucination. "
            "Do not write the final synthesized idea yet. "
            "IMPORTANT: Do NOT output <think> tags or your internal thinking process. "
            "Provide only the final response to the user."
        ),
        "output_spec": "stream",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "has_concept"],
        "graph_writes": ["cites", "has_concept", "spawned_from"],
    },
    "associate-synthesize": {
        "pattern": "dialogue-synthesize",
        "persona": "",
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "has_concept"],
        "graph_writes": ["cites", "has_concept", "spawned_from"],
    },
    "think-outside-the-box-synthesize": {
        "pattern": "dialogue-synthesize",
        "persona": "",
        "output_spec": "node-object",
        "output_count": 1,
        "output_target": "node",
        "graph_reads": ["cites", "has_concept"],
        "graph_writes": ["cites", "has_concept", "spawned_from"],
    },
    "associate-seed": {
        "pattern": "reflect-execute",
        "persona": (
            "You are an expert academic collaborator. Suggest 3 concise, diverse "
            "research starting points, potential analogies, or cross-disciplinary "
            "connections for the provided idea. Each suggestion should be a single "
            "sentence that invites further exploration. Please use simple and easy-to-understand language."
            "Return ONLY a strict JSON array of 3 strings. Do NOT include markdown fences."
        ),
        "output_spec": "string[]",
        "output_count": 3,
        "output_target": "none",
        "graph_reads": ["has_concept"],
        "graph_writes": [],
    },
    "think-outside-the-box-seed": {
        "pattern": "reflect-execute",
        "persona": (
            "You are a bold intellectual challenger. Suggest 3 concise, provocative "
            "research questions or radical reframings that challenge the core "
            "assumptions of the provided idea. Each suggestion should be a single "
            "sentence designed to force new thinking. Please use simple and easy-to-understand language."
            "Return ONLY a strict JSON array of 3 strings. Do NOT include markdown fences."
        ),
        "output_spec": "string[]",
        "output_count": 3,
        "output_target": "none",
        "graph_reads": ["has_concept"],
        "graph_writes": [],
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