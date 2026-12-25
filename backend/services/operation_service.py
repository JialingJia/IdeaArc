import json
import re
import threading
import concurrent.futures
import arxiv

from services.search_service import fetch_article_abstract, fetch_article_fulltext, hybrid_search, DEFAULT_SEARCH_LIMIT, find_framework_source_candidates, find_wikipedia_framework_article, WikipediaRateLimited
from services.graph_service import ingest_paper_unified, _is_real_abstract, ingest_selected_candidates, record_search_candidates, peek_search_candidates
from services.status_bus import emit_status
from services.auto_mode import AUTO_OPERATIONS, run_auto_operation
from services.writing import run_writing_request
from agents.text_agent import _run_chain, clean_json_string, parse_llm_json
from agents.dialogue_agent import react_agent
from config.operations import OPERATION_CONFIG, get_session_history

_PAPER_TAG_RE = re.compile(r'\[PAPER:([^\]]+)\]')

# Human-readable progress labels for the ReAct agent's tools, surfaced in the
# frontend loading indicators (chat status line + editor Run button). Kept in
# sync with the /stream endpoint's map in routes_agent.
TOOL_STATUS_LABELS = {
    "search_papers": "Searching papers…",
    "query_graph": "Exploring your knowledge graph…",
    "get_full_text": "Reading paper full text…",
}


def _cited_paper_ids(*texts) -> list:
    """Unique paper ids actually referenced via [PAPER:id] tags in the given
    generated text(s), in first-seen order. This is the citation-driven signal
    for which enrich candidates should be persisted to the graph."""
    seen, out = set(), []
    for t in texts:
        if not t:
            continue
        for m in _PAPER_TAG_RE.finditer(str(t)):
            pid = m.group(1).strip()
            if pid and pid not in seen:
                seen.add(pid)
                out.append(pid)
    return out


def _apa_author_string(authors: list) -> str:
    """Return APA-style author token for inline citations.
    1 author  → "Smith"
    2 authors → "Smith & Jones"
    3+        → "Smith et al."
    """
    def _last(name: str) -> str:
        # "Last, First" → "Last";  "First Last" → keep as-is (OpenAlex display_name)
        parts = name.split(",")
        return parts[0].strip() or name.strip()

    if not authors:
        return "Unknown"
    if len(authors) == 1:
        return _last(authors[0]) or "Unknown"
    if len(authors) == 2:
        return f"{_last(authors[0])} & {_last(authors[1])}"
    return f"{_last(authors[0])} et al."


def _strip_cite_tags(text: str) -> str:
    """Strip <cite> HTML elements but keep their visible text.
    Prevents LLMs from seeing data-paper-id attributes and reproducing
    citation IDs for papers absent from their provided literature context.
    """
    if not text:
        return text
    return re.sub(r'<cite[^>]*>(.*?)</cite>', r'\1', text, flags=re.DOTALL)


def _derive_seed_tag(text: str, words: int = 4) -> str:
    """Best-effort short label from a full seed sentence when the model omitted a
    'tag'. Takes the first few words, trimmed of trailing punctuation."""
    parts = (text or "").strip().split()
    tag = " ".join(parts[:words]).rstrip(".,;:!?—-")
    return tag or (text or "").strip()


def _normalize_tagged_seeds(raw: list) -> list:
    """Normalize seed suggestions into a stable [{tag, text}] shape.

    The *-seed personas now ask for {tag, text} objects, but models still
    sometimes emit bare strings (or objects using alternate keys). Coerce every
    element to {tag, text}, deriving a short tag from the text when missing, and
    drop anything without usable text.
    """
    out = []
    for item in raw or []:
        if isinstance(item, str):
            text = item.strip()
            if text:
                out.append({"tag": _derive_seed_tag(text), "text": text})
        elif isinstance(item, dict):
            text = str(item.get("text") or item.get("suggestion") or item.get("value") or "").strip()
            if not text:
                continue
            tag = str(item.get("tag") or item.get("label") or item.get("name") or "").strip()
            out.append({"tag": tag or _derive_seed_tag(text), "text": text})
    return out


# ---------------------------------------------------------------------------
# Decompose helpers: literal concept extraction + per-concept theory frameworks
# ---------------------------------------------------------------------------
_EXTRACT_CONCEPTS_PERSONA = (
    "You are an expert academic editor. From the provided text, identify the 1-3 concepts "
    "that are the TRUE SUBJECT of the text." 
    "If the text defines or centers on a single term (patterns like "
    "'X refers to...', 'X is...', 'X means...', 'X describes...'), then X is the primary "
    "concept. The attributes, qualities, examples, outcomes, dimensions, or categories used "
    "to DESCRIBE or illustrate X belong to its explanation — do NOT return them as separate "
    "top concepts unless the text is genuinely arguing about one of them in its own right. "
    "Use terms as they appear in the text; do NOT invent, generalize, or add ideas not present. "
    "Return ONLY a strict JSON array of short concept strings (1-5 words each). "
    "Example — for 'Social value refers to the benefits ... that enhance well-being, equity, "
    "inclusion, or sustainability ...', return [\"social value\"] and NOT well-being, equity, "
    "inclusion, or sustainability (those only describe it). "
    "No preamble, no markdown."
)

_TAXONOMY_PERSONA = (
    "You are an expert in academic research frameworks and theoretical literature. "
    "Given a SINGLE concept or term, identify the established theoretical frameworks, models, "
    "theories, or taxonomies that scholars use to conceptualize, classify, measure, or study it. "
    "List up to 5 candidates, strongest first; each will be checked against the published "
    "literature, so only name frameworks you are confident exist. "
    "Return a JSON object where each key is 'Framework Name (First Author Surname, Year)' — the "
    "work that introduced the framework, with its original publication year — and the value is "
    "an array of that framework's main sub-types, dimensions, or constituent constructs. "
    "Do NOT invent framework or author names. "
    "Return an empty JSON object {} if the term is not a scholarly concept. "
    "Return ONLY the JSON object — no markdown, no preamble, no explanation."
)


def _extract_literal_concepts(selected_text: str) -> list:
    """Pick the 1-3 most important concepts from the text, ordered by importance
    (grounded in the text's own terms; no reframing/generalization)."""
    if not (selected_text or "").strip():
        return []
    raw = _run_chain(_EXTRACT_CONCEPTS_PERSONA, f"Text: {selected_text}")
    try:
        data = parse_llm_json(raw)
        if isinstance(data, list):
            # De-dup while preserving order.
            seen, out = set(), []
            for c in data:
                s = str(c).strip()
                key = s.lower()
                if s and key not in seen:
                    seen.add(key)
                    out.append(s)
            return out
    except Exception as e:
        print(f"[decompose/extract] JSON parse failed: {e}")
    return []


_MAX_FRAMEWORKS_PER_CONCEPT = 3  # hard cap on VERIFIED frameworks shown per concept

# Verified source paper for each framework label returned to the client, keyed by
# the exact label, so finalize can cite it. Rebuilt on demand if the server restarts.
_FRAMEWORK_SOURCES: dict = {}
_FRAMEWORK_SOURCES_LOCK = threading.Lock()
_FRAMEWORK_TITLE_STOPWORDS = {
    "theory", "theories", "model", "models", "framework", "of", "the", "and", "in", "a", "an",
    "for", "to", "on", "types", "type", "dimensions", "stages", "two", "three", "four", "five",
    "six", "seven", "process", "approach", "taxonomy", "effect", "scale", "index", "unified",
}

_FRAMEWORK_JUDGE_PERSONA = (
    "You check citations for theoretical frameworks. For each framework you get a few candidate "
    "publications found by author and year. Pick the candidate that is the work which introduced "
    "the framework or is its standard citation (a later book or paper by the same author restating "
    "the framework also counts). Pick 0 if no candidate is that work: same author but a different "
    "topic does NOT count. Return ONLY a strict JSON object mapping each framework label exactly as "
    "given to the chosen candidate number (integer)."
)


def _parse_framework_label(label: str):
    """'Name (Surname et al., 1992)' -> (name, surname, 1992); missing parts -> '' / None."""
    m = re.match(r'^(.*?)\s*\(([^()]*?)(?:,\s*(\d{4}))?\)\s*$', (label or '').strip())
    if not m:
        return (label or '').strip(), '', None
    first = re.split(r'\s*(?:&|,|;| and |et al\.?)\s*', m.group(2))[0].strip()
    return m.group(1).strip(), (first.split()[-1] if first else ''), (int(m.group(3)) if m.group(3) else None)


def _framework_keywords(name: str) -> list:
    return [w for w in re.findall(r'[a-z]+', name.lower())
            if w not in _FRAMEWORK_TITLE_STOPWORDS and len(w) > 2]


def _framework_candidates(label: str) -> list:
    name, surname, year = _parse_framework_label(label)
    if not surname or not year:
        return []
    return find_framework_source_candidates(surname, year, _framework_keywords(name))


def _framework_wikipedia(label: str):
    name, surname, _ = _parse_framework_label(label)
    return find_wikipedia_framework_article(name, surname, _framework_keywords(name))


