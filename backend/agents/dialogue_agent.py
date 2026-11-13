from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
import json
from langgraph.prebuilt import create_react_agent
from agents.text_agent import llm
from services.search_service import hybrid_search, fetch_article_fulltext, DEFAULT_SEARCH_LIMIT
from services.graph_service import ingest_paper_unified, record_search_candidates
from knowledge_graph import get_user_graph

@tool
def search_papers(
    query: str,
    config: RunnableConfig
) -> str:
    """
    Search OpenAlex and Semantic Scholar (ArXiv as fallback) for academic papers related to a query. Returns up to 8 results.
    Automatically links discovered papers to the current idea node.
    """
    uid = config.get("configurable", {}).get("uid")
    node_id = config.get("configurable", {}).get("node_id")
    # When True, don't write search hits to the graph here — the caller ingests
    # only the papers it actually selects/cites (see ingest_selected_candidates).
    defer_ingest = config.get("configurable", {}).get("defer_ingest", False)

    # Get the user's graph instance
    graph = get_user_graph(uid) if uid else get_user_graph()

    try:
        # A caller can ask for a lighter lookup (e.g. the first-run tour passes search_limit=3).
        limit = int(config.get("configurable", {}).get("search_limit") or DEFAULT_SEARCH_LIMIT)
        results = hybrid_search(query, limit=limit)  # default raised for better coverage

        if not results:
            return "No results found."

        # Deferred mode: stash candidates for later selective ingestion instead
        # of writing every hit (which pollutes the graph with unrelated papers).
        if defer_ingest:
            record_search_candidates(results)

        formatted = []
        for paper_dict in results:
            if not defer_ingest:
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

@tool
def get_full_text(paper_id: str, config: RunnableConfig) -> str:
    """
    Retrieve the full body text and key passages of ONE paper you already found
    via search_papers. Use this only when the abstract is not enough to answer a
    specific question and you need the paper's actual content. Pass the paper's
    ID (the 'ID:' value from search_papers, e.g. 'openalex:W123', 's2:...' or 'arxiv:...').

    Returns the paper's key passages plus a full-text excerpt, or a short notice
    if full text is unavailable (in which case rely on the abstract).
    """
    uid = config.get("configurable", {}).get("uid")
    graph = get_user_graph(uid) if uid else get_user_graph()

    # Look up cached metadata (url/title) so Exa can resolve the document.
    node = graph.get_node(paper_id) or {}
    url = node.get("url", "") or ""
    title = node.get("title", "") or ""

    try:
        ft = fetch_article_fulltext(paper_id, url=url, title=title, graph=graph)
    except Exception as e:
        return f"Could not retrieve full text for {paper_id}: {e}"

    if not ft:
        return (
            f"Full text is unavailable for {paper_id} "
            "(no Exa key, or the document could not be located). "
            "Rely on the abstract from search_papers."
        )

    parts = [f"Full text for {paper_id}" + (f" — {title}" if title else "")]
    if ft.get("highlights"):
        parts.append("Key passages:\n- " + "\n- ".join(ft["highlights"]))
    if ft.get("text"):
        parts.append("Full text excerpt:\n" + ft["text"])
    return "\n\n".join(parts)

# ReAct agent (used for dialogue operations)
react_agent = create_react_agent(llm, [search_papers, query_graph, get_full_text])


@tool
def light_search(query: str) -> str:
    """Quick literature lookup for the intro tour. Returns at most 3 papers. Writes nothing to the knowledge graph."""
    try:
        results = hybrid_search(query, limit=3) or []
    except Exception as e:
        return f"Search unavailable: {e}"
    if not results:
        return "No results found."
    lines = []
    for r in results[:3]:
        authors = r.get('authors') or []
        first = (authors[0].split(',')[0].strip() if authors else 'Unknown')
        who = f"{first} et al." if len(authors) > 2 else (" & ".join(a.split(',')[0].strip() for a in authors) or 'Unknown')
        lines.append(f"- {r.get('title','')} ({who}, {r.get('year','n.d.')})")
    return "\n".join(lines)

# Lightweight agent for the first-run intro: one tiny search tool, no graph access.
intro_agent = create_react_agent(llm, [light_search])
