"""
Firebase Auth middleware for the Flask backend.

When FIREBASE_AUTH_ENABLED=true (set in .env), all /api/* endpoints require
a valid Firebase ID token in the Authorization: Bearer <token> header.
The decoded user's UID is stored in flask.g.uid for downstream services.

When auth is disabled (default for local dev), all requests get the
DEFAULT_UID from knowledge_graph.py so the app continues to work without
any Firebase project setup.
"""

import os
import functools
from flask import request, g, jsonify

# Lazy-initialized Firebase app — only loaded when auth is actually enabled
_firebase_app = None
_auth_module = None


def _init_firebase():
    """Initialize Firebase Admin SDK. Called once on first authenticated request."""
    global _firebase_app, _auth_module
    if _firebase_app is not None:
        return

    import firebase_admin
    from firebase_admin import auth as fb_auth, credentials

    cred_path = os.environ.get('GOOGLE_APPLICATION_CREDENTIALS')
    if cred_path:
        cred = credentials.Certificate(cred_path)
        _firebase_app = firebase_admin.initialize_app(cred)
    else:
        # Use Application Default Credentials (works in Cloud Run, etc.)
        _firebase_app = firebase_admin.initialize_app()

    _auth_module = fb_auth


def is_auth_enabled() -> bool:
    """Check if Firebase auth is enabled via environment variable."""
    return os.environ.get('FIREBASE_AUTH_ENABLED', '').lower() in ('true', '1', 'yes')


def require_auth(f):
    """
    Decorator for Flask route handlers.
    - If auth is disabled: sets g.uid to DEFAULT_UID and passes through.
    - If auth is enabled: validates the Bearer token and sets g.uid to the 
      Firebase UID from the decoded token.
    """
    @functools.wraps(f)
    def decorated_function(*args, **kwargs):
        if not is_auth_enabled():
            # Auth disabled — use default user for local dev
            from knowledge_graph import DEFAULT_UID
            g.uid = DEFAULT_UID
            return f(*args, **kwargs)

        # Auth enabled — require and validate Bearer token
        auth_header = request.headers.get('Authorization', '')
        if not auth_header.startswith('Bearer '):
            return jsonify({'error': 'Missing or invalid Authorization header'}), 401

        token = auth_header[7:]  # Strip "Bearer "

        try:
            _init_firebase()
            decoded = _auth_module.verify_id_token(token)
            g.uid = decoded['uid']
        except Exception as e:
            print(f"Auth error: {e}")
            return jsonify({'error': 'Invalid or expired token'}), 401

        return f(*args, **kwargs)

    return decorated_function


def setup_auth_middleware(app):
    """
    Register a before_request hook on the Flask app.
    This runs require_auth logic on every /api/* request automatically,
    so individual routes don't need the @require_auth decorator.

    Guest mode: If no Authorization header is provided, the request is
    allowed through with g.uid = DEFAULT_UID (local_user). This enables
    anonymous usage where data is stored under a shared local_user account.
    """
    @app.before_request
    def _enforce_auth():
        # Always allow CORS preflight requests through
        if request.method == 'OPTIONS':
            return None

        # Only enforce auth on API routes
        if not request.path.startswith('/api/'):
            return None

        if not is_auth_enabled():
            from knowledge_graph import DEFAULT_UID
            g.uid = DEFAULT_UID
            return None

        auth_header = request.headers.get('Authorization', '')

        # No token provided → guest mode
        if not auth_header.startswith('Bearer '):
            from knowledge_graph import DEFAULT_UID
            g.uid = DEFAULT_UID
            return None

        # Token provided → validate it
        token = auth_header[7:]
        try:
            _init_firebase()
            decoded = _auth_module.verify_id_token(token)
            g.uid = decoded['uid']
        except Exception as e:
            print(f"Auth error: {e}")
            return jsonify({'error': 'Invalid or expired token'}), 401

        return None