def _verify_frameworks(frameworks: dict, limit: int = _MAX_FRAMEWORKS_PER_CONCEPT) -> dict:
    """Keep only frameworks whose source can be found — the original publication via
    OpenAlex (model-judged), else a dedicated Wikipedia article — in their original
    order, capped at `limit`. Each kept label's source is cached for finalize."""
    labels = [k for k, v in (frameworks or {}).items() if isinstance(v, list)]
    if not labels:
        return {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        candidates = dict(zip(labels, ex.map(_framework_candidates, labels)))
    listing = []
    for label in labels:
        if not candidates[label]:
            continue
        lines = [f'Framework: "{label}"']
        for i, c in enumerate(candidates[label], start=1):
            lines.append(f"  {i}. {', '.join((c.get('authors') or [])[:3])} ({c.get('year')}). {c.get('title')}")
        listing.append("\n".join(lines))
    picks = {}
    if listing:
        try:
            picks = parse_llm_json(_run_chain(_FRAMEWORK_JUDGE_PERSONA, "\n\n".join(listing),
                                              status="Checking framework sources…")) or {}
        except Exception as e:
            print(f"[decompose/frameworks] source check failed: {e}")
    sources = {}
    for label in labels:
        try:
            idx = int(picks.get(label, 0)) if isinstance(picks, dict) else 0
        except (TypeError, ValueError):
            idx = 0
        if 1 <= idx <= len(candidates[label]):
            sources[label] = candidates[label][idx - 1]
    # Fallback: a dedicated Wikipedia article for frameworks OpenAlex could not
    # source (typically classic theories first published as books).
    # Sequential on purpose: Wikipedia rate-limits parallel anonymous requests.
    for label in [label for label in labels if label not in sources]:
        try:
            article = _framework_wikipedia(label)
        except WikipediaRateLimited:
            print("[decompose/frameworks] Wikipedia rate-limited; skipping remaining fallbacks")
            break
        if article:
            sources[label] = article
    kept = {}
    for label in labels:
        source = sources.get(label)
        if not source:
            print(f"[decompose/frameworks] dropped unverified framework: {label}")
            continue
        record_search_candidates([source])
        with _FRAMEWORK_SOURCES_LOCK:
            _FRAMEWORK_SOURCES[label] = source
        kept[label] = frameworks[label]
        if len(kept) >= limit:
            break
    return kept


def _framework_source(label: str):
    """Cached verified source for a framework label; re-verifies if the cache was lost."""
    with _FRAMEWORK_SOURCES_LOCK:
        if label in _FRAMEWORK_SOURCES:
            return _FRAMEWORK_SOURCES[label]
    _verify_frameworks({label: []}, limit=1)
    with _FRAMEWORK_SOURCES_LOCK:
        return _FRAMEWORK_SOURCES.get(label)


def _frameworks_for_concept(concept: str) -> dict:
    """Verified framework->subtypes map for one concept ({} if none can be sourced)."""
    raw = _run_chain(_TAXONOMY_PERSONA, f"Concept: {concept}")
    try:
        d = parse_llm_json(raw)
        if not isinstance(d, dict):
            return {}
    except Exception:
        return {}
    return _verify_frameworks(d)


def _frameworks_for_concepts(concepts: list) -> dict:
    """Per-concept theory lookup (parallel), merged into one framework->subtypes map."""
    merged: dict = {}
    concepts = [c for c in (concepts or []) if str(c).strip()][:12]  # bound cost
    if not concepts:
        return merged
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        results = list(ex.map(_frameworks_for_concept, concepts))
    for d in results:
        for framework, subtypes in d.items():
            if not isinstance(subtypes, list):
                continue
            bucket = merged.setdefault(framework, [])
            for s in subtypes:
                if s not in bucket:
                    bucket.append(s)
    return merged


def _more_frameworks_for_concept(concept: str, existing: list) -> dict:
    """Additional framework->subtypes for a concept, excluding ones already shown."""
    if not (concept or "").strip():
        return {}
    persona = _TAXONOMY_PERSONA + (
        " The following frameworks are ALREADY listed; do NOT repeat any of them: "
        f"{json.dumps(existing or [])}."
    )
    raw = _run_chain(persona, f"Concept: {concept}")
    try:
        d = parse_llm_json(raw)
        if not isinstance(d, dict):
            return {}
    except Exception:
        return {}
    ex = {str(e).strip().lower() for e in (existing or [])}
    filtered = {k: v for k, v in d.items() if isinstance(v, list) and k.strip().lower() not in ex}
    return _verify_frameworks(filtered)


def _enrich_with_papers(graph, node_id: str, query: str, max_papers: int = 8):
    """
    Return (abstracts_ctx, refs_text) for a node.
    Reads from the KG first; falls back to ArXiv cold-search if the graph is empty.
    """
    papers = graph.get_papers_for_node(node_id) if node_id else []

    if not papers and query:
        try:
            # Search broadly (Layer 1), but keep the prompt slice modest below.
            results = hybrid_search(query, limit=DEFAULT_SEARCH_LIMIT)
            for r in results:
                # Fix: Use unified ingestion
                ingest_paper_unified(graph, r, link_to_node=node_id)
            papers = graph.get_papers_for_node(node_id)
        except Exception as e:
            print(f"_enrich_with_papers OpenAlex/ArXiv search failed: {e}")

    if not papers:
        return "", ""

    abstracts_parts, refs_parts = [], []
    for i, p in enumerate(papers[:max_papers], start=1):
        title = p.get("title", "Unknown")
        abstract = (p.get("abstract", "") or "")[:600]
        venue = p.get("venue", "")
        url = p.get("url", "")
        pid = p.get("id", "")
        authors = p.get("authors") or []
        year = p.get("year")
        author_str = _apa_author_string(authors)
        author_date = f"({author_str}, {year})" if year else f"({author_str})"
        abstracts_parts.append(
            f"Paper {i} — PaperId: {pid} | Cite as: {author_date}[PAPER:{pid}]\n"
            f"Title: {title}\nAbstract: {abstract}"
        )
        refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts)


def _gap_aware_enrich(graph, node_id_or_list, idea_title: str, idea_description: str, task_context: str, max_new: int = 10, start_index: int = 1, recursion_limit: int = 7, focus_text: str = ""):
    """
    Intelligent search: Uses a ReAct agent to evaluate existing KG papers,
    decide which ones are relevant, and use tools to find new ones if needed.
    Returns (abstracts_ctx, refs_text, paper_ids) combining explicitly selected existing and new papers.

    Context contract (mirrors the dialogue agent): `idea_description` — the full
    document / conversation — is BACKGROUND only. The searchable subject is
    `focus_text` (the user's highlighted span in the editor, or the targeted
    message in chat) plus `task_context` (the user's configuration input).
    Without this split the agent treats every topic in an accreted multi-section
    document as a domain to search, burns its step budget on queries, and hits
    the recursion-limit abort.
    """
    node_ids = [node_id_or_list] if isinstance(node_id_or_list, str) else (node_id_or_list or [])
    
    all_existing = []
    seen_ids = set()
    for nid in node_ids:
        if nid:
            papers = graph.get_papers_for_node(nid)
            for p in papers:
                if p.get("id") in seen_ids:
                    continue
                # Skip title-only papers: without an abstract the LLM has
                # nothing to cite against, and they pollute the prompt context.
                if len((p.get("abstract") or "").strip()) < 30:
                    continue
                all_existing.append(p)
                seen_ids.add(p.get("id"))

    existing_papers = all_existing
    
    formatted_existing = []
    for p in existing_papers:
        formatted_existing.append(f"ID: {p.get('id')}\nTitle: {p.get('title')}\nAbstract: {p.get('abstract')}")
    
    existing_text = "\n\n---\n\n".join(formatted_existing) if formatted_existing else "None"

    # BACKGROUND only — truncated so a long accreted document (or chat
    # transcript) can't dominate the prompt and read as N domains to search.
    background = _strip_cite_tags(idea_description or "")
    if len(background) > 1200:
        background = background[:1200].rsplit(" ", 1)[0] + " …[truncated]"

    focus_section = (
        f"\nThe user's specific focus (this is WHAT to find literature for):\n{focus_text.strip()}\n"
        if (focus_text or "").strip() else ""
    )

    prompt = f"""You are an expert academic researcher.
Your goal is to review existing literature and decide whether to search for new academic papers to support a specific task.

Background idea (context only — do NOT formulate queries for every topic it mentions):
Title: {idea_title}
Description: {background}
{focus_section}
Task Context: {task_context}

Existing Papers from the parent idea:
{existing_text}

Instructions:
1. Review the abstract of each existing paper (if any).
2. If the existing papers are insufficient to support the task (especially in a cold start), use your 'search_papers' tool to find relevant literature.
3. Search Query Guidelines:
   - Center every query on the user's specific focus and task context above; use the background only to disambiguate terminology.
   - Use concise, academic keywords and phrases. Avoid conversational filler (e.g., "Find papers about...").
4. SEARCH BUDGET: you may run AT MOST 2 searches. After your final search, immediately evaluate and output your JSON list — do not search again.
5. Evaluate which papers (new or existing) are most relevant to the focus and task.
6. Your FINAL output MUST be ONLY a JSON list of strings, containing ONLY the IDs of the papers you have explicitly chosen.
7. DO NOT include example IDs or dummy data. Only include IDs returned by your tools or listed in the 'Existing Papers' section above.

If no relevant papers can be found, return an empty list: [].
"""

    messages = [
        ("system", "You are an expert academic researcher. Your goal is to ground every idea in peer-reviewed literature. Your final response must be ONLY a valid JSON list of strings representing paper IDs."),
        ("human", prompt)
    ]
    
    final_state = None
    try:
        active_node_id = node_ids[0] if node_ids else None
        emit_status("Reviewing existing literature…")
        # defer_ingest: the search tool stashes candidates instead of writing
        # every hit; we ingest only the papers the agent selects below.
        config = {"configurable": {"node_id": active_node_id, "uid": graph.uid, "defer_ingest": True}, "recursion_limit": recursion_limit}
        # Stream instead of invoke so each tool decision surfaces as a live
        # progress status. Tool calls must be detected from "values" snapshots,
        # not "messages" chunks — a tool-calling AIMessageChunk carries empty
        # content and its tool_calls are unreliable there (same lesson as the
        # /stream endpoint). The last values payload IS the final state.
        announced_tools = set()
        for payload in react_agent.stream({"messages": messages}, config=config, stream_mode="values"):
            final_state = payload
            for m in (payload.get("messages", []) if isinstance(payload, dict) else []):
                for tc in (getattr(m, "tool_calls", None) or []):
                    tc_id = tc.get("id") if isinstance(tc, dict) else getattr(tc, "id", None)
                    tc_name = tc.get("name", "") if isinstance(tc, dict) else getattr(tc, "name", "")
                    if tc_id and tc_id not in announced_tools:
                        announced_tools.add(tc_id)
                        emit_status(TOOL_STATUS_LABELS.get(tc_name, "Working…"))

        final_msg = final_state["messages"][-1]
        result = final_msg.content if isinstance(final_msg.content, str) else ""

        # Parse JSON list from result
        selected_ids = parse_llm_json(result)

        print(f"[_gap_aware_enrich] LLM selected IDs: {selected_ids}")

    except Exception as e:
        print(f"[_gap_aware_enrich] Agent failed: {e}")
        selected_ids = None  # handled by the salvage/normalize block below

    # Guard against the LangGraph "Sorry, need more steps..." graceful abort and
    # parse failures. The abort is NOT an exception: the agent returns that text
    # as its final message after its tool calls already ran — so the searches it
    # completed are sitting in the message history (and their hits are stashed
    # in the candidate cache). Salvage those paper ids via the [PAPER:<id>]
    # cite hints in the tool outputs instead of discarding the work; fall back
    # to the node's existing papers only if nothing can be salvaged.
    if not isinstance(selected_ids, list):
        salvaged, seen = [], set()
        for m in (final_state or {}).get("messages", []):
            if type(m).__name__ == "ToolMessage":
                for pid in re.findall(r'\[PAPER:([^\]]+)\]', str(getattr(m, "content", ""))):
                    if pid not in seen:
                        seen.add(pid)
                        salvaged.append(pid)
        if salvaged:
            print(f"[_gap_aware_enrich] Salvaged {len(salvaged)} paper ids from aborted agent run")
        selected_ids = salvaged or [p.get("id") for p in existing_papers]

    # Citation-driven ingestion: DO NOT write the agent's selections to the graph
    # here. We only surface them to the consuming LLM as citable context; the
    # caller ingests the subset it actually CITES (see _cited_paper_ids +
    # ingest_selected_candidates). This is what keeps unrelated, uncited papers
    # out of the KG — the agent routinely over-selects, and the direct-search
    # fallback below is completely ungated.
    active_node_id = node_ids[0] if node_ids else None

    # ROBUST FALLBACK: if the agent couldn't pick any papers AND the graph had
    # no existing papers for this node, do a single direct hybrid_search so we
    # always return *some* grounded literature for the LLM to cite. These hits
    # are only STASHED as candidates (not written) — citation still decides what
    # persists — so a cold-start node no longer gets ~10 tangential papers dumped
    # into it on every finalize.
    if not selected_ids and not existing_papers:
        try:
            # Query on the idea itself, NOT the conversational task_context —
            # task_context ("Elaborate based on user motivation: ...") makes a
            # noisy query that returns tangential papers. Use the title alone:
            # both OpenAlex and ArXiv are keyword-oriented and reliably return
            # nothing (or 503) for long free-text blobs, and descriptions often
            # repeat the title anyway. Pad with description only when the title
            # is too thin to search on.
            query = (idea_title or "").strip()
            if len(query) < 20:
                desc = _strip_cite_tags(idea_description or "").strip()
                query = f"{query}. {desc}".strip()[:150]
            if query:
                print(f"[_gap_aware_enrich] Direct-search fallback. Query: {query[:150]}")
                emit_status("Searching papers…")
                direct_results = hybrid_search(query, limit=10)
                record_search_candidates(direct_results)
                for p in direct_results[:10]:
                    pid = p.get("id")
                    if pid:
                        selected_ids.append(pid)
        except Exception as search_err:
            print(f"[_gap_aware_enrich] Direct-search fallback failed: {search_err}")

    # Build the citable literature context WITHOUT touching the graph: existing
    # (already-linked) papers are read from the graph; newly found candidates are
    # read from the deferred-ingest cache. Author repair here is in-memory only.
    return _format_citable_context(graph, selected_ids, start_index)


