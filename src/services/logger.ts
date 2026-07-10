// --- STUDY EVENT LOGGER ---
// Append-only logging for research analysis. Events are only ever appended, so
// the log is a faithful record of what happened and when.
//
// Storage:  IndexedDB (see logDb.ts), partitioned by (condition, tabId) so each
// interface version and each idea tab form their own separate log. Full editor
// bodies are stored once in a content-addressed blob store and referenced by
// hash; export() rehydrates them.
//
// Event types are kept distinct *per condition* so the two never conflate:
//   baseline  → chat_message, editor_snapshot, editor_edit
//   scaffold  → scaffold_action  (plus editor_snapshot where applicable)
// In the baseline condition every editor change is an `editor_edit` carrying a
// `source` ('manual_edit' | 'chat_apply' | 'restore'), NOT a `scaffold_action`,
// because there are no scaffolds there — only typing and applying chat output.
//
// A write that fails is NEVER discarded: the event is held in memory, the log
// is marked degraded, and subscribers are notified. A visible error is better
// than a silent gap in the research record.

import { v4 as uuidv4 } from 'uuid';
import {
    UNKNOWN_TAB,
    StoredEvent,
    putEvent,
    getBlob,
    readEvents,
    listPartitions,
    estimateUsage,
    hashText,
} from './logDb';

const LEGACY_LOG_KEY = 'ideatracker-logs';
const MIGRATED_FLAG = 'ideatracker-logs/migrated-to-idb';

// One session id per page load. A participant refreshing mid-task therefore
// starts a new sessionId within the same tab's log.
const sessionId = uuidv4();

export type Condition = 'baseline' | 'scaffold' | 'other';

// Condition is route-driven. Matched explicitly rather than as an else-branch,
// so a non-workspace route (e.g. /graph) is not silently filed as 'scaffold'.
function currentCondition(): Condition {
    const path = window.location.pathname;
    if (path.startsWith('/chat')) return 'baseline';
    if (path.startsWith('/scaffold')) return 'scaffold';
    return 'other';
}

type EventType = 'chat_message' | 'editor_snapshot' | 'scaffold_action' | 'editor_edit' | 'prompt_config_toggle';

// How a baseline `editor_edit` came about. Mirrors what produced the change so
// baseline edits stay distinguishable without inspecting the HTML diff.
type EditSource = 'manual_edit' | 'chat_apply' | 'restore';

// --- degraded-state signalling ----------------------------------------------

export interface LogFailure {
    error: unknown;
    pendingCount: number;
}

let degraded = false;
const unwritten: StoredEvent[] = [];
const listeners = new Set<(f: LogFailure) => void>();

/** Subscribe to log-write failures. Returns an unsubscribe function. */
export function onLogFailure(cb: (f: LogFailure) => void): () => void {
    listeners.add(cb);
    return () => listeners.delete(cb);
}

export function isLogDegraded(): boolean {
    return degraded;
}

/** Events accepted by the logger but not yet persisted, oldest first. */
export function getUnwrittenEvents(): StoredEvent[] {
    return [...unwritten];
}

function markFailed(event: StoredEvent, error: unknown): void {
    unwritten.push(event);
    degraded = true;
    console.error('Event log write failed — event retained in memory, not persisted:', error);
    const failure: LogFailure = { error, pendingCount: unwritten.length };
    for (const cb of listeners) {
        try {
            cb(failure);
        } catch {
            /* a bad subscriber must not take down logging */
        }
    }
}

// --- write path --------------------------------------------------------------

// Writes are serialized so events land in the order they were produced.
let chain: Promise<void> = Promise.resolve();

function enqueue(event: StoredEvent, blobs: Map<string, string>): void {
    chain = chain
        .then(() => putEvent(event, blobs))
        .catch((err) => markFailed(event, err));
}

/**
 * Replace a large text field with a reference to a content-addressed blob.
 * Falls back to storing the text inline when no crypto.subtle is available
 * (non-secure context), so a body is never lost just because hashing failed.
 */
