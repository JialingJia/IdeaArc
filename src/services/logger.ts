// --- UNIFIED STUDY EVENT LOGGER ---
// Append-only logging for research analysis. Editor and chat are now one idea
// node (a tab), so the log is unified: events are grouped by `tabId` and each
// carries a `surface` ('chat' | 'editor') and a `kind`:
//
//   kind='user_input'  → what the participant did to steer the tool
//       chat:   { query, scaffold?, scaffoldAction? }
//       editor: { annotation, scaffold?, scaffoldAction? }
//   kind='output'      → what the tool rendered back
//       chat:   { response, resultType: 'scaffolded' | 'plain' }
//       editor: { response, resultType: 'scaffolded' | 'manual_edit'
//                 | 'added_message' | 'restore', stateBefore, stateAfter }
//   kind='final'       → { finalContent }  (captured when the log is downloaded)
//
// `scaffold` is the chosen scaffolding function; `scaffoldAction` is its full
// configuration (the AnnotationConfig the participant set). Both ride on the same
// user_input event — there are no separate arm/disarm toggle events.
//
// Storage:  IndexedDB (see logDb.ts), grouped by tabId. Full document bodies
// (editor state, responses, final content) are stored once in a content-addressed
// blob store and referenced by hash; export() rehydrates them.
//
// A write that fails is NEVER discarded: the event is held in memory, the log is
// marked degraded, and subscribers are notified. A visible error is better than a
// silent gap in the research record.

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

// One session id per page load. A participant refreshing mid-task therefore
// starts a new sessionId within the same tab's log.
const sessionId = uuidv4();

export type Surface = 'chat' | 'editor' | 'other';
export type Condition = 'scaffold' | 'baseline' | 'other';
export type Kind = 'user_input' | 'output' | 'final';

// Surface (chat vs editor version) is route-driven. Matched explicitly rather
// than as an else-branch, so a non-workspace route (e.g. /graph) is not silently
// filed as 'editor'. Routes: /{editor,chat}/{scaffold,plain}.
function currentSurface(): Surface {
    const path = window.location.pathname;
    if (path.startsWith('/chat')) return 'chat';
    if (path.startsWith('/editor')) return 'editor';
    return 'other';
}

// Condition (with-scaffold vs without) is likewise route-driven: the plain
// (baseline) conditions live under a `/plain` route, everything else under
// `/scaffold`. A non-workspace route reports 'other'.
function currentCondition(): Condition {
    const path = window.location.pathname;
    if (path.endsWith('/plain')) return 'baseline';
    if (path.endsWith('/scaffold')) return 'scaffold';
    return 'other';
}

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
 * Timestamp, sequence, surface, tab and title are all captured here rather than
 * when the write drains: the write is queued behind async hashing, and a
 * participant who navigates in between would otherwise have the event stamped
 * with the route they landed on, filing it under the wrong surface.
 */
function baseEvent(
    kind: Kind,
    tabId: string | null | undefined,
    tabTitle: string | null | undefined,
    payload: Record<string, any>,
): StoredEvent {
    const now = Date.now();
    return {
        eventId: uuidv4(),
        sessionId,
        surface: currentSurface(),
        condition: currentCondition(),
        tabId: tabId ?? UNKNOWN_TAB,
        tabTitle: tabTitle ?? '',
        kind,
        clientTs: now,
        clientISO: new Date(now).toISOString(),
        seq: seq++,
        ...payload,
    };
}

/** Log an event whose payload is small enough to store inline. */
function logEvent(
    kind: Kind,
    tabId: string | null | undefined,
    tabTitle: string | null | undefined,
    payload: Record<string, any>,
): void {
    enqueue(baseEvent(kind, tabId, tabTitle, payload), new Map());
}

/**
 * Log an event carrying one or more full document bodies. `bodies` maps a
 * payload field name to its text; each is stored by hash rather than inline.
 */
