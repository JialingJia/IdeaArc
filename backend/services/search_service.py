import os
import re
import unicodedata
import requests
import arxiv
import math
import threading
import time
from typing import List, Dict

# Load OpenAlex API key from environment
OPENALEX_KEY = os.environ.get("OpenAlex_Key")

# Load Exa API key (Layer 2 full-text fetch). Optional: when unset, the
# full-text layer degrades gracefully to abstract-only.
EXA_KEY = os.environ.get("EXA_API_KEY")

# Semantic Scholar Graph API (free keyless pool). Not used for search, only to
# look up papers attached earlier under an `s2:` id.
S2_API = "https://api.semanticscholar.org/graph/v1"
S2_FIELDS = "title,abstract,authors,year,venue,journal,citationCount,externalIds,url"

# Default number of candidates a search returns. This is a request ceiling —
# the abstract filter and title dedup below often trim the actual count lower.
DEFAULT_SEARCH_LIMIT = 8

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

def search_openalex(query: str, offset: int = 0, limit: int = DEFAULT_SEARCH_LIMIT, sort_by: str = "relevance") -> list:
    """Helper to query OpenAlex API"""
    url = "https://api.openalex.org/works"
    # Callers page in steps of `limit` (offset = k * limit), so this is exact.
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

def search_arxiv(query: str, limit: int = DEFAULT_SEARCH_LIMIT) -> list:
    """Helper to query ArXiv API using the arxiv library"""
    try:
        # Explicit client config: the default Client uses page_size=100 and
        # num_retries=3, so a failing query (ArXiv 503s on long natural-language
        # blobs) blocked the request thread for minutes. Fetch only what we
        # need and fail fast — callers treat an empty list as a soft miss.
        client = arxiv.Client(page_size=min(limit, 20), delay_seconds=1, num_retries=1)
        # ArXiv's query parser is keyword-oriented; very long free-text queries
        # reliably 503. Trim at a word boundary.
        if len(query) > 150:
            query = query[:150].rsplit(" ", 1)[0]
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

# ---------------------------------------------------------------------------
# Semantic Scholar Helpers
# ---------------------------------------------------------------------------
# Several agent threads can search at once; space S2 requests out globally
# (~1 request/second) so we don't add to the shared pool's throttling.
_S2_MIN_INTERVAL = 1.05
_s2_lock = threading.Lock()
_s2_last_call = 0.0


def _s2_get(path: str, params: dict, timeout: float = 10) -> dict:
    """GET an S2 Graph API path, throttled, with one retry on HTTP 429."""
    global _s2_last_call
    for attempt in range(2):
        with _s2_lock:
            wait = _S2_MIN_INTERVAL - (time.monotonic() - _s2_last_call)
            if wait > 0:
                time.sleep(wait)
            _s2_last_call = time.monotonic()
        response = requests.get(f"{S2_API}{path}", params=params, timeout=timeout)
        if response.status_code == 429 and attempt == 0:
            time.sleep(1.5)
            continue
        response.raise_for_status()
        return response.json()
    return {}


def _format_s2_paper(r: dict) -> dict:
    """Map an S2 paper record onto the standard paper dict used everywhere else."""
    ext = r.get("externalIds") or {}
    if ext.get("DOI"):
        paper_url = f"https://doi.org/{ext['DOI']}"
    elif ext.get("ArXiv"):
        paper_url = f"https://arxiv.org/abs/{ext['ArXiv']}"
    else:
        paper_url = r.get("url") or ""
    return {
        "id": f"s2:{r.get('paperId', '')}",
        "title": r.get("title") or "",
        "url": paper_url,
        "abstract": r.get("abstract") or "",
        "authors": [a.get("name", "") for a in (r.get("authors") or []) if a.get("name")],
        "year": r.get("year") or 0,
        # Leave venue empty when S2 has none, so the UI never shows the
        # search source as if it were the publication venue.
        "venue": r.get("venue") or (r.get("journal") or {}).get("name") or "",
        "cited_by_count": r.get("citationCount") or 0,
    }


def _format_openalex_work(r: dict) -> dict:
    """Map an OpenAlex work onto the standard paper dict."""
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

    # OpenAlex IDs look like 'https://openalex.org/W2122410182'
    oa_id = r.get("id", "").split("/")[-1]
    return {
        "id": f"openalex:{oa_id}",
        "title": r.get('title', ''),
        "url": paper_url or "",
        "abstract": reconstruct_abstract(r.get("abstract_inverted_index", {})),
        "authors": authors,
        "year": r.get('publication_year', 0),
        "venue": venue,
        "cited_by_count": r.get('cited_by_count', 0),
    }


