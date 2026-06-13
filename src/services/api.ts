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
 * POST a JSON body and consume a Server-Sent Events stream, invoking `onEvent`
 * with each parsed `data:` payload. Used for endpoints that stream JSON frames
 * (e.g. the autonomous pipeline /api/pipeline/auto). Mirrors the reader loop in
 * BaselineChat. Resolves when the stream closes; `signal` can abort it early.
 */
export async function apiPostSSE(
  path: string,
  body: unknown,
  onEvent: (event: any) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetch(path, {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`SSE request failed: ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flush = (chunk: string) => {
    let dataStr = '';
    for (const line of chunk.split('\n')) {
      if (line.startsWith('data: ')) dataStr += line.slice(6);
      else if (line.startsWith('data:')) dataStr += line.slice(5);
    }
    if (!dataStr) return;
    try { onEvent(JSON.parse(dataStr)); } catch { /* ignore partial/non-JSON */ }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      if (buffer.trim()) flush(buffer);
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    // SSE frames are separated by a blank line.
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      flush(frame);
    }
  }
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
