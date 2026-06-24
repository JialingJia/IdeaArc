// --- STUDY EVENT LOGGER ---
// Append-only logging for research analysis, stored in localStorage so it works
// for everyone regardless of sign-in state. Events are only ever appended, so
// the log is a faithful record of what happened and when.
//
// Storage key:  ideatracker-logs  →  JSON array of event objects.

import { v4 as uuidv4 } from 'uuid';

const LOG_KEY = 'ideatracker-logs';

// One session id per page load.
const sessionId = uuidv4();

// Condition is route-driven: /chat → baseline, everything else → scaffold.
function currentCondition(): 'baseline' | 'scaffold' {
    return window.location.pathname.startsWith('/chat') ? 'baseline' : 'scaffold';
}

type EventType = 'chat_message' | 'editor_snapshot' | 'scaffold_action';

interface LogEvent {
    eventId: string;
    sessionId: string;
    condition: 'baseline' | 'scaffold';
    tabId: string | null;
    type: EventType;
    clientTs: number;
    clientISO: string;
    [key: string]: any;
}

function readLog(): LogEvent[] {
    try {
        const raw = localStorage.getItem(LOG_KEY);
        return raw ? (JSON.parse(raw) as LogEvent[]) : [];
    } catch {
        return [];
    }
}

function logEvent(type: EventType, tabId: string | null | undefined, payload: Record<string, any>): void {
    try {
        const now = Date.now();
        const event: LogEvent = {
            eventId: uuidv4(),
            sessionId,
            condition: currentCondition(),
            tabId: tabId ?? null,
            type,
            clientTs: now,
            clientISO: new Date(now).toISOString(),
            ...payload,
        };
        const log = readLog();
        log.push(event);
        localStorage.setItem(LOG_KEY, JSON.stringify(log));
    } catch (err) {
        console.error('Event log error:', err);
    }
}

/** Log one chat turn (user query or assistant response). */
export function logChatMessage(
    tabId: string | null | undefined,
    role: 'user' | 'assistant',
    content: string,
): void {
    logEvent('chat_message', tabId, { role, content });
}

/** Log a snapshot of the editor's main content. */
export function logEditorSnapshot(
    tabId: string | null | undefined,
    title: string,
    content: string,
): void {
    logEvent('editor_snapshot', tabId, { title, content });
}

/** Log a scaffold action (scaffold version) with the editor content before/after. */
export function logScaffoldAction(
    tabId: string | null | undefined,
    scaffoldType: string,
    level: string,
    stateBefore: string,
    stateAfter: string,
): void {
    logEvent('scaffold_action', tabId, { scaffoldType, level, stateBefore, stateAfter });
}

/**
 * Download logged events for a single tab as a JSON file. No sign-in required.
 * Returns the number of events exported (0 if that tab has nothing logged yet).
 */
export function downloadLogs(tabId: string | null | undefined): number {
    const events = readLog().filter((e) => e.tabId === (tabId ?? null));
    if (events.length === 0) return 0;

    const blob = new Blob(
        [JSON.stringify({ tabId: tabId ?? null, exportedAt: new Date().toISOString(), events }, null, 2)],
        { type: 'application/json' },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ideatracker-logs-${tabId ?? 'unknown'}-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    return events.length;
}
