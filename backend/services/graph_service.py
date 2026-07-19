import threading
import concurrent.futures
import uuid
import json
import hashlib
from typing import Optional, Dict
from functools import wraps
import time
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_core.output_parsers import StrOutputParser

from knowledge_graph import get_user_graph, DEFAULT_UID

# We need the LLM and json parser for concept extraction.
# We will import them lazily or pass them to avoid circular deps if needed,
# but for now we'll import what we need from the exact same source app.py used.
# from langchain_openai import ChatOpenAI
from langchain_aws import ChatBedrock
import os

# Base LLM for background extraction
# OpenAI configuration (commented out)
# llm = ChatOpenAI(
#     model="Qwen3-32B",
#     api_key=os.environ.get("LITELLM_API_KEY"),
#     base_url="https://ai.tejas.tacc.utexas.edu/v1",
#     temperature=0.7
# )

# Testing models from Bedrock (us-east-2):
# 1. deepseek.v3.2 (DeepSeek)
# 2. openai.gpt-oss-120b-1:0 (OpenAI)
# 3. qwen.qwen3-next-80b-a3b (Qwen)
# 4. minimax.minimax-m2 (MiniMax)
# 5. anthropic.claude-haiku-4-5-20251001-v1:0
llm = ChatBedrock(
    # model_id="deepseek.v3.2",
    # model_id="openai.gpt-oss-120b-1:0",
    # model_id="qwen.qwen3-next-80b-a3b",
    # model_id="minimax.minimax-m2",
    # model_id="us.anthropic.claude-haiku-4-5-20251001-v1:0",
    model_id="us.anthropic.claude-sonnet-4-6",
    region_name=os.environ.get("AWS_DEFAULT_REGION", "us-east-2"),
    beta_use_converse_api=True,
    max_tokens=8192,
    model_kwargs={"temperature": 0.7}
)

CONCEPT_EXTRACTION_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=5)

# ---------------------------------------------------------------------------
# Deferred-ingestion candidate cache
# ---------------------------------------------------------------------------
# Search surfaces many papers; only a relevance-selected (or cited) subset
# should enter the graph. The search tool stashes each result's paper dict here
# keyed by paper id, and callers ingest only the ids they actually chose via
# ingest_selected_candidates(). This keeps unrelated search hits out of the KG.
_SEARCH_CANDIDATES: Dict[str, dict] = {}
_SEARCH_CANDIDATES_LOCK = threading.Lock()
_SEARCH_CANDIDATES_MAX = 5000  # crude bound so the cache can't grow unbounded


def record_search_candidates(papers) -> None:
    """Remember search results for possible later ingestion, keyed by paper id."""
    with _SEARCH_CANDIDATES_LOCK:
        if len(_SEARCH_CANDIDATES) > _SEARCH_CANDIDATES_MAX:
            _SEARCH_CANDIDATES.clear()
        for p in papers or []:
            pid = p.get("id")
            if pid:
                _SEARCH_CANDIDATES[pid] = p


def peek_search_candidates(ids) -> Dict[str, dict]:
    """Return cached candidate paper dicts for the given ids WITHOUT consuming them.

    Used to build citation context from papers a search surfaced but that have
    NOT been written to the graph yet — the caller ingests only the subset it
    actually cites (see ingest_selected_candidates)."""
    with _SEARCH_CANDIDATES_LOCK:
        return {pid: _SEARCH_CANDIDATES[pid] for pid in (ids or []) if pid in _SEARCH_CANDIDATES}


def ingest_selected_candidates(graph, ids, link_to_node=None, extract_concepts=False) -> list:
    """Ingest ONLY the chosen papers (selected by the agent / cited in output).

    Pulls each id from the search candidate cache and ingests it; ids already in
    the graph (e.g. reused existing papers) are just (re)linked to the target
    node. Ids that are neither cached nor present are skipped (hallucinated /
    stale). Returns the list of ids that ended up in the graph.
    """
    with _SEARCH_CANDIDATES_LOCK:
        cached = {pid: _SEARCH_CANDIDATES.get(pid) for pid in (ids or [])}
    out = []
    for pid in ids or []:
        if not pid:
            continue
        paper = cached.get(pid)
        if paper is not None:
            norm = ingest_paper_unified(
                graph, paper, link_to_node=link_to_node, extract_concepts=extract_concepts
            )
            if norm:
                out.append(norm)
        elif graph.has_node(pid):
            # Already ingested previously (reused paper) — ensure it's linked.
            if link_to_node:
                graph.add_idea_node(link_to_node)
                graph.link(link_to_node, "cites", pid)
                graph.link(pid, "cited_by", link_to_node)
            out.append(pid)
    # Drop consumed entries so the cache stays small.
    with _SEARCH_CANDIDATES_LOCK:
        for pid in ids or []:
            _SEARCH_CANDIDATES.pop(pid, None)
    return out

