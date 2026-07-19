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
def _background_extract_concepts(uid: str, paper_id: str, abstract: str):
    """Fire-and-forget: ask LLM to extract concepts then write to graph.
    
    This runs in a background thread outside Flask's request scope, so it
    receives `uid` explicitly and creates its own graph instance.
    """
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
        result_str = str(raw.content) if hasattr(raw, "content") else str(raw)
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
        print(f"Background concept extraction failed for {paper_id}: {e}")
        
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

def ingest_paper_unified(graph, paper_dict: dict, link_to_node: Optional[str] = None, wait_for_concepts: bool = False) -> str:
    """
    Single entry point for all paper ingestion.
    - Prevents duplicates via normalize_paper_id.
    - Creates bidirectional edges.
    - Triggers internal threaded concept extraction (and optionally blocks).
    
    Args:
        graph: UserKnowledgeGraph instance for the current user.
        paper_dict: Paper data dict.
        link_to_node: Optional node ID to link the paper to.
        wait_for_concepts: Whether to block until concept extraction finishes.
    """
    normalized_id = normalize_paper_id(paper_dict)
    
    # Pre-emptively fix the ID in the dict
    paper_dict["id"] = normalized_id
    
    is_new = not graph.has_node(normalized_id)
    # Always call add_paper — it now uses merge semantics so re-ingesting a
    # paper that previously had empty authors/year/venue will enrich the node.
    paper_id = graph.add_paper(paper_dict)

    if is_new:
        # Start background extraction ONLY for genuinely new papers
        abstract = paper_dict.get("abstract", "")
        if abstract:
            event = register_concept_event(paper_id)
            CONCEPT_EXTRACTION_POOL.submit(_background_extract_concepts, graph.uid, paper_id, abstract)
        else:
            event = register_concept_event(paper_id)
            event.set()
            
    # Always establish the links if a target node is provided
    if link_to_node:
        graph.add_idea_node(link_to_node) # ensure node exists
        graph.link(link_to_node, "cites", paper_id)
        graph.link(paper_id, "cited_by", link_to_node)
            
    if wait_for_concepts:
        ensure_concepts_ready(paper_id)
            
    return paper_id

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