def _doi_key(p: dict) -> str:
    url = (p.get("url") or "").lower()
    return url.split("doi.org/")[-1].strip() if "doi.org/" in url else ""


def _normalize_title(title: str) -> str:
    """Lowercase and strip punctuation for deduplication comparison."""
    return re.sub(r'[^a-z0-9 ]', '', (title or '').lower()).strip()


# ---------------------------------------------------------------------------
# Identifier lookup, abstract backfill and title fallback
# ---------------------------------------------------------------------------
# Why these exist: OpenAlex omits abstracts for some publishers (notably
# Elsevier since late 2022). When an arXiv preprint is merged with such a
# journal version, the OpenAlex record has no abstract and the abstract filter
# in hybrid_search_page used to drop it, even when it ranked first. Very recent
# arXiv papers may also not be in OpenAlex yet, and arXiv/DOI identifiers or
# URLs pasted as a query were sent to OpenAlex as free text.

ARXIV_API = "https://export.arxiv.org/api/query"
_ATOM = "{http://www.w3.org/2005/Atom}"
_ARXIV_NS = "{http://arxiv.org/schemas/atom}"

_ARXIV_NEW_ID = r"\d{4}\.\d{4,5}"
_ARXIV_OLD_ID = r"[a-z][a-z\-]+(?:\.[A-Za-z]{2})?/\d{7}"
_ARXIV_ID_RE = re.compile(rf"^(?:arxiv:\s*)?({_ARXIV_NEW_ID}|{_ARXIV_OLD_ID})(?:v\d+)?$", re.I)
_ARXIV_URL_RE = re.compile(rf"arxiv\.org/(?:abs|pdf|html)/({_ARXIV_NEW_ID}|{_ARXIV_OLD_ID})(?:v\d+)?", re.I)
_ARXIV_DOI_RE = re.compile(rf"10\.48550/arxiv\.({_ARXIV_NEW_ID}|{_ARXIV_OLD_ID})(?:v\d+)?", re.I)
_DOI_RE = re.compile(r"^(?:doi:\s*|https?://(?:dx\.)?doi\.org/)?(10\.\d{4,9}/\S+)$", re.I)


def parse_paper_identifier(query: str):
    """('arxiv', id) or ('doi', doi) when the whole query is an identifier or
    its URL, else None. arXiv DOIs (10.48550/arXiv.X) count as arXiv ids."""
    q = (query or "").strip().rstrip("/.")
    if not q or " " in q:
        return None
    m = _ARXIV_ID_RE.match(q) or _ARXIV_URL_RE.search(q) or _ARXIV_DOI_RE.search(q)
    if m:
        return ("arxiv", m.group(1))
    m = _DOI_RE.match(q)
    if m:
        return ("doi", m.group(1))
    return None


def _openalex_arxiv_id(work: dict):
    """The arXiv id among an OpenAlex work's locations / ids, if any."""
    urls = [work.get("doi") or ""]
    urls += [(loc or {}).get("landing_page_url") or "" for loc in work.get("locations") or []]
    for u in urls:
        m = _ARXIV_URL_RE.search(u) or _ARXIV_DOI_RE.search(u)
        if m:
            return m.group(1)
    return None


def _arxiv_query(params: dict, timeout: float = 8) -> list:
    """Call the arXiv Atom API directly (bounded timeout, no retries) and return
    standard paper dicts. Soft-fails to []."""
    import xml.etree.ElementTree as ET
    try:
        response = requests.get(ARXIV_API, params=params, timeout=timeout,
                                headers={"User-Agent": "IdeaTracker/1.0"})
        response.raise_for_status()
        root = ET.fromstring(response.content)
    except Exception as e:
        print(f"ArXiv API error: {e}")
        return []
    out = []
    for entry in root.findall(f"{_ATOM}entry"):
        entry_id = (entry.findtext(f"{_ATOM}id") or "").strip()
        m = _ARXIV_URL_RE.search(entry_id)
        if not m:  # arXiv reports bad ids as an "Error" entry
            continue
        published = entry.findtext(f"{_ATOM}published") or ""
        out.append({
            "id": f"arxiv:{m.group(1)}",
            "title": " ".join((entry.findtext(f"{_ATOM}title") or "").split()),
            "url": f"https://arxiv.org/abs/{m.group(1)}",
            "abstract": " ".join((entry.findtext(f"{_ATOM}summary") or "").split()),
            "authors": [(a.findtext(f"{_ATOM}name") or "").strip() for a in entry.findall(f"{_ATOM}author")],
            "year": int(published[:4]) if published[:4].isdigit() else 0,
            "venue": (entry.findtext(f"{_ARXIV_NS}journal_ref") or "").strip() or "ArXiv",
            "cited_by_count": 0,
        })
    return out