function logEventWithBodies(
    kind: Kind,
    tabId: string | null | undefined,
    tabTitle: string | null | undefined,
    payload: Record<string, any>,
    bodies: Record<string, string>,
): void {
    const event = baseEvent(kind, tabId, tabTitle, payload);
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
 * Log a participant's steering input. `surface` is inferred from the route:
 *   chat   → { query, scaffold?, scaffoldAction? }
 *   editor → { annotation, scaffold?, scaffoldAction? }
 * `scaffold` is the chosen scaffolding function (e.g. 'frame'); `scaffoldAction`
 * is its full configuration object. Both are optional (plain chat / plain edit).
 */
export function logUserInput(
    tabId: string | null | undefined,
    tabTitle: string | null | undefined,
    input: {
        query?: string;
        annotation?: string;
        scaffold?: string;
        scaffoldAction?: unknown;
    },
): void {
    const payload: Record<string, any> = {};
    if (input.query !== undefined) payload.query = input.query;
    if (input.annotation !== undefined) payload.annotation = input.annotation;
    if (input.scaffold) payload.scaffold = input.scaffold;
    if (input.scaffoldAction !== undefined) payload.scaffoldAction = input.scaffoldAction;
    logEvent('user_input', tabId, tabTitle, payload);
}

/**
 * Log a rendered output. `response` is the produced content; for editor outputs
 * the full editor HTML before/after is carried too. `resultType` distinguishes
 * scaffolded results from plain replies / manual edits / added messages / restores.
 * All bodies go through the blob store, so an editor output's `response`
 * (== stateAfter) and its stateBefore (== the prior output's stateAfter) dedup.
 */
export function logOutputRender(
    tabId: string | null | undefined,
    tabTitle: string | null | undefined,
    output: {
        response: string;
        resultType: string;
        scaffold?: string;
        level?: string;
        stateBefore?: string;
        stateAfter?: string;
    },
): void {
    const payload: Record<string, any> = { resultType: output.resultType };
    if (output.scaffold) payload.scaffold = output.scaffold;
    if (output.level) payload.level = output.level;

    const bodies: Record<string, string> = { response: output.response };
    if (output.stateBefore !== undefined) bodies.stateBefore = output.stateBefore;
    if (output.stateAfter !== undefined) bodies.stateAfter = output.stateAfter;

    logEventWithBodies('output', tabId, tabTitle, payload, bodies);
}

/** Log the final idea content — the editor body at the moment the log is downloaded. */
export function logFinalContent(
    tabId: string | null | undefined,
    tabTitle: string | null | undefined,
    finalContent: string,
): void {
    logEventWithBodies('final', tabId, tabTitle, {}, { finalContent });
}

/**
 * Classify an editor output by the trajectory event's `scaffoldType`:
 *   a scaffolding function → 'scaffolded'
 *   'manual'               → 'manual_edit'
 *   'append'/'baseline_chat' → 'added_message' (content pushed in from chat)
 *   'Restored to version…' → 'restore'
 * Anything else (e.g. a scaffold insert whose type wasn't a function key) falls
 * back to 'scaffolded'.
 */
export function editorResultType(scaffoldType: string): string {
    if (scaffoldType === 'manual') return 'manual_edit';
    if (scaffoldType === 'append' || scaffoldType === 'baseline_chat') return 'added_message';
    if (scaffoldType.startsWith('Restored to version')) return 'restore';
    return 'scaffolded';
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

/** Fully rehydrated events, optionally narrowed to one tab and/or surface. */
export async function getLogs(filter?: { surface?: Surface; tabId?: string }): Promise<StoredEvent[]> {
    return rehydrate(await readEvents(filter));
}

// Base fields that describe the event envelope rather than the interaction; the
// export lifts everything else onto the entry as-is.
const ENVELOPE_FIELDS = new Set([
    'eventId', 'sessionId', 'tabId', 'tabTitle', 'clientTs', 'seq',
]);

/** One export entry: a timestamped, typed record of a single interaction. */
interface LogEntry {
    timestamp: string;
    kind: string;
    surface: string;
    [key: string]: any;
}

interface TabLog {
    tabId: string;
    title: string;
    entries: LogEntry[];
}

/** Shape rehydrated, time-ordered events into per-idea (tab) trees. */
function toTabLogs(events: StoredEvent[]): TabLog[] {
    const tabs = new Map<string, TabLog>();
    for (const e of events) {
        let tab = tabs.get(e.tabId);
        if (!tab) {
            tab = { tabId: e.tabId, title: e.tabTitle || '', entries: [] };
            tabs.set(e.tabId, tab);
        }
        // Keep the most recent non-empty title the idea was seen under.
        if (e.tabTitle) tab.title = e.tabTitle;

        const entry: LogEntry = { timestamp: e.clientISO, kind: e.kind, surface: e.surface };
        for (const key of Object.keys(e)) {
            if (ENVELOPE_FIELDS.has(key) || key === 'clientISO' || key === 'kind' || key === 'surface') continue;
            entry[key] = e[key];
        }
        tab.entries.push(entry);
    }
    return [...tabs.values()];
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
 * Download one idea's log as the unified per-tab tree.
 * Returns the number of events exported (0 if that tab has nothing logged yet).
 * Any events the logger could not persist are included under `unwritten`.
 */
export async function downloadLogs(tabId: string | null | undefined): Promise<number> {
    // Drain queued writes (e.g. a final-content event logged right before this)
    // so the export sees them — reads bypass the serialized write chain.
    await chain;
    const id = tabId ?? UNKNOWN_TAB;
    const events = await getLogs({ tabId: id });
    if (events.length === 0) return 0;

    const [tab] = toTabLogs(events);
    triggerDownload(
        {
            exportedAt: new Date().toISOString(),
            degraded,
            unwritten: unwritten.filter((e) => e.tabId === id),
            tab,
        },
        `ideatracker-log-${id}-${Date.now()}.json`,
    );
    return events.length;
}

/** Download the entire log as an array of per-idea (tab) trees. */
export async function downloadAllLogs(): Promise<number> {
    await chain;
    const events = await getLogs();
    triggerDownload(
        {
            exportedAt: new Date().toISOString(),
            degraded,
            unwritten,
            tabs: toTabLogs(events),
        },
        `ideatracker-log-all-${Date.now()}.json`,
    );
    return events.length;
}

/** Per-idea inventory plus storage usage — useful for a study-status readout. */
export async function logStats(): Promise<{
    tabs: { tabId: string; tabTitle: string; count: number }[];
    usage: { usage: number; quota: number } | null;
    degraded: boolean;
    unwritten: number;
}> {
    return {
        tabs: await listPartitions(),
        usage: await estimateUsage(),
        degraded,
        unwritten: unwritten.length,
    };
}