async function byRef(
    field: string,
    text: string,
    payload: Record<string, any>,
    blobs: Map<string, string>,
): Promise<void> {
    const hash = await hashText(text);
    if (hash === null) {
        payload[field] = text;
        return;
    }
    blobs.set(hash, text);
    payload[`${field}Hash`] = hash;
}

// Monotonic within a page load. Disambiguates events that share a millisecond.
let seq = 0;

/**
 * Build the event synchronously, at the moment the interaction happened.
 *
 * Timestamp, sequence, condition and tab are all captured here rather than when
 * the write drains: the write is queued behind async hashing, and a participant
 * who navigates in between would otherwise have the event stamped with the
 * route they landed on, filing it under the wrong condition.
 */
function baseEvent(type: EventType, tabId: string | null | undefined, payload: Record<string, any>): StoredEvent {
    const now = Date.now();
    return {
        eventId: uuidv4(),
        sessionId,
        condition: currentCondition(),
        tabId: tabId ?? UNKNOWN_TAB,
        type,
        clientTs: now,
        clientISO: new Date(now).toISOString(),
        seq: seq++,
        ...payload,
    };
}

/** Log an event whose payload is small enough to store inline. */
function logEvent(type: EventType, tabId: string | null | undefined, payload: Record<string, any>): void {
    enqueue(baseEvent(type, tabId, payload), new Map());
}

/**
 * Log an event carrying one or more full document bodies. `bodies` maps a
 * payload field name to its text; each is stored by hash rather than inline.
 */
function logEventWithBodies(
    type: EventType,
    tabId: string | null | undefined,
    payload: Record<string, any>,
    bodies: Record<string, string>,
): void {
    const event = baseEvent(type, tabId, payload);
    // Hashing is async; fold it into the same serialized chain as the write so
    // events reach the store in the order they were logged.
    chain = chain
        .then(async () => {
            const blobs = new Map<string, string>();
            for (const [field, text] of Object.entries(bodies)) {
                await byRef(field, text, event, blobs);
            }
            try {
                await putEvent(event, blobs);
            } catch (err) {
                markFailed(event, err);
            }
        })
        .catch((err) => console.error('Event log error:', err));
}

// --- public logging API ------------------------------------------------------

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
    logEventWithBodies('editor_snapshot', tabId, { title }, { content });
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
 *
 * `stateBefore` is byte-identical to the previous edit's `stateAfter`, so the
 * blob store collapses them to a single copy.
 */
export function logScaffoldAction(
    tabId: string | null | undefined,
    scaffoldType: string,
    level: string,
    stateBefore: string,
    stateAfter: string,
): void {
    const bodies = { stateBefore, stateAfter };
    if (currentCondition() === 'baseline') {
        logEventWithBodies('editor_edit', tabId, { source: editSourceFor(scaffoldType) }, bodies);
        return;
    }
    logEventWithBodies('scaffold_action', tabId, { scaffoldType, level }, bodies);
}

// --- read / export -----------------------------------------------------------

/** Swap every `<field>Hash` reference back for the document text it points at. */
async function rehydrate(events: StoredEvent[]): Promise<StoredEvent[]> {
    const cache = new Map<string, string | null>();
    const out: StoredEvent[] = [];

    for (const event of events) {
        const copy: StoredEvent = { ...event };
        for (const key of Object.keys(event)) {
            if (!key.endsWith('Hash')) continue;
            const field = key.slice(0, -4);
            const hash = event[key] as string;
            if (!cache.has(hash)) cache.set(hash, await getBlob(hash));
            const text = cache.get(hash);
            copy[field] = text ?? `<missing blob ${hash}>`;
            delete copy[key];
        }
        out.push(copy);
    }
    return out;
}

/** Fully rehydrated events, optionally narrowed to one condition and/or tab. */
export async function getLogs(filter?: { condition?: Condition; tabId?: string }): Promise<StoredEvent[]> {
    return rehydrate(await readEvents(filter));
}