def _format_citable_context(graph, selected_ids, start_index: int = 1):
    """Format papers into (abstracts_ctx, refs_text, paper_ids, refs_structured)
    without writing to the graph. Each id is resolved from the graph first, then
    from the deferred-ingest search-candidate cache. Shared by _gap_aware_enrich
    and the elaborate fast path (which skips the ReAct agent entirely).
    """
    candidate_map = peek_search_candidates(selected_ids)
    abstracts_parts, refs_parts, paper_ids, refs_structured = [], [], [], []
    for i, pid in enumerate(selected_ids[:10], start=start_index):  # Cap at 10 total for context limits
        node = graph.get_node(pid)
        src = node if (node and node.get("type") == "Paper") else candidate_map.get(pid)
        if not src:
            continue
        abstract_full = (src.get("abstract", "") or "").strip()
        # Skip title-only papers — nothing citable for the LLM.
        if len(abstract_full) < 30:
            continue
        title = src.get("title", "Unknown") or "Unknown"
        abstract = abstract_full[:600]
        venue = src.get("venue", "") or ""
        url = src.get("url", "") or ""
        authors = src.get("authors") or []
        year = src.get("year")

        # If authors are missing, try a live title search to fill the citation
        # (in-memory only — no graph write; the paper persists later iff cited).
        if not authors and title and title != "Unknown":
            try:
                fresh = hybrid_search(title, limit=3)
                for r in fresh:
                    if (r.get("title") or "").lower().strip() == title.lower().strip() and r.get("authors"):
                        authors = r["authors"]
                        year = r.get("year") or year
                        venue = r.get("venue") or venue
                        url = r.get("url") or url
                        break
            except Exception:
                pass
        author_str = _apa_author_string(authors)
        author_date = f"({author_str}, {year})" if year else f"({author_str})"

        abstracts_parts.append(
            f"[{i}] PaperId: {pid} | Cite as: {author_date}[PAPER:{pid}]\n"
            f"Title: {title}\nAbstract: {abstract}"
        )
        refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")
        paper_ids.append(pid)
        refs_structured.append({
            "paperId": pid,
            "authors": authors if isinstance(authors, list) else [],
            "year": year if isinstance(year, int) else (int(year) if year and str(year).isdigit() else None),
            "title": title,
            "venue": venue or "",
            "url": url or "",
        })

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts), paper_ids, refs_structured


_ASSOCIATE_QUERY_PERSONA = (
    "You write academic search queries. Given a suggested cross-disciplinary connection, "
    "output ONE short search query (3-6 words) for the key concept or mechanism in the OTHER "
    "field it points to. Use only that field's own terms; do NOT include the research topic "
    "it is being applied to. Reply with the query only, no quotes or punctuation."
)


def _associated_field_papers(graph, seed: str, max_papers: int = 5):
    """Associate grounding: search the associated field named by the starting point.
    Returns (abstracts_ctx, refs_text, paper_ids, refs_structured); empty on failure.
    Hits are only stashed as candidates; the caller persists the ones actually cited."""
    try:
        query = _run_chain(_ASSOCIATE_QUERY_PERSONA, f"Connection: {seed.strip()[:500]}",
                           status="Choosing what to search for…")
        query = re.sub(r'<think>.*?</think>', '', query, flags=re.DOTALL).strip().splitlines()[0]
        query = query.strip(' "\'.')[:100]
        if not query:
            return "", "", [], []
        print(f"[associate-node] Associated-field search query: {query}")
        emit_status("Searching papers in the associated field…")
        results = hybrid_search(query, limit=10)
        record_search_candidates(results)
        ids = [r.get("id") for r in results if r.get("id")]
        # Over-fetch: _format_citable_context drops title-only papers; then re-format
        # just the first max_papers usable ones so the prompt stays small.
        ctx = _format_citable_context(graph, ids)
        if len(ctx[2]) > max_papers:
            ctx = _format_citable_context(graph, ctx[2][:max_papers])
        return ctx
    except Exception as e:
        print(f"[associate-node] associated-field search failed: {e}")
        return "", "", [], []


def _known_refs_from(user_input):
    """The chat's already-cited papers sent by the frontend (userInput.knownRefs)."""
    return user_input.get("knownRefs") if isinstance(user_input, dict) else None


def _known_refs_section(known_refs) -> str:
    """Prompt block listing papers ALREADY cited earlier in the conversation.

    The conversation text reaches the model with its citation ids stripped (see
    _strip_cite_tags), so a scaffold that builds on earlier turns would mention
    those papers as plain "Chen et al." text the frontend cannot link. Listing them
    with their ids lets the model tag the ones it mentions; the frontend resolves
    the tags against the chat's own references.
    """
    lines = []
    for r in (known_refs or [])[:40]:
        if not isinstance(r, dict):
            continue
        pid = str(r.get("paperId") or "").strip()
        if not pid:
            continue
        authors = r.get("authors") or []
        year = r.get("year")
        author_str = _apa_author_string(authors)
        author_date = f"({author_str}, {year})" if year else f"({author_str})"
        title = (r.get("title") or "").strip()
        lines.append(f"- {author_date}[PAPER:{pid}] — {title}")
    if not lines:
        return ""
    return (
        "\n\nPapers already cited earlier in this conversation (real, verified sources; this "
        "overrides any 'no literature' / 'no citations' instruction above for these papers only):\n"
        + "\n".join(lines) + "\n"
        "If you mention any of these papers, tag it with its exact [PAPER:<paperId>] from this list, "
        "placed right after the author-year: either parenthetical '(Author, Year)[PAPER:<paperId>]' or "
        "narrative 'Author et al. (Year)[PAPER:<paperId>] found…'. Never mention a paper by author "
        "name without its tag, and never cite a paper that is not in this list or the literature "
        "section above. You do not need to cite these papers; only tag the ones you mention.\n"
    )


