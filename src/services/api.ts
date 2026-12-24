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
 * Run a scaffold operation via the SSE progress endpoint (/api/agent/run-stream).
 *
 * The backend emits {"status": "Searching papers…"}-style events while the
 * operation runs, then a terminal {"result": ...} or {"error": ...} event.
 * `onStatus` receives each status text so callers can surface fine-grained
 * loading steps (chat status line, editor Run button). Resolves with the same
 * response shape as POST /api/agent: { outputType, payload, graphDelta, context }.
 */
export async function runAgentOperation(
  body: Record<string, unknown>,
  onStatus?: (text: string) => void,
  signal?: AbortSignal
): Promise<any> {
  const res = await apiFetch('/api/agent/run-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`Agent request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let result: any = null;
  let errorMsg: string | null = null;

  const processEvent = (event: string) => {
    let dataStr = '';
    for (const line of event.split('\n')) {
      if (line.startsWith('data: ')) dataStr += line.slice(6);
      else if (line.startsWith('data:')) dataStr += line.slice(5);
    }
    if (!dataStr) return;
    let parsed: any;
    try { parsed = JSON.parse(dataStr); } catch { return; }
    if (parsed.status && onStatus) onStatus(parsed.status);
    if (parsed.result !== undefined) result = parsed.result;
    if (parsed.error) errorMsg = parsed.error;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuffer += decoder.decode(value, { stream: true });
    const events = sseBuffer.split('\n\n');
    sseBuffer = events.pop() || '';
    events.forEach(processEvent);
  }
  if (sseBuffer.trim()) processEvent(sseBuffer);

  if (errorMsg) throw new Error(errorMsg);
  if (result === null) throw new Error('Agent stream ended without a result');
  return result;
}

export { API_BASE };
