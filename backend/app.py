import os
from flask import Flask, jsonify, request
from flask_cors import CORS
from dotenv import load_dotenv

# Load environment variables
load_dotenv()

# Initialize Flask app
app = Flask(__name__)
# Sites that may use this backend, separated by commas. Requests from anywhere else,
# such as a fork's own site, are refused, so they can't spend this server's API keys.
# Left empty, every site may use it (local development).
ALLOWED_ORIGINS = [o.strip().rstrip('/') for o in os.environ.get('ALLOWED_ORIGINS', '').split(',') if o.strip()]

# Enable CORS for all API endpoints
CORS(app, resources={r"/api/*": {"origins": ALLOWED_ORIGINS or "*"}})

@app.before_request
def _only_allowed_sites():
    if not ALLOWED_ORIGINS or request.method == 'OPTIONS' or request.path == '/api/health':
        return None
    if request.headers.get('Origin') not in ALLOWED_ORIGINS:
        return jsonify({'error': 'This site is not allowed to use this backend'}), 403

# Register auth middleware (sets g.uid on every /api/* request)
from middleware.auth import setup_auth_middleware
setup_auth_middleware(app)

# Import core dependencies
from knowledge_graph import get_user_graph
from services.graph_service import * # Initialize threaded graph hooks

# Import and register Blueprints
from api.routes_search import search_bp
from api.routes_graph import graph_bp
from api.routes_agent import agent_bp
from api.routes_seed import seed_bp
app.register_blueprint(search_bp, url_prefix='/api/academic-search')
app.register_blueprint(graph_bp, url_prefix='/api/graph')
app.register_blueprint(agent_bp, url_prefix='/api/agent')
app.register_blueprint(seed_bp, url_prefix='/api/seed')

# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------
@app.route('/api/health', methods=['GET'])
def health_check():
    graph = get_user_graph()  # Uses DEFAULT_UID for local dev
    return jsonify({"status": "ok", "graph": graph.stats()}), 200

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5001))
    app.run(host='0.0.0.0', port=port, debug=True)
