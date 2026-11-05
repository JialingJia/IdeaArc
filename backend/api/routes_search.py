from flask import Blueprint, request, jsonify
from services.search_service import hybrid_search_page, DEFAULT_SEARCH_LIMIT

search_bp = Blueprint('search_bp', __name__)

# Upper bound so a client-supplied limit can't trigger huge/expensive searches.
MAX_SEARCH_LIMIT = 30

@search_bp.route('', methods=['POST'])
def academic_search():
    data = request.json
    query = data.get('query', '')
    offset = data.get('offset', 0)
    sort_by = data.get('sort_by', 'relevance')  # 'relevance' | 'citations'
    # Optional client override, clamped to [1, MAX_SEARCH_LIMIT].
    try:
        limit = int(data.get('limit', DEFAULT_SEARCH_LIMIT))
    except (TypeError, ValueError):
        limit = DEFAULT_SEARCH_LIMIT
    limit = max(1, min(limit, MAX_SEARCH_LIMIT))
    try:
        offset = max(0, int(offset))
    except (TypeError, ValueError):
        offset = 0
    if not query:
        return jsonify({"results": [], "hasMore": False})
    results, has_more = [], False
    try:
        results, has_more = hybrid_search_page(query, offset=offset, limit=limit, sort_by=sort_by)
    except Exception as e:
        print(f"Academic search error: {e}")
    # hasMore tells the client whether to request offset + limit next; a page can
    # be short (filtered, deduplicated) and still have more after it.
    return jsonify({"results": results, "hasMore": has_more})