def fetch_arxiv_by_ids(ids: list) -> dict:
    """{arxiv_id: paper dict} for the given ids, in one arXiv request."""
    ids = [i for i in dict.fromkeys(ids) if i]
    if not ids:
        return {}
    papers = _arxiv_query({"id_list": ",".join(ids), "max_results": len(ids)})
    return {p["id"][len("arxiv:"):]: p for p in papers}


def search_arxiv_title(title: str, limit: int = 3) -> list:
    """arXiv papers whose title contains `title` as a phrase."""
    phrase = " ".join(re.sub(r"[^\w\s]", " ", title).split())
    if not phrase:
        return []
    return _arxiv_query({"search_query": f'ti:"{phrase}"', "max_results": limit,
                         "sortBy": "relevance"})


def _s2_abstracts_by_doi(dois: list) -> dict:
    """{doi(lowercase): abstract} via one Semantic Scholar batch request.
    The keyless pool often answers 429; that just yields {}."""
    global _s2_last_call
    dois = [d for d in dict.fromkeys(dois) if d]
    if not dois:
        return {}
    try:
        with _s2_lock:
            wait = _S2_MIN_INTERVAL - (time.monotonic() - _s2_last_call)
            if wait > 0:
                time.sleep(wait)
            _s2_last_call = time.monotonic()
        response = requests.post(f"{S2_API}/paper/batch", params={"fields": "abstract,externalIds"},
                                 json={"ids": [f"DOI:{d}" for d in dois]}, timeout=6)
        if response.status_code == 400:  # "No valid paper ids": S2 knows none of them
            return {}
        response.raise_for_status()
        out = {}
        for r in response.json() or []:
            doi = ((r or {}).get("externalIds") or {}).get("DOI")
            if doi and r.get("abstract"):
                out[doi.lower()] = r["abstract"]
        return out
    except Exception as e:
        print(f"S2 abstract backfill skipped: {e}")
        return {}


def format_openalex_works(raw: list) -> list:
    """Format OpenAlex works, filling abstracts OpenAlex lacks: from arXiv for
    works with an arXiv version, then from Semantic Scholar by DOI."""
    papers = [_format_openalex_work(r) for r in raw]
    missing = [(p, r) for p, r in zip(papers, raw) if len((p.get("abstract") or "").strip()) < 30]
    if not missing:
        return papers

    arxiv_ids = {id(p): _openalex_arxiv_id(r) for p, r in missing}
    found = fetch_arxiv_by_ids([a for a in arxiv_ids.values() if a])
    still_missing = []
    for p, r in missing:
        ax = found.get(arxiv_ids[id(p)] or "")
        if ax and ax.get("abstract"):
            p["abstract"] = ax["abstract"]
            if not p.get("url"):
                p["url"] = ax["url"]
        else:
            still_missing.append(p)

    dois = {id(p): _doi_key(p) for p in still_missing}
    if any(dois.values()):
        s2 = _s2_abstracts_by_doi(list(dois.values()))
        for p in still_missing:
            if s2.get(dois[id(p)]):
                p["abstract"] = s2[dois[id(p)]]
    return papers


def lookup_paper_identifier(kind: str, value: str) -> list:
    """Resolve an arXiv id or DOI to [paper] (or []). OpenAlex first, so the
    id matches what a text search would return; then arXiv / Semantic Scholar
    for works OpenAlex has not indexed yet."""
    doi = f"10.48550/arxiv.{value}" if kind == "arxiv" else value
    params = {"api_key": OPENALEX_KEY} if OPENALEX_KEY else {}
    try:
        response = requests.get(f"https://api.openalex.org/works/doi:{doi}", params=params,
                                headers={"mailto": "ideatracker@example.com"}, timeout=10)
        if response.status_code == 200:
            return format_openalex_works([response.json()])
    except Exception as e:
        print(f"OpenAlex identifier lookup error: {e}")

    if kind == "arxiv":
        return list(fetch_arxiv_by_ids([value]).values())
    try:
        return [_format_s2_paper(_s2_get(f"/paper/DOI:{value}", {"fields": S2_FIELDS}))]
    except Exception as e:
        print(f"S2 DOI lookup error: {e}")
        return []


