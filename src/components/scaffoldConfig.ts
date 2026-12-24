import type { PaperSearchRecord } from '../types';

// ---------------------------------------------------------------------------
// Seed suggestions (Associate / Think-Outside-the-Box) — the `-seed` backend op
// returns tagged directions: a short `tag` label (for menu rows / chips) plus the
// full `text` sentence that fills cfg.seed. `normalizeSeedSuggestions` coerces the
// backend payload (objects, or bare strings from older/cached payloads) into this
// stable shape, deriving a tag from the text when one is missing.
// ---------------------------------------------------------------------------
export interface SeedSuggestion { tag: string; text: string }

export function deriveSeedTag(text: string, words = 4): string {
    const tag = (text || '').trim().split(/\s+/).slice(0, words).join(' ').replace(/[.,;:!?—-]+$/, '');
    return tag || (text || '').trim();
}

export function normalizeSeedSuggestions(raw: any): SeedSuggestion[] {
    if (!Array.isArray(raw)) return [];
    const out: SeedSuggestion[] = [];
    for (const item of raw) {
        if (typeof item === 'string') {
            const text = item.trim();
            if (text) out.push({ tag: deriveSeedTag(text), text });
        } else if (item && typeof item === 'object') {
            const text = String(item.text ?? item.suggestion ?? item.value ?? '').trim();
            if (!text) continue;
            const tag = String(item.tag ?? item.label ?? item.name ?? '').trim();
            out.push({ tag: tag || deriveSeedTag(text), text });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Steer provenance (study log)
//
// Associate/TOB seeds and Frame framings are ONE field on two paths: clicking a
// generated option fills it, and typing fills the same field. The value alone
// therefore can't say whether the participant adopted the AI's direction or
// authored their own, so every write is tagged with a `SteerSource` and the
// adopted option's text is kept alongside it. Editing an adopted option is its
// own category — partial adoption, not a fresh direction.
//
// `keys` names the two config fields for the scaffold at hand (Associate/TOB:
// seedSource/adoptedSeed; Frame: framingSource/selectedFraming).
// ---------------------------------------------------------------------------
export interface SteerKeys { source: string; adopted: string }

export const SEED_STEER_KEYS: SteerKeys = { source: 'seedSource', adopted: 'adoptedSeed' };
export const FRAME_STEER_KEYS: SteerKeys = { source: 'framingSource', adopted: 'selectedFraming' };

/** Config patch for adopting (or un-adopting) a generated option. */
export function adoptSteerPatch(field: string, text: string, adopt: boolean, keys: SteerKeys): Record<string, any> {
    return adopt
        ? { [field]: text, [keys.adopted]: text, [keys.source]: 'suggested' }
        : { [field]: '', [keys.adopted]: '', [keys.source]: 'none' };
}

/** Config patch for a typed steer, classified against the option (if any) the
    participant had adopted. Clearing the field also clears the adoption, so a
    fresh direction typed afterwards reads as 'manual' rather than an edit. */
export function typedSteerPatch(field: string, value: string, adopted: string | undefined, keys: SteerKeys): Record<string, any> {
    const v = value.trim();
    const a = (adopted || '').trim();
    if (!v) return { [field]: value, [keys.adopted]: '', [keys.source]: 'none' };
    if (a && v === a) return { [field]: value, [keys.source]: 'suggested' };
    if (a) return { [field]: value, [keys.source]: 'edited_suggestion' };
    return { [field]: value, [keys.source]: 'manual' };
}

// ---------------------------------------------------------------------------
// Elaborate literature search (study log)
//
// The paper search is the participant's main manual steer in Elaborate, but only
// the papers they keep survive in the config: the query itself, and the searches
// that led nowhere, are invisible. These record both — every executed query, and
// which query each kept paper came from. Used by the slash composer's paper
// search.
// ---------------------------------------------------------------------------
/** The searched-so-far state these patches extend. Typed structurally so the
    slash composer (which holds configs untyped) can pass its config straight in. */
type SearchedConfig = { searchQueries?: PaperSearchRecord[]; paperQueries?: Record<string, string> } | null | undefined;

export function recordSearchPatch(
    cfg: SearchedConfig,
    query: string,
    sortBy: 'relevance' | 'citations',
    resultCount: number,
): Record<string, any> {
    const record: PaperSearchRecord = { query, sortBy, resultCount, at: new Date().toISOString() };
    return { searchQueries: [...(cfg?.searchQueries || []), record] };
}

/** Attribute a kept paper to the query that surfaced it. */
export function attributePaperPatch(cfg: SearchedConfig, paperId: string, query: string): Record<string, any> {
    return { paperQueries: { ...(cfg?.paperQueries || {}), [paperId]: query } };
}
