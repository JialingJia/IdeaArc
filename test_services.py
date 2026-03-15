import sys
sys.path.append('backend')
from services.search_service import hybrid_search
print("Testing hybrid_search...")
try:
    results = hybrid_search("artificial intelligence")
    print(f"Got {len(results)} results")
except Exception as e:
    print(f"Failed: {e}")
