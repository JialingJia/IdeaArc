import os
import re
import requests
import arxiv
import math
from typing import List, Dict

# Load OpenAlex API key from environment
OPENALEX_KEY = os.environ.get("OpenAlex_Key")

# ---------------------------------------------------------------------------
# OpenAlex Helpers
# ---------------------------------------------------------------------------
def reconstruct_abstract(inv_idx: dict) -> str:
    """Reconstruct abstract from OpenAlex's inverted index format."""
    if not inv_idx:
        return ""
    try:
        max_idx = max([max(positions) for positions in inv_idx.values()])
        words = [""] * (max_idx + 1)
        for word, positions in inv_idx.items():
            for pos in positions:
                words[pos] = word
        return " ".join(words).strip()
    except Exception as e:
        print(f"Error reconstructing abstract: {e}")
        return ""

def search_openalex(query: str, offset: int = 0, limit: int = 10, sort_by: str = "relevance") -> list:
    """Helper to query OpenAlex API"""
    url = "https://api.openalex.org/works"
    page = math.floor(offset / limit) + 1
    params = {
        "search": query,
        "per-page": limit,
        "page": page,
    }

    # When sort_by is 'citations', override ranking by citation count.
    # When sort_by is 'relevance' (default), omit sort so OpenAlex uses
    # its built-in relevance_score for the search query — best for semantic match.
    if sort_by == "citations":
        params["sort"] = "cited_by_count:desc"
    
    # Polite pool requires email
    headers = {"mailto": "ideatracker@example.com"}
    if OPENALEX_KEY:
        params["api_key"] = OPENALEX_KEY
        
    try:
        response = requests.get(url, params=params, headers=headers, timeout=10)
        response.raise_for_status()
        data = response.json()
        return data.get("results", [])
    except Exception as e:
        print(f"OpenAlex API error: {e}")
        return []

def search_arxiv(query: str, limit: int = 10) -> list:
    """Helper to query ArXiv API using the arxiv library"""
    try:
        client = arxiv.Client()
        search = arxiv.Search(
            query=query,
            max_results=limit,
            sort_by=arxiv.SortCriterion.Relevance
        )
        results = []
        for r in client.results(search):
            results.append({
                "id": f"arxiv:{r.get_short_id()}",
                "title": r.title,
                "url": r.entry_id,
                "abstract": r.summary,
                "authors": [a.name for a in r.authors],
                "year": r.published.year,
                "venue": "ArXiv",
            })
        return results
    except Exception as e:
        print(f"ArXiv API error: {e}")
        return []

def _normalize_title(title: str) -> str:
    """Lowercase and strip punctuation for deduplication comparison."""
    return re.sub(r'[^a-z0-9 ]', '', (title or '').lower()).strip()


def hybrid_search(query: str, offset: int = 0, limit: int = 10, sort_by: str = "relevance") -> list:
    """Unified search: queries OpenAlex, falls back to ArXiv, returns standardized paper dicts.
    sort_by: 'relevance' (default, best semantic match) or 'citations' (ranked by citation count).
    """
    results = []
    try:
        results_data = search_openalex(query, offset=offset, limit=limit, sort_by=sort_by)
        if not results_data:
            print("OpenAlex search returned no results, falling back to ArXiv...")
            results_data = search_arxiv(query, limit=limit)
            
        for r in results_data:
            # Check if it's already an ArXiv formatted dict
            if "id" in r and str(r.get("id")).startswith("arxiv:"):
                paper_dict = r
            else:
                # Format OpenAlex result
                paper_url = r.get("doi")
                if not paper_url and r.get("primary_location"):
                    paper_url = r.get("primary_location").get("landing_page_url", "")
                
                authors = [auth.get('author', {}).get('display_name', '') for auth in r.get('authorships', [])]
                
                venue = ""
                if r.get("primary_location"):
                    source = r.get("primary_location").get("source")
                    if source:
                        venue = source.get("display_name", "")
                    if not venue:
                        venue = r.get("primary_location").get("raw_source_name", "")
                
                abstract_inv = r.get("abstract_inverted_index", {})
                abstract = reconstruct_abstract(abstract_inv)
                
                # OpenAlex IDs look like 'https://openalex.org/W2122410182'
                oa_id = r.get("id", "").split("/")[-1]
                
                paper_dict = {
                    "id": f"openalex:{oa_id}",
                    "title": r.get('title', ''),
                    "url": paper_url or "",
                    "abstract": abstract,
                    "authors": authors,
                    "year": r.get('publication_year', 0),
                    "venue": venue,
                    "cited_by_count": r.get('cited_by_count', 0),  # Issue 2: expose citation count
                }
            results.append(paper_dict)
    except Exception as e:
        print(f"Hybrid search error: {e}")

    # Skip title-only papers — without an abstract the LLM has nothing to
    # ground a citation against, and ingesting them just clutters the graph.
    # We require at least a minimal abstract (>= 30 chars after stripping) so
    # we don't accept garbage like "." or "N/A".
    def _has_usable_abstract(p: dict) -> bool:
        abs_text = (p.get("abstract") or "").strip()
        return len(abs_text) >= 30

    results = [p for p in results if _has_usable_abstract(p)]

    # Issue 7: Deduplicate by normalized title to catch same paper from different sources
    seen_titles = set()
    deduped = []
    for p in results:
        norm = _normalize_title(p.get('title', ''))
        if norm and norm not in seen_titles:
            seen_titles.add(norm)
            deduped.append(p)
    return deduped

