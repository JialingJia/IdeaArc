import os
import json
import re
import threading
from typing import Optional
import arxiv
import requests
from flask import Flask, request, jsonify, Response, stream_with_context
from flask_cors import CORS
from langchain_community.chat_message_histories import ChatMessageHistory
from langchain_openai import ChatOpenAI
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.output_parsers import StrOutputParser
from langchain_core.messages import AIMessageChunk
from langchain_core.tools import tool
from langgraph.prebuilt import create_react_agent
from dotenv import load_dotenv

from knowledge_graph import canvas_graph

load_dotenv()

app = Flask(__name__)
CORS(app, resources={r"/api/*": {"origins": "*"}})

# ---------------------------------------------------------------------------
# LLM
# ---------------------------------------------------------------------------
llm = ChatOpenAI(
    model="Qwen3-32B",
    api_key=os.environ.get("LITELLM_API_KEY"),
    base_url="https://ai.tejas.tacc.utexas.edu/v1",
    temperature=0.7
)

# ---------------------------------------------------------------------------
# Session store (dialogue operations)
# ---------------------------------------------------------------------------
session_store: dict[str, ChatMessageHistory] = {}

def get_session_history(session_id: str) -> ChatMessageHistory:
    if session_id not in session_store:
        session_store[session_id] = ChatMessageHistory()
    return session_store[session_id]