def clean_json_string(s: any) -> str:
    if not isinstance(s, str):
        try:
            return json.dumps(s)
        except:
            return str(s)
    s = s.strip()
    if s.startswith("```json"):
        s = s[7:]
    elif s.startswith("```"):
        s = s[3:]
    if s.endswith("```"):
        s = s[:-3]
    return s.strip()

# ---------------------------------------------------------------------------
# Background: concept extraction from a paper abstract
# ---------------------------------------------------------------------------
# Placeholder strings that fetch_article_abstract / search fallbacks emit when a
# source has no real abstract text. They're non-empty (so a bare `if abstract:`
# guard passes) but contain no concepts, so the extractor LLM just refuses with
# "I need the abstract...". Skip extraction for these instead of burning a call.
_ABSTRACT_PLACEHOLDERS = (
    "no abstract available",
    "content unavailable",
    "error fetching",
    "n/a",
)


def _is_real_abstract(abstract: str) -> bool:
    """True only when `abstract` looks like genuine abstract prose worth
    extracting concepts from — long enough and not a known placeholder."""
    text = (abstract or "").strip()
    if len(text) < 30:
        return False
    low = text.lower()
    return not any(p in low for p in _ABSTRACT_PLACEHOLDERS)


def _background_extract_concepts(uid: str, paper_id: str, abstract: str):
    """Fire-and-forget: ask LLM to extract concepts then write to graph.
    
    This runs in a background thread outside Flask's request scope, so it
    receives `uid` explicitly and creates its own graph instance.
    """
    # Defined up front so the diagnostic in `except` can inspect what came back
    # even if llm.invoke itself raised before assigning them.
    raw_content = None
    result_str = ""
    try:
        # Build messages directly instead of going through ChatPromptTemplate,
        # which would treat literal `{...}` in the abstract (e.g. physics
        # notation like `{B-L}` or counts like `{52}`) as variable placeholders
        # and raise "Invalid variable name" / "Input is missing variables".
        messages = [
            SystemMessage(content=(
                "You are a scientific concept extractor. Given an abstract, return a JSON "
                "array of 3-7 short key concept labels (2-4 words each). "
                "Return ONLY the JSON array, no markdown."
            )),
            HumanMessage(content=abstract[:2000]),  # cap to avoid token blow-up
        ]
        raw = llm.invoke(messages)
        raw_content = getattr(raw, "content", raw)
        result_str = str(raw_content)
        concepts = json.loads(clean_json_string(result_str))
        
        # Create a fresh graph instance for this background thread
        graph = get_user_graph(uid)
        for label in concepts:
            concept_id = graph.add_concept(label)
            # Link both ways for completeness although UI mainly uses contains_concept
            graph.link(paper_id, "contains_concept", concept_id)
            graph.link(concept_id, "concept_in", paper_id)
        graph.flush()
                
    except Exception as e:
        # Log the raw response so we can tell an empty/throttled completion apart
        # from converse-API list content apart from a prose refusal.
        print(
            f"Background concept extraction failed for {paper_id}: {e} "
            f"| content_type={type(raw_content).__name__} "
            f"| len={len(result_str)} "
            f"| abstract_in[:120]={(abstract or '')[:120]!r} "
            f"| raw[:200]={result_str[:200]!r}"
        )
        
    finally:
        # Signal that this specific paper's concepts are done extracting.
        # We use a shared event registry keyed by paper_id. 
        # Since events are ephemeral (per-request), we use a module-level dict.
        event = _concept_events.get(paper_id)
        if event:
            event.set()
        _concept_events.pop(paper_id, None)


