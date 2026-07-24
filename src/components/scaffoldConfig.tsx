import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Search, X, Loader2, BookOpen, ExternalLink, Circle, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../services/api';
import { useUiStore } from '../store/useUiStore';
import { useEditorStore } from '../store/useEditorStore';
import type { FunctionType, AnnotationConfig, PaperSearchRecord } from '../types';
import { CRITIQUE_FRAMEWORKS } from '../types';
import { SKILL_COLORS, skillByKey } from '../skills';

// ---------------------------------------------------------------------------
// Shared, surface-agnostic scaffold configuration components.
//
// These are the SINGLE implementation of every scaffold's "Configure" UI. The
// editor Configure panel (AnnotationSidebar) and the chat customize popover both
// render these, so configuring a scaffold looks and behaves identically on both
// surfaces. Components never touch the annotation store directly — they read a
// plain `config` value and report changes via callbacks, so the caller decides
// whether that config backs an annotation or an armed chat skill.
// ---------------------------------------------------------------------------

export interface ScaffoldConfigProps {
    /** The current typed config for this scaffold. */
    config: AnnotationConfig;
    /** Pre-generated options (Decompose domain map, Frame framings). */
    options?: any;
    /** Known theoretical frameworks detected for Decompose. */
    theoreticalFrameworks?: Record<string, string[]>;
    /** Replace the theoretical frameworks map (Decompose on-demand "find/more"). */
    onFrameworksChange?: (frameworks: Record<string, string[]>) => void;
    /** The text the scaffold operates on (annotation span, or chat target). For
        frame/decompose in chat this is the highlighted message selection captured
        by the guided flow; in the editor it's the annotation span. */
    selectedText: string;
    /** Tab/session id used to ground backend "more" calls. */
    tabId: string | null;
    /** Merge a partial patch into the config. */
    onConfigChange: (patch: Record<string, any>) => void;
    /** Replace the pre-generated options (Decompose/Frame "+ more"). */
    onOptionsChange?: (options: any, state?: 'ready') => void;
    /** Candidate sources for Synthesize (prior scaffold outputs). */
    sources?: { id: string; functionType: FunctionType; selectedText: string; output?: string }[];
    /** Synthesize: when true, sources are picked on the working surface (chat
        messages / document passages) and this panel only shows the selected items
        (cfg.sourceItems) as removable chips + a hint, not the full candidate list. */
    externalSelection?: boolean;
    /** Synthesize/editor: whether on-surface passage-select mode is currently on. */
    selectMode?: boolean;
    /** Synthesize/editor: toggle passage-select mode (renders the Select sources button). */
    onToggleSelectMode?: () => void;
    /** Synthesize external mode: remove a selected source by id. */
    onRemoveSource?: (id: string) => void;
    /** Synthesize external mode: guidance shown while nothing is selected. */
    selectionHint?: string;
}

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
// which query each kept paper came from. Shared by the config panel and the slash
// composer, which run the same search against /api/academic-search.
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

// ---------------------------------------------------------------------------
// SelectableOption — shared radio/check row used by Frame, Critique, and
// Synthesize. The accent color drives the border, tint, and icon via the
// `--accent` CSS variable, so every scaffold's selection looks the same.
// ---------------------------------------------------------------------------
export function SelectableOption({
    selected,
    accent,
    onClick,
    children,
    className = '',
    actions,
}: {
    selected: boolean;
    accent: string;
    onClick?: () => void;
    children: ReactNode;
    className?: string;
    actions?: ReactNode;
}) {
    return (
        <div
            className={`selectable-option ${selected ? 'selected' : ''} ${className}`}
            style={{ '--accent': accent } as CSSProperties}
            onClick={onClick}
        >
            <div className="selectable-radio">
                {selected ? <CheckCircle2 size={14} /> : <Circle size={14} />}
            </div>
            <div className="selectable-body">{children}</div>
            {actions}
        </div>
    );
}

function tabTitleAndContent(tabId: string | null) {
    const tabs = useEditorStore.getState().tabs;
    const tab = tabs.find(t => t.id === tabId);
    const titleMatch = (tab?.content || '').match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
    return {
        title: titleMatch?.[1]?.replace(/<[^>]*>/g, '') || '',
        description: tab?.content || '',
    };
}

// The grounding text a scaffold operates on: the user's focus (frame/decompose
// highlight) when present, else the whole-idea fallback. Single source of truth
// used by both surfaces for config regen calls and execution.
export function effectiveFocus(focus: string | undefined, base: string): string {
    return (focus && focus.trim()) ? focus.trim() : (base || '');
}