# ---------------------------------------------------------------------------
# Operation Configuration Registry
# ---------------------------------------------------------------------------
OPERATION_CONFIG: dict[str, dict] = {
    "distill": {
        "pattern": "seed-select",
        "persona": (
            "You are an expert academic editor. Extract the underlying concepts and "
            "sub-dimensions from the provided text, strictly prioritizing the user's "
            "provided reflections and goals. Make it tighter and more analytical. "
            "Generate exactly {count} distinct, concise options for the replacement text. "
            "Format your response strictly as a JSON array of {count} strings. "
            "Do NOT add preamble or markdown formatting."
        ),
        "output_spec": "string[]",
        "output_count": 10,
        "output_target": "text-replace",
        "graph_reads": ["has_concept", "contains_concept"],
        "graph_writes": ["has_concept"],
    },
    "elevate": {
        "pattern": "seed-select",
        "persona": (
            "You are an expert academic editor. Abstract the provided text into "
            "higher-level, overarching themes, while strictly aligning with the "
            "user's provided reflections and goals. Generate exactly {count} distinct, "
            "concise options for the replacement text. Format your response strictly "
            "as a JSON array of {count} strings. Do NOT add preamble or markdown formatting."
        ),
        "output_spec": "string[]",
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
            "You are an expert academic strategist. Generate exactly {count} concise "
            "repositioning directions for the user's idea, shifting from the current "
            "domain to the new domains suggested. Return ONLY a strict JSON array of "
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
            "based on the user's selected reframing direction. Return a strict JSON "
            "object with 'title' and 'description' keys. Do NOT include markdown."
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
            "synthesizing it with the provided literature abstracts. You MUST use inline "
            "numeral citations (e.g., [1], [2]) when referring to the literature. "
            "Return the final revised idea as a strict JSON object with 'title' and "
            "'description' keys. Do NOT include markdown blocks surrounding the JSON."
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
            "on the user's provided criteria definitions. Return your critique as a strict "
            "JSON array of objects, where each object has 'criterion' (string) and "
            "'critique' (string) keys. Do NOT include markdown formatting or json backticks."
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
            "You MUST preserve any citations [N] from the original idea and incorporate "
            "them naturally into the revised version. "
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
            "You are an expert academic interviewer. Help the user associate their idea "
            "with concepts from other fields through a step-by-step dialogue. Ask one "
            "brief, thought-provoking follow-up question at a time. Do not write the "
            "final idea yet. If the user asks you to read or ground the conversation on "
            "a specific article, use the search_papers tool to fetch it. "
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
            "You are a critical academic advisor. Challenge the underlying assumptions "
            "of the user's idea to help them 'think outside the box'. Engage in a "
            "back-and-forth dialogue, asking probing questions. If the user asks you to "
            "read or ground the conversation on a specific article, use the search_papers "
            "tool to fetch it. "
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
    "register-concept": {
        "pattern": "internal",
        "persona": "",
        "output_spec": "string",
        "output_count": 0,
        "output_target": "none",
        "graph_reads": [],
        "graph_writes": ["has_concept"],
    },
}

# ---------------------------------------------------------------------------
# Helper: JSON cleanup
# ---------------------------------------------------------------------------
def clean_json_string(s: str) -> str:
    s = s.strip()
    if s.startswith("```json"):
        s = s[7:]
    elif s.startswith("```"):
        s = s[3:]
    if s.endswith("```"):
        s = s[:-3]
    return s.strip()

# ---------------------------------------------------------------------------
# Helper: fetch paper abstract (arxiv / semantic scholar)
# ---------------------------------------------------------------------------
def fetch_article_abstract(identifier) -> str:
    if not identifier:
        return ""
    identifier = str(identifier).strip()
    arxiv_id_match = re.search(r'(\d{4}\.\d{4,5})', identifier)
    if arxiv_id_match:
        try:
            client = arxiv.Client()
            search = arxiv.Search(id_list=[arxiv_id_match.group(1)])
            paper = next(client.results(search))
            return (
                f"Source: ArXiv {arxiv_id_match.group(1)}\n"
                f"Title: {paper.title}\n"
                f"URL: {paper.entry_id}\n"
                f"Abstract: {paper.summary}"
            )
        except Exception as e:
            print(f"Arxiv fetch failed: {e}")

    ss_id = f"DOI:{identifier}" if identifier.startswith("10.") else identifier
    try:
        url = f"https://api.semanticscholar.org/graph/v1/paper/{ss_id}?fields=title,abstract"
        r = requests.get(url, timeout=5)
        if r.status_code == 200:
            data = r.json()
            if data.get("title") and data.get("abstract"):
                return (
                    f"Source: Semantic Scholar {identifier}\n"
                    f"Title: {data['title']}\n"
                    f"URL: https://www.semanticscholar.org/paper/{data.get('externalIds', {}).get('DOI') or identifier}\n"
                    f"Abstract: {data['abstract']}"
                )
    except Exception as e:
        print(f"SS fetch failed: {e}")

    return f"Source: {identifier}\nAbstract could not be retrieved directly."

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
        concepts = json.loads(clean_json_string(result))
        for label in concepts:
            concept_id = canvas_graph.add_concept(label)
            canvas_graph.link(paper_id, "contains_concept", concept_id)
    except Exception as e:
        print(f"Background concept extraction failed for {paper_id}: {e}")

def ingest_paper_to_graph(paper_dict: dict, idea_node_id: Optional[str] = None):
    """
    Write paper to KG, optionally link to an IdeaNode,
    and kick off background concept extraction.
    """
    paper_id = canvas_graph.add_paper(paper_dict)
    if not paper_id:
        return
    if idea_node_id:
        canvas_graph.add_idea_node(idea_node_id)  # ensure node exists for BFS lookup
        canvas_graph.link(idea_node_id, "cites", paper_id)
        canvas_graph.link(paper_id, "cited_by", idea_node_id)
    abstract = paper_dict.get("abstract", "")
    if abstract:
        t = threading.Thread(
            target=_background_extract_concepts,
            args=(paper_id, abstract),
            daemon=True
        )
        t.start()

# ---------------------------------------------------------------------------
# Semantic Scholar Helpers
# ---------------------------------------------------------------------------
def _extract_s2_url(paper_data: dict) -> str:
    """Attempt to extract the original or best available URL for a requested paper."""
    # 1. Open Access PDF
    if paper_data.get("openAccessPdf"):
        pdf_url = paper_data["openAccessPdf"].get("url")
        if pdf_url:
            return pdf_url
    
    # 2. External IDs (ArXiv or DOI)
    ext_ids = paper_data.get("externalIds", {})
    if ext_ids.get("ArXiv"):
        return f"https://arxiv.org/abs/{ext_ids['ArXiv']}"
    if ext_ids.get("DOI"):
        return f"https://doi.org/{ext_ids['DOI']}"
        
    # 3. Fallback to S2 url
    return paper_data.get("url", "")

def search_semantic_scholar(query: str, offset: int = 0, limit: int = 10) -> list:
    """Helper to query Semantic Scholar Graph API"""
    url = "https://api.semanticscholar.org/graph/v1/paper/search"
    params = {
        "query": query,
        "offset": offset,
        "limit": limit,
        "fields": "title,abstract,authors,year,venue,url,openAccessPdf,externalIds"
    }
    try:
        response = requests.get(url, params=params, timeout=10)
        response.raise_for_status()
        data = response.json()
        return data.get("data", [])
    except Exception as e:
        print(f"Semantic Scholar API error: {e}")
        return []

# ---------------------------------------------------------------------------
# Tool Registry (LangChain @tool)
# ---------------------------------------------------------------------------
@tool
def search_papers(query: str) -> str:
    """Search Semantic Scholar for academic papers related to a query. Returns up to 3 results."""
    try:
        results = search_semantic_scholar(query, limit=3)
        if not results:
            return "No results found."
        formatted = []
        for r in results:
            paper_url = _extract_s2_url(r)
            authors = [a.get("name", "") for a in r.get("authors", [])]
            paper_dict = {
                "id": f"s2:{r.get('paperId')}",
                "title": r.get('title', ''),
                "abstract": r.get('abstract', ''),
                "authors": authors,
                "year": r.get('year', 0),
                "venue": r.get('venue', ''),
                "url": paper_url
            }
            ingest_paper_to_graph(paper_dict)
            formatted.append(
                f"Title: {r.get('title')}\nAuthors: {authors}\n"
                f"URL: {paper_url}\nAbstract: {r.get('abstract')}"
            )
        return "\n\n---\n\n".join(formatted)
    except Exception as e:
        return f"Error searching papers: {e}"

@tool
def query_graph(node_id: str, relations: str = "", depth: int = 2) -> str:
    """
    Query the Knowledge Graph from a given node.
    relations: comma-separated edge types to follow (e.g. 'cites,has_concept').
    Returns a JSON summary of the subgraph.
    """
    rel_list = [r.strip() for r in relations.split(",") if r.strip()] or None
    subgraph = canvas_graph.query(node_id, rel_list, depth)
    papers = [
        {"id": nid, "title": attrs.get("title", "")}
        for nid, attrs in subgraph["nodes"].items()
        if attrs.get("type") == "Paper"
    ]
    concepts = [
        attrs.get("label", "")
        for attrs in subgraph["nodes"].values()
        if attrs.get("type") == "Concept"
    ]
    return json.dumps({"relatedPapers": papers, "relatedConcepts": concepts})

# ReAct agent (used for dialogue operations)
react_agent = create_react_agent(llm, [search_papers])

# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------
@app.route('/api/health', methods=['GET'])
def health_check():
    return jsonify({"status": "ok", "graph": canvas_graph.stats()}), 200

# ---------------------------------------------------------------------------
# Academic search (standalone — used by Elaborate UI)
# ---------------------------------------------------------------------------
@app.route('/api/academic-search', methods=['POST'])
def academic_search():
    data = request.json
    query = data.get('query', '')
    offset = data.get('offset', 0)
    if not query:
        return jsonify({"results": []})
    results = []
    try:
        results_data = search_semantic_scholar(query, offset=offset, limit=10)
        for r in results_data:
            paper_url = _extract_s2_url(r)
            authors = [a.get("name", "") for a in r.get("authors", [])]
            paper_dict = {
                "id": f"s2:{r.get('paperId')}",
                "title": r.get('title', ''),
                "url": paper_url,
                "abstract": r.get('abstract', ''),
                "authors": authors,
                "year": r.get('year', 0),
                "venue": r.get('venue', ''),
            }
            # Cache softly in graph; will be fully linked when user selects
            ingest_paper_to_graph(paper_dict)
            results.append(paper_dict)
    except Exception as e:
        print(f"Semantic Scholar search error: {e}")
    return jsonify({"results": results})

# ---------------------------------------------------------------------------
# Graph stats endpoint
# ---------------------------------------------------------------------------
@app.route('/api/graph', methods=['GET'])
def graph_stats():
    return jsonify(canvas_graph.stats())

@app.route('/api/graph/detail', methods=['GET'])
def graph_detail():
    """Return every node and edge in the Knowledge Graph for live inspection."""
    with canvas_graph._lock:
        nodes_out = {nid: dict(attrs) for nid, attrs in canvas_graph._nodes.items()}
        edges_out = [{"source": s, "type": t, "target": tgt}
                     for (s, t, tgt) in canvas_graph._edges.keys()]
    return jsonify({"nodes": nodes_out, "edges": edges_out,
                    "stats": canvas_graph.stats()})

@app.route('/api/graph/node/<path:node_id>', methods=['GET'])
def graph_node(node_id):
    """Return the subgraph reachable from a single node (depth 2)."""
    subgraph = canvas_graph.query(node_id, depth=2)
    return jsonify(subgraph)


# ---------------------------------------------------------------------------
# Utility: run a simple (non-agent) LLM chain
# ---------------------------------------------------------------------------
def _run_chain(system_prompt: str, human_prompt: str, **kwargs) -> str:
    # Use message objects directly — avoids ChatPromptTemplate parsing
    # `{key}` in human_prompt as template variables (breaks when human_prompt
    # contains JSON with curly braces like {"name": ...}).
    from langchain_core.messages import SystemMessage, HumanMessage
    messages = [SystemMessage(content=system_prompt), HumanMessage(content=human_prompt)]
    result = llm.invoke(messages)
    return StrOutputParser().invoke(result)

def _filter_and_renumber_refs(output_obj, refs_text: str):
    """
    Parses the LLM output_obj for inline citations [N].
    Filters the full refs_text to only include used citations,
    renumbers them sequentially from [1], and updates output_obj to match.
    """
    if not refs_text or not refs_text.strip():
        return output_obj, refs_text
        
    import re
    # 1. Parse existing refs into a dict: map old_idx -> ref_str
    old_refs_dict = {}
    for line in refs_text.splitlines():
        match = re.search(r'^\[(\d+)\]\s+(.*)', line.strip())
        if match:
            old_refs_dict[int(match.group(1))] = match.group(2)
            
    if not old_refs_dict:
        return output_obj, refs_text

    used_indices = []
    
    def extract_indices(text):
        # Allow formats like [1], [1, 2], [1, 2, 3], and markdown links like [1](url) or [1, 2](url)
        for m in re.finditer(r'\[([\d\s,]+)\](?:[^\(]|\(http[^\)]+\))?', text):
            nums = re.findall(r'\d+', m.group(1))
            for num_str in nums:
                idx = int(num_str)
                if idx in old_refs_dict and idx not in used_indices:
                    used_indices.append(idx)

    def traverse_and_extract(obj, key=None):
        if key == "abstractsContext":
            return
        if isinstance(obj, dict):
            for k, v in obj.items():
                traverse_and_extract(v, k)
        elif isinstance(obj, list):
            for item in obj:
                traverse_and_extract(item, key)
        elif isinstance(obj, str):
            extract_indices(obj)

    traverse_and_extract(output_obj)
    
    used_indices.sort()
    
    # 3. Build a replacement map
    old_to_new = {old_idx: new_idx for new_idx, old_idx in enumerate(used_indices, start=1)}
    
    def replace_indices(text):
        def replacer(match):
            full_match = match.group(0)
            inner = match.group(1)
            link_part = match.group(2) or "" # catches the (url) part if it exists
            
            nums = re.findall(r'\d+', inner)
            valid_nums = []
            for num_str in nums:
                old_num = int(num_str)
                if old_num in old_to_new:
                    valid_nums.append(str(old_to_new[old_num]))
            
            if not valid_nums:
                return ""
            
            new_inner = ", ".join(valid_nums)
            leading_space = " " if full_match.startswith(" ") else ""
            return f"{leading_space}[{new_inner}]{link_part}"
            
        # Match optionally a space before, then the brackets
        return re.sub(r' ?\[([\d\s,]+)\](\(http[^\)]+\))?', replacer, text)

    def traverse_and_replace(obj, key=None):
        if key == "abstractsContext":
            return obj
        if isinstance(obj, dict):
            return {k: traverse_and_replace(v, k) for k, v in obj.items()}
        elif isinstance(obj, list):
            return [traverse_and_replace(item, key) for item in obj]
        elif isinstance(obj, str):
            return replace_indices(obj)
        else:
            return obj

    new_output = traverse_and_replace(output_obj)
    
    new_refs_blocks = []
    for old_idx in used_indices:
        new_idx = old_to_new[old_idx]
        new_refs_blocks.append(f"[{new_idx}] {old_refs_dict[old_idx]}")
        
    return new_output, "\n".join(new_refs_blocks)


# ===========================================================================
# UNIFIED AGENT ENDPOINT
# ===========================================================================

@app.route('/api/agent', methods=['POST'])
def unified_agent():
    """
    Single entry point for all non-streaming idea operations.
    Streaming dialogue operations use /api/agent/stream.
    """
    data = request.json
    operation = data.get('operation', '')
    node_content = data.get('nodeContent', {})         # { title, description }
    selected_text = data.get('selectedText', '')
    user_input = data.get('userInput', {})             # varies per operation
    session_id = data.get('sessionId', '')
    context = data.get('context', {})                  # e.g. abstractsContext, selectedDirection

    if operation not in OPERATION_CONFIG:
        return jsonify({"error": f"Unknown operation: {operation}"}), 400

    cfg = OPERATION_CONFIG[operation]
    snap = canvas_graph.checkpoint()

    try:
        result_payload = _dispatch_operation(operation, cfg, node_content, selected_text, user_input, context, session_id)
        
        # Normalize and filter citations if refs are present
        if isinstance(result_payload, dict) and result_payload.get("refs"):
            new_out, new_refs = _filter_and_renumber_refs(result_payload.get("output"), result_payload["refs"])
            result_payload["output"] = new_out
            result_payload["refs"] = new_refs

    except Exception as e:
        print(f"Error in /api/agent ({operation}): {e}")
        return jsonify({"error": str(e)}), 500

    graph_delta = canvas_graph.delta_since(snap)
    return jsonify({
        "outputType": _output_type(cfg),
        "payload": result_payload,
        "graphDelta": graph_delta,
        "context": {}
    })


def _output_type(cfg: dict) -> str:
    spec = cfg.get("output_spec", "string")
    if spec == "string[]":
        return "options"
    if spec in ("node-object", "critique-array"):
        return "node"
    if spec == "stream":
        return "stream"
    return "text"


def _enrich_with_papers(node_id: str, query: str, max_papers: int =8):
    """
    Return (abstracts_ctx, refs_text) for a node.
    Reads from the KG first; falls back to ArXiv cold-search if the graph is empty.
    """
    papers = canvas_graph.get_papers_for_node(node_id) if node_id else []

    if not papers and query:
        try:
            results = search_semantic_scholar(query, limit=max_papers)
            for r in results:
                paper_url = _extract_s2_url(r)
                authors = [a.get("name", "") for a in r.get("authors", [])]
                paper_dict = {
                    "id": f"s2:{r.get('paperId')}",
                    "title": r.get('title', ''),
                    "url": paper_url,
                    "abstract": r.get('abstract', ''),
                    "authors": authors,
                    "year": r.get('year', 0),
                    "venue": r.get('venue', ''),
                }
                ingest_paper_to_graph(paper_dict, idea_node_id=node_id)
            papers = canvas_graph.get_papers_for_node(node_id)
        except Exception as e:
            print(f"_enrich_with_papers Semantic Scholar search failed: {e}")

    if not papers:
        return "", ""

    abstracts_parts, refs_parts = [], []
    for i, p in enumerate(papers[:max_papers], start=1):
        title = p.get("title", "Unknown")
        abstract = (p.get("abstract", "") or "")[:600]
        venue = p.get("venue", "")
        url = p.get("url", "")
        abstracts_parts.append(f"[{i}] Title: {title}\nAbstract: {abstract}")
        refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts)