# Module-level concept event registry (ephemeral, not persisted).
# This is separate from the graph because events are threading primitives
# that don't serialize to JSON/Firestore.
_concept_events: Dict[str, threading.Event] = {}
_concept_events_lock = threading.Lock()


def register_concept_event(paper_id: str) -> threading.Event:
    """Register a threading.Event for a paper's concept extraction."""
    with _concept_events_lock:
        event = threading.Event()
        _concept_events[paper_id] = event
        return event


def get_concept_event(paper_id: str) -> Optional[threading.Event]:
    """Get the threading.Event for a paper's concept extraction."""
    with _concept_events_lock:
        return _concept_events.get(paper_id)


# ---------------------------------------------------------------------------
# Unified Paper Ingestion & Normalization
# ---------------------------------------------------------------------------
def normalize_paper_id(paper: dict) -> str:
    """Ensure a canonical ID to prevent duplicates (ArXiv > DOI > S2 > Title Hash > Fallback)."""
    if not paper: return "unknown"
    
    # 1. ArXiv ID is golden
    if "arxiv" in str(paper.get("id", "")).lower() or paper.get("venue", "") == "ArXiv":
        raw_id = paper.get("id", "")
        # extract just the numerical part if it has arxiv: prefix
        clean_id = raw_id.replace("arxiv:", "").replace("ArXiv:", "").strip()
        return f"arxiv:{clean_id}"
        
    # 2. Try to find a DOI if S2 ID
    if "s2:" in str(paper.get("id", "")).lower() and paper.get("url", ""):
        if "doi.org" in paper.get("url", ""):
            doi = paper.get("url").split("doi.org/")[-1]
            return f"doi:{doi}"
            
    # 3. Fallback to the S2 ID format if it exists
    if paper.get("id"):
        return str(paper["id"])
        
    # 4. Hash the title
    title = paper.get("title", "")
    if title:
        hash_id = hashlib.md5(title.lower().encode()).hexdigest()[:12]
        return f"title_hash:{hash_id}"
        
    return f"unknown_{uuid.uuid4().hex[:8]}"

def ingest_paper_unified(graph, paper_dict: dict, link_to_node: Optional[str] = None, wait_for_concepts: bool = False, extract_concepts: bool = False) -> Optional[str]:
    """
    Single entry point for all paper ingestion.
    - Prevents duplicates via normalize_paper_id.
    - Creates bidirectional edges.
    - Optionally triggers internal threaded concept extraction.

    A genuinely-new paper is NOT written to the graph when either (a) it has no
    link_to_node — an unlinked paper is a permanent orphan, since `cites` is the
    only edge that ties a paper to the graph — or (b) it has no usable abstract,
    so it can't be grounded, cited, or mined for concepts. In those cases this
    returns None and creates no node or link. This keeps two invariants: every
    Paper node is attached to an idea node AND has a usable abstract. (Existing
    nodes are always kept and merge-enriched.)

    Concept extraction is DEFERRED by default (extract_concepts=False): search
    ingests many papers that never get cited, and running the per-paper
    extraction LLM call on all of them is wasteful. Callers that know a paper was
    actually used (cited in generation) call extract_concepts_for() afterwards;
    or pass extract_concepts=True to force it inline.

    Args:
        graph: UserKnowledgeGraph instance for the current user.
        paper_dict: Paper data dict.
        link_to_node: Optional node ID to link the paper to.
        wait_for_concepts: Whether to block until concept extraction finishes.
        extract_concepts: Whether to kick off concept extraction now. Default
            False — defer until the paper is known to be cited.

    Returns:
        The normalized paper id, or None if the paper was skipped.
    """
    normalized_id = normalize_paper_id(paper_dict)

    # Pre-emptively fix the ID in the dict
    paper_dict["id"] = normalized_id

    is_new = not graph.has_node(normalized_id)

    # A paper only belongs in the graph if it's attached to an idea node. The
    # sole edge that connects a paper to the graph is `cites` (idea -> paper);
    # without a link_to_node a brand-new paper would be a permanent orphan, so
    # don't write it at all. (Existing nodes are left alone — they may already
    # be linked from a prior ingestion.)
    if is_new and not link_to_node:
        print(f"[ingest] Skipping unlinked paper {normalized_id} (no link_to_node; not written to graph)")
        return None

    # Drop brand-new papers that carry no usable abstract before writing anything.
    # Placeholder strings like "(No abstract available)" are non-empty but hold no
    # citable content, so they'd just be stubs (and previously triggered the noisy
    # "Expecting value" concept-extraction failures).
    abstract = paper_dict.get("abstract", "")
    if is_new and not _is_real_abstract(abstract):
        print(f"[ingest] Skipping abstract-less paper {normalized_id} (not written to graph)")
        return None

    # Always call add_paper — it now uses merge semantics so re-ingesting a
    # paper that previously had empty authors/year/venue will enrich the node.
    paper_id = graph.add_paper(paper_dict)

    if is_new and extract_concepts:
        # Genuinely-new paper with a real abstract (guaranteed by the guard above):
        # kick off background concept extraction.
        event = register_concept_event(paper_id)
        CONCEPT_EXTRACTION_POOL.submit(_background_extract_concepts, graph.uid, paper_id, abstract)

    # Always establish the links if a target node is provided
    if link_to_node:
        graph.add_idea_node(link_to_node) # ensure node exists
        graph.link(link_to_node, "cites", paper_id)
        graph.link(paper_id, "cited_by", link_to_node)

    if wait_for_concepts:
        if extract_concepts:
            ensure_concepts_ready(paper_id)
        else:
            # Caller wants to block but extraction was deferred — run it now.
            extract_concepts_for(graph, [paper_id])
            ensure_concepts_ready(paper_id)

    return paper_id


