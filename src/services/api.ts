// Centralized API helper — all backend calls go through here.
// Automatically injects Firebase Auth token as Bearer header.
// Falls back to no-auth for local development when Firebase isn't configured.

import { auth } from './firebase';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5001';

/**
 * Get the current user's ID token, or null if not authenticated.
 */
async function getAuthToken(): Promise<string | null> {
  try {
    if (!auth) return null; // Firebase not configured
    const user = auth.currentUser;
    if (user) {
      return await user.getIdToken();
    }
  } catch {
    // Firebase not configured or user not logged in — proceed without auth
  }
  return null;
}

/**
 * Make an authenticated API call to the backend.
 * Automatically prepends the API_BASE URL and injects the auth token.
 */
export async function apiFetch(
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  const token = await getAuthToken();
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> || {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Auto-set Content-Type for JSON bodies
  if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  return fetch(url, { ...options, headers });
}

/**
 * Convenience: POST JSON to a backend endpoint.
 */
export async function apiPost(path: string, body: unknown): Promise<Response> {
  return apiFetch(path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Convenience: GET from a backend endpoint.
 */
export async function apiGet(path: string): Promise<Response> {
  return apiFetch(path, { method: 'GET' });
}

/**
 * Build a full URL for SSE EventSource connections.
 * Note: EventSource doesn't support custom headers, so for authenticated
 * SSE we'd need to pass the token as a query param. For now, this just
 * builds the URL.
 */
export function apiUrl(path: string): string {
  return path.startsWith('http') ? path : `${API_BASE}${path}`;
}

export { API_BASE };