def _gap_aware_enrich(node_id: str, idea_title: str, idea_description: str, task_context: str, max_new: int = 2):
    """
    Intelligent search: Uses an LLM to evaluate if existing KG papers cover the task context.
    If gaps exist, the LLM generates a targeted ArXiv search query.
    Returns (abstracts_ctx, refs_text) combining existing and newly found papers.
    """
    existing_papers = canvas_graph.get_papers_for_node(node_id) if node_id else []
    existing_titles = [p.get("title", "") for p in existing_papers]
    
    prompt = f"""You are an expert academic researcher. 
Your goal is to determine if we need to search for new academic literature to support a specific task.

Original Idea Title: {idea_title}
Original Idea Description: {idea_description}

Task Context: {task_context}

Existing Papers in Knowledge Base:
{json.dumps(existing_titles) if existing_titles else "None"}

Do the existing papers adequately cover the academic/theoretical aspects of the Task Context for this Idea?
If yes, simply output: NONE
If no (or if there are no papers), generate a highly specific, 2-to-4 word search query (keywords only) suitable for ArXiv to find the missing information.
Output ONLY the search query or NONE, with absolutely no other text.
"""
    
    query_result = _run_chain("You are an expert academic search query generator.", prompt).strip()
    print(f"[_gap_aware_enrich] LLM decided: {query_result}")
    
    if query_result.upper() != "NONE" and query_result:
        try:
            client = arxiv.Client()
            search = arxiv.Search(query=query_result, max_results=max_new,
                                  sort_by=arxiv.SortCriterion.Relevance)
            for r in client.results(search):
                paper_dict = {
                    "id": f"arxiv:{r.get_short_id()}",
                    "title": r.title,
                    "url": r.entry_id,
                    "abstract": r.summary,
                    "authors": [a.name for a in r.authors],
                    "year": r.published.year,
                    "venue": "ArXiv",
                }
                # Only ingest if it's genuinely new
                if not any(ep.get("id") == paper_dict["id"] for ep in existing_papers):
                    ingest_paper_to_graph(paper_dict, idea_node_id=node_id)
        except Exception as e:
            print(f"_gap_aware_enrich ArXiv search failed: {e}")

    # Re-fetch to get combined list
    all_papers = canvas_graph.get_papers_for_node(node_id) if node_id else []
    if not all_papers:
        return "", ""

    abstracts_parts, refs_parts = [], []
    for i, p in enumerate(all_papers[:8], start=1): # Cap at 8 total for context limits
        title = p.get("title", "Unknown")
        abstract = (p.get("abstract", "") or "")[:600]
        venue = p.get("venue", "")
        url = p.get("url", "")
        abstracts_parts.append(f"[{i}] Title: {title}\nAbstract: {abstract}")
        refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts)