def extract_concepts_for(graph, paper_ids) -> int:
    """Run concept extraction for papers that are actually being used (cited).

    Idempotent and cheap to over-call: skips ids that aren't Paper nodes, lack a
    usable abstract, already have concept links, or already have an in-flight
    extraction event. Returns the number of extractions kicked off.

    This is the deferred counterpart to ingest_paper_unified(extract_concepts=
    False): ingestion writes the node cheaply at search time; this fires the
    (expensive) LLM extraction only once a paper survives into the generation.
    """
    started = 0
    for pid in paper_ids or []:
        if not pid:
            continue
        node = graph.get_node(pid)
        if not node or node.get("type") != "Paper":
            continue
        if not _is_real_abstract(node.get("abstract", "")):
            continue
        # Already extracted? (has concept links) — skip.
        if graph.get_edges_from(pid, "contains_concept"):
            continue
        # Extraction already in flight for this paper? — skip.
        if get_concept_event(pid) is not None:
            continue
        register_concept_event(pid)
        CONCEPT_EXTRACTION_POOL.submit(
            _background_extract_concepts, graph.uid, pid, node.get("abstract", "")
        )
        started += 1
    return started

def ensure_concepts_ready(paper_id: str, timeout: float = 2.0) -> bool:
    """Wait up to `timeout` seconds for background concept extraction to complete."""
    event = get_concept_event(paper_id)
    if event:
        return event.wait(timeout=timeout)
    return True # If no event exists, it's either done or failed, so proceed.

# ---------------------------------------------------------------------------
# Idea Node Lineage
# ---------------------------------------------------------------------------
def create_spawned_node(graph, parent_id: str, new_node_id: str, new_content: dict) -> str:
    """
    Creates a new idea node using session_id or a new UUID.
    - Links new node back to parent via 'spawned_from' edge.
    - Carries over citations from parent.
    
    Args:
        graph: UserKnowledgeGraph instance for the current user.
        parent_id: The parent node ID.
        new_node_id: The new node ID.
        new_content: Dict with 'title' and 'description' keys.
    """
    # 1. Create the new node fully
    title = new_content.get("title", "Untitled Idea")
    description = new_content.get("description", "")
    graph.add_idea_node(new_node_id, title=title, description=description)
    
    # 2. Create lineage edge backward
    graph.link(new_node_id, "spawned_from", parent_id)
    
    # 3. Carry over all 'cites' edges from the parent
    parent_cites = graph.get_edges_from(parent_id, edge_type="cites")
    for paper_target_id in parent_cites:
        graph.link(new_node_id, "cites", paper_target_id)
        graph.link(paper_target_id, "cited_by", new_node_id)
            
    return new_node_id