def _title_tokens(s: str) -> list:
    return re.findall(r"[a-z0-9]+", (s or "").lower())


def _matches_title(query: str, title: str, min_coverage: float = 0.9) -> bool:
    """True when (nearly) every query word appears in the title and the query
    is a substantial part of it — i.e. the user typed this paper's title."""
    q, t = _title_tokens(query), set(_title_tokens(title))
    if not q or not t:
        return False
    coverage = sum(1 for w in q if w in t) / len(q)
    return coverage >= min_coverage and len(set(q)) / len(t) >= 0.5


def _looks_like_title(query: str) -> bool:
    """Queries worth a title-phrase lookup: several words, not a paragraph."""
    return 4 <= len(_title_tokens(query)) <= 30


def find_framework_source_candidates(surname: str, year: int, keywords: list, limit: int = 5) -> list:
    """Candidate source works for a named theoretical framework: works whose author
    list contains `surname`, published within +/-2 years of `year`, with at least
    one of `keywords` in the title, most-cited first. Returns standardized paper
    dicts (abstract may be empty — foundational books often have none)."""
    params = {
        "filter": f"raw_author_name.search:{surname},publication_year:{year - 2}-{year + 2}",
        "search": " ".join(keywords),
        "sort": "cited_by_count:desc",
        "per-page": 25,
    }
    if OPENALEX_KEY:
        params["api_key"] = OPENALEX_KEY
    try:
        response = requests.get("https://api.openalex.org/works", params=params,
                                headers={"mailto": "ideatracker@example.com"}, timeout=10)
        response.raise_for_status()
        works = response.json().get("results", [])
    except Exception as e:
        print(f"Framework source lookup error: {e}")
        return []

    def _ascii(s: str) -> str:
        return unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()

    out = []
    for r in works:
        authors = [(a.get("author") or {}).get("display_name", "") for a in r.get("authorships", [])]
        surnames = [_ascii(a).split()[-1] for a in authors if _ascii(a).split()]
        title = r.get("title") or ""
        if _ascii(surname) not in surnames:
            continue
        if keywords and not any(k in _ascii(title) for k in keywords):
            continue
        venue = ""
        loc = r.get("primary_location") or {}
        if loc.get("source"):
            venue = loc["source"].get("display_name", "")
        out.append({
            "id": f"openalex:{r.get('id', '').split('/')[-1]}",
            "title": title,
            "url": r.get("doi") or loc.get("landing_page_url") or "",
            "abstract": reconstruct_abstract(r.get("abstract_inverted_index") or {}),
            "authors": authors,
            "year": r.get("publication_year", 0),
            "venue": venue,
            "cited_by_count": r.get("cited_by_count", 0),
        })
        if len(out) >= limit:
            break
    return out


_WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php"
# Wikimedia asks API clients to identify themselves with contact details; set
# WIKIPEDIA_CONTACT (an email or URL) in .env to add it to the User-Agent.
_WIKIPEDIA_HEADERS = {"User-Agent": "IdeaTracker/1.0 (research ideation prototype"
                      + (f"; {os.environ['WIKIPEDIA_CONTACT']}" if os.environ.get("WIKIPEDIA_CONTACT") else "")
                      + ")"}


class WikipediaRateLimited(Exception):
    """Wikipedia answered 429; callers should stop issuing requests for now."""