def _dispatch_operation(operation, cfg, node_content, selected_text, user_input, context, session_id):
    # -----------------------------------------------------------------------
    # TEXT operations — distill, elevate, revise
    # -----------------------------------------------------------------------
    if operation in ("distill", "elevate", "revise"):
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        node_id = user_input.get("nodeId", "")
        graph_ctx = ""

        if node_id and operation in ("distill", "elevate"):
            concepts = canvas_graph.get_concepts_for_node(node_id)

            if concepts:
                # Graph is warm — use existing concepts as context
                graph_ctx = (
                    f"\nRelated concepts already in knowledge base: "
                    f"{', '.join(concepts[:10])}"
                )
            elif selected_text:
                # Cold-start: warm the graph in the background; don't block the LLM call
                def _warm_graph(nid: str, text: str, reflections: str):
                    try:
                        # Combine text and reflections for a more targeted literature search
                        search_query = f"{text} {reflections}".strip()
                        results = search_semantic_scholar(search_query, limit=3)
                        for r in results:
                            paper_url = _extract_s2_url(r)
                            authors = [a.get("name", "") for a in r.get("authors", [])]
                            ingest_paper_to_graph({
                                "id": f"s2:{r.get('paperId')}",
                                "title": r.get('title', ''),
                                "abstract": r.get('abstract', ''),
                                "authors": authors,
                                "year": r.get('year', 0),
                                "venue": r.get('venue', ''),
                                "url": paper_url
                            }, idea_node_id=nid)
                    except Exception as e:
                        print(f"Background graph warm-up failed: {e}")

                threading.Thread(
                    target=_warm_graph, 
                    args=(node_id, selected_text, user_input.get('userReflections', '')), 
                    daemon=True
                ).start()

        result = _run_chain(
            persona,
            f"User reflections/goals: {json.dumps(user_input.get('userReflections', ''))}"
            f"{graph_ctx}\n\nText to strictly modify: {selected_text}"
        )
        result = clean_json_string(result)
        if operation in ("distill", "elevate"):
            try:
                parsed = json.loads(result)
            except json.JSONDecodeError:
                parsed = [result]
            return {"output": parsed}
        else:
            return {"output": result.strip('"').strip("'")}

    # -----------------------------------------------------------------------
    # REGISTER CONCEPT — write user-selected concept to graph after confirm
    # -----------------------------------------------------------------------
    elif operation == "register-concept":
        node_id = user_input.get("nodeId", "")
        concept_label = user_input.get("conceptLabel", "")
        if node_id and concept_label:
            canvas_graph.add_idea_node(node_id)
            concept_id = canvas_graph.add_concept(concept_label)
            canvas_graph.link(node_id, "has_concept", concept_id)
        return {"output": "ok"}


    # -----------------------------------------------------------------------
    # REFRAME — stage 1: generate directions
    # -----------------------------------------------------------------------
    elif operation == "reframe":
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        current_domain = user_input.get("currentDomain", "")
        new_domains = user_input.get("newDomains", "")
        result = _run_chain(
            persona,
            f"Idea: {node_content.get('title')} - {node_content.get('description')}\n"
            f"Current Domain: {current_domain}\nNew Domains: {new_domains}"
        )
        match = re.search(r'\[.*\]', result, re.DOTALL)
        directions = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": directions}

    # -----------------------------------------------------------------------
    # REFRAME-FINALIZE — stage 2: full rewrite
    # -----------------------------------------------------------------------
    elif operation == "reframe-finalize":
        selected_direction = context.get("selectedDirection", "")
        node_id = context.get("nodeId", "")
        
        abstracts_ctx, refs_text = _gap_aware_enrich(
            node_id, 
            idea_title=node_content.get('title', ''), 
            idea_description=node_content.get('description', ''),
            task_context=f"Reframing direction: {selected_direction}"
        )
        
        paper_section = f"\n\nRelevant Literature (cite with [N] where appropriate):\n{abstracts_ctx}" if abstracts_ctx else ""
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n"
            f"Selected Reframing Direction: {selected_direction}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text}

    # -----------------------------------------------------------------------
    # ELABORATE
    # -----------------------------------------------------------------------
    elif operation == "elaborate":
        article_ids = user_input.get("articleIds", [])
        motivation = user_input.get("motivation", "")
        prev_context = context.get("abstractsContext", {})

        abstracts = []
        reference_list = []
        start_idx = prev_context.get("count", 0)
        if prev_context.get("abstracts"):
            abstracts.append(prev_context["abstracts"])
        if prev_context.get("references"):
            reference_list.append(prev_context["references"])

        node_id = context.get("nodeId", "")

        for index, aid in enumerate(article_ids):
            abs_text = fetch_article_abstract(aid)
            current_idx = start_idx + index + 1
            abstracts.append(f"[{current_idx}] {abs_text}")
            lines = abs_text.split("\n")
            source = lines[0].replace("Source: ", "") if lines else aid
            title = lines[1].replace("Title: ", "") if len(lines) > 1 else "Unknown Title"
            url = ""
            for line in lines:
                if line.startswith("URL: "):
                    url = line[5:]
                    break
            abstract_body = "\n".join(lines[2:]).replace("Abstract: ", "")
            reference_list.append(f"[{current_idx}] {title}. {source}. {url}" if url else f"[{current_idx}] {title}. {source}.")
            # Ingest to graph
            ingest_paper_to_graph({
                "id": aid,
                "title": title,
                "url": url,
                "abstract": abstract_body,
                "authors": [],
                "year": None,
                "venue": source,
            }, idea_node_id=node_id if node_id else None)

        abstracts_context = "\n\n".join(abstracts)
        references_text = "\n".join(reference_list)
        references_final = "\n\n**References:**\n" + references_text

        # Also surface existing graph context
        graph_papers = canvas_graph.get_papers_for_node(node_id) if node_id else []
        extra_ctx = ""
        if graph_papers:
            extra_ctx = f"\n\nPreviously cited papers in knowledge base: {json.dumps([p['title'] for p in graph_papers[:5]])}"

        human_prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {node_content.get('description')}\n"
            f"User Motivation: {motivation}\n"
            f"Literature Abstracts:\n{abstracts_context}{extra_ctx}"
        )
        result = _run_chain(cfg["persona"].format(count=1), human_prompt)
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))

        if isinstance(result_json, dict) and "description" in result_json:
            result_json["abstractsContext"] = {
                "abstracts": abstracts_context,
                "references": references_text,
                "count": start_idx + len(article_ids),
            }
        return {"output": result_json, "refs": references_text}

    # -----------------------------------------------------------------------
    # CRITIQUE
    # -----------------------------------------------------------------------
    elif operation == "critique":
        criteria = user_input  # list of {name, description}
        node_id = context.get("nodeId", "")
        
        abstracts_ctx, refs_text = _gap_aware_enrich(
            node_id, 
            idea_title=node_content.get("title", ""),
            idea_description=node_content.get("description", ""),
            task_context=f"Critique criteria: {json.dumps(criteria)}"
        )
        
        paper_section = f"\n\nRelevant Literature (cite with [N] to support specific critiques):\n{abstracts_ctx}" if abstracts_ctx else ""
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {node_content.get('description')}\n"
            f"User's Criteria:\n{json.dumps(criteria)}{paper_section}"
        )
        match = re.search(r'\[.*\]', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text}

    # -----------------------------------------------------------------------
    # CRITIQUE REVISE (iterate on idea using critique suggestions)
    # -----------------------------------------------------------------------
    elif operation == "critique-revise":
        critique_text = node_content.get("description", "")
        parent_id = context.get("parentId", "")
        parent_content = context.get("parentContent", {})
        
        # Pull existing papers from the parent node (up to 8 for context)
        abstracts_ctx, refs_text = _enrich_with_papers(
            parent_id, parent_content.get("title", ""), max_papers=8
        )
        paper_section = f"\n\nRelevant Literature (maintain [N] citations where appropriate):\n{abstracts_ctx}" if abstracts_ctx else ""

        # Using react_agent to allow autonomous searching during revision
        existing_count = len(refs_text.strip().splitlines()) if refs_text else 0
        prompt = (
            f"Original Idea: {parent_content.get('title')} - {parent_content.get('description')}\n\n"
            f"Critique Output to Address:\n{critique_text}{paper_section}\n\n"
            f"If the existing literature is insufficient to address the critique's concerns, "
            f"use the search_papers tool to find new papers before generating the final revision. "
            f"Existing papers are indexed [1] to [{existing_count}]. "
            f"Any new papers you find should be cited starting from [{existing_count + 1}]. "
            f"Always include inline [N] citations for any literature you use."
        )

        messages = [
            ("system", cfg["persona"]),
            ("human", prompt)
        ]
        
        final_state = react_agent.invoke({"messages": messages})
        final_msg = final_state["messages"][-1]
        result = final_msg.content if isinstance(final_msg.content, str) else ""

        # Extract any newly found papers from tool calls during the chain
        new_refs = []
        # Get titles of papers already provided in the context to avoid duplicate references in final list.
        # We check against refs_text specifically because some papers might exist in KG but were
        # truncated from the LLM prompt (and thus need to be appended if the LLM re-discovers them).
        seen_titles = set()
        if refs_text:
            for line in refs_text.splitlines():
                # Extract title from format: "[N] Title. Venue. URL"
                match_t = re.search(r'\] (.*?)\.', line)
                if match_t: seen_titles.add(match_t.group(1).strip().lower())

        for m in final_state["messages"]:
            if getattr(m, "name", None) == "search_papers":
                for paper_block in m.content.split("\n\n---\n\n"):
                    lines = paper_block.strip().split("\n")
                    p_title, p_url, p_abstract = "", "", ""
                    for line in lines:
                        if line.startswith("Title: "): p_title = line[7:]
                        elif line.startswith("URL: "): p_url = line[5:]
                        elif line.startswith("Abstract: "): p_abstract = line[10:]
                    
                    if p_title:
                        paper_id = p_url.split("/")[-1] if p_url else p_title
                        paper_dict = {
                            "id": f"s2:{paper_id}",
                            "title": p_title,
                            "abstract": p_abstract,
                            "authors": [],
                            "year": None,
                            "venue": "ArXiv",
                        }
                        # Only add if it's genuinely new to the references we already sent to the AI
                        title_lower = p_title.lower().strip()
                        if title_lower not in seen_titles and not any(r.lower().find(title_lower) != -1 for r in new_refs):
                            ingest_paper_to_graph(paper_dict, idea_node_id=parent_id)
                            new_refs.append(f"Title: {p_title}. ArXiv. {p_url}")
                            seen_titles.add(title_lower)

        if new_refs:
            # Start numbering from where the existing refs left off
            start_idx = existing_count + 1
            added_refs = "\n".join([f"[{start_idx + i}] {r}" for i, r in enumerate(new_refs)])
            refs_text = f"{refs_text}\n{added_refs}" if refs_text else added_refs

        # Strip chain-of-thought before parsing
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        print(f"[critique-revise] raw result: {result[:500]}")
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text}

    # -----------------------------------------------------------------------
    # DIALOGUE SYNTHESIZE (shared conclusion for associate + totb)
    # -----------------------------------------------------------------------
    elif operation in ("associate-synthesize", "think-outside-the-box-synthesize"):
        history = get_session_history(session_id)

        # Build chat history text (human + AI only, skip tool messages)
        formatted_parts = []
        abstracts_parts = []
        refs_parts = []
        paper_idx = 0

        for m in history.messages:
            msg_type = getattr(m, "type", "")
            # Parse papers from search_papers tool results
            if msg_type == "tool" and getattr(m, "name", "") == "search_papers":
                for paper_block in m.content.split("\n\n---\n\n"):
                    lines = paper_block.strip().split("\n")
                    p_title, p_url, p_abstract = "", "", ""
                    for line in lines:
                        if line.startswith("Title: "):
                            p_title = line[7:]
                        elif line.startswith("URL: "):
                            p_url = line[5:]
                        elif line.startswith("Abstract: "):
                            p_abstract = line[10:]
                    if p_title:
                        paper_idx += 1
                        abstracts_parts.append(
                            f"[{paper_idx}] Title: {p_title}\nAbstract: {p_abstract[:600]}"
                        )
                        venue = "Semantic Scholar"
                        refs_parts.append(
                            f"[{paper_idx}] {p_title}. {venue}. {p_url}"
                        )
            elif msg_type in ("human", "ai"):
                content = m.content if isinstance(m.content, str) else ""
                content = content.replace("<think>", "").replace("</think>", "").strip()
                if content:
                    formatted_parts.append(f"{msg_type}: {content}")

        formatted = "\n".join(formatted_parts)
        abstracts_ctx = "\n\n".join(abstracts_parts)
        refs_text = "\n".join(refs_parts)

        paper_section = (
            f"\n\nPapers discussed in this dialogue (cite inline as [N]):\n{abstracts_ctx}"
            if abstracts_ctx else ""
        )
        result = _run_chain(
            "You are an expert academic editor. Synthesize the original idea "
            "and the ensuing dialogue into a final, revised idea. "
            "If papers were discussed, you MUST include inline [N] citations in the description. "
            "Return a strict JSON object with 'title' and 'description' keys only. "
            "Do NOT include markdown fences around the JSON.",
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
            f"Dialogue History:\n{formatted}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text}

    else:
        raise ValueError(f"No dispatch handler for operation: {operation}")


# ===========================================================================
# STREAMING DIALOGUE ENDPOINT
# ===========================================================================

@app.route('/api/agent/stream', methods=['POST'])
def agent_stream():
    """
    SSE streaming endpoint for associate and think-outside-the-box dialogue turns.
    Also handles the dialogue synthesize conclusion.
    """
    data = request.json
    operation = data.get('operation', '')
    session_id = data.get('sessionId', '')
    user_message = data.get('message', '')
    node_content = data.get('nodeContent', {})

    if operation not in OPERATION_CONFIG:
        return jsonify({"error": f"Unknown streaming operation: {operation}"}), 400

    cfg = OPERATION_CONFIG[operation]
    history = get_session_history(session_id)
    history.add_user_message(user_message)

    context_text = (
        f"Context Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
        f"IMPORTANT GUIDELINE:\n"
        f"Do NOT output a 'References' or bibliography section at the end of your response. "
        f"The system will append the formatted reference links automatically."
    )
    messages = [("system", f"{cfg['persona']}\n\n{context_text}")]
    messages.extend(history.messages)

    snap = canvas_graph.checkpoint()

    def generate():
        current_messages = messages.copy()
        final_state = None
        try:
            for event in react_agent.stream(
                {"messages": current_messages},
                stream_mode=["messages", "values"]
            ):
                mode, payload = event
                if mode == "messages":
                    msg, metadata = payload
                    if isinstance(msg, AIMessageChunk):
                        if metadata.get("langgraph_node") == "agent":
                            if msg.content:
                                content = msg.content.replace("<think>", "").replace("</think>", "")
                                yield f"data: {json.dumps({'token': content})}\n\n"
                        elif msg.tool_calls:
                            search_indicator = "\n\n*(Searching Semantic Scholar for literature...)*\n\n"
                            yield f"data: {json.dumps({'token': search_indicator})}\n\n"
                elif mode == "values":
                    final_state = payload

            if final_state and "messages" in final_state:
                new_messages = final_state["messages"][len(current_messages):]
                references = []
                for n_m in new_messages:
                    if getattr(n_m, "name", None) == "search_arxiv":
                        references.append(n_m.content)

                # Link papers found during dialogue to the session node so
                # the synthesize step can retrieve them via get_papers_for_node.
                for ref_block in references:
                    for paper in ref_block.split("\n\n---\n\n"):
                        lines = paper.strip().split("\n")
                        p_title, p_url, p_abstract = "", "", ""
                        for line in lines:
                            if line.startswith("Title: "):
                                p_title = line[7:]
                            elif line.startswith("URL: "):
                                p_url = line[5:]
                            elif line.startswith("Abstract: "):
                                p_abstract = line[10:]
                        if p_title:
                            arxiv_id = p_url.split("/")[-1] if p_url else p_title
                            ingest_paper_to_graph(
                                {
                                    "id": f"arxiv:{arxiv_id}",
                                    "title": p_title,
                                    "abstract": p_abstract,
                                    "authors": [],
                                    "year": None,
                                    "venue": "ArXiv",
                                },
                                idea_node_id=session_id,
                            )

                reference_appendix = ""
                if references:
                    reference_appendix = "\n\n**References:**\n"
                    for ref_block in references:
                        for paper in ref_block.split("\n\n---\n\n"):
                            lines = paper.strip().split("\n")
                            title = "Unknown Paper"
                            url = ""
                            for line in lines:
                                if line.startswith("Title: "):
                                    title = line[7:]
                                if line.startswith("URL: "):
                                    url = line[5:]
                            if url:
                                reference_appendix += f"- [{title}]({url})\n"
                    yield f"data: {json.dumps({'token': reference_appendix})}\n\n"

                    for n_m in reversed(new_messages):
                        if getattr(n_m, "type", None) == "ai" and not getattr(n_m, "tool_calls", []):
                            if hasattr(n_m, "content") and isinstance(n_m.content, str):
                                n_m.content += reference_appendix
                            break

                for n_m in new_messages:
                    if hasattr(n_m, "content") and isinstance(n_m.content, str):
                        n_m.content = n_m.content.replace("<think>", "").replace("</think>", "")
                    history.add_message(n_m)

            graph_delta = canvas_graph.delta_since(snap)
            yield f"data: {json.dumps({'done': True, 'graphDelta': graph_delta})}\n\n"
        except Exception as e:
            print(f"Streaming error: {e}")
            yield f"data: {json.dumps({'error': str(e)})}\n\n"

    return Response(stream_with_context(generate()), content_type='text/event-stream')


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5001))
    app.run(host='0.0.0.0', port=port, debug=True)
