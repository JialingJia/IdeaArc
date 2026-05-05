from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
import json
from langgraph.prebuilt import create_react_agent
from agents.text_agent import llm
from services.search_service import hybrid_search
from services.graph_service import ingest_paper_unified
from knowledge_graph import get_user_graph

@tool
def search_papers(
    query: str, 
    config: RunnableConfig
) -> str:
    """
    Search OpenAlex or ArXiv for academic papers related to a query. Returns up to 3 results.
    Automatically links discovered papers to the current idea node.
    """
    uid = config.get("configurable", {}).get("uid")
    node_id = config.get("configurable", {}).get("node_id")
    
    # Get the user's graph instance
    graph = get_user_graph(uid) if uid else get_user_graph()
    
    try:
        results = hybrid_search(query, limit=5)  # Issue 3: raised from 3 for better coverage
            
        if not results:
            return "No results found."
            
        formatted = []
        for paper_dict in results:
            # Using the new unified ingestion logic so we don't get duplicates!
            ingest_paper_unified(graph, paper_dict, link_to_node=node_id)
            authors_list = paper_dict.get('authors') or []
            authors_str = ', '.join(authors_list) if isinstance(authors_list, list) else str(authors_list)
            year = paper_dict.get('year') or ''
            venue = paper_dict.get('venue') or ''
            pid = paper_dict.get('id')
            # APA-style author token: 1 → "Smith"; 2 → "Smith & Jones"; 3+ → "Smith et al."
            def _last(n): return n.split(',')[0].strip() or n.strip()
            if not authors_list:
                cite_author = 'Unknown'
            elif len(authors_list) == 1:
                cite_author = _last(authors_list[0]) or 'Unknown'
            elif len(authors_list) == 2:
                cite_author = f"{_last(authors_list[0])} & {_last(authors_list[1])}"
            else:
                cite_author = f"{_last(authors_list[0])} et al."
            cite_hint = (f"({cite_author}, {year})[PAPER:{pid}]"
                         if year else f"({cite_author})[PAPER:{pid}]")
            formatted.append(
                f"ID: {pid}\n"
                f"Title: {paper_dict.get('title')}\n"
                f"Authors: {authors_str}\n"
                f"Year: {year}\n"
                f"Venue: {venue}\n"
                f"URL: {paper_dict.get('url')}\n"
                f"Cite as: {cite_hint}\n"
                f"Abstract: {paper_dict.get('abstract')}"
            )
        
        # Flush after all papers are ingested
        graph.flush()
        
        return "\n\n---\n\n".join(formatted)
    except Exception as e:
        return f"Error searching papers: {e}"

@tool
def query_graph(node_id: str, relations: str = "", depth: int = 2, *, config: RunnableConfig) -> str:
    """
    Query the Knowledge Graph from a given node.
    relations: comma-separated edge types to follow (e.g. 'cites,has_concept').
    Returns a JSON summary of the subgraph.
    """
    uid = config.get("configurable", {}).get("uid")
    graph = get_user_graph(uid) if uid else get_user_graph()
    
    rel_list = [r.strip() for r in relations.split(",") if r.strip()] or None
    subgraph = graph.query(node_id, rel_list, depth)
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
react_agent = create_react_agent(llm, [search_papers, query_graph])