def find_wikipedia_framework_article(name: str, surname: str, keywords: list):
    """A DEDICATED English Wikipedia article for a named framework, or None.

    Fallback grounding for frameworks whose original publication OpenAlex does not
    surface (often older books). Accepts a search hit only when its title contains
    most of the framework's topical keywords AND the article intro (or title) names
    the framework's author, so broad topic articles and unrelated hits are rejected.
    One API request (search + intros together). Call sequentially: Wikipedia
    rate-limits parallel anonymous clients; raises WikipediaRateLimited on 429.
    Returns a standardized paper-like dict (venue "Wikipedia").
    """
    if not keywords or not surname:
        return None

    def _stem(w: str) -> str:
        return w[:-1] if w.endswith("s") and len(w) > 3 else w

    def _ascii(s: str) -> str:
        return unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()

    stems = {_stem(k) for k in keywords}
    try:
        response = requests.get(_WIKIPEDIA_API, headers=_WIKIPEDIA_HEADERS, timeout=10, params={
            "action": "query", "generator": "search", "gsrsearch": name, "gsrlimit": 3,
            "prop": "extracts|info", "exintro": 1, "explaintext": 1, "exlimit": 3,
            "inprop": "url", "format": "json",
        })
        if response.status_code == 429:
            raise WikipediaRateLimited()
        response.raise_for_status()
        pages = sorted(response.json().get("query", {}).get("pages", {}).values(),
                       key=lambda pg: pg.get("index", 99))
    except WikipediaRateLimited:
        raise
    except Exception as e:
        print(f"Wikipedia framework lookup error: {e}")
        return None
    for page in pages:
        title = page.get("title", "")
        title_stems = {_stem(w) for w in re.findall(r"[a-z]+", _ascii(title))}
        if len(stems & title_stems) / len(stems) < 0.6:
            continue
        intro = page.get("extract") or ""
        if _ascii(surname) not in _ascii(f"{title} {intro}"):
            continue
        return {
            "id": f"wikipedia:{page.get('pageid')}",
            "title": title,
            "url": page.get("fullurl", ""),
            "abstract": intro[:1500],
            "authors": [],
            "year": None,
            "venue": "Wikipedia",
            "cited_by_count": 0,
        }
    return None


def hybrid_search_page(query: str, offset: int = 0, limit: int = DEFAULT_SEARCH_LIMIT, sort_by: str = "relevance",
                       title_fallback: bool = True) -> tuple:
    """One page of the OpenAlex search, for scroll pagination.

    Returns (results, has_more), where has_more is True while OpenAlex still
    filled its page. Semantic Scholar is not queried: its keyless pool answers
    429 almost every time, which only added latency.

    ArXiv is used only as a first-page fallback when OpenAlex is empty: it
    does not page here, so later pages would just repeat it.

    Also on the first page:
    - a query that is an arXiv id / DOI (or their URLs) resolves directly;
    - a query that looks like a paper title, with no OpenAlex result matching
      it, is tried as an arXiv title phrase (for papers OpenAlex lacks), and a
      result matching the typed title is moved to the top.
    Works OpenAlex has without an abstract get one from arXiv / S2 when possible.
    """
    if offset == 0:
        ident = parse_paper_identifier(query)
        if ident:
            found = [p for p in lookup_paper_identifier(*ident)
                     if len((p.get("abstract") or "").strip()) >= 30]
            if found:
                return found, False

    results, has_more = [], False
    try:
        oa_raw = search_openalex(query, offset, limit, sort_by)
        results = format_openalex_works(oa_raw)
        has_more = len(oa_raw) >= limit

        if not results and offset == 0:
            print("OpenAlex returned no results, falling back to ArXiv...")
            results = search_arxiv(query, limit=limit)

        if offset == 0 and title_fallback and sort_by == "relevance" and _looks_like_title(query):
            exact = [p for p in results if _matches_title(query, p.get("title", ""))]
            if not exact:
                exact = [p for p in search_arxiv_title(query) if _matches_title(query, p.get("title", ""))][:1]
            if exact:
                rest = [p for p in results if p not in exact]
                results = exact + rest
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

    # Deduplicate the same paper across sources: by DOI first, then normalized title.
    seen_dois, seen_titles = set(), set()
    deduped = []
    for p in results:
        doi = _doi_key(p)
        norm = _normalize_title(p.get('title', ''))
        if not norm or norm in seen_titles or (doi and doi in seen_dois):
            continue
        seen_titles.add(norm)
        if doi:
            seen_dois.add(doi)
        deduped.append(p)

    if sort_by == "citations":
        deduped.sort(key=lambda p: p.get("cited_by_count") or 0, reverse=True)
    return deduped, has_more


