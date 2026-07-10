import { apiFetch } from './api';

/**
 * Everything one idea owns on the backend. Both the editor (a document tab) and
 * the chat (a conversation) key their idea by the tab id, so the same two
 * resources hang off it:
 *
 *   - the agent's replayed turn history  (/api/agent/session/:id)
 *   - the IdeaNodes it grew in the graph (/api/graph/node/:id)
 *
 * The graph delete is scoped, not a global wipe: papers and concepts another
 * idea still cites survive, and only nodes no surviving IdeaNode can reach are
 * garbage-collected. Clearing and deleting an idea both go through here so the
 * two surfaces stay consistent.
 */
export interface SessionTurn { role: 'user' | 'assistant'; content: string }

/**
 * Record turns the backend didn't see. Plain chat streams through /api/agent/stream,
 * which appends to the session history itself; scaffolds and pipeline steps run on
 * endpoints that never touch it. Without this the model's view of the conversation
 * skips straight over every scaffold the user applied.
 */
export async function recordSessionTurns(tabId: string | null, messages: SessionTurn[]): Promise<void> {
    const turns = messages.filter(m => m.content.trim());
    if (!tabId || !turns.length) return;
    await apiFetch(`/api/agent/session/${tabId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: turns }),
    }).catch(err => console.error('Failed to record scaffold turns in session history:', err));
}

export async function purgeSession(tabId: string | null): Promise<void> {
    if (!tabId) return;
    await Promise.all([
        apiFetch(`/api/agent/session/${tabId}`, { method: 'DELETE' })
            .catch(err => console.error('Failed to clear backend session:', err)),
        apiFetch(`/api/graph/node/${tabId}`, { method: 'DELETE' })
            .catch(err => console.error('Failed to clear idea subgraph:', err)),
    ]);
}