// ---------------------------------------------------------------------------
// Decompose Config (formerly Distill)
// ---------------------------------------------------------------------------
export function DecomposeConfig({ config, options, theoreticalFrameworks, selectedText, tabId, onConfigChange, onOptionsChange, onFrameworksChange }: ScaffoldConfigProps) {
    const setGraphDelta = useUiStore(s => s.setGraphDelta);
    const [busy, setBusy] = useState<null | 'domains' | 'frameworks' | string>(null);
    const [newDomainInput, setNewDomainInput] = useState('');
    const [newConceptInput, setNewConceptInput] = useState('');
    const [addingConcept, setAddingConcept] = useState(false);
    const [addingDomain, setAddingDomain] = useState(false);
    const [editing, setEditing] = useState<{ domain: string; oldName: string; value: string } | null>(null);
    const cfg = config as Extract<AnnotationConfig, { type: 'decompose' }>;
    const domains: Record<string, string[]> = options || {};
    const frameworks: Record<string, string[]> = theoreticalFrameworks || {};
    const focusText = effectiveFocus(cfg.focus, selectedText);
    const extracted = cfg.extractedConcepts || [];
    const active = cfg.activeConcept || '';

    // A backend decompose call, grounded on the active concept.
    const call = async (subOperation: string, extra: Record<string, any>) => {
        const res = await apiFetch('/api/agent', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'decompose', selectedText: focusText,
                nodeContent: tabTitleAndContent(tabId),
                userInput: { nodeId: tabId, subOperation, concept: active, ...extra },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        return data.payload?.output || {};
    };

    // Pick a concept → auto-run BOTH breakdowns (domains + frameworks) for it.
    const selectConcept = async (concept: string) => {
        onConfigChange({ activeConcept: concept });
        setBusy('domains');
        try {
            const [dom, fw] = await Promise.all([
                apiFetch('/api/agent', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'decompose', selectedText: focusText,
                        nodeContent: tabTitleAndContent(tabId),
                        userInput: { nodeId: tabId, subOperation: 'concept_domains', concept },
                    }),
                }).then(r => r.json()).then(d => d.payload?.output || {}),
                apiFetch('/api/agent', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'decompose', selectedText: focusText,
                        nodeContent: tabTitleAndContent(tabId),
                        userInput: { nodeId: tabId, subOperation: 'theoretical_taxonomy', concept },
                    }),
                }).then(r => r.json()).then(d => d.payload?.output || {}),
            ]);
            onOptionsChange?.(dom, 'ready');
            onFrameworksChange?.(fw);
        } catch (e) { console.error(e); }
        finally { setBusy(null); }
    };

    // Editable extracted-concept pills.
    const removeExtracted = (c: string) => {
        onConfigChange({ extractedConcepts: extracted.filter(x => x !== c) });
    };
    // Study log: the breakdown mixes AI-generated concepts with ones the
    // participant typed or renamed, and `selectedConcepts` can't tell them apart.
    // Record every self-authored name so adoption and manual direction separate.
    const markManualConcept = (name: string) => {
        const manual = cfg.manualConcepts || [];
        return manual.includes(name) ? manual : [...manual, name];
    };

    const commitAddConcept = () => {
        const v = newConceptInput.trim();
        setAddingConcept(false);
        setNewConceptInput('');
        if (!v || extracted.includes(v)) return;
        onConfigChange({ extractedConcepts: [...extracted, v], manualConcepts: markManualConcept(v) });
    };

    const confirmRename = (domain: string, oldName: string, newName: string) => {
        const trimmed = newName.trim();
        setEditing(null);
        if (!trimmed || trimmed === oldName) return;
        const next = { ...domains };
        next[domain] = next[domain].map(c => c === oldName ? trimmed : c);
        onOptionsChange?.(next, 'ready');
        const patch: Record<string, any> = { manualConcepts: markManualConcept(trimmed) };
        if (cfg.selectedConcepts?.includes(oldName)) {
            patch.selectedConcepts = cfg.selectedConcepts.map(c => c === oldName ? trimmed : c);
        }
        onConfigChange(patch);
    };

    const toggleConcept = (concept: string) => {
        const current = cfg.selectedConcepts || [];
        const next = current.includes(concept) ? current.filter(c => c !== concept) : [...current, concept];
        onConfigChange({ selectedConcepts: next });
    };

    // Within one domain, add more sub-concepts of the active concept.
    const handleMoreConcepts = async (domain: string) => {
        setBusy(domain);
        try {
            const output = await call('more_concepts', { domain, existingConcepts: domains[domain] || [] });
            const next = { ...domains };
            for (const [d, concepts] of Object.entries(output)) {
                next[d] = Array.from(new Set([...(next[d] || []), ...(concepts as string[])]));
            }
            onOptionsChange?.(next, 'ready');
        } catch (e) { console.error(e); }
        finally { setBusy(null); }
    };

    // Add another domain (typed via the inline "+ Domain" chip) and render its block.
    const commitAddDomain = async () => {
        const v = newDomainInput.trim();
        setAddingDomain(false);
        setNewDomainInput('');
        if (!v || domains[v]) return;
        // The domain name is the participant's; the concepts the backend returns
        // under it are still AI-generated. Logged as a manual steer, not adoption.
        onConfigChange({ manualDomains: [...(cfg.manualDomains || []), v] });
        setBusy('domains');
        try {
            const output = await call('more_domains', { existingDomains: Object.keys(domains), newDomains: v });
            const next = { ...domains };
            for (const [domain, concepts] of Object.entries(output)) {
                if (!next[domain]) next[domain] = concepts as string[];
            }
            onOptionsChange?.(next, 'ready');
        } catch (e) { console.error(e); }
        finally { setBusy(null); }
    };

    // Request additional theoretical framework(s) for the active concept.
    const handleMoreFrameworks = async () => {
        setBusy('frameworks');
        try {
            const output = await call('more_frameworks', { existingFrameworks: Object.keys(frameworks) });
            const merged = { ...frameworks };
            for (const [fw, subs] of Object.entries(output)) {
                merged[fw] = Array.from(new Set([...(merged[fw] || []), ...(subs as string[])]));
            }
            onFrameworksChange?.(merged);
        } catch (e) { console.error(e); }
        finally { setBusy(null); }
    };

    const hasDomains = Object.keys(domains).length > 0;
    const hasFrameworks = Object.keys(frameworks).length > 0;

    const renderChip = (domain: string, concept: string) => {
        const isEditing = editing?.domain === domain && editing?.oldName === concept;
        const isSelected = cfg.selectedConcepts?.includes(concept) ?? false;
        if (isEditing) {
            return (
                <input
                    key={concept}
                    autoFocus
                    className="concept-chip-edit"
                    value={editing.value}
                    onChange={e => setEditing({ ...editing, value: e.target.value })}
                    onBlur={() => confirmRename(domain, concept, editing.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter') confirmRename(domain, concept, editing.value);
                        if (e.key === 'Escape') setEditing(null);
                    }}
                />
            );
        }
        return (
            <label
                key={concept}
                className={`concept-chip ${isSelected ? 'selected' : ''}`}
                title="Click to select · Double-click to rename"
                onDoubleClick={e => { e.preventDefault(); setEditing({ domain, oldName: concept, value: concept }); }}
            >
                <input type="checkbox" checked={isSelected} onChange={() => toggleConcept(concept)} style={{ display: 'none' }} />
                {concept}
            </label>
        );
    };

    return (
        <div className="config-panel">
            {/* Concept picker: choose ONE concept to break down two ways. */}
            <p className="config-label">Which concept to break down?</p>
            <div className="concept-chips" style={{ marginBottom: 8 }}>
                {extracted.map(c => (
                    <span key={c} className={`concept-chip ${active === c ? 'selected' : ''}`} style={{ cursor: 'pointer' }}>
                        <span onClick={() => selectConcept(c)}>{c}</span>
                        <X size={10} style={{ marginLeft: 4, opacity: 0.6 }} onClick={(e) => { e.stopPropagation(); removeExtracted(c); }} />
                    </span>
                ))}
                {addingConcept ? (
                    <input
                        autoFocus
                        className="concept-chip-edit"
                        placeholder="concept…"
                        value={newConceptInput}
                        onChange={e => setNewConceptInput(e.target.value)}
                        onBlur={commitAddConcept}
                        onKeyDown={e => {
                            if (e.key === 'Enter') commitAddConcept();
                            if (e.key === 'Escape') { setAddingConcept(false); setNewConceptInput(''); }
                        }}
                    />
                ) : (
                    <span className="concept-chip add-chip" style={{ borderStyle: 'dashed', cursor: 'pointer' }} onClick={() => setAddingConcept(true)}>
                        + Concept
                    </span>
                )}
            </div>

            {active && (
                <>
                    <div className="theory-divider" />
                    <p className="selection-summary" style={{ color: SKILL_COLORS.decompose, marginBottom: 6 }}>
                        Breaking down: <strong>{active}</strong>
                        {busy === 'domains' && <Loader2 size={11} className="spin" style={{ marginLeft: 6, verticalAlign: 'middle' }} />}
                    </p>

                    {/* BY FRAMEWORK */}
                    <div className="domain-header">
                        <span className="config-label theory-label" style={{ margin: 0 }}>
                            <BookOpen size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                            By theoretical framework
                        </span>
                        <button className="btn-xs" onClick={handleMoreFrameworks} disabled={busy !== null}>
                            {busy === 'frameworks' ? <Loader2 size={11} className="spin" /> : '+ More'}
                        </button>
                    </div>
                    {hasFrameworks
                        ? Object.entries(frameworks).map(([framework, subtypes]) => (
                            <div key={framework} className="distill-domain-group">
                                <div className="domain-header">
                                    <span className="domain-title theory-framework-name">{framework}</span>
                                </div>
                                <div className="concept-chips">
                                    {subtypes.map(subtype => (
                                        <label
                                            key={subtype}
                                            className={`concept-chip ${cfg.selectedConcepts.includes(subtype) ? 'selected' : ''}`}
                                            onClick={() => toggleConcept(subtype)}
                                        >
                                            {subtype}
                                        </label>
                                    ))}
                                </div>
                            </div>
                        ))
                        : busy !== 'domains' && <p className="config-hint">No well-known frameworks found.</p>}

                    <div className="theory-divider" />

                    {/* BY DOMAIN */}
                    <p className="config-label">By research domain</p>
                    {hasDomains && Object.entries(domains).map(([domain, concepts]) => (
                        <div key={domain} className="distill-domain-group">
                            <div className="domain-header">
                                <span className="domain-title">{domain}</span>
                                <button className="btn-xs" onClick={() => handleMoreConcepts(domain)} disabled={busy !== null}>
                                    {busy === domain ? <Loader2 size={11} className="spin" /> : '+ More'}
                                </button>
                            </div>
                            <div className="concept-chips">
                                {(concepts as string[]).map(concept => renderChip(domain, concept))}
                            </div>
                        </div>
                    ))}
                    <div className="concept-chips">
                        {addingDomain ? (
                            <input
                                autoFocus
                                className="concept-chip-edit"
                                placeholder="domain…"
                                value={newDomainInput}
                                onChange={e => setNewDomainInput(e.target.value)}
                                onBlur={commitAddDomain}
                                onKeyDown={e => {
                                    if (e.key === 'Enter') commitAddDomain();
                                    if (e.key === 'Escape') { setAddingDomain(false); setNewDomainInput(''); }
                                }}
                            />
                        ) : (
                            <span className="concept-chip add-chip" style={{ borderStyle: 'dashed', cursor: 'pointer' }} onClick={() => setAddingDomain(true)}>
                                {busy === 'domains' ? <Loader2 size={11} className="spin" /> : '+ Domain'}
                            </span>
                        )}
                    </div>

                    {cfg.selectedConcepts?.length > 0 && (
                        <p className="selection-summary" style={{ color: SKILL_COLORS.decompose }}>{cfg.selectedConcepts.length} concept(s) selected</p>
                    )}
                </>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Elaborate Config
// ---------------------------------------------------------------------------
export function ElaborateConfig({ config, onConfigChange }: ScaffoldConfigProps) {
    const cfg = config as Extract<AnnotationConfig, { type: 'elaborate' }>;
    const PAGE_SIZE = 10;
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<any[]>([]);
    const [isSearching, setIsSearching] = useState(false);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(false);
    const [sortBy, setSortBy] = useState<'relevance' | 'citations'>('relevance');
    const nextOffsetRef = useRef(0);
    const activeQueryRef = useRef('');

    const fetchPage = async (offset: number): Promise<any[]> => {
        const res = await apiFetch('/api/academic-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: activeQueryRef.current, offset, sort_by: sortBy }),
        });
        const data = await res.json();
        return (data.results || []) as any[];
    };

    const handleSearch = async () => {
        if (!searchQuery.trim()) return;
        activeQueryRef.current = searchQuery.trim();
        setIsSearching(true);
        setHasMore(false);
        try {
            const results = await fetchPage(0);
            const existingIds = new Set(cfg.paperIds);
            setSearchResults(results.filter((r: any) => !existingIds.has(r.id)));
            nextOffsetRef.current = PAGE_SIZE;
            setHasMore(results.length > 0);
            // Study log: the query is the participant's steer, kept whether or not
            // anything from it is ultimately selected.
            onConfigChange(recordSearchPatch(cfg, activeQueryRef.current, sortBy, results.length));
        } catch (e) { console.error(e); }
        finally { setIsSearching(false); }
    };

    const loadMore = async () => {
        if (isLoadingMore || isSearching || !hasMore || !activeQueryRef.current) return;
        setIsLoadingMore(true);
        try {
            const results = await fetchPage(nextOffsetRef.current);
            nextOffsetRef.current += PAGE_SIZE;
            setHasMore(results.length > 0);
            const existingIds = new Set(cfg.paperIds);
            setSearchResults(prev => {
                const seen = new Set(prev.map(p => p.id));
                const fresh = results.filter((r: any) => !existingIds.has(r.id) && !seen.has(r.id));
                return [...prev, ...fresh];
            });
        } catch (e) { console.error(e); }
        finally { setIsLoadingMore(false); }
    };

    const handleResultsScroll = (e: React.UIEvent<HTMLDivElement>) => {
        const el = e.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 48) loadMore();
    };

    const addPaper = (paper: any) => {
        if (cfg.paperIds.includes(paper.id)) return;
        onConfigChange({
            paperIds: [...cfg.paperIds, paper.id],
            paperObjects: [...cfg.paperObjects, paper],
            ...attributePaperPatch(cfg, paper.id, activeQueryRef.current),
        });
        setSearchResults(prev => prev.filter(r => r.id !== paper.id));
    };

    const removePaper = (paperId: string) => {
        onConfigChange({
            paperIds: cfg.paperIds.filter(id => id !== paperId),
            paperObjects: cfg.paperObjects.filter((p: any) => p.id !== paperId),
        });
    };

    return (
        <div className="config-panel">
            <p className="config-label">What to elaborate on:</p>
            <textarea
                className="motivation-textarea"
                placeholder="Describe what aspects to expand, what details to add..."
                value={cfg.motivation}
                onChange={e => onConfigChange({ motivation: e.target.value })}
                rows={3}
            />
            <p className="config-label mt-2">Attach reference papers:</p>
            {cfg.paperObjects.length > 0 && (
                <div className="selected-papers">
                    {cfg.paperObjects.map((p: any) => (
                        <div key={p.id} className="paper-chip">
                            <span>{p.title?.slice(0, 50)}{p.title?.length > 50 ? '…' : ''}</span>
                            <button onClick={() => removePaper(p.id)}><X size={10} /></button>
                        </div>
                    ))}
                </div>
            )}
            <div className="search-row">
                <input
                    className="input-sm"
                    placeholder="Search papers..."
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleSearch(); }}
                />
                <select className="sort-select" value={sortBy} onChange={e => setSortBy(e.target.value as any)}>
                    <option value="relevance">Relevance</option>
                    <option value="citations">Citations</option>
                </select>
                <button className="btn-sm" onClick={handleSearch} disabled={isSearching}>
                    {isSearching ? <Loader2 size={12} className="spin" /> : <Search size={12} />}
                </button>
            </div>
            {searchResults.length > 0 && (
                <div className="search-results" onScroll={handleResultsScroll}>
                    {searchResults.map((r: any) => (
                        <div key={r.id} className="search-result-item" onClick={() => addPaper(r)}>
                            <div className="result-title">{r.title}</div>
                            <div className="result-meta">{r.authors?.[0]} {r.year && `(${r.year})`} · {r.cited_by_count || 0} citations</div>
                            {(r.venue || r.url) && (
                                <div className="result-venue-row">
                                    {r.venue && <span className="result-venue">{r.venue}</span>}
                                    {r.url && (
                                        <a
                                            className="result-link"
                                            href={r.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            onClick={e => e.stopPropagation()}
                                        >
                                            <ExternalLink size={11} /> Link
                                        </a>
                                    )}
                                </div>
                            )}
                        </div>
                    ))}
                    {isLoadingMore && (
                        <div className="search-results-footer">
                            <Loader2 size={12} className="spin" /> Loading more…
                        </div>
                    )}
                    {!isLoadingMore && !hasMore && (
                        <div className="search-results-footer muted">No more results</div>
                    )}
                </div>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Critique Config
// ---------------------------------------------------------------------------
export function CritiqueConfig({ config, selectedText, onConfigChange }: ScaffoldConfigProps) {
    const cfg = config as Extract<AnnotationConfig, { type: 'critique' }>;
    const selectedSets = cfg.selectedSets ?? [];
    const freeformPrompt = cfg.freeformPrompt ?? '';
    const isFreeform = freeformPrompt.trim().length > 0;

    const toggleSet = (id: string) => {
        const next = selectedSets.includes(id)
            ? selectedSets.filter(s => s !== id)
            : [...selectedSets, id];
        onConfigChange({ selectedSets: next });
    };

    const setFreeform = (value: string) =>
        onConfigChange({ freeformPrompt: value, mode: value.trim() ? 'freeform' : 'direct' });

    const snippet = selectedText.slice(0, 40) + (selectedText.length > 40 ? '…' : '');

    return (
        <div className="config-panel">
            <p className="config-label">Evaluate against frameworks:</p>
            <div className={isFreeform ? 'critique-section dimmed' : 'critique-section'}>
                {CRITIQUE_FRAMEWORKS.map(fw => (
                    <SelectableOption
                        key={fw.id}
                        accent={SKILL_COLORS.critique}
                        selected={selectedSets.includes(fw.id)}
                        onClick={() => toggleSet(fw.id)}
                    >
                        <span className="framework-name">{fw.name}</span>
                        <div className="framework-metrics">
                            {fw.metrics.map(m => m.name).join(' · ')}
                        </div>
                    </SelectableOption>
                ))}
            </div>

            <div className="critique-or-divider"><span>or focus on one point</span></div>

            <textarea
                className="criterion-desc"
                value={freeformPrompt}
                onChange={e => setFreeform(e.target.value)}
                rows={3}
                placeholder="e.g. Is this argument logically sound? Does the evidence support the claim?"
            />

            <p className="config-hint">
                {isFreeform
                    ? <>Critiques the selected text only ("{snippet}"), grounded in relevant literature.</>
                    : selectedSets.length
                        ? 'Evaluates the whole idea against the selected frameworks.'
                        : 'Select a framework above, or type a focus below.'}
            </p>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Frame Config
// ---------------------------------------------------------------------------
export function FrameConfig({ config, options, selectedText, tabId, onConfigChange, onOptionsChange }: ScaffoldConfigProps) {
    const setGraphDelta = useUiStore(s => s.setGraphDelta);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const cfg = config as Extract<AnnotationConfig, { type: 'frame' }>;
    const framings: Array<{ type: string; framing: string }> = options || [];
    const focusText = effectiveFocus(cfg.focus, selectedText);

    const handleMoreFramings = async () => {
        setIsLoadingMore(true);
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'frame',
                    selectedText: focusText,
                    nodeContent: tabTitleAndContent(tabId),
                    userInput: { subOperation: 'more', existingFramings: framings, refinement: cfg.refinement || '' },
                }),
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output;
            if (Array.isArray(output)) {
                onOptionsChange?.([...framings, ...output], 'ready');
            }
        } catch (e) { console.error(e); }
        finally { setIsLoadingMore(false); }
    };

    const TYPE_LABELS: Record<string, string> = {
        gap: 'Gap', tension: 'Tension', anomaly: 'Anomaly', design: 'Design Problem',
    };

    return (
        <div className="config-panel">
            <p className="config-label">Select a problem framing:</p>
            {framings.map((opt, i) => (
                <SelectableOption
                    key={i}
                    accent={SKILL_COLORS.frame}
                    selected={cfg.selectedIndex === i}
                    // Carry the adopted framing's text alongside its index: the
                    // framing list isn't logged, so the index alone tells the
                    // study log nothing about what was adopted.
                    onClick={() => onConfigChange({
                        selectedIndex: i,
                        selectedFraming: opt.framing,
                        framingSource: 'suggested',
                    })}
                >
                    {opt.type && (
                        <span className="option-type-label">{TYPE_LABELS[opt.type] || opt.type}</span>
                    )}
                    <span className="option-text">{opt.framing}</span>
                </SelectableOption>
            ))}
            <button className="btn-sm mt-2" onClick={handleMoreFramings} disabled={isLoadingMore}>
                {isLoadingMore ? <Loader2 size={12} className="spin" /> : '+ More framings'}
            </button>
            <div style={{ marginTop: 12 }}>
                <p className="config-label" style={{ marginBottom: 6 }}>Optional refinement:</p>
                <div className="more-domain-row">
                    <input
                        className="input-sm"
                        placeholder="Guide the problem statement generation..."
                        value={cfg.refinement}
                        onChange={e => onConfigChange({ refinement: e.target.value })}
                        onKeyDown={e => { if (e.key === 'Enter') handleMoreFramings(); }}
                    />
                    <button className="btn-sm" onClick={handleMoreFramings} disabled={isLoadingMore}>
                        {isLoadingMore ? <Loader2 size={12} className="spin" /> : 'Refine'}
                    </button>
                </div>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Direction input — a text input with an "Applied" affirmation on Set.
// ---------------------------------------------------------------------------
function DirectionInput({ value, placeholder, onChange }: { value: string; placeholder: string; onChange: (v: string) => void }) {
    const direction = value ?? '';
    const [appliedValue, setAppliedValue] = useState<string | null>(direction.trim() ? direction : null);
    const isApplied = direction.trim() !== '' && direction === appliedValue;

    const apply = () => {
        if (!direction.trim()) return;
        setAppliedValue(direction);
    };

    return (
        <div className="more-domain-row">
            <input
                className="input-sm"
                placeholder={placeholder}
                value={direction}
                onChange={e => onChange(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') apply(); }}
            />
            <button
                className={`btn-sm${isApplied ? ' applied' : ''}`}
                onClick={apply}
                disabled={!direction.trim()}>
                {isApplied ? <><CheckCircle2 size={12} /> Applied</> : 'Set'}
            </button>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Synthesize Config
// ---------------------------------------------------------------------------
export function SynthesizeConfig({ config, sources = [], onConfigChange, externalSelection, selectMode, onToggleSelectMode, onRemoveSource, selectionHint }: ScaffoldConfigProps) {
    const cfg = config as Extract<AnnotationConfig, { type: 'synthesize' }>;

    const toggleSource = (id: string) => {
        const current = cfg.selectedAnnotationIds || [];
        const next = current.includes(id)
            ? current.filter(aid => aid !== id)
            : [...current, id];
        onConfigChange({ selectedAnnotationIds: next });
    };

    const summaryOf = (out?: string): string => {
        const s = (out ?? '').trim();
        if (!s) return '';
        return s.length > 60 ? s.slice(0, 60) + '…' : s;
    };

    const directionInput = (
        <div style={{ marginTop: 10 }}>
            <p className="config-label" style={{ marginBottom: 6 }}>What to synthesize:</p>
            <DirectionInput
                value={cfg.direction ?? ''}
                placeholder="e.g. a research gap, a unifying framework, a theoretical construct…"
                onChange={v => onConfigChange({ direction: v })}
            />
        </div>
    );

    // External-selection mode: sources are picked on the working surface (chat
    // messages / document passages). Here we only show the picked items as
    // removable chips + a hint; selection/deselection happens on the surface.
    if (externalSelection) {
        const items = cfg.sourceItems || [];
        return (
            <div className="config-panel">
                {onToggleSelectMode && (
                    <button
                        className={`btn-sm synth-select-toggle${selectMode ? ' selecting' : ''}`}
                        onClick={onToggleSelectMode}
                    >
                        {selectMode ? <><CheckCircle2 size={12} /> Done selecting</> : 'Select sources'}
                    </button>
                )}
                {items.length === 0 ? (
                    <div className="scaffold-guide" style={{ '--fn-color': SKILL_COLORS.synthesize } as CSSProperties}>
                        <div className="scaffold-guide-step">
                            <span className="scaffold-guide-num">1</span>
                            <span>{selectionHint || 'Select sources on the surface to synthesize.'}</span>
                        </div>
                    </div>
                ) : (
                    items.map(it => (
                        <SelectableOption
                            key={it.id}
                            accent={SKILL_COLORS.synthesize}
                            selected
                            actions={<button className="btn-icon" title="Remove" onClick={() => onRemoveSource?.(it.id)}><X size={12} /></button>}
                        >
                            {(it.label || it.functionType) && (
                                <div className="synthesize-chip-head">
                                    <span className="option-type-label">{it.label || (it.functionType ? (skillByKey[it.functionType]?.label ?? it.functionType) : '')}</span>
                                </div>
                            )}
                            <span className="option-desc">{summaryOf(it.text)}</span>
                        </SelectableOption>
                    ))
                )}
                {items.length > 0 && (
                    <p className="selection-summary" style={{ color: SKILL_COLORS.synthesize }}>{items.length} source(s) selected</p>
                )}
                {directionInput}
            </div>
        );
    }

    return (
        <div className="config-panel">
            <p className="config-label">Select items to synthesize:</p>
            {sources.length === 0 ? (
                <p style={{ fontSize: 12, color: '#94a3b8', fontStyle: 'italic' }}>
                    Nothing to synthesize yet. Run Decompose, Frame, or Elaborate first.
                </p>
            ) : (
                sources.map(a => {
                    const isSelected = cfg.selectedAnnotationIds?.includes(a.id) ?? false;
                    const summary = summaryOf(a.output);
                    return (
                        <SelectableOption
                            key={a.id}
                            accent={SKILL_COLORS[a.functionType]}
                            selected={isSelected}
                            onClick={() => toggleSource(a.id)}
                        >
                            <div className="synthesize-chip-head">
                                <span className="option-type-label">{skillByKey[a.functionType]?.label ?? a.functionType}</span>
                                <span className="synthesize-chip-snippet">
                                    "{a.selectedText.slice(0, 30)}{a.selectedText.length > 30 ? '…' : ''}"
                                </span>
                            </div>
                            {summary && <span className="option-desc">{summary}</span>}
                        </SelectableOption>
                    );
                })
            )}
            {cfg.selectedAnnotationIds?.length > 0 && (
                <p className="selection-summary" style={{ color: SKILL_COLORS.synthesize }}>{cfg.selectedAnnotationIds.length} item(s) selected</p>
            )}
            {directionInput}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Associate / Think-Outside-the-Box Config — a "seed" steer. These are dialogue
// scaffolds; the seed nudges which cross-domain link or provocation to pursue.
// On open we pre-generate a few suggested directions (the `-seed` backend op) so
// the user has pickable starting points and can request more, mirroring the
// Frame/Decompose option pattern. The seed stays optional — a picked card fills
// the textarea, and a blank seed lets the model choose.
// ---------------------------------------------------------------------------
function SeedConfig({ config, options, selectedText, tabId, onConfigChange, onOptionsChange, placeholder, backendOp, accent }: ScaffoldConfigProps & { placeholder: string; backendOp: string; accent: string }) {
    const cfg = config as Extract<AnnotationConfig, { type: 'associate' | 'thinkOutsideBox' }>;
    // Internal state is the render source of truth so this works on every surface
    // (chat popover, editor sidebar, plan preview) regardless of `options` wiring.
    // When the caller pre-generates suggestions (slash composer's ensureSeeds), it
    // passes them via `options`; we hydrate from those and skip the auto-fetch.
    const [suggestions, setSuggestions] = useState<SeedSuggestion[]>(() => normalizeSeedSuggestions(options));
    const [isLoading, setIsLoading] = useState(false);
    const didAutoFetch = useRef(false);
    const seedTextareaRef = useRef<HTMLTextAreaElement>(null);

    // Study log: picking a suggestion and writing your own both land in cfg.seed,
    // so each write is tagged with where it came from (see adoptSteerPatch above).
    const pickSeed = (s: SeedSuggestion) =>
        onConfigChange(adoptSteerPatch('seed', s.text, cfg.seed !== s.text, SEED_STEER_KEYS));

    const typeSeed = (text: string) =>
        onConfigChange(typedSteerPatch('seed', text, cfg.adoptedSeed, SEED_STEER_KEYS));

    // Keep in sync when the parent replaces `options` (e.g. after its own fetch).
    useEffect(() => {
        const fromOptions = normalizeSeedSuggestions(options);
        if (fromOptions.length) { setSuggestions(fromOptions); didAutoFetch.current = true; }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [options]);

    // Auto-grow the "write your own" textarea so a selected suggestion (which
    // fills the seed) is fully visible instead of being clipped at 3 rows.
    useLayoutEffect(() => {
        const el = seedTextareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${el.scrollHeight}px`;
    }, [cfg.seed]);

    const fetchSeeds = async (existing: SeedSuggestion[]) => {
        setIsLoading(true);
        try {
            const node = tabTitleAndContent(tabId);
            const idea = node.description || selectedText || '';
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: `${backendOp}-seed`,
                    selectedText: node.description ? selectedText : '',
                    nodeContent: { title: node.title, description: idea },
                    userInput: { nodeId: tabId, existingSeeds: existing.map(s => s.text) },
                }),
            });
            const data = await res.json();
            const fresh = normalizeSeedSuggestions(data.payload?.output);
            const next = [...existing, ...fresh];
            setSuggestions(next);
            onOptionsChange?.(next, 'ready');
        } catch (e) { console.error('Seed suggestion fetch failed:', e); }
        finally { setIsLoading(false); }
    };

    // Auto-generate suggestions when the config first opens (guarded so React
    // StrictMode's double-invoked mount effect doesn't fire two fetches).
    useEffect(() => {
        if (didAutoFetch.current || suggestions.length) return;
        didAutoFetch.current = true;
        fetchSeeds([]);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
        <div className="config-panel">
            <p className="config-label">Suggested directions:</p>
            {suggestions.length === 0 && isLoading && (
                <div className="search-results-footer">
                    <Loader2 size={12} className="spin" /> Generating directions…
                </div>
            )}
            {suggestions.map((s, i) => (
                <SelectableOption
                    key={i}
                    accent={accent}
                    selected={cfg.seed === s.text}
                    onClick={() => pickSeed(s)}
                >
                    {s.tag && <span className="option-type-label">{s.tag}</span>}
                    <span className="option-text">{s.text}</span>
                </SelectableOption>
            ))}
            <button className="btn-sm mt-2" onClick={() => fetchSeeds(suggestions)} disabled={isLoading}>
                {isLoading ? <Loader2 size={12} className="spin" /> : '+ More directions'}
            </button>
            <div style={{ marginTop: 12 }}>
                <p className="config-label" style={{ marginBottom: 6 }}>Or write your own:</p>
                <textarea
                    ref={seedTextareaRef}
                    className="motivation-textarea"
                    style={{ '--focus-accent': accent, resize: 'none', overflow: 'hidden' } as React.CSSProperties}
                    placeholder={placeholder}
                    value={cfg.seed ?? ''}
                    onChange={e => typeSeed(e.target.value)}
                    rows={3}
                />
            </div>
        </div>
    );
}

export function AssociateConfig(props: ScaffoldConfigProps) {
    return <SeedConfig {...props} backendOp="associate" accent={SKILL_COLORS.associate} placeholder="e.g. connect this to biology, economics, or a specific analogy…" />;
}

export function ThinkOutsideBoxConfig(props: ScaffoldConfigProps) {
    return <SeedConfig {...props} backendOp="think-outside-the-box" accent={SKILL_COLORS.thinkOutsideBox} placeholder="e.g. what assumption should we overturn? what if the opposite were true?" />;
}

// ---------------------------------------------------------------------------
// Dispatcher — renders the right config component for a scaffold key.
// ---------------------------------------------------------------------------
export function ScaffoldConfig({ functionType, ...props }: ScaffoldConfigProps & { functionType: FunctionType }) {
    switch (functionType) {
        case 'frame': return <FrameConfig {...props} />;
        case 'associate': return <AssociateConfig {...props} />;
        case 'thinkOutsideBox': return <ThinkOutsideBoxConfig {...props} />;
        case 'elaborate': return <ElaborateConfig {...props} />;
        case 'decompose': return <DecomposeConfig {...props} />;
        case 'critique': return <CritiqueConfig {...props} />;
        case 'synthesize': return <SynthesizeConfig {...props} />;
        default: return null;
    }
}
