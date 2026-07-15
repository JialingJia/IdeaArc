// --- STUDY LOG STORAGE (IndexedDB) ---
// Backing store for the unified study event log. Lives in IndexedDB rather than
// localStorage because the log is append-only for the length of a session and
// carries full editor snapshots; the ~5 MB localStorage origin budget cannot
// hold that, and overflowing it silently truncated the research record.
//
// Two object stores:
//   events → one record per logged event, grouped by tabId (the idea node)
//   blobs  → content-addressed document bodies, keyed by SHA-256 of the text
//
// Document bodies are deduplicated because `stateBefore` of an edit is always
// byte-identical to `stateAfter` of the edit before it, an editor output repeats
// the whole document, and its `response` mirrors `stateAfter`. Events reference a
// `<field>Hash`; export() rehydrates the text.

// Fresh DB name for the unified schema (kind/surface, tabId-grouped) so any
// records written by the old condition-partitioned logger are never mixed in.
const DB_NAME = 'ideatracker-logs-v2';
const DB_VERSION = 1;
const EVENTS = 'events';
const BLOBS = 'blobs';

// IndexedDB keys may not be null, and the tabId index needs a usable value, so
// an absent tab is filed under an explicit sentinel.
export const UNKNOWN_TAB = '__unknown__';

export interface StoredEvent {
    eventId: string;
    sessionId: string;
    // Which surface (version) produced the event — derived from the route at
    // capture time ('chat' | 'editor' | 'other').
    surface: string;
    // Study condition — derived from the route ('scaffold' | 'baseline' |
    // 'other'). Orthogonal to `surface`: the 2×2 is version × condition.
    condition: string;
    // The idea node this event belongs to. One idea now spans both surfaces, so
    // the log groups by tabId, not by surface.
    tabId: string;
    // Human-readable idea title captured alongside the event, so an export can
    // label each idea without cross-referencing the editor store.
    tabTitle: string;
    // 'user_input' | 'output' | 'final'.
    kind: string;
    clientTs: number;
    clientISO: string;
    // Monotonic per page load. clientTs has millisecond resolution, so events
    // produced in the same tick tie; `seq` is what actually preserves the order
    // they were logged in.
    seq: number;
    [key: string]: any;
}

/** Total order: wall clock first, then the intra-tick sequence number. */
function byOrder(a: StoredEvent, b: StoredEvent): number {
    if (a.clientTs !== b.clientTs) return a.clientTs - b.clientTs;
    return (a.seq ?? 0) - (b.seq ?? 0);
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openLogDb(): Promise<IDBDatabase> {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(EVENTS)) {
                const store = db.createObjectStore(EVENTS, { keyPath: 'eventId' });
                store.createIndex('tabId', 'tabId');
                store.createIndex('surface', 'surface');
                store.createIndex('clientTs', 'clientTs');
            }
            if (!db.objectStoreNames.contains(BLOBS)) {
                db.createObjectStore(BLOBS, { keyPath: 'hash' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another open tab'));
    });
    return dbPromise;
}

function promisify<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function txDone(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    });
}

/**
 * SHA-256 of `text`, or null when no secure crypto context is available (in
 * which case the caller stores the body inline rather than by reference).
 * A cryptographic digest is used, not a cheap 53-bit hash, because a collision
 * in a content-addressed store rehydrates the *wrong* document on export.
 */
export async function hashText(text: string): Promise<string | null> {
    if (!globalThis.crypto?.subtle) return null;
    const bytes = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

/** Write one event plus any document bodies it references, in a single transaction. */
export async function putEvent(event: StoredEvent, blobs: Map<string, string>): Promise<void> {
    const db = await openLogDb();
    const tx = db.transaction([EVENTS, BLOBS], 'readwrite');
    const blobStore = tx.objectStore(BLOBS);

    for (const [hash, text] of blobs) {
        // Content-addressed: an existing hash already holds identical bytes.
        const existing = await promisify(blobStore.get(hash));
        if (!existing) blobStore.put({ hash, text });
    }
    tx.objectStore(EVENTS).put(event);
    await txDone(tx);
}

export async function getBlob(hash: string): Promise<string | null> {
    const db = await openLogDb();
    const tx = db.transaction(BLOBS, 'readonly');
    const rec = await promisify(tx.objectStore(BLOBS).get(hash));
    return rec ? (rec.text as string) : null;
}

/**
 * Read events, optionally narrowed by tab and/or surface. Omitting both filters
 * returns the whole log. Results are ordered oldest-first.
 */
export async function readEvents(filter?: { surface?: string; tabId?: string }): Promise<StoredEvent[]> {
    const db = await openLogDb();
    const tx = db.transaction(EVENTS, 'readonly');
    const store = tx.objectStore(EVENTS);

    let events: StoredEvent[];
    if (filter?.tabId) {
        events = await promisify(store.index('tabId').getAll(filter.tabId));
        if (filter.surface) events = events.filter((e) => e.surface === filter.surface);
    } else if (filter?.surface) {
        events = await promisify(store.index('surface').getAll(filter.surface));
    } else {
        events = await promisify(store.getAll());
    }
    return events.sort(byOrder);
}

/** Per-idea (tabId) inventory currently present in the log. */
export async function listPartitions(): Promise<{ tabId: string; tabTitle: string; count: number }[]> {
    const events = await readEvents();
    const seen = new Map<string, { tabId: string; tabTitle: string; count: number }>();
    for (const e of events) {
        const hit = seen.get(e.tabId);
        if (hit) {
            hit.count++;
            if (e.tabTitle) hit.tabTitle = e.tabTitle;
        } else {
            seen.set(e.tabId, { tabId: e.tabId, tabTitle: e.tabTitle || '', count: 1 });
        }
    }
    return [...seen.values()];
}

/** Rough on-disk usage, when the browser exposes the Storage API. */
export async function estimateUsage(): Promise<{ usage: number; quota: number } | null> {
    if (!navigator.storage?.estimate) return null;
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return { usage, quota };
}