def hybrid_search(query: str, offset: int = 0, limit: int = DEFAULT_SEARCH_LIMIT, sort_by: str = "relevance") -> list:
    """Search OpenAlex, with ArXiv as the fallback when it comes back empty.
    Returns standardized paper dicts, deduplicated and capped at `limit`.
    sort_by: 'relevance' (default, best semantic match) or 'citations' (ranked by citation count).
    """
    # Agent queries are free-form descriptions, not typed titles: skip the
    # arXiv title-phrase lookup to save a round trip.
    results, _ = hybrid_search_page(query, offset=offset, limit=limit, sort_by=sort_by, title_fallback=False)
    return results[:limit]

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

    # 2. Semantic Scholar IDs
    if identifier.lower().startswith("s2:"):
        try:
            p = _format_s2_paper(_s2_get(f"/paper/{identifier[3:]}", {"fields": S2_FIELDS}))
            return (f"Source: {p['venue'] or 'Semantic Scholar'}\nTitle: {p['title'] or identifier}\nAuthors: {', '.join(p['authors'])}\n"
                    f"Year: {p['year'] or ''}\nURL: {p['url'] or 'N/A'}\nAbstract: {p['abstract'] or '(No abstract available)'}")
        except Exception as e:
            print(f"Error fetching S2 abstract for {identifier}: {e}")
            return f"Source: Semantic Scholar\nTitle: {identifier}\nAuthors: \nYear: \nURL: N/A\nAbstract: (Content unavailable)"

    # 3. Default to OpenAlex (also resolves 'doi:10.x/...' ids, which OpenAlex accepts directly)
    oa_id = identifier.replace("openalex:", "")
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
        # format_openalex_works fills abstracts OpenAlex withholds (arXiv / S2).
        abstract = format_openalex_works([data])[0].get("abstract") or "(No abstract available)"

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


# ---------------------------------------------------------------------------
# Layer 2: full-text fetch via Exa
# ---------------------------------------------------------------------------
def fetch_article_fulltext(
    identifier: str,
    url: str = "",
    title: str = "",
    graph=None,
    char_budget: int = 6000,
) -> dict:
    """Layer 2 enrichment: fetch full body text + query-relevant highlights via Exa.

    Layer 1 (OpenAlex/ArXiv) gives structured metadata + an abstract; this layer
    pulls the actual document body so an agent can ground claims on more than a
    ~200-word abstract.

    Returns a dict: {"text": <full text, truncated to char_budget>,
                      "highlights": [<passage>, ...], "source_url": <url>}.
    Returns {} when Exa is unavailable or nothing is found, so callers can
    silently fall back to abstract-only behaviour.

    Args:
        identifier: Paper node id (used for KG caching).
        url:        Resolvable landing page / DOI URL to fetch directly.
        title:      Paper title, used to locate the doc when no url is given.
        graph:      Optional UserKnowledgeGraph for read-through / write-back cache.
        char_budget: Max characters of full text to keep (bounds prompt size).
    """
    # 1. Read-through cache: return previously fetched full text if present.
    if graph:
        try:
            node = graph.get_node(identifier)
            if node and node.get("fulltext"):
                return {
                    "text": node.get("fulltext", ""),
                    "highlights": node.get("highlights") or [],
                    "source_url": node.get("url", url),
                }
        except Exception:
            pass  # Fall through to a live fetch if the cache lookup fails.

    # 2. No key → degrade gracefully to abstract-only.
    if not EXA_KEY:
        return {}

    try:
        from exa_py import Exa  # Imported lazily so the dep is optional.
        exa = Exa(EXA_KEY)

        highlights_opts = {"num_sentences": 3, "highlights_per_url": 5}
        if title:
            highlights_opts["query"] = title

        result = None
        if url:
            # Prefer fetching the exact document we already have a URL for.
            result = exa.get_contents([url], text=True, highlights=highlights_opts)
        elif title:
            # Otherwise locate the doc by title, then pull its contents.
            result = exa.search_and_contents(
                title, text=True, highlights=highlights_opts, num_results=1
            )

        docs = getattr(result, "results", None) if result else None
        if not docs:
            return {}

        doc = docs[0]
        text = (getattr(doc, "text", "") or "")[:char_budget]
        highlights = list(getattr(doc, "highlights", None) or [])
        source_url = getattr(doc, "url", None) or url

        if not text and not highlights:
            return {}

        payload = {"text": text, "highlights": highlights, "source_url": source_url}
        print(
            f"[Exa] full-text OK for {identifier}: "
            f"{len(text)} chars, {len(highlights)} highlights, url={source_url}"
        )

        # 3. Write-through cache so repeated elaborations don't re-hit Exa.
        if graph:
            try:
                graph.update_node(
                    identifier, fulltext=text, highlights=highlights
                )
            except Exception:
                pass

        return payload
    except Exception as e:
        print(f"Exa full-text fetch failed for {identifier}: {e}")
        return {}