def _build_paper_section(abs_ctx: str) -> str:
    """
    Build the literature instruction block for LLM prompts.

    When `abs_ctx` is non-empty, returns strict rules requiring the LLM to cite
    inline using APA style followed by the exact paper tag (e.g., `(Author, Year)[PAPER:<paperId>]`) using ONLY paperIds
    from the listing. When `abs_ctx` is empty, returns an explicit "do not
    fabricate" instruction so the LLM doesn't hallucinate plausible-looking
    citations with invented paperIds.
    """
    if abs_ctx:
        return (
            "\n\nRelevant Literature — strict citation rules:\n"
            "Cite every paper with its tag, e.g. [PAPER:<paperId>]. The system renders each "
            "tag as a compact numbered citation like [9] automatically — so do NOT type "
            "bracketed numbers yourself, and do NOT append a references/bibliography list.\n"
            "Choose the citation style based on the sentence:\n"
            "A. NARRATIVE — when you name the author(s) as the subject of the sentence, keep "
            "the author name in the prose and put the year + tag right after it, e.g. "
            "'Lee et al. (2021)[PAPER:<paperId>] examine emotional communication…'. "
            "NEVER replace the author name or sentence subject with the citation: the tag "
            "supplements the prose, it must not become the subject (never write "
            "'[9] examines…').\n"
            "B. PARENTHETICAL — for a supporting cite with no named subject, use "
            "(Author, Year)[PAPER:<paperId>], copying the author-year from the 'Cite as' hint.\n"
            "Place [PAPER:<paperId>] IMMEDIATELY after the closing ')' of the author-year, "
            "with no space, semicolon, or other character between them.\n"
            "PLACEMENT — where it reads naturally, attach a citation to the specific claim it "
            "supports rather than piling every source at the end of the sentence. Vary your "
            "sentence structure; do NOT make every sentence end in a citation. It is fine for "
            "some sentences to carry no citation, and fine to group two tags when they truly "
            "support the same point. Just avoid long trailing clusters like 'as shown by X, Y, "
            "and Z' that dump several unrelated sources together.\n"
            "Do NOT use 'e.g.,' or 'i.e.,' prefixes inside citation parentheticals.\n"
            "Do NOT group multiple papers into a single parenthetical like "
            "'(Smith, 2020; Jones, 2021)' — cite each paper separately.\n"
            "Do NOT write a bare paper ID like '(openalex:W123)' — always use the "
            "[PAPER:<paperId>] tag format.\n"
            "The 'Paper N —' label beside each abstract is an internal index for your "
            "reference only — never write that number into your text as a citation.\n"
            "NEVER invent paperIds, author names, or years. "
            "If no listed paper supports a claim, include no citation for it.\n"
            f"{abs_ctx}"
        )
    return (
        "\n\nNo literature was retrieved. Do NOT fabricate any citations, "
        "author names, years, paperIds, or bibliography — write with no "
        "inline citations."
    )


def _build_prior_section(prior_outputs: str) -> str:
    """
    Build the "prior pipeline results" context block.

    The editor pipeline leaves this empty because each step already sees prior
    results via the visible document content it sends as the idea description.
    The autonomous orchestrator (which sends a static idea description) populates
    it so later steps can build on earlier ones.
    """
    prior_outputs = (prior_outputs or "").strip()
    if not prior_outputs:
        return ""
    return f"\n\nPrior Pipeline Results (additional context):\n{prior_outputs}"


