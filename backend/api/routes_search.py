from flask import Blueprint, request, jsonify
from services.search_service import hybrid_search

search_bp = Blueprint('search_bp', __name__)

@search_bp.route('', methods=['POST'])
def academic_search():
    data = request.json
    query = data.get('query', '')
    offset = data.get('offset', 0)
    if not query:
        return jsonify({"results": []})
    results = []
    try:
        results = hybrid_search(query, offset=offset, limit=10)
    except Exception as e:
        print(f"Academic search error: {e}")
    return jsonify({"results": results})
