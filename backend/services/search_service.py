import os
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

def search_openalex(query: str, offset: int = 0, limit: int = 10) -> list:
    """Helper to query OpenAlex API"""
    url = "https://api.openalex.org/works"
    page = math.floor(offset / limit) + 1
    params = {
        "search": query,
        "per-page": limit,
        "page": page,
    }
    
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

def hybrid_search(query: str, offset: int = 0, limit: int = 10) -> list:
    """Unified search: queries OpenAlex, falls back to ArXiv, returns standardized paper dicts."""
    results = []
    try:
        results_data = search_openalex(query, offset=offset, limit=limit)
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
                }
            results.append(paper_dict)
    except Exception as e:
        print(f"Hybrid search error: {e}")
    return results

# ---------------------------------------------------------------------------
# Helper: fetch paper abstract
# ---------------------------------------------------------------------------
def fetch_article_abstract(identifier: str) -> str:
    """Fetch abstract from OpenAlex or ArXiv based on identifier."""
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
            return f"Source: ArXiv\nTitle: {title}\nURL: {url}\nAbstract: {abstract}"
        except Exception as e:
            return f"Source: ArXiv\nTitle: {identifier}\nURL: N/A\nAbstract: (Error fetching ArXiv content: {e})"
            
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
            
        return f"Source: {venue}\nTitle: {title}\nURL: {paper_url}\nAbstract: {abstract}"
    except Exception as e:
        print(f"Error fetching article abstract for {identifier}: {e}")
        return f"Source: OpenAlex\nTitle: {identifier}\nURL: N/A\nAbstract: (Content unavailable)"