def dispatch_operation(graph, operation, cfg, node_content, selected_text, user_input, context, session_id):
    """
    Main core router for IdeaArc operations.
    Refactored to integrate proper Knowledge Graph Service methods to prevent
    duplicates, orphaned nodes, and ensure bidirectionality.
    
    Args:
        graph: UserKnowledgeGraph instance for the current user.
        operation: The operation name string.
        cfg: The operation config dict from OPERATION_CONFIG.
        node_content: Dict with 'title' and 'description' of the target node.
        selected_text: The user's selected text (for text operations).
        user_input: Varies per operation.
        context: Additional context dict.
        session_id: Session/node ID.
    """
    # -----------------------------------------------------------------------
    # AUTO MODE — choices between scaffolds (next move, option, verdict)
    # -----------------------------------------------------------------------
    if operation in AUTO_OPERATIONS:
        return run_auto_operation(operation, cfg, user_input)

    # -----------------------------------------------------------------------
    # WRITE — a plain request from the editor, without a scaffold
    # -----------------------------------------------------------------------
    if operation == "write-request":
        return run_writing_request(
            graph, cfg, user_input, context.get("nodeId", ""),
            _known_refs_section(_known_refs_from(user_input)), TOOL_STATUS_LABELS,
        )

    # -----------------------------------------------------------------------
    # SUGGEST — propose scaffolding annotations across the document
    # -----------------------------------------------------------------------
    if operation == "suggest_scaffolds":
        valid_types = {"frame", "associate", "thinkOutsideBox", "elaborate", "decompose", "synthesize", "critique"}
        document = node_content.get("description", "") or selected_text
        exclude_texts = user_input.get("excludeTexts", []) if isinstance(user_input, dict) else []

        prompt = f"Document:\n{document}\n\n"
        if exclude_texts:
            prompt += (
                "AVOID suggesting these spans (already shown). Find DIFFERENT opportunities:\n"
                f"{json.dumps(exclude_texts)}\n\n"
            )
        prompt += "Return the JSON array of suggestions now."

        result = _run_chain(cfg["persona"], prompt)
        try:
            items = parse_llm_json(result)
            if not isinstance(items, list):
                items = []
        except Exception as e:
            print(f"[suggest_scaffolds] JSON parse failed: {e}")
            items = []

        suggestions = []
        for idx, it in enumerate(items):
            if not isinstance(it, dict):
                continue
            text = (it.get("selectedText") or "").strip()
            ftype = (it.get("functionType") or "").strip().lower()
            rationale = (it.get("rationale") or "").strip()
            expected = (it.get("expectedOutcome") or "").strip()
            config = it.get("config")
            if not isinstance(config, dict):
                config = {}
            try:
                priority = int(it.get("priority"))
            except (TypeError, ValueError):
                priority = idx + 1  # fall back to model's emission order
            if text and ftype in valid_types:
                suggestions.append({
                    "selectedText": text,
                    "functionType": ftype,
                    "rationale": rationale,
                    "expectedOutcome": expected,
                    "priority": priority,
                    "config": config,
                })
        suggestions.sort(key=lambda s: s["priority"])
        return {"output": suggestions, "refs": "", "paperIds": []}

    # -----------------------------------------------------------------------
    # TEXT operations — decompose, elevate, revise
    # -----------------------------------------------------------------------
    if operation == "decompose":
        node_id = user_input.get("nodeId", "")
        sub_op = user_input.get("subOperation", "initial") # initial | more_domains | more_concepts
        user_reflection = user_input.get("userReflections", "")
        
        if sub_op == "initial":
            # Stage 1: extract the concepts stated literally in the text.
            literal_concepts = _extract_literal_concepts(selected_text)

            # Stage 2: organize those extracted concepts into research domains
            # (grouping them + adding a few closely related sub-concepts per domain).
            persona = cfg["persona"]
            human = (
                f"User reflections/primary domain focus: {json.dumps(user_reflection)}\n"
                f"Source text: {selected_text}\n"
                f"Concepts extracted literally from the text (include EVERY one of these, "
                f"unchanged, under the most fitting domain): {json.dumps(literal_concepts)}\n"
                "Task: Organize the extracted concepts into 3-4 research domains. Under each "
                "domain, place the relevant extracted concepts and add 1-2 closely related "
                "sub-concepts to round it out. Prioritize the user's domain focus if given."
            )
            result = _run_chain(persona, human)
            try:
                result_map = parse_llm_json(result)
            except Exception as e:
                print(f"[OperationService] JSON parse failed for decompose: {e}")
                return {"output": {"Error": ["Concept extraction failed. Please try again."]}, "refs": "", "paperIds": []}

            # Lazy Loading: Return domains immediately without fetching literature.
            # `extractedConcepts` lets the client feed the SAME concepts into the
            # theoretical_taxonomy call for consistent per-concept framework lookup.
            return {"output": result_map, "refs": "", "paperIds": [], "extractedConcepts": literal_concepts}

        elif sub_op == "extract":
            # Stage 1 only: return the concepts to pick from (no breakdown yet).
            concepts = _extract_literal_concepts(selected_text)
            return {"output": concepts, "extractedConcepts": concepts, "refs": "", "paperIds": []}

        elif sub_op == "concept_domains":
            # Concept-centric: break ONE concept down across research domains,
            # each domain giving facets of the concept as that field sees it.
            concept = (user_input.get("concept") or selected_text or "").strip()
            human = (
                f"User reflections/primary domain focus: {json.dumps(user_reflection)}\n"
                f"Concept to break down: {json.dumps(concept)}\n"
                f"Context (the passage the concept came from): {selected_text}\n"
                "Task: Break down this ONE concept across 3 DISTINCT research domains — "
                "different academic fields or disciplines that study it (for example HCI, "
                "Sociology, Philosophy). For EACH domain, provide 3 sub-concepts or facets of "
                "the concept AS THAT DOMAIN understands it. Prioritize the user's domain focus "
                "if given. Return ONLY a strict JSON object mapping each domain name to an "
                "array of sub-concept strings. No preamble, no markdown."
            )
            result = _run_chain(cfg["persona"], human)
            try:
                result_map = parse_llm_json(result)
            except Exception as e:
                print(f"[decompose/concept_domains] JSON parse failed: {e}")
                return {"output": {"Error": ["Domain breakdown failed. Please try again."]}, "refs": "", "paperIds": []}
            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "theoretical_taxonomy":
            # Framework breakdown. Prefer a single explicitly chosen concept; else fall
            # back to a client-supplied concept list, else self-extract from the text.
            single = (user_input.get("concept") or "").strip()
            if single:
                concepts = [single]
            else:
                concepts = user_input.get("extractedConcepts") or _extract_literal_concepts(selected_text)
            result_map = _frameworks_for_concepts(concepts)
            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "more_frameworks":
            # Additional framework block(s) for the concept, excluding existing ones.
            concept = (user_input.get("concept") or selected_text or "").strip()
            existing_frameworks = user_input.get("existingFrameworks", [])
            result_map = _more_frameworks_for_concept(concept, existing_frameworks)
            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "more_domains":
            # Add another domain in which to break the concept down.
            concept = (user_input.get("concept") or selected_text or "").strip()
            existing_domains = user_input.get("existingDomains", [])
            new_domains = user_input.get("newDomains", "")

            prompt = (
                f"Concept being broken down: {json.dumps(concept)}\n"
                f"Context: {selected_text}\n"
                f"Existing domains already covered: {json.dumps(existing_domains)}\n"
            )
            if new_domains:
                prompt += f"The user has specifically requested this domain: {new_domains}. You MUST include it as a key in your response.\n"
            else:
                prompt += "Propose 1-2 NEW research domains (academic fields) that study this concept.\n"

            prompt += (
                "For each new domain, give 3 sub-concepts or facets of the concept as that "
                "domain understands it. "
                "CRITICAL: Do NOT reuse any of the existing domains above as keys — only NEW domains. "
                "Output ONLY a strict JSON object mapping domain name to an array of sub-concept strings."
            )
            result = _run_chain(cfg["persona"], prompt)
            try:
                result_map = parse_llm_json(result)
            except (json.JSONDecodeError, ValueError) as e:
                print(f"[decompose/more_domains] JSON parse failed: {e}")
                return {"output": {"Error": ["Failed to extract new domains. Please try again."]}, "refs": "", "paperIds": []}

            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "more_concepts":
            # More sub-concepts of the concept within one existing domain.
            concept = (user_input.get("concept") or selected_text or "").strip()
            target_domain = user_input.get("domain", "")
            existing_concepts = user_input.get("existingConcepts", [])
            prompt = (
                f"Concept being broken down: {json.dumps(concept)}\n"
                f"Within the domain '{target_domain}', these sub-concepts already exist: {json.dumps(existing_concepts)}.\n"
                "Suggest 3 MORE sub-concepts or facets of the concept within this domain, "
                "DIFFERENT from the existing ones. "
                "Output ONLY a flat JSON array of 3 strings."
            )
            result = _run_chain(cfg["persona"], prompt)
            try:
                concepts = parse_llm_json(result)
            except (json.JSONDecodeError, ValueError) as e:
                print(f"[decompose/more_concepts] JSON parse failed: {e}")
                return {"output": {"Error": ["Failed to extract more concepts."]}, "refs": "", "paperIds": []}
            return {"output": {target_domain: concepts}, "refs": "", "paperIds": []}

        elif sub_op == "finalize":
            selected_concepts = user_input.get("selectedConcepts", [])
            append_explanations = user_input.get("appendExplanations", True)
            theoretical_frameworks = user_input.get("theoreticalFrameworks", {})

            # Separate theory-grounded concepts from LLM-suggested ones
            concept_to_framework: dict[str, str] = {}
            for framework_name, subtypes in theoretical_frameworks.items():
                for subtype in subtypes:
                    if subtype in selected_concepts:
                        concept_to_framework[subtype] = framework_name
            theory_concepts = [c for c in selected_concepts if c in concept_to_framework]
            regular_concepts = [c for c in selected_concepts if c not in concept_to_framework]

            # Link all selected concepts to the KG safely
            for concept in selected_concepts[:10]:
                graph.add_idea_node(node_id)
                concept_id = graph.add_concept(concept[:120])
                graph.link(node_id, "has_concept", concept_id)

            from config.operations import OPERATION_CONFIG as _OP_CFG
            explanations = {}
            # Literature refs are produced ONLY by the domain-concept route below;
            # the theory route never touches the graph search.
            refs, p_ids, refs_structured = "", [], []

            grounding_parts = []
            if append_explanations:
                # ROUTE 1 — Theory-grounded concepts: canonical definitions straight
                # from the framework, WITHOUT inline citations. The framework's VERIFIED
                # source (found when the framework was listed) is named once, in a
                # grounding sentence built here — no model call, so it cannot misattribute.
                theory_refs = []
                if theory_concepts:
                    lines = [
                        "For each concept below, provide its canonical one-sentence academic definition "
                        "exactly as established in the referenced theoretical framework. "
                        "Do NOT situate it in any broader context — return only the definition the framework gives it. "
                        "Do NOT include any citation, author name, or year. "
                        "Return ONLY a strict JSON object mapping concept names to definition strings."
                    ]
                    by_framework: dict = {}
                    for concept in theory_concepts:
                        framework = concept_to_framework[concept]
                        by_framework.setdefault(framework, []).append(concept)
                        lines.append(f'- "{concept}" from {framework}')
                    theory_result = _run_chain(_OP_CFG["decompose-explain"]["persona"], "\n".join(lines))
                    try:
                        explanations.update(parse_llm_json(theory_result))
                    except Exception:
                        for c in theory_concepts:
                            explanations[c] = ""
                    clauses = []
                    for framework, concepts in by_framework.items():
                        name = _parse_framework_label(framework)[0] or framework
                        if not name.lower().startswith("the "):
                            name = f"the {name}"
                        listed = concepts[0] if len(concepts) == 1 else f"{', '.join(concepts[:-1])} and {concepts[-1]}"
                        verb = "comes" if len(concepts) == 1 else "come"
                        src = _framework_source(framework)
                        if not src:
                            clauses.append(f"{listed} {verb} from {name} (source not verified)")
                            continue
                        if src.get("venue") == "Wikipedia":
                            cite = f"(Wikipedia, \"{src.get('title', '')}\")[PAPER:{src['id']}]"
                            clauses.append(f"{listed} {verb} from {name}, as described in its Wikipedia article {cite}")
                        else:
                            yr = src.get("year")
                            who = _apa_author_string(src.get("authors") or [])
                            cite = f"({who}, {yr})[PAPER:{src['id']}]" if yr else f"({who})[PAPER:{src['id']}]"
                            clauses.append(f"{listed} {verb} from {name}, introduced in \"{src.get('title', '')}\" {cite}")
                        if all(r["paperId"] != src["id"] for r in theory_refs):
                            theory_refs.append({
                                "paperId": src["id"],
                                "authors": src.get("authors") or [],
                                "year": src.get("year") if isinstance(src.get("year"), int) else None,
                                "title": src.get("title", ""),
                                "venue": src.get("venue", ""),
                                "url": src.get("url", ""),
                            })
                    if clauses:
                        grounding_parts.append("; ".join(clauses) + ".")
                    if theory_refs:
                        ingest_selected_candidates(graph, [r["paperId"] for r in theory_refs], link_to_node=node_id)

                # ROUTE 2 — Domain concepts: context-situated explanations grounded in
                # literature. Gap-aware enrich runs ONLY here, and only when there are
                # such concepts to ground — so a pure-theory selection pays nothing.
                # Explanations stay citation-free; the papers used are named once in a
                # grounding sentence the model writes alongside them.
                if regular_concepts:
                    abs_ctx, refs, p_ids, refs_structured = _gap_aware_enrich(
                        graph,
                        node_id,
                        idea_title=node_content.get('title', ''),
                        idea_description=node_content.get('description', ''),
                        task_context=f"Grounding these specific extracted concepts: {', '.join(regular_concepts)}",
                        focus_text=selected_text,
                        recursion_limit=7,
                    )
                    paper_section = _build_paper_section(abs_ctx)
                    extra_format_rules = (
                        "\n\nADDITIONAL RULES for this task:\n"
                        "  - Each explanation must be ONE sentence with NO citations, author names, or years.\n"
                        "  - Put ALL citations in a single 'grounding' sentence that says which listed paper(s) "
                        "the explanations draw on and for which concepts, citing each paper once in the "
                        "'Cite as' format. If no listed paper was used, set 'grounding' to an empty string.\n"
                        "  - Copy the citation format EXACTLY from the 'Cite as:' hint (1 author: 'Smith'; 2 authors: 'Smith & Jones'; 3+: 'Smith et al.').\n"
                        "  - Do NOT wrap citations in bold/italic/markdown (no `**`, no `_`, no `<b>`)."
                    )
                    prompt = (
                        f"Based on the context of '{node_content.get('title')}', "
                        f"provide a one-sentence academic explanation for each of the following concepts: "
                        f"{', '.join(regular_concepts)}."
                        f"{paper_section}{extra_format_rules}\n\n"
                        "Return ONLY a strict JSON object with two keys: 'explanations' (an object mapping each "
                        "concept to its explanation string) and 'grounding' (the one citation sentence)."
                    )
                    result = _run_chain(_OP_CFG["decompose-explain"]["persona"], prompt)
                    try:
                        parsed = parse_llm_json(result)
                        if isinstance(parsed, dict) and isinstance(parsed.get("explanations"), dict):
                            explanations.update(parsed["explanations"])
                            if str(parsed.get("grounding") or "").strip():
                                grounding_parts.append(str(parsed["grounding"]).strip())
                        elif isinstance(parsed, dict):
                            explanations.update(parsed)
                    except Exception:
                        for c in regular_concepts:
                            explanations[c] = ""
                    # Persist ONLY the papers the grounding sentence actually cites.
                    ingest_selected_candidates(graph, _cited_paper_ids(*grounding_parts), link_to_node=node_id)

                refs_structured = theory_refs + [r for r in refs_structured
                                                 if all(t["paperId"] != r.get("paperId") for t in theory_refs)]
                p_ids = [r["paperId"] for r in theory_refs if r["paperId"] not in p_ids] + p_ids

            # Citations belong in the grounding sentence only; drop any that slipped
            # into a definition, together with their author-year text.
            explanations = {
                c: re.sub(r'\s*(?:\([^()\n]{1,200}?\))?\s*\[PAPER:[^\]]+\]', '', str(e)).strip()
                for c, e in explanations.items()
            }
            output = {"explanations": explanations}
            if grounding_parts:
                output["grounding"] = " ".join(grounding_parts)
            return {"output": output, "refs": refs, "paperIds": p_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # REGISTER CONCEPT — write user-selected concept to graph after confirm
    # -----------------------------------------------------------------------
    elif operation == "register-concept":
        node_id = user_input.get("nodeId", "")
        concept_label = user_input.get("conceptLabel", "")
        concept_labels = user_input.get("conceptLabels", [])
        
        if concept_label:
            concept_labels.append(concept_label)
            
        if node_id and concept_labels:
            graph.add_idea_node(node_id)
            for label in concept_labels:
                if label:
                    concept_id = graph.add_concept(label)
                    graph.link(node_id, "has_concept", concept_id)
        return {"output": "ok"}

    # -----------------------------------------------------------------------
    # FRAME (problem construction) — pre-generate alternative framings
    # -----------------------------------------------------------------------
    elif operation == "frame":
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        sub_op = user_input.get("subOperation", "initial")
        existing = user_input.get("existingFramings", [])

        prompt = (
            f"Rough research idea:\n"
            f"Title: {node_content.get('title')}\n"
            f"Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
        )
        if selected_text:
            prompt += f"Focus on this highlighted portion: {selected_text}\n"
        if sub_op == "more" and existing:
            prompt += f"\nCRITICAL: Provide {count} NEW framings that are DIFFERENT from these: {json.dumps(existing)}."

        result = _run_chain(persona, prompt)
        match = re.search(r'\[.*\]', result, re.DOTALL)
        try:
            framings = parse_llm_json(result)
        except (json.JSONDecodeError, ValueError) as e:
            print(f"[frame] JSON parse failed: {e}")
            return {"output": [], "refs": "", "paperIds": [], "refsStructured": []}
        return {"output": framings, "refs": "", "paperIds": [], "refsStructured": []}

    # -----------------------------------------------------------------------
    # FRAME-FINALIZE — write structured problem statement from selected framing
    # -----------------------------------------------------------------------
    elif operation == "frame-finalize":
        selected_framing = context.get("selectedFraming", "")
        framing_type = context.get("framingType", "")
        refinement = context.get("refinement", "")
        node_id = context.get("nodeId", "")
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""

        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            node_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context=f"Constructing a problem statement using a '{framing_type}' framing: {selected_framing}",
            focus_text=selected_text,
            recursion_limit=7
        )

        paper_section = _build_paper_section(abstracts_ctx) + _known_refs_section(_known_refs_from(user_input))
        prior_section = _build_prior_section(prior_outputs)
        refinement_section = f"\nUser refinement guidance: {refinement}" if refinement else ""

        # The third section is labeled after the selected type; state it exactly so an
        # uncommon type (e.g. "Measurement Problem") is not relabeled as a familiar one.
        type_label = f"The {framing_type.strip()}" if framing_type.strip() else "The Problem Structure"
        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
            f"Selected Problem Framing ({framing_type}): {selected_framing}\n"
            f"Label the third section exactly: **{type_label}**"
            f"{refinement_section}"
            f"{prior_section}"
            f"{paper_section}"
        )
        result = _run_chain(cfg["persona"].format(count=1), prompt)
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = parse_llm_json(result)
        if isinstance(result_json, dict):
            desc = result_json.get("description") or ""
            # Enforce the type label on the third section if the model drifted.
            desc = re.sub(r'(?m)^\*\*The (?!' + re.escape(framing_type.strip() or 'Problem Structure') + r'\*\*)[^*\n]{1,40}\*\*',
                          f"**{type_label}**", desc, count=1)
            # The frontend markdown renderer splits blocks on blank lines, so a section
            # label directly followed by its bullets would render the "- " literally.
            result_json["description"] = re.sub(
                r'(\*\*(?:Problem|What we know|Why it matters|The [^*\n]{1,40})\*\*:?)[ \t]*\n(?!\s*\n)',
                r'\1\n\n', desc)
        # Persist ONLY the papers the problem statement actually cites.
        ingest_selected_candidates(graph, _cited_paper_ids(result), link_to_node=node_id)
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # SYNTHESIZE — combine concepts across annotations into a novel construct
    # -----------------------------------------------------------------------
    elif operation == "synthesize":
        source_annotations = user_input.get("sourceAnnotations", [])
        direction = user_input.get("direction", "")
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""

        # Build a human-readable block per source from its generated output.
        # Sources that have not run yet (no output) are skipped — there is
        # nothing to combine.
        source_blocks = []
        for idx, src in enumerate(source_annotations, start=1):
            ftype = src.get("functionType", "")
            stext = src.get("selectedText", "")
            output = (src.get("output") or "").strip()
            if not output:
                continue
            block = f"Source {idx} [{ftype}] on text: \"{stext}\"\n{output}\n"
            source_blocks.append(block)

        sources_text = "\n".join(source_blocks) if source_blocks else "None provided."
        direction_section = f"\nSynthesis direction: {direction}" if direction else ""
        prior_section = _build_prior_section(prior_outputs)

        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Target concept to synthesize around: {selected_text}\n\n"
            f"Source annotations to combine:\n{sources_text}"
            f"{direction_section}"
            f"{prior_section}"
            f"{_known_refs_section(_known_refs_from(user_input))}"
        )
        persona = OPERATION_CONFIG["auto-synthesize"]["persona"] if user_input.get("fullVersion") \
            else cfg["persona"].format(count=1)
        result = _run_chain(persona, prompt)
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = parse_llm_json(result)
        return {"output": result_json, "refs": "", "paperIds": [], "refsStructured": []}

    # -----------------------------------------------------------------------
    # ASSOCIATE-NODE / THINK-OUTSIDE-THE-BOX-NODE — one-shot editor variants of
    # the dialogue scaffolds: ground a single development on the selected span.
    # -----------------------------------------------------------------------
    elif operation in ("associate-node", "think-outside-the-box-node"):
        seed = user_input.get("seed", "") if isinstance(user_input, dict) else ""
        seed_section = f"\nOptional starting point to steer this: {seed}" if seed else ""
        # Chat sends no selected text unless the user targeted a message; name the
        # subject explicitly instead of leaving a blank "Selected text" line.
        subject = (
            f"Selected text to develop: {selected_text}" if (selected_text or "").strip()
            else "No text is selected. Develop the idea's current direction, focusing on "
                 "the most recent turns of the conversation."
        )
        # Associate only: ground "What we can learn" in real work from the ASSOCIATED
        # field (never the user's own topic, which would pull the connection back home).
        # One concept-only search, no agent loop; skipped when no starting point names
        # the concept, in which case the prompt forbids citations.
        abstracts_ctx, refs_text, paper_ids, refs_structured = "", "", [], []
        node_id = context.get("nodeId", "") if isinstance(context, dict) else ""
        if operation == "associate-node" and seed.strip():
            abstracts_ctx, refs_text, paper_ids, refs_structured = _associated_field_papers(graph, seed)
        paper_section = ""
        if operation == "associate-node":
            paper_section = _build_paper_section(abstracts_ctx) + (
                "\nCitation scope for this task: cite ONLY inside the 'What we can learn' section, and "
                "only where a listed abstract directly supports that insight. Never cite in 'Why it "
                "connects' or 'How to improve the idea'. Keep 'What we can learn' to 2-3 bullets no "
                "matter how many papers are listed: choose the strongest insights, cite at most one "
                "or two papers per bullet, and leave the rest uncited.\n" if abstracts_ctx else ""
            )
        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
            f"{subject}"
            f"{seed_section}"
            f"{paper_section}"
            f"{_known_refs_section(_known_refs_from(user_input))}"
        )
        result = _run_chain(cfg["persona"], prompt)
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = parse_llm_json(result)
        if paper_ids:
            # Persist ONLY the papers the development actually cites.
            ingest_selected_candidates(graph, _cited_paper_ids(result), link_to_node=node_id)
        if isinstance(result_json, dict):
            # The frontend markdown renderer splits blocks on blank lines, so a section
            # label directly followed by its bullets would render the "- " literally.
            result_json["description"] = re.sub(
                r'(\*\*(?:Why it connects|What we can learn|The hidden assumption|What flipping it reveals'
                r'|How to improve the idea)\*\*:?)[ \t]*\n(?!\s*\n)',
                r'\1\n\n', result_json.get("description") or "")
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # ASSOCIATE-SEED / THINK-OUTSIDE-THE-BOX-SEED — 3 conversation starters.
    # -----------------------------------------------------------------------
    elif operation in ("associate-seed", "think-outside-the-box-seed"):
        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
        )
        if selected_text:
            prompt += f"Focus on this highlighted portion: {selected_text}\n"
        existing = user_input.get("existingSeeds") if isinstance(user_input, dict) else None
        if existing:
            existing_list = "\n".join(f"- {s}" for s in existing)
            prompt += (
                "\nThe user has already seen these suggestions — offer 3 NEW ones that do "
                "not repeat or closely paraphrase any of them:\n"
                f"{existing_list}\n"
            )
        result = _run_chain(cfg["persona"], prompt)
        # Strip any <think> reasoning block first — its stray brackets otherwise
        # corrupt the array match below (matches the -node/synthesize branches).
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        raw = []
        # Preferred shape: a single JSON array of {tag, text} objects.
        try:
            parsed = parse_llm_json(result)
            if isinstance(parsed, list):
                raw = parsed
        except (json.JSONDecodeError, ValueError):
            pass
        # Fallback: the model sometimes emits one array per line (e.g.
        # `[{...}]\n[{...}]`), which the greedy match above can't parse. Collect
        # every individual bracketed array and flatten them.
        if not raw:
            for m in re.findall(r'\[[^\[\]]*\]', result, re.DOTALL):
                try:
                    part = json.loads(m)
                    if isinstance(part, list):
                        raw.extend(part)
                except (json.JSONDecodeError, ValueError):
                    continue
        seeds = _normalize_tagged_seeds(raw)
        if not seeds:
            print(f"[{operation}] JSON parse failed; raw: {result[:300]!r}")
        return {"output": seeds, "refs": "", "paperIds": [], "refsStructured": []}

    # -----------------------------------------------------------------------
    # INFER — generate research questions / hypotheses / methodology / contributions
    # -----------------------------------------------------------------------
    elif operation == "infer":
        inference_type = user_input.get("inferenceType", "research_questions")
        direction = user_input.get("direction", "")
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""
        node_id = context.get("nodeId", "")

        inference_labels = {
            "research_questions": (
                "research questions. Each MUST be a single "
                "interrogative sentence ending in '?', empirically answerable, naming the "
                "specific variables or relationship under study. You MAY open with 1-2 "
                "sentences of grounding context (especially if the idea is underspecified), "
                "but the three questions are the required output and must always appear"
            ),
            "hypotheses": (
                "hypotheses. Each MUST be a declarative, falsifiable "
                "prediction stating a directional relationship between an independent and a "
                "dependent variable (e.g., 'X increases/reduces Y'), followed by one sentence "
                "of rationale. You MAY open with 1-2 sentences of grounding context, but the "
                "three hypotheses are the required output and must always appear"
            ),
            "methodology": "a concise research methodology or study design",
            "contributions": "the concise theoretical, empirical, and practical contributions",
            "study_proposal": (
                "a complete study proposal. Produce these five sections, each introduced "
                "by a bold markdown header (e.g. **Problem Statement**), in this exact order, "
                "and all five MUST always appear:\n"
                "1. **Title** — a concise, descriptive working title for the study.\n"
                "2. **Problem Statement** — what the problem is; why it matters to "
                "solve and the potential impact of a solution.\n"
                "3. **Related Work** — the limitations of existing work; the resulting "
                "opportunity this study addresses.\n"
                "4. **Proposed Solution** — the novelty relative to related work (how it "
                "differs) and why it is potentially better than existing solutions.\n"
                "5. **Evaluation Plan** — how the approach will be tested and the metrics "
                "that matter"
            ),
        }
        # Custom (user-defined) components carry their own label/description; ground
        # generation on what the user typed rather than the research-questions fallback.
        custom_label = (user_input.get("customLabel") or "").strip() if isinstance(user_input, dict) else ""
        custom_description = (user_input.get("customDescription") or "").strip() if isinstance(user_input, dict) else ""
        is_custom = inference_type not in inference_labels
        if is_custom:
            label_name = custom_label or "the requested study component"
            inference_label = (
                f"{label_name}: {custom_description}" if custom_description else label_name
            )
        else:
            inference_label = inference_labels[inference_type]

        # Presets ground only research questions / hypotheses; custom components opt in
        # explicitly via the user's per-component "Ground in literature" toggle.
        if is_custom:
            needs_literature = bool(user_input.get("grounded")) if isinstance(user_input, dict) else False
        else:
            needs_literature = inference_type in ("research_questions", "hypotheses", "study_proposal")
        if needs_literature:
            abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
                graph,
                node_id,
                idea_title=node_content.get('title', ''),
                idea_description=node_content.get('description', ''),
                task_context=f"Generating {inference_label} for this idea. {direction}",
                focus_text=selected_text,
                recursion_limit=7
            )
            paper_section = _build_paper_section(abstracts_ctx)
        else:
            refs_text, paper_ids, refs_structured = "", [], []
            paper_section = ""

        inference_short = {
            "research_questions": "research questions",
            "hypotheses": "hypotheses",
            "methodology": "methodology",
            "contributions": "contributions",
            "study_proposal": "study proposal",
        }.get(inference_type, (custom_label.lower() if custom_label else "output"))

        target_section = f"\nFocus specifically on this highlighted portion: {selected_text}\n" if selected_text else ""
        prior_section = _build_prior_section(prior_outputs)
        # The user instruction is the highest-priority steer. Place it LAST and state
        # it emphatically so each component (RQs / hypotheses / methodology /
        # contributions) actually follows it rather than treating it as a side note.
        user_instruction_section = (
            f"\n## User instruction (HIGHEST PRIORITY)\n"
            f"The {inference_short} you produce MUST directly follow this instruction; "
            f"if it conflicts with the background, the instruction wins:\n{direction}\n"
            if direction else ""
        )
        deliverable_note = " Every item must directly serve the user instruction below." if direction else ""

        prompt = (
            f"## Background (the current idea — visible content in the editor)\n"
            f"Title: {node_content.get('title')}\n"
            f"{_strip_cite_tags(node_content.get('description', ''))}\n"
            f"{target_section}"
            f"{prior_section}"
            f"{paper_section}"
            f"\n## Deliverable\nGenerate {inference_label}.{deliverable_note}\n"
            f"{user_instruction_section}"
        )
        result = _run_chain(cfg["persona"].format(inference_label=inference_label), prompt)
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = parse_llm_json(result)
        # Persist ONLY the papers this inference actually cites (no-op when
        # literature grounding was off — nothing was stashed as a candidate).
        if needs_literature:
            ingest_selected_candidates(graph, _cited_paper_ids(result), link_to_node=node_id)
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # ELABORATE
    # -----------------------------------------------------------------------
    elif operation == "elaborate":
        article_ids = user_input.get("articleIds", [])
        motivation = user_input.get("motivation", "")
        # The user's highlighted span (editor) / targeted message (chat) — the
        # subject of both the gap search and the elaboration prompt below.
        selected_text = user_input.get("selectedText", "").strip()
        prev_context = context.get("abstractsContext", {})

        abstracts = []
        reference_list = []
        start_idx = prev_context.get("count", 0)
        if prev_context.get("abstracts"):
            abstracts.append(prev_context["abstracts"])
        if prev_context.get("references"):
            reference_list.append(prev_context["references"])

        node_id = context.get("nodeId", "")

        def fetch_and_parse(index_aid):
            idx, aid = index_aid
            abs_text = fetch_article_abstract(aid, graph=graph)
            # Layer 2: best-effort full-text enrichment. Parse the url/title out
            # of the abstract block so Exa can locate the document; a failure
            # degrades silently to abstract-only.
            extra = ""
            try:
                _url, _title = "", ""
                for _line in abs_text.split("\n"):
                    if _line.startswith("URL: "):
                        _url = _line[5:].strip()
                    elif _line.startswith("Title: "):
                        _title = _line[7:].strip()
                if _url == "N/A":
                    _url = ""
                ft = fetch_article_fulltext(aid, url=_url, title=_title, graph=graph)
                if ft:
                    parts = []
                    if ft.get("highlights"):
                        parts.append("Key passages: " + " […] ".join(ft["highlights"]))
                    if ft.get("text"):
                        parts.append("Full text excerpt: " + ft["text"])
                    extra = "\n".join(parts)
            except Exception as _e:
                print(f"[elaborate] full-text enrichment skipped for {aid}: {_e}")
            return idx, aid, abs_text, extra

        fetched_results = []
        if article_ids:
            emit_status(
                f"Reading {len(article_ids)} selected paper{'s' if len(article_ids) != 1 else ''}…"
            )
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
            fetched_results = list(executor.map(fetch_and_parse, enumerate(article_ids)))

        fetched_results.sort(key=lambda x: x[0])

        manual_refs_structured = []
        for index, aid, abs_text, extra in fetched_results:
            current_idx = start_idx + index + 1
            lines = abs_text.split("\n")
            source = lines[0].replace("Source: ", "") if lines else aid
            title = lines[1].replace("Title: ", "") if len(lines) > 1 else "Unknown Title"
            authors = []
            year = None
            url = ""
            abstract_lines = []
            in_abstract = False
            for line in lines:
                if in_abstract:
                    abstract_lines.append(line)
                elif line.startswith("Authors: "):
                    raw = line[9:].strip()
                    authors = [a.strip() for a in raw.split(",")] if raw else []
                elif line.startswith("Year: "):
                    raw = line[6:].strip()
                    year = int(raw) if raw.isdigit() else None
                elif line.startswith("URL: "):
                    url = line[5:].strip()
                elif line.startswith("Abstract: "):
                    abstract_lines.append(line[10:])
                    in_abstract = True
            abstract_body = "\n".join(abstract_lines)

            author_str = _apa_author_string(authors)
            author_date = f"({author_str}, {year})" if year else f"({author_str})"

            # Append Layer 2 full-text passages to the prompt context only —
            # kept out of abstract_body above so ingestion stores just the abstract.
            block_text = f"{abs_text}\n{extra}" if extra else abs_text
            abstracts.append(
                f"[{current_idx}] PaperId: {aid} | Cite as: {author_date}[PAPER:{aid}]\n{block_text}"
            )
            reference_list.append(f"[{current_idx}] {title}. {source}. {url}" if url else f"[{current_idx}] {title}. {source}.")

            # These are papers the user explicitly selected. When Layer 1
            # (OpenAlex/ArXiv) has no abstract, fall back to the Layer 2 Exa
            # content (highlights + full-text excerpt) so the paper is still
            # grounded and persisted instead of being dropped as abstract-less.
            ingest_abstract = abstract_body
            if not _is_real_abstract(ingest_abstract) and extra:
                ingest_abstract = extra[:4000]

            # Fix: Use unified ingestion and correctly link to node
            ingest_paper_unified(graph, {
                "id": aid,
                "title": title,
                "url": url,
                "abstract": ingest_abstract,
                "authors": authors,
                "year": year,
                "venue": source,
            }, link_to_node=node_id if node_id else None)
            manual_refs_structured.append({
                "paperId": aid,
                "authors": authors,
                "year": year,
                "title": title,
                "venue": source or "",
                "url": url or "",
            })

        abstracts_context = "\n\n".join(abstracts)
        references_text = "\n".join(reference_list)
        references_final = "\n\n**References:**\n" + references_text

        # Supplementary literature context. When the user explicitly selected
        # papers (the common case), skip the gap-aware ReAct agent — up to 10
        # sequential LLM round-trips that dominated elaborate's latency — and
        # instead surface the node's already-linked papers as citable context at
        # zero LLM cost. The agent only runs on a cold start (no selections),
        # where it is the sole source of grounding, with a tighter step budget.
        if article_ids:
            selected_set = set(article_ids)
            existing_ids = [
                p.get("id") for p in (graph.get_papers_for_node(node_id) if node_id else [])
                if p.get("id") and p.get("id") not in selected_set
                # Skip title-only papers: nothing citable for the LLM.
                and len((p.get("abstract") or "").strip()) >= 30
            ]
            gap_abstracts, gap_refs, gap_paper_ids, gap_refs_structured = _format_citable_context(
                graph, existing_ids, start_index=start_idx + len(article_ids) + 1
            )
        else:
            gap_abstracts, gap_refs, gap_paper_ids, gap_refs_structured = _gap_aware_enrich(
                graph,
                node_id,
                idea_title=node_content.get('title', ''),
                idea_description=node_content.get('description', ''),
                task_context=f"Elaborate based on user motivation: {motivation}.",
                focus_text=selected_text,
                start_index=start_idx + len(article_ids) + 1,
                # 6 = two full search cycles (agent→tools→agent→tools→agent).
                # 4 was too tight: LangGraph counts every node traversal, so the
                # agent's second query triggered the "Sorry, need more steps"
                # graceful abort, discarding the first search's results too.
                recursion_limit=6
            )

        extra_ctx = f"\n\nPreviously cited relevant papers:\n{gap_abstracts}" if gap_abstracts else ""
        combined_refs = references_text
        if gap_refs:
            combined_refs += "\n" + gap_refs

        # Elaborate always has user-selected abstracts; combined with any gap
        # findings, this is the full citable literature. We still emit the
        # helper's instructions so the LLM knows to cite with paperIds from the
        # Cite as hints and not to invent IDs.
        full_literature_ctx = (abstracts_context + extra_ctx).strip()
        paper_section = _build_paper_section(full_literature_ctx) + _known_refs_section(_known_refs_from(user_input))

        # Build the human prompt, optionally anchoring on the highlighted excerpt
        clean_desc = _strip_cite_tags(node_content.get('description', ''))
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""
        prior_section = _build_prior_section(prior_outputs)
        if selected_text:
            human_prompt = (
                f"Idea Title: {node_content.get('title')}\n"
                f"Full Idea Description (for context): {clean_desc}\n"
                f"Highlighted Text to Elaborate (mirror its structure): {selected_text}\n"
                f"User Motivation: {motivation}"
                f"{prior_section}"
                f"{paper_section}"
            )
        else:
            human_prompt = (
                f"Idea Title: {node_content.get('title')}\n"
                f"Idea Description: {clean_desc}\n"
                f"User Motivation: {motivation}"
                f"{prior_section}"
                f"{paper_section}"
            )
        result = _run_chain(cfg["persona"].format(count=1), human_prompt)
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = parse_llm_json(result)

        # User-selected article_ids were already ingested + linked above. The
        # gap-aware candidates were NOT linked; persist only the ones the
        # elaboration actually cites (relinking article_ids here is idempotent).
        ingest_selected_candidates(graph, _cited_paper_ids(result), link_to_node=node_id)

        if isinstance(result_json, dict) and "description" in result_json:
            result_json["abstractsContext"] = {
                "abstracts": abstracts_context,
                "references": combined_refs,
                "count": start_idx + len(article_ids),
            }

        all_paper_ids = article_ids + gap_paper_ids
        combined_refs_structured = manual_refs_structured + gap_refs_structured
        return {"output": result_json, "refs": combined_refs, "paperIds": all_paper_ids, "refsStructured": combined_refs_structured}

    # -----------------------------------------------------------------------
    # CRITIQUE
    # -----------------------------------------------------------------------
    elif operation == "critique":
        # Two modes: 'direct' (per-metric critique of the whole idea against
        # standard framework criteria) and 'freeform' (critique only the selected
        # text/argument against the user's free instruction). Both stay gap-aware.
        if isinstance(user_input, dict):
            mode = user_input.get("mode", "direct")
            criteria = user_input.get("criteria", [])
            freeform_prompt = user_input.get("freeformPrompt", "").strip()
            freeform_target = user_input.get("selectedText", "").strip()
            prior_outputs = user_input.get("priorStepOutputs", "").strip()
        else:
            mode = "direct"
            criteria = user_input  # backward-compat: bare list
            freeform_prompt = ""
            freeform_target = ""
            prior_outputs = ""
        node_id = context.get("nodeId", "")

        if mode == "freeform":
            # Scope the literature search and critique to the selected span + the
            # user's instruction, using the full idea only as background context.
            abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
                graph,
                node_id,
                idea_title=node_content.get("title", ""),
                idea_description=node_content.get("description", ""),
                task_context=(
                    "Find literature relevant to critically assessing the user's focus excerpt against "
                    f"this request: {json.dumps(freeform_prompt)}"
                ),
                focus_text=freeform_target,
                recursion_limit=10
            )

            paper_section = _build_paper_section(abstracts_ctx) + _known_refs_section(_known_refs_from(user_input))
            prior_section = _build_prior_section(prior_outputs)
            persona = (
                "You are an expert academic reviewer. The user has selected a specific excerpt from "
                "their idea and asked for a focused critique of THAT excerpt only — not the whole idea. "
                "Address the user's request directly, grounding your assessment in the provided literature "
                "where relevant and citing the specific papers that support your points. Be specific and "
                "concise. Return your critique as a strict JSON object with a single 'description' key "
                "(a string, may use markdown). Do NOT include markdown fences around the JSON. "
                "IMPORTANT: Provide only the final JSON object."
            )
            result = _run_chain(
                persona,
                f"Idea Title (background only): {node_content.get('title')}\n"
                f"Idea Description (background only): {_strip_cite_tags(node_content.get('description', ''))}\n"
                f"Excerpt to critique:\n{freeform_target}\n\n"
                f"User's request:\n{freeform_prompt}{prior_section}{paper_section}\n\n"
                "Critique only the excerpt above, in light of the user's request."
            )
            result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
            match = re.search(r'\{.*\}', result, re.DOTALL)
            result_json = parse_llm_json(result)
            # Persist ONLY the papers this critique actually cites.
            ingest_selected_candidates(graph, _cited_paper_ids(result), link_to_node=node_id)
            return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            node_id,
            idea_title=node_content.get("title", ""),
            idea_description=node_content.get("description", ""),
            task_context=(
                "Find literature that reveals the current state of the art and any open gaps "
                "relevant to evaluating this idea against the following criteria, so we can judge "
                f"whether the idea closes those gaps. Criteria: {json.dumps(criteria)}"
            ),
            focus_text=selected_text,
            recursion_limit=10
        )

        paper_section = _build_paper_section(abstracts_ctx) + _known_refs_section(_known_refs_from(user_input))
        prior_section = _build_prior_section(prior_outputs)
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
            f"User's Criteria:\n{json.dumps(criteria)}{prior_section}{paper_section}\n\n"
            "For each criterion: first use the retrieved literature to pinpoint the relevant gap in "
            "existing work, then assess whether this idea addresses that gap and what remains missing."
        )
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\[.*\]', result, re.DOTALL)
        result_json = parse_llm_json(result)
        # Persist ONLY the papers this critique actually cites.
        ingest_selected_candidates(graph, _cited_paper_ids(result), link_to_node=node_id)
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # DECOMPOSE-EXPLAIN — generate concise definitions for selected concepts
    # -----------------------------------------------------------------------
    elif operation == "decompose-explain":
        concept_terms = user_input.get("concept_terms", [])
        if not concept_terms:
            return {"output": {}}
        
        prompt = (
            f"Based on the context of the idea '{node_content.get('title')}', "
            f"provide a one-sentence academic explanation for each of the following concepts: "
            f"{', '.join(concept_terms)}. "
            "Return ONLY a strict JSON object where keys are the concepts and values are the explanations."
        )
        result = _run_chain(cfg["persona"], prompt)
        try:
            explanations = parse_llm_json(result)
        except:
            explanations = {term: "" for term in concept_terms}
        
        return {"output": explanations}
    else:
        raise ValueError(f"No dispatch handler for operation: {operation}")