function triggerDownload(payload: unknown, filename: string): void {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

/**
 * Download one tab's events as JSON, across both conditions.
 * Returns the number of events exported (0 if that tab has nothing logged yet).
 * Any events the logger could not persist are included under `unwritten`.
 */
export async function downloadLogs(tabId: string | null | undefined): Promise<number> {
    const id = tabId ?? UNKNOWN_TAB;
    const events = await getLogs({ tabId: id });
    if (events.length === 0) return 0;

    triggerDownload(
        {
            tabId: id,
            exportedAt: new Date().toISOString(),
            degraded,
            unwritten: unwritten.filter((e) => e.tabId === id),
            events,
        },
        `ideatracker-logs-${id}-${Date.now()}.json`,
    );
    return events.length;
}

/** Download the entire log, grouped into its (condition, tabId) partitions. */
export async function downloadAllLogs(): Promise<number> {
    const events = await getLogs();
    const partitions: Record<string, StoredEvent[]> = {};
    for (const e of events) {
        (partitions[`${e.condition}/${e.tabId}`] ??= []).push(e);
    }
    triggerDownload(
        {
            exportedAt: new Date().toISOString(),
            degraded,
            unwritten,
            partitions,
        },
        `ideatracker-logs-all-${Date.now()}.json`,
    );
    return events.length;
}

/** Partition inventory plus storage usage — useful for a study-status readout. */
export async function logStats(): Promise<{
    partitions: { condition: string; tabId: string; count: number }[];
    usage: { usage: number; quota: number } | null;
    degraded: boolean;
    unwritten: number;
}> {
    return {
        partitions: await listPartitions(),
        usage: await estimateUsage(),
        degraded,
        unwritten: unwritten.length,
    };
}

// --- migration ---------------------------------------------------------------

/**
 * Move any pre-existing localStorage log into IndexedDB. The legacy key is left
 * in place rather than deleted: it is the only copy of already-collected study
 * data, and it should be removed by hand once an export has been verified.
 */
export async function migrateLegacyLog(): Promise<number> {
    if (localStorage.getItem(MIGRATED_FLAG)) return 0;

    let legacy: any[];
    try {
        const raw = localStorage.getItem(LEGACY_LOG_KEY);
        if (!raw) {
            localStorage.setItem(MIGRATED_FLAG, new Date().toISOString());
            return 0;
        }
        legacy = JSON.parse(raw);
        if (!Array.isArray(legacy)) return 0;
    } catch (err) {
        console.error('Legacy log unreadable, leaving it untouched:', err);
        return 0;
    }

    let moved = 0;
    for (let i = 0; i < legacy.length; i++) {
        const old = legacy[i];
        const blobs = new Map<string, string>();
        const event: StoredEvent = {
            ...old,
            eventId: old.eventId ?? uuidv4(),
            tabId: old.tabId ?? UNKNOWN_TAB,
            condition: old.condition ?? 'other',
            clientTs: old.clientTs ?? 0,
            // The legacy log was an append-only array, so its index is the order
            // the events were recorded in.
            seq: old.seq ?? i,
        };
        for (const field of ['content', 'stateBefore', 'stateAfter']) {
            const text = event[field];
            if (typeof text !== 'string' || event.type === 'chat_message') continue;
            delete event[field];
            await byRef(field, text, event, blobs);
        }
        try {
            await putEvent(event, blobs);
            moved++;
        } catch (err) {
            console.error('Could not migrate legacy event', event.eventId, err);
        }
    }

    if (moved === legacy.length) {
        localStorage.setItem(MIGRATED_FLAG, new Date().toISOString());
        console.info(`Migrated ${moved} legacy log events to IndexedDB. The old '${LEGACY_LOG_KEY}' key was kept as a backup — remove it once you have verified an export.`);
    }
    return moved;
}

// Run once per page load, before any new event is written, so migrated events
// keep their original ordering ahead of this session's.
chain = chain.then(() => migrateLegacyLog()).then(
    () => undefined,
    (err) => console.error('Legacy log migration failed:', err),
);