# ---------------------------------------------------------------------------
# Helper: fetch paper abstract
# ---------------------------------------------------------------------------
def fetch_article_abstract(identifier: str, graph=None) -> str:
    """Fetch abstract from OpenAlex or ArXiv based on identifier.
    
    Args:
        identifier: Paper ID (arxiv:..., openalex:..., etc.)
        graph: Optional UserKnowledgeGraph instance for cache lookup.
    """
    # Issue 5: Check KG cache first before hitting the API
    if graph:
        try:
            node = graph.get_node(identifier)
            if node:
                cached_abstract = node.get("abstract", "")
                if cached_abstract:
                    title = node.get("title", identifier)
                    url = node.get("url", "")
                    venue = node.get("venue", "KnowledgeGraph")
                    authors = node.get("authors") or []
                    year = node.get("year") or ""
                    authors_str = ", ".join(authors) if authors else ""
                    return f"Source: {venue}\nTitle: {title}\nAuthors: {authors_str}\nYear: {year}\nURL: {url}\nAbstract: {cached_abstract}"
        except Exception:
            pass  # Proceed to API if KG lookup fails

    # 1. ArXiv fallback checking
    if "arxiv" in identifier.lower() or "arxiv.org" in identifier.lower():
        arxiv_id = identifier.replace("arxiv:", "").split("/")[-1]
        try:
            client = arxiv.Client()
            search = arxiv.Search(id_list=[arxiv_id])
            r = next(client.results(search))
            title = r.title
            url = r.entry_id
            abstract = r.summary
            authors_list = [str(a) for a in (r.authors or [])]
            year_val = r.published.year if hasattr(r, 'published') and r.published else ""
            authors_str = ", ".join(authors_list)
            return f"Source: ArXiv\nTitle: {title}\nAuthors: {authors_str}\nYear: {year_val}\nURL: {url}\nAbstract: {abstract}"
        except Exception as e:
            return f"Source: ArXiv\nTitle: {identifier}\nAuthors: \nYear: \nURL: N/A\nAbstract: (Error fetching ArXiv content: {e})"

    # 2. Default to OpenAlex
    oa_id = identifier.replace("openalex:", "").replace("s2:", "") # Cleanup old s2 references if any
    url = f"https://api.openalex.org/works/{oa_id}"
    params = {}
    if OPENALEX_KEY:
        params["api_key"] = OPENALEX_KEY

    headers = {"mailto": "ideatracker@example.com"}

    try:
        response = requests.get(url, params=params, headers=headers, timeout=10)
        response.raise_for_status()
        data = response.json()

        title = data.get("title", identifier)
        abstract_inv = data.get("abstract_inverted_index", {})
        abstract = reconstruct_abstract(abstract_inv) or "(No abstract available)"

        paper_url = data.get("doi")
        if not paper_url and data.get("primary_location"):
            paper_url = data.get("primary_location").get("landing_page_url", "")

        venue = "OpenAlex"
        if data.get("primary_location"):
            source = data.get("primary_location").get("source")
            if source:
                venue = source.get("display_name", "OpenAlex")
            if not venue or venue == "OpenAlex":
                venue = data.get("primary_location").get("raw_source_name", "OpenAlex")

        authorships = data.get("authorships", [])
        authors_list = [
            a.get("author", {}).get("display_name", "")
            for a in authorships
            if a.get("author", {}).get("display_name")
        ]
        year_val = data.get("publication_year") or ""
        authors_str = ", ".join(authors_list)

        return f"Source: {venue}\nTitle: {title}\nAuthors: {authors_str}\nYear: {year_val}\nURL: {paper_url}\nAbstract: {abstract}"
    except Exception as e:
        print(f"Error fetching article abstract for {identifier}: {e}")
        return f"Source: OpenAlex\nTitle: {identifier}\nAuthors: \nYear: \nURL: N/A\nAbstract: (Content unavailable)"
