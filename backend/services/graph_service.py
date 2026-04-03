import threading
import concurrent.futures
import uuid
import json
import hashlib
from typing import Optional, Dict
from functools import wraps
import time
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.output_parsers import StrOutputParser

from knowledge_graph import canvas_graph

# We need the LLM and json parser for concept extraction.
# We will import them lazily or pass them to avoid circular deps if needed,
# but for now we'll import what we need from the exact same source app.py used.
from langchain_openai import ChatOpenAI
import os

# Base LLM for background extraction
llm = ChatOpenAI(
    model="Qwen3-32B-SC",
    api_key=os.environ.get("LITELLM_API_KEY"),
    base_url="https://ai.tejas.tacc.utexas.edu/v1",
    temperature=0.7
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
def _background_extract_concepts(paper_id: str, abstract: str):
    """Fire-and-forget: ask LLM to extract concepts then write to graph."""
    try:
        prompt = ChatPromptTemplate.from_messages([
            ("system",
             "You are a scientific concept extractor. Given an abstract, return a JSON "
             "array of 3-7 short key concept labels (2-4 words each). "
             "Return ONLY the JSON array, no markdown."),
            ("human", abstract[:2000])  # cap to avoid token blow-up
        ])
        chain = prompt | llm | StrOutputParser()
        result = chain.invoke({})
        result_str = str(result.content) if hasattr(result, "content") else str(result)
        concepts = json.loads(clean_json_string(result_str))
        
        # In lockstep, add concepts and link.
        with canvas_graph._lock:
            for label in concepts:
                concept_id = canvas_graph.add_concept(label)
                # Link both ways for completeness although UI mainly uses contains_concept
                canvas_graph.link(paper_id, "contains_concept", concept_id)
                canvas_graph.link(concept_id, "concept_in", paper_id)
                
    except Exception as e:
        print(f"Background concept extraction failed for {paper_id}: {e}")
        
    finally:
        # Signal that this specific paper's concepts are done extracting
        event = canvas_graph._concept_events.get(paper_id)
        if event:
            event.set()
            
        # Clean up memory map to prevent leak
        with canvas_graph._lock:
            if paper_id in canvas_graph._concept_events:
                del canvas_graph._concept_events[paper_id]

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

def ingest_paper_unified(paper_dict: dict, link_to_node: Optional[str] = None, wait_for_concepts: bool = False) -> str:
    """
    Single entry point for all paper ingestion.
    - Prevents duplicates via normalize_paper_id.
    - Creates bidirectional edges.
    - Triggers internal threaded concept extraction (and optionally blocks).
    """
    normalized_id = normalize_paper_id(paper_dict)
    
    # Pre-emptively fix the ID in the dict
    paper_dict["id"] = normalized_id
    
    # Check if paper already exists
    with canvas_graph._lock:
        if normalized_id not in canvas_graph._nodes:
            # Concept event handled inside add_paper now, just need to clear it if it existed
            if normalized_id in canvas_graph._concept_events:
                canvas_graph._concept_events[normalized_id].clear()
            paper_id = canvas_graph.add_paper(paper_dict)
            
            # Start background extraction ONLY if it's new
            abstract = paper_dict.get("abstract", "")
            if abstract:
                CONCEPT_EXTRACTION_POOL.submit(_background_extract_concepts, paper_id, abstract)
            else:
                # No abstract, set immediately
                canvas_graph._concept_events[normalized_id].set()
        else:
            paper_id = normalized_id
            
    # Always establish the links if a target node is provided
    if link_to_node:
        with canvas_graph._lock:
            canvas_graph.add_idea_node(link_to_node) # ensure node exists
            canvas_graph.link(link_to_node, "cites", paper_id)
            canvas_graph.link(paper_id, "cited_by", link_to_node)
            
    if wait_for_concepts:
        ensure_concepts_ready(paper_id)
            
    return paper_id

def ensure_concepts_ready(paper_id: str, timeout: float = 2.0) -> bool:
    """Wait up to `timeout` seconds for background concept extraction to complete."""
    event = canvas_graph._concept_events.get(paper_id)
    if event:
        return event.wait(timeout=timeout)
    return True # If no event exists, it's either done or failed, so proceed.

# ---------------------------------------------------------------------------
# Idea Node Lineage
# ---------------------------------------------------------------------------
def create_spawned_node(parent_id: str, new_node_id: str, new_content: dict) -> str:
    """
    Creates a new idea node using session_id or a new UUID.
    - Links new node back to parent via 'spawned_from' edge.
    - Carries over citations from parent.
    """
    with canvas_graph._lock:
        # 1. Create the new node fully
        title = new_content.get("title", "Untitled Idea")
        description = new_content.get("description", "")
        canvas_graph.add_idea_node(new_node_id, title=title, description=description)
        
        # 2. Create lineage edge backward
        canvas_graph.link(new_node_id, "spawned_from", parent_id)
        
        # 3. Carry over all 'cites' edges from the parent
        parent_cites = [tgt for (src, etype, tgt) in canvas_graph._edges.keys() if src == parent_id and etype == "cites"]
        for paper_target_id in parent_cites:
            canvas_graph.link(new_node_id, "cites", paper_target_id)
            canvas_graph.link(paper_target_id, "cited_by", new_node_id)
            
    return new_node_id
