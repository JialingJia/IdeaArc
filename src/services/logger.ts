// --- STUDY EVENT LOGGER ---
// Append-only logging for research analysis, stored in localStorage so it works
// for everyone regardless of sign-in state. Events are only ever appended, so
// the log is a faithful record of what happened and when.
//
// Storage key:  ideatracker-logs  →  JSON array of event objects.
//
// Event types are kept distinct *per condition* so the two never conflate:
//   baseline  → chat_message, editor_snapshot, editor_edit
//   scaffold  → scaffold_action  (plus editor_snapshot where applicable)
// In the baseline condition every editor change is an `editor_edit` carrying a
// `source` ('manual_edit' | 'chat_apply' | 'restore'), NOT a `scaffold_action`,
// because there are no scaffolds there — only typing and applying chat output.

import { v4 as uuidv4 } from 'uuid';

const LOG_KEY = 'ideatracker-logs';

// One session id per page load.
const sessionId = uuidv4();

// Condition is route-driven: /chat → baseline, everything else → scaffold.
function currentCondition(): 'baseline' | 'scaffold' {
    return window.location.pathname.startsWith('/chat') ? 'baseline' : 'scaffold';
}

type EventType = 'chat_message' | 'editor_snapshot' | 'scaffold_action' | 'editor_edit' | 'prompt_config_toggle';

// How a baseline `editor_edit` came about. Mirrors what produced the change so
// baseline edits stay distinguishable without inspecting the HTML diff.
type EditSource = 'manual_edit' | 'chat_apply' | 'restore';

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

/**
 * Log one chat turn (user query or assistant response).
 *
 * `activeConfigIds` records which prompt-configs (e.g. 'study_proposal') were
 * toggled on when a user message was sent, so the steering applied to that
 * query is recoverable. Omitted/empty for assistant turns and unsteered queries.
 */
export function logChatMessage(
    tabId: string | null | undefined,
    role: 'user' | 'assistant',
    content: string,
    activeConfigIds?: string[],
): void {
    const payload: Record<string, any> = { role, content };
    if (activeConfigIds && activeConfigIds.length) payload.activeConfigIds = activeConfigIds;
    logEvent('chat_message', tabId, payload);
}

/** Log a prompt-config (e.g. 'study_proposal') being toggled on or off. */
export function logPromptConfigToggle(
    tabId: string | null | undefined,
    configId: string,
    label: string,
    enabled: boolean,
): void {
    logEvent('prompt_config_toggle', tabId, { configId, label, enabled });
}

/** Log a snapshot of the editor's main content. */
export function logEditorSnapshot(
    tabId: string | null | undefined,
    title: string,
    content: string,
): void {
    logEvent('editor_snapshot', tabId, { title, content });
}

/** Map a baseline editor change's scaffoldType onto a clear edit source. */
function editSourceFor(scaffoldType: string): EditSource {
    if (scaffoldType === 'baseline_chat') return 'chat_apply';
    if (scaffoldType.startsWith('Restored to version')) return 'restore';
    return 'manual_edit';
}

/**
 * Log an editor change with the content before/after.
 *
 * The single call site (addTrajectoryEvent) fires in both conditions, so we
 * split here on the route-derived condition to keep the two from conflating:
 *   - scaffold condition → `scaffold_action` (the real scaffold that ran)
 *   - baseline condition → `editor_edit` with a `source` describing the change
 *     ('manual_edit' | 'chat_apply' | 'restore'). No `scaffold_action` events
 *     are ever emitted in baseline, since there are no scaffolds there.
 */
export function logScaffoldAction(
    tabId: string | null | undefined,
    scaffoldType: string,
    level: string,
    stateBefore: string,
    stateAfter: string,
): void {
    if (currentCondition() === 'baseline') {
        logEvent('editor_edit', tabId, {
            source: editSourceFor(scaffoldType),
            stateBefore,
            stateAfter,
        });
        return;
    }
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
