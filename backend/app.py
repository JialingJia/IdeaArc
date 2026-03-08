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
            "sub-dimensions from the provided text. Make it tighter and more analytical. "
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
            "higher-level, overarching themes. Generate exactly {count} distinct, "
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
    "associate": {
        "pattern": "dialogue-synthesize",
        "persona": (
            "You are an expert academic interviewer. Help the user associate their idea "
            "with concepts from other fields through a step-by-step dialogue. Ask one "
            "brief, thought-provoking follow-up question at a time. Do not write the "
            "final idea yet. If the user asks you to read or ground the conversation on "
            "a specific article, use the search_arxiv tool to fetch it. "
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
            "read or ground the conversation on a specific article, use the search_arxiv "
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
# Tool Registry (LangChain @tool)
# ---------------------------------------------------------------------------
@tool
def search_arxiv(query: str) -> str:
    """Search ArXiv for academic papers related to a query. Returns up to 3 results."""
    try:
        client = arxiv.Client()
        search = arxiv.Search(query=query, max_results=3, sort_by=arxiv.SortCriterion.Relevance)
        results = list(client.results(search))
        if not results:
            return "No results found on ArXiv."
        formatted = []
        for r in results:
            paper_dict = {
                "id": f"arxiv:{r.get_short_id()}",
                "title": r.title,
                "abstract": r.summary,
                "authors": [a.name for a in r.authors],
                "year": r.published.year,
                "venue": "ArXiv",
            }
            ingest_paper_to_graph(paper_dict)
            formatted.append(
                f"Title: {r.title}\nAuthors: {[a.name for a in r.authors]}\n"
                f"URL: {r.entry_id}\nAbstract: {r.summary}"
            )
        return "\n\n---\n\n".join(formatted)
    except Exception as e:
        return f"Error searching ArXiv: {e}"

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
react_agent = create_react_agent(llm, [search_arxiv])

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
        client = arxiv.Client()
        search = arxiv.Search(
            query=query,
            max_results=offset + 10,
            sort_by=arxiv.SortCriterion.Relevance
        )
        for r in client.results(search, offset=offset):
            results.append({
                "id": f"arxiv:{r.get_short_id()}",
                "title": r.title,
                "authors": [a.name for a in r.authors],
                "year": r.published.year,
                "venue": "ArXiv",
                "abstract": r.summary
            })
    except Exception as e:
        print(f"Arxiv search error: {e}")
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


def _enrich_with_papers(node_id: str, query: str, max_papers: int = 3):
    """
    Return (abstracts_ctx, refs_text) for a node.
    Reads from the KG first; falls back to ArXiv cold-search if the graph is empty.
    """
    papers = canvas_graph.get_papers_for_node(node_id) if node_id else []

    if not papers and query:
        try:
            client = arxiv.Client()
            search = arxiv.Search(query=query, max_results=max_papers,
                                  sort_by=arxiv.SortCriterion.Relevance)
            for r in client.results(search):
                paper_dict = {
                    "id": f"arxiv:{r.get_short_id()}",
                    "title": r.title,
                    "abstract": r.summary,
                    "authors": [a.name for a in r.authors],
                    "year": r.published.year,
                    "venue": "ArXiv",
                }
                ingest_paper_to_graph(paper_dict, idea_node_id=node_id)
            papers = canvas_graph.get_papers_for_node(node_id)
        except Exception as e:
            print(f"_enrich_with_papers ArXiv search failed: {e}")

    if not papers:
        return "", ""

    abstracts_parts, refs_parts = [], []
    for i, p in enumerate(papers[:max_papers], start=1):
        title = p.get("title", "Unknown")
        abstract = (p.get("abstract", "") or "")[:600]
        venue = p.get("venue", "")
        abstracts_parts.append(f"[{i}] Title: {title}\nAbstract: {abstract}")
        refs_parts.append(f"[{i}] {title}. {venue}.")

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
                def _warm_graph(nid: str, query: str):
                    try:
                        client = arxiv.Client()
                        search = arxiv.Search(
                            query=query, max_results=3,
                            sort_by=arxiv.SortCriterion.Relevance
                        )
                        for r in client.results(search):
                            ingest_paper_to_graph({
                                "id": f"arxiv:{r.get_short_id()}",
                                "title": r.title,
                                "abstract": r.summary,
                                "authors": [a.name for a in r.authors],
                                "year": r.published.year,
                                "venue": "ArXiv",
                            }, idea_node_id=nid)
                    except Exception as e:
                        print(f"Background graph warm-up failed: {e}")

                threading.Thread(
                    target=_warm_graph, args=(node_id, selected_text), daemon=True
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
        abstracts_ctx, refs_text = _enrich_with_papers(
            node_id, f"{node_content.get('title')} {selected_direction}"
        )
        paper_section = f"\n\nRelevant Literature (cite with [N] where appropriate):\n{abstracts_ctx}" if abstracts_ctx else ""
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n"
            f"Selected Reframing Direction: {selected_direction}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        if isinstance(result_json, dict) and refs_text:
            result_json["description"] = result_json.get("description", "") + f"\n\n**References:**\n{refs_text}"
        return {"output": result_json}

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
            abstract_body = "\n".join(lines[2:]).replace("Abstract: ", "")
            reference_list.append(f"[{current_idx}] {title}. {source}.")
            # Ingest to graph
            ingest_paper_to_graph({
                "id": aid,
                "title": title,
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
            result_json["description"] += references_final
            result_json["abstractsContext"] = {
                "abstracts": abstracts_context,
                "references": references_text,
                "count": start_idx + len(article_ids),
            }
        return {"output": result_json}

    # -----------------------------------------------------------------------
    # CRITIQUE
    # -----------------------------------------------------------------------
    elif operation == "critique":
        criteria = user_input  # list of {name, description}
        node_id = context.get("nodeId", "")
        abstracts_ctx, refs_text = _enrich_with_papers(
            node_id, node_content.get("title", "")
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
        return {"output": result_json, "references": refs_text}

    # -----------------------------------------------------------------------
    # DIALOGUE SYNTHESIZE (shared conclusion for associate + totb)
    # -----------------------------------------------------------------------
    elif operation in ("associate-synthesize", "think-outside-the-box-synthesize"):
        history = get_session_history(session_id)
        formatted = "\n".join([f"{m.type}: {m.content}" for m in history.messages])
        abstracts_ctx, refs_text = _enrich_with_papers(session_id, node_content.get("title", ""))
        paper_section = f"\n\nPapers discussed in this session (cite with [N] as appropriate):\n{abstracts_ctx}" if abstracts_ctx else ""
        result = _run_chain(
            "You are an expert academic editor. Synthesize the original context idea "
            "and the ensuing chat history into a final, revised idea. "
            "Include inline [N] citations when referring to literature discussed. "
            "Return a strict JSON object with 'title' and 'description' keys. "
            "Do NOT include markdown formatting around the JSON.",
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
            f"Chat History:\n{formatted}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        if isinstance(result_json, dict) and refs_text:
            result_json["description"] = result_json.get("description", "") + f"\n\n**References:**\n{refs_text}"
        return {"output": result_json}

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

    context_text = f"Context Idea: {node_content.get('title')} - {node_content.get('description')}"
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
                            search_indicator = "\n\n*(Searching ArXiv for literature...)*\n\n"
                            yield f"data: {json.dumps({'token': search_indicator})}\n\n"
                elif mode == "values":
                    final_state = payload

            if final_state and "messages" in final_state:
                new_messages = final_state["messages"][len(current_messages):]
                references = []
                for n_m in new_messages:
                    if getattr(n_m, "name", None) == "search_arxiv":
                        references.append(n_m.content)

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
