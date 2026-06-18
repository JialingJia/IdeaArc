import { useState, useRef } from 'react';
import { ChevronLeft, ChevronRight, ChevronDown, Play, Pause, RotateCcw, Plus, Trash2, Search, X, GripVertical, Circle, CheckCircle2, Loader2, BookOpen, ExternalLink, Sparkles } from 'lucide-react';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { useUiStore } from '../store/useUiStore';
import { usePipelineRunner } from '../hooks/usePipelineRunner';
import { apiFetch } from '../services/api';
import { useEditorStore } from '../store/useEditorStore';
import type { FunctionType, InferenceType, Annotation, AnnotationConfig } from '../types';
import { FUNCTION_DESCRIPTIONS } from '../types';

const FUNCTION_COLORS: Record<FunctionType, string> = {
    frame: '#f59e0b', // amber
    distill: '#8b5cf6', // violet
    elaborate: '#10b981', // emerald
    synthesize: '#ec4899', // pink
    critique: '#ef4444', // red
    infer: '#0891b2', // cyan
};

const FUNCTION_LABELS: Record<FunctionType, string> = {
    frame: 'Frame',
    distill: 'Distill',
    elaborate: 'Elaborate',
    synthesize: 'Synthesize',
    critique: 'Critique',
    infer: 'Infer',
};

// ---------------------------------------------------------------------------
// Distill Config
// ---------------------------------------------------------------------------
function DistillConfig({ annotation }: { annotation: Annotation }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const updateAnnotationOptions = useAnnotationStore(s => s.updateAnnotationOptions);
    const setGraphDelta = useUiStore(s => s.setGraphDelta);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [newDomainInput, setNewDomainInput] = useState('');
    const [editingConcept, setEditingConcept] = useState<{ domain: string; oldName: string; value: string } | null>(null);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'distill' }>;
    const domains: Record<string, string[]> = annotation.options || {};

    const confirmRename = (domain: string, oldName: string, newName: string) => {
        const trimmed = newName.trim();
        setEditingConcept(null);
        if (!trimmed || trimmed === oldName) return;
        // Update options map
        const nextOptions = { ...domains };
        nextOptions[domain] = nextOptions[domain].map(c => c === oldName ? trimmed : c);
        updateAnnotationOptions(annotation.id, nextOptions, 'ready');
        // Keep selectedConcepts in sync if oldName was selected
        if (cfg.selectedConcepts?.includes(oldName)) {
            updateAnnotationConfig(annotation.id, {
                selectedConcepts: cfg.selectedConcepts.map(c => c === oldName ? trimmed : c),
            } as any);
        }
    };

    const toggleConcept = (concept: string) => {
        const current = cfg.selectedConcepts || [];
        const next = current.includes(concept)
            ? current.filter(c => c !== concept)
            : [...current, concept];
        updateAnnotationConfig(annotation.id, { selectedConcepts: next } as any);
    };

    const handleMoreDomains = async () => {
        setIsLoadingMore(true);
        try {
            const tabs = useEditorStore.getState().tabs;
            const tab = tabs.find(t => t.id === annotation.tabId);
            const titleMatch = (tab?.content || '').match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'distill',
                    selectedText: annotation.selectedText,
                    nodeContent: { title: titleMatch?.[1]?.replace(/<[^>]*>/g, '') || '', description: tab?.content || '' },
                    userInput: {
                        nodeId: annotation.tabId,
                        subOperation: 'more_domains',
                        existingDomains: Object.keys(domains),
                        newDomains: newDomainInput,
                    },
                }),
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output || {};
            const next = { ...domains };
            for (const [domain, concepts] of Object.entries(output)) {
                if (!next[domain]) next[domain] = concepts as string[];
            }
            updateAnnotationOptions(annotation.id, next, 'ready');
            setNewDomainInput('');
        } catch (e) { console.error(e); }
        finally { setIsLoadingMore(false); }
    };

    const handleMoreConcepts = async (domain: string) => {
        setIsLoadingMore(true);
        try {
            const tabs = useEditorStore.getState().tabs;
            const tab = tabs.find(t => t.id === annotation.tabId);
            const titleMatch = (tab?.content || '').match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'distill',
                    selectedText: annotation.selectedText,
                    nodeContent: { title: titleMatch?.[1]?.replace(/<[^>]*>/g, '') || '', description: tab?.content || '' },
                    userInput: {
                        nodeId: annotation.tabId,
                        subOperation: 'more_concepts',
                        domain,
                        existingConcepts: domains[domain] || [],
                    },
                }),
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output || {};
            const next = { ...domains };
            for (const [d, concepts] of Object.entries(output)) {
                next[d] = Array.from(new Set([...(next[d] || []), ...(concepts as string[])]));
            }
            updateAnnotationOptions(annotation.id, next, 'ready');
        } catch (e) { console.error(e); }
        finally { setIsLoadingMore(false); }
    };

    const theories = annotation.theoreticalFrameworks;
    const hasTheories = theories && Object.keys(theories).length > 0;

    return (
        <div className="config-panel">
            {hasTheories && (
                <>
                    <p className="config-label theory-label">
                        <BookOpen size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                        Known Frameworks
                    </p>
                    {Object.entries(theories!).map(([framework, subtypes]) => (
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
                    ))}
                    <div className="theory-divider" />
                </>
            )}
            <p className="config-label">Suggested Domains</p>
            {Object.entries(domains).map(([domain, concepts]) => (
                <div key={domain} className="distill-domain-group">
                    <div className="domain-header">
                        <span className="domain-title">{domain}</span>
                        <button className="btn-xs" onClick={() => handleMoreConcepts(domain)} disabled={isLoadingMore}>
                            + More
                        </button>
                    </div>
                    <div className="concept-chips">
                        {(concepts as string[]).map(concept => {
                            const isEditing = editingConcept?.domain === domain && editingConcept?.oldName === concept;
                            const isSelected = cfg.selectedConcepts?.includes(concept) ?? false;
                            if (isEditing) {
                                return (
                                    <input
                                        key={concept}
                                        autoFocus
                                        className="concept-chip-edit"
                                        value={editingConcept.value}
                                        onChange={e => setEditingConcept({ ...editingConcept, value: e.target.value })}
                                        onBlur={() => confirmRename(domain, concept, editingConcept.value)}
                                        onKeyDown={e => {
                                            if (e.key === 'Enter') confirmRename(domain, concept, editingConcept.value);
                                            if (e.key === 'Escape') setEditingConcept(null);
                                        }}
                                    />
                                );
                            }
                            return (
                                <label
                                    key={concept}
                                    className={`concept-chip ${isSelected ? 'selected' : ''}`}
                                    title="Click to select · Double-click to rename"
                                    onDoubleClick={e => {
                                        e.preventDefault();
                                        setEditingConcept({ domain, oldName: concept, value: concept });
                                    }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={isSelected}
                                        onChange={() => toggleConcept(concept)}
                                        style={{ display: 'none' }}
                                    />
                                    {concept}
                                </label>
                            );
                        })}
                    </div>
                </div>
            ))}
            <div className="more-domain-row">
                <input
                    className="input-sm"
                    placeholder="Suggest a domain..."
                    value={newDomainInput}
                    onChange={e => setNewDomainInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleMoreDomains(); }}
                />
                <button className="btn-sm" onClick={handleMoreDomains} disabled={isLoadingMore}>
                    {isLoadingMore ? <Loader2 size={12} className="spin" /> : '+ Domain'}
                </button>
            </div>
            <label className="toggle-row">
                <input
                    type="checkbox"
                    checked={cfg.appendExplanations}
                    onChange={e => updateAnnotationConfig(annotation.id, { appendExplanations: e.target.checked } as any)}
                />
                <span>Include explanations</span>
            </label>
            {cfg.selectedConcepts?.length > 0 && (
                <p className="selection-summary" style={{ color: '#8b5cf6' }}>{cfg.selectedConcepts.length} concept(s) selected</p>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Elaborate Config
// ---------------------------------------------------------------------------
function ElaborateConfig({ annotation }: { annotation: Annotation }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'elaborate' }>;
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
        updateAnnotationConfig(annotation.id, {
            paperIds: [...cfg.paperIds, paper.id],
            paperObjects: [...cfg.paperObjects, paper],
        } as any);
        setSearchResults(prev => prev.filter(r => r.id !== paper.id));
    };

    const removePaper = (paperId: string) => {
        updateAnnotationConfig(annotation.id, {
            paperIds: cfg.paperIds.filter(id => id !== paperId),
            paperObjects: cfg.paperObjects.filter((p: any) => p.id !== paperId),
        } as any);
    };

    return (
        <div className="config-panel">
            <p className="config-label">What to elaborate on:</p>
            <textarea
                className="motivation-textarea"
                placeholder="Describe what aspects to expand, what details to add..."
                value={cfg.motivation}
                onChange={e => updateAnnotationConfig(annotation.id, { motivation: e.target.value } as any)}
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
function CritiqueConfig({ annotation }: { annotation: Annotation }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'critique' }>;
    const criteria = cfg.criteria || [];

    const updateCriterion = (i: number, field: 'name' | 'description', value: string) => {
        const next = criteria.map((c, idx) => idx === i ? { ...c, [field]: value } : c);
        updateAnnotationConfig(annotation.id, { criteria: next } as any);
    };

    const addCriterion = () => {
        updateAnnotationConfig(annotation.id, {
            criteria: [...criteria, { name: 'New Criterion', description: '' }],
        } as any);
    };

    const removeCriterion = (i: number) => {
        updateAnnotationConfig(annotation.id, {
            criteria: criteria.filter((_, idx) => idx !== i),
        } as any);
    };

    return (
        <div className="config-panel">
            <p className="config-label">Evaluation criteria:</p>
            {criteria.map((c, i) => (
                <div key={i} className="criterion-row">
                    <div className="criterion-header">
                        <input
                            className="input-sm criterion-name"
                            value={c.name}
                            onChange={e => updateCriterion(i, 'name', e.target.value)}
                        />
                        <button className="btn-icon danger" onClick={() => removeCriterion(i)}>
                            <Trash2 size={12} />
                        </button>
                    </div>
                    <textarea
                        className="criterion-desc"
                        value={c.description}
                        onChange={e => updateCriterion(i, 'description', e.target.value)}
                        rows={2}
                        placeholder="Description..."
                    />
                </div>
            ))}
            <button className="btn-sm mt-2" onClick={addCriterion}>
                <Plus size={12} /> Add criterion
            </button>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Frame Config
// ---------------------------------------------------------------------------
function FrameConfig({ annotation }: { annotation: Annotation }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const updateAnnotationOptions = useAnnotationStore(s => s.updateAnnotationOptions);
    const setGraphDelta = useUiStore(s => s.setGraphDelta);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'frame' }>;
    const options: Array<{ type: string; framing: string }> = annotation.options || [];

    const handleMoreFramings = async () => {
        setIsLoadingMore(true);
        try {
            const tabs = useEditorStore.getState().tabs;
            const tab = tabs.find(t => t.id === annotation.tabId);
            const titleMatch = (tab?.content || '').match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'frame',
                    selectedText: annotation.selectedText,
                    nodeContent: { title: titleMatch?.[1]?.replace(/<[^>]*>/g, '') || '', description: tab?.content || '' },
                    userInput: { subOperation: 'more', existingFramings: options, refinement: cfg.refinement || '' },
                }),
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output;
            if (Array.isArray(output)) {
                updateAnnotationOptions(annotation.id, [...options, ...output], 'ready');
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
            {options.map((opt, i) => (
                <label key={i} className={`reframe-option frame-option ${cfg.selectedIndex === i ? 'selected' : ''}`}
                    style={{
                        borderColor: cfg.selectedIndex === i ? '#f59e0b' : undefined,
                        background: cfg.selectedIndex === i ? '#fffbeb' : undefined
                    }}>
                    <input type="radio" checked={cfg.selectedIndex === i}
                        onChange={() => updateAnnotationConfig(annotation.id, { selectedIndex: i } as any)}
                        style={{ display: 'none' }} />
                    <div className="reframe-radio">
                        {cfg.selectedIndex === i
                            ? <CheckCircle2 size={14} color="#f59e0b" />
                            : <Circle size={14} color="#94a3b8" />}
                    </div>
                    <div style={{ flex: 1 }}>
                        {opt.type && (
                            <span style={{
                                fontSize: 10, fontWeight: 700, textTransform: 'uppercase',
                                color: '#f59e0b', letterSpacing: '0.05em', display: 'block', marginBottom: 2
                            }}>
                                {TYPE_LABELS[opt.type] || opt.type}
                            </span>
                        )}
                        <span style={{ fontSize: 13, color: '#334155' }}>{opt.framing}</span>
                    </div>
                </label>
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
                        onChange={e => updateAnnotationConfig(annotation.id, { refinement: e.target.value } as any)}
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
// Direction input (shared by Synthesize & Infer) — with an "Applied" state
// on the Set button so the user knows their direction has taken effect.
// ---------------------------------------------------------------------------
function DirectionInput({ annotation, placeholder }: { annotation: Annotation; placeholder: string }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'synthesize' | 'infer' }>;
    const direction = cfg.direction ?? '';
    // Seed as "applied" if a direction was already saved when the panel opens.
    const [appliedValue, setAppliedValue] = useState<string | null>(direction.trim() ? direction : null);
    const isApplied = direction.trim() !== '' && direction === appliedValue;

    const apply = () => {
        if (!direction.trim()) return;
        updateAnnotationConfig(annotation.id, { direction } as any);
        setAppliedValue(direction);
    };

    return (
        <div className="more-domain-row">
            <input
                className="input-sm"
                placeholder={placeholder}
                value={direction}
                onChange={e => updateAnnotationConfig(annotation.id, { direction: e.target.value } as any)}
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
function SynthesizeConfig({ annotation, allAnnotations }: { annotation: Annotation; allAnnotations: Annotation[] }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'synthesize' }>;

    const toggleAnnotation = (id: string) => {
        const current = cfg.selectedAnnotationIds || [];
        const next = current.includes(id)
            ? current.filter(aid => aid !== id)
            : [...current, id];
        updateAnnotationConfig(annotation.id, { selectedAnnotationIds: next } as any);
    };

    const getAnnotationSummary = (a: Annotation): string => {
        if (a.functionType === 'distill' && a.options) {
            const domains = Object.keys(a.options as Record<string, string[]>);
            return domains.slice(0, 2).join(', ') + (domains.length > 2 ? '…' : '');
        }
        if (a.functionType === 'frame' && Array.isArray(a.options) && a.options.length > 0) {
            const sel = (a.config as Extract<AnnotationConfig, { type: 'frame' }>).selectedIndex || 0;
            return (a.options[sel]?.framing || '').slice(0, 40) + '…';
        }
        return '';
    };

    return (
        <div className="config-panel">
            <p className="config-label">Select annotations to synthesis for the novel contributions:</p>
            {allAnnotations.length === 0 ? (
                <p style={{ fontSize: 12, color: '#94a3b8', fontStyle: 'italic' }}>
                    No other annotations yet. Add Distill, Frame, or Elaborate annotations first.
                </p>
            ) : (
                allAnnotations.map(a => {
                    const isSelected = cfg.selectedAnnotationIds?.includes(a.id) ?? false;
                    const color = FUNCTION_COLORS[a.functionType];
                    const summary = getAnnotationSummary(a);
                    return (
                        <label key={a.id}
                            className={`concept-chip synthesize-chip ${isSelected ? 'selected' : ''}`}
                            style={{
                                display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 10px',
                                borderRadius: 8, marginBottom: 6, width: '100%', boxSizing: 'border-box',
                                cursor: 'pointer',
                                borderColor: isSelected ? color : undefined,
                                background: isSelected ? `${color}12` : undefined,
                            }}
                        >
                            <input type="checkbox" checked={isSelected}
                                onChange={() => toggleAnnotation(a.id)} style={{ display: 'none' }} />
                            <CheckCircle2 size={14} color={isSelected ? color : '#cbd5e1'} style={{ flexShrink: 0, marginTop: 1 }} />
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                                    <span style={{ fontSize: 10, fontWeight: 700, color, textTransform: 'uppercase' }}>
                                        {FUNCTION_LABELS[a.functionType]}
                                    </span>
                                    <span style={{
                                        fontSize: 11, color: '#64748b', fontStyle: 'italic', overflow: 'hidden',
                                        textOverflow: 'ellipsis', whiteSpace: 'nowrap'
                                    }}>
                                        "{a.selectedText.slice(0, 30)}{a.selectedText.length > 30 ? '…' : ''}"
                                    </span>
                                </div>
                                {summary && (
                                    <span style={{ fontSize: 11, color: '#94a3b8' }}>{summary}</span>
                                )}
                            </div>
                        </label>
                    );
                })
            )}
            {cfg.selectedAnnotationIds?.length > 0 && (
                <p className="selection-summary" style={{ color: '#ec4899' }}>{cfg.selectedAnnotationIds.length} annotation(s) selected</p>
            )}
            <div style={{ marginTop: 10 }}>
                <p className="config-label" style={{ marginBottom: 6 }}>Direction (Optional):</p>
                <DirectionInput annotation={annotation} placeholder="Focus the synthesis on..." />
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Infer Config
// ---------------------------------------------------------------------------
function InferConfig({ annotation }: { annotation: Annotation }) {
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const cfg = annotation.config as Extract<AnnotationConfig, { type: 'infer' }>;

    const INFERENCE_OPTIONS: Array<{ value: InferenceType; label: string; description: string }> = [
        { value: 'research_questions', label: 'Research Questions', description: 'Empirically addressable questions that follow from the idea' },
        { value: 'hypotheses', label: 'Hypotheses', description: 'Testable predictions with theoretical rationale' },
        { value: 'methodology', label: 'Methodology', description: 'Appropriate research design and approach' },
        { value: 'contributions', label: 'Contributions', description: 'Theoretical, empirical, and practical contributions' },
    ];

    const toggleType = (value: InferenceType) => {
        const current = cfg.inferenceTypes || [];
        const next = current.includes(value)
            ? current.filter(t => t !== value)
            : [...current, value];
        updateAnnotationConfig(annotation.id, { inferenceTypes: next } as any);
    };

    return (
        <div className="config-panel">
            <p className="config-label">Generate study components:</p>
            {INFERENCE_OPTIONS.map(opt => {
                const isSelected = cfg.inferenceTypes?.includes(opt.value) ?? false;
                return (
                    <label key={opt.value}
                        className={`reframe-option infer-option ${isSelected ? 'selected' : ''}`}
                        style={{
                            borderColor: isSelected ? '#0891b2' : undefined,
                            background: isSelected ? '#ecfeff' : undefined,
                        }}>
                        <input type="checkbox" checked={isSelected}
                            onChange={() => toggleType(opt.value)}
                            style={{ display: 'none' }} />
                        <div className="reframe-radio">
                            {isSelected
                                ? <CheckCircle2 size={14} color="#0891b2" />
                                : <Circle size={14} color="#94a3b8" />}
                        </div>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 13, fontWeight: 600, color: '#334155' }}>{opt.label}</div>
                            <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 1 }}>{opt.description}</div>
                        </div>
                    </label>
                );
            })}
            {(cfg.inferenceTypes?.length ?? 0) > 1 && (
                <p className="selection-summary" style={{ color: '#0891b2' }}>
                    {cfg.inferenceTypes.length} components selected
                </p>
            )}
            <div style={{ marginTop: 12 }}>
                <p className="config-label" style={{ marginBottom: 6 }}>Direction (optional):</p>
                <DirectionInput annotation={annotation} placeholder="Focus on computational aspects..." />
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Configure Tab
// ---------------------------------------------------------------------------
function ConfigureTab({ activeAnnotationId, annotations }: { activeAnnotationId: string | null; annotations: Annotation[] }) {
    const annotation = annotations.find(a => a.id === activeAnnotationId);
    const removeAnnotation = useAnnotationStore(s => s.removeAnnotation);
    const overlapGroup = useAnnotationStore(s => s.overlapGroup);
    const setActiveAnnotationId = useAnnotationStore(s => s.setActiveAnnotationId);

    // Pager across annotations stacked on the same span (overlap group).
    const groupIds = overlapGroup.filter(id => annotations.some(a => a.id === id));
    const groupIdx = annotation ? groupIds.indexOf(annotation.id) : -1;
    const inGroup = groupIds.length > 1 && groupIdx >= 0;
    const stepGroup = (delta: number) => {
        if (!inGroup) return;
        const next = (groupIdx + delta + groupIds.length) % groupIds.length;
        setActiveAnnotationId(groupIds[next]);
    };

    if (!annotation) {
        return (
            <div className="configure-empty">
                <div className="configure-empty-icon">✏️</div>
                <p>Highlight text in the editor to annotate it with a scaffolding function.</p>
            </div>
        );
    }

    const color = FUNCTION_COLORS[annotation.functionType];
    const label = FUNCTION_LABELS[annotation.functionType];

    const handleRemove = () => {
        window.dispatchEvent(new CustomEvent('annotation:remove', { detail: { annotationId: annotation.id } }));
        removeAnnotation(annotation.id);
    };

    return (
        <div className="configure-tab-content">
            {inGroup && (
                <div className="annotation-overlap-pager">
                    <button className="annotation-overlap-pager-btn" onClick={() => stepGroup(-1)} title="Previous annotation on this span">
                        <ChevronLeft size={14} />
                    </button>
                    <span className="annotation-overlap-pager-count">{groupIdx + 1} of {groupIds.length} on this span</span>
                    <button className="annotation-overlap-pager-btn" onClick={() => stepGroup(1)} title="Next annotation on this span">
                        <ChevronRight size={14} />
                    </button>
                </div>
            )}
            <div className="annotation-header" style={{ borderLeftColor: color }}>
                <div className="annotation-header-top">
                    <div className="annotation-type-badge" style={{ background: color }}>
                        {label}
                    </div>
                    <button className="btn-icon danger annotation-remove-btn" onClick={handleRemove} title="Remove this annotation">
                        <Trash2 size={13} />
                    </button>
                </div>
                <p className="annotation-fn-desc">{FUNCTION_DESCRIPTIONS[annotation.functionType]}</p>
                <p className="annotation-text">"{annotation.selectedText.slice(0, 60)}{annotation.selectedText.length > 60 ? '…' : ''}"</p>
            </div>

            {annotation.loadingState === 'loading' && (
                <div className="loading-skeleton">
                    <Loader2 size={16} className="spin" />
                    <span>Generating options…</span>
                </div>
            )}

            {annotation.loadingState === 'error' && (
                <div className="error-banner">Failed to load options. Check backend connection.</div>
            )}

            {annotation.loadingState === 'ready' && (
                <>
                    {annotation.functionType === 'distill' && <DistillConfig annotation={annotation} />}
                    {annotation.functionType === 'elaborate' && <ElaborateConfig annotation={annotation} />}
                    {annotation.functionType === 'critique' && <CritiqueConfig annotation={annotation} />}
                    {annotation.functionType === 'frame' && <FrameConfig annotation={annotation} />}
                    {annotation.functionType === 'synthesize' &&
                        <SynthesizeConfig annotation={annotation}
                            allAnnotations={annotations.filter(a => a.id !== annotation.id)} />}
                    {annotation.functionType === 'infer' && <InferConfig annotation={annotation} />}
                </>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Agent (LLM-driven) pipeline controls — lets an LLM auto-develop the idea by
// selecting/configuring/ordering scaffolding functions itself. Dispatches a window
// event consumed by useAgentPipeline (instantiated in DocumentEditor), which drives
// this same Pipeline UI live from the backend SSE stream.
// ---------------------------------------------------------------------------
// Feature flag: "Auto-develop with an AI agent" is hidden for now.
// Flip to true to restore the agent pipeline controls in the Pipeline tab.
const SHOW_AGENT_PIPELINE = false;

const PLANNER_OPTIONS = [
    { value: '', label: 'Default (Qwen)' },
    { value: 'claude-haiku', label: 'Claude Haiku' },
    { value: 'deepseek', label: 'DeepSeek' },
    { value: 'gpt-oss', label: 'GPT-OSS' },
    { value: 'minimax', label: 'MiniMax' },
];

function AgentPipelineControls() {
    const runState = useAnnotationStore(s => s.runState);
    const [mode, setMode] = useState<'plan' | 'iterative'>('plan');
    const [plannerModel, setPlannerModel] = useState('');
    const [collapsed, setCollapsed] = useState(true);
    const isRunning = runState === 'running';

    const launch = () => {
        if (isRunning) return;
        window.dispatchEvent(new CustomEvent('agent-pipeline:start', {
            detail: { mode, plannerModel },
        }));
    };

    return (
        <div className="agent-pipeline-controls">
            <button
                className="agent-pipeline-header"
                onClick={() => setCollapsed(c => !c)}
                aria-expanded={!collapsed}
            >
                <Sparkles size={13} />
                <span>Auto-develop with an AI agent</span>
                {collapsed
                    ? <ChevronRight size={14} className="agent-collapse-chevron" />
                    : <ChevronDown size={14} className="agent-collapse-chevron" />}
            </button>
            {!collapsed && (
                <div className="agent-pipeline-body">
                    <div className="agent-mode-toggle">
                        <button
                            className={`agent-mode-btn ${mode === 'plan' ? 'active' : ''}`}
                            onClick={() => setMode('plan')}
                            disabled={isRunning}
                            title="Plan the whole pipeline up front over the original idea"
                        >
                            Plan-first
                        </button>
                        <button
                            className={`agent-mode-btn ${mode === 'iterative' ? 'active' : ''}`}
                            onClick={() => setMode('iterative')}
                            disabled={isRunning}
                            title="Decide each step after seeing the previous output (can build on generated text)"
                        >
                            Step-by-step
                        </button>
                    </div>
                    <select
                        className="agent-planner-select"
                        value={plannerModel}
                        onChange={e => setPlannerModel(e.target.value)}
                        disabled={isRunning}
                        title="Planner model (the executor stays Qwen)"
                    >
                        {PLANNER_OPTIONS.map(o => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                    </select>
                    <button className="btn-run agent-run-btn" onClick={launch} disabled={isRunning}>
                        <Sparkles size={14} /> {isRunning ? 'Agent running…' : 'Auto-develop'}
                    </button>
                </div>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Pipeline Tab — each step is one annotation (annotation ID as step key)
// ---------------------------------------------------------------------------
function PipelineTab({ activeTabId }: { activeTabId: string | null }) {
    const storeAnnotations = useAnnotationStore(s => s.annotations.filter(a => a.tabId === activeTabId));
    const breakpoints = useAnnotationStore(s => s.breakpoints);
    const runState = useAnnotationStore(s => s.runState);
    const currentStep = useAnnotationStore(s => s.currentStep);
    const stepProgress = useAnnotationStore(s => s.stepProgress);
    const userOrder = useAnnotationStore(s => s.userOrder);
    const setUserOrder = useAnnotationStore(s => s.setUserOrder);
    const toggleBreakpoint = useAnnotationStore(s => s.toggleBreakpoint);
    const resetPipelineState = useAnnotationStore(s => s.resetPipelineState);
    const removeAnnotation = useAnnotationStore(s => s.removeAnnotation);
    const setActiveAnnotationId = useAnnotationStore(s => s.setActiveAnnotationId);

    const { run, resume } = usePipelineRunner(activeTabId);
    const dragIdx = useRef<number | null>(null);

    // liveSteps is now annotation IDs ordered by user preference + creation order
    const liveSteps: string[] = activeTabId
        ? (() => {
            const tabIds = new Set(storeAnnotations.map(a => a.id));
            const ordered = userOrder.filter(id => tabIds.has(id));
            const remaining = storeAnnotations.filter(a => !userOrder.includes(a.id)).map(a => a.id);
            return [...ordered, ...remaining];
        })()
        : [];

    if (liveSteps.length === 0) {
        return (
            <div className="pipeline-empty">
                <p>Annotate text to build your pipeline.</p>
                <p className="pipeline-empty-hint">Each annotation becomes its own step.</p>
                {SHOW_AGENT_PIPELINE && (
                    <>
                        <div className="pipeline-empty-divider"><span>or</span></div>
                        <AgentPipelineControls />
                    </>
                )}
            </div>
        );
    }

    const isRunning = runState === 'running';
    const isPaused = runState === 'paused';
    const isDone = runState === 'done';

    const handleDragStart = (e: React.DragEvent, idx: number) => {
        dragIdx.current = idx;
        e.dataTransfer.effectAllowed = 'move';
    };
    const handleDragOver = (e: React.DragEvent) => { e.preventDefault(); };
    const handleDrop = (e: React.DragEvent, dropIdx: number) => {
        e.preventDefault();
        if (dragIdx.current === null || dragIdx.current === dropIdx) return;
        const next = [...liveSteps];
        const [moved] = next.splice(dragIdx.current, 1);
        next.splice(dropIdx, 0, moved);
        setUserOrder(next);
        dragIdx.current = null;
    };

    const getStepIcon = (annotationId: string) => {
        const prog = stepProgress[annotationId];
        if (currentStep === annotationId && runState === 'running') {
            return <Loader2 size={14} className="spin" />;
        }
        if (prog === 'done') return <CheckCircle2 size={14} color="#10b981" />;
        if (prog === 'error') return <X size={14} color="#ef4444" />;
        return <Circle size={14} color="#94a3b8" />;
    };

    // For the "Running…" label, look up function type of the current annotation
    const currentAnnotation = storeAnnotations.find(a => a.id === currentStep);

    return (
        <div className="pipeline-tab-content">
            <div className="pipeline-steps">
                {liveSteps.map((annotationId, idx) => {
                    const annotation = storeAnnotations.find(a => a.id === annotationId);
                    if (!annotation) return null;
                    const isDoneStep = stepProgress[annotationId] === 'done';
                    const color = isDoneStep ? '#94a3b8' : FUNCTION_COLORS[annotation.functionType];
                    const snippet = annotation.selectedText.length > 22
                        ? annotation.selectedText.slice(0, 22) + '…'
                        : annotation.selectedText;

                    return (
                        <div key={annotationId}>
                            <div
                                className={`pipeline-step ${currentStep === annotationId ? 'running' : ''} ${isDoneStep ? 'done' : ''}`}
                                draggable={!isRunning && !isDoneStep}
                                onDoubleClick={() => { if (!isDoneStep) setActiveAnnotationId(annotationId); }}
                                title={!isDoneStep ? 'Double-click to configure this step' : undefined}
                                onDragStart={e => handleDragStart(e, idx)}
                                onDragOver={handleDragOver}
                                onDrop={e => handleDrop(e, idx)}
                            >
                                <GripVertical
                                    size={14}
                                    className="drag-handle"
                                    style={{ opacity: isDoneStep ? 0.2 : undefined, cursor: isDoneStep ? 'default' : undefined }}
                                />
                                <div className="step-dot" style={{ background: color }} />
                                <div className="step-label-group">
                                    <span className="step-name" style={{ opacity: isDoneStep ? 0.5 : 1 }}>
                                        {FUNCTION_LABELS[annotation.functionType]}
                                    </span>
                                    <span className="step-snippet" style={{ opacity: isDoneStep ? 0.4 : 0.65 }}>
                                        "{snippet}"
                                    </span>
                                </div>
                                {getStepIcon(annotationId)}
                                {!isRunning && !isDoneStep && (
                                    <button
                                        className="btn-icon danger step-delete-btn"
                                        onClick={e => {
                                            e.stopPropagation();
                                            window.dispatchEvent(new CustomEvent('annotation:remove', {
                                                detail: { annotationId }
                                            }));
                                            removeAnnotation(annotationId);
                                        }}
                                        title="Remove this step"
                                    >
                                        <X size={11} />
                                    </button>
                                )}
                            </div>

                            {idx < liveSteps.length - 1 && (
                                <div className="breakpoint-row">
                                    <div className="connector-line" />
                                    <button
                                        className={`breakpoint-btn ${breakpoints.has(annotationId) ? 'active' : ''}`}
                                        onClick={() => !isRunning && toggleBreakpoint(annotationId)}
                                        title={breakpoints.has(annotationId) ? 'Remove breakpoint' : 'Add breakpoint'}
                                    >
                                        {breakpoints.has(annotationId) ? <Pause size={10} /> : <Plus size={10} />}
                                    </button>
                                    <div className="connector-line" />
                                </div>
                            )}

                            {isPaused && breakpoints.has(annotationId) && stepProgress[annotationId] === 'done' && idx < liveSteps.length - 1 && stepProgress[liveSteps[idx + 1]] !== 'done' && (
                                <div className="pause-banner">
                                    <span>Paused after {FUNCTION_LABELS[annotation.functionType]}</span>
                                    <button className="btn-run" onClick={resume}>Continue →</button>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            <div className="pipeline-controls">
                {!isRunning && !isPaused && (() => {
                    const hasPending = liveSteps.some(id => stepProgress[id] !== 'done');
                    return hasPending ? (
                        <button className="btn-run primary" onClick={run}>
                            <Play size={14} /> Run Pipeline
                        </button>
                    ) : null;
                })()}
                {isRunning && (
                    <div className="pipeline-running-indicator">
                        <Loader2 size={14} className="spin" />
                        <span>Running {currentAnnotation ? FUNCTION_LABELS[currentAnnotation.functionType] : ''}…</span>
                    </div>
                )}
                {isPaused && (
                    <button className="btn-run" onClick={resume}>
                        <Play size={14} /> Continue
                    </button>
                )}
                {(isDone || runState === 'error') && (
                    <button className="btn-sm" onClick={resetPipelineState}>
                        <RotateCcw size={12} /> Reset
                    </button>
                )}
            </div>

            {SHOW_AGENT_PIPELINE && !isRunning && !isPaused && <AgentPipelineControls />}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Main Sidebar
// ---------------------------------------------------------------------------
export function AnnotationSidebar({ activeTabId }: { activeTabId: string | null }) {
    const sidebarCollapsed = useUiStore(s => s.sidebarCollapsed);
    const setSidebarCollapsed = useUiStore(s => s.setSidebarCollapsed);
    const activeSidebarTab = useAnnotationStore(s => s.activeSidebarTab);
    const setActiveSidebarTab = useAnnotationStore(s => s.setActiveSidebarTab);
    const activeAnnotationId = useAnnotationStore(s => s.activeAnnotationId);
    const annotations = useAnnotationStore(s => s.annotations.filter(a => a.tabId === activeTabId));

    return (
        <div className={`idea-trajectory-sidebar${sidebarCollapsed ? ' collapsed' : ''}`}>
            <button
                className="floating-collapse-btn"
                onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
                {sidebarCollapsed ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
            </button>

            <div className="sidebar-inner">
                {/* Tab strip */}
                <div className="sidebar-tabs">
                    <button
                        className={`sidebar-tab ${activeSidebarTab === 'configure' ? 'active' : ''}`}
                        onClick={() => setActiveSidebarTab('configure')}
                    >
                        Configure
                    </button>
                    <button
                        className={`sidebar-tab ${activeSidebarTab === 'pipeline' ? 'active' : ''}`}
                        onClick={() => setActiveSidebarTab('pipeline')}
                    >
                        Pipeline
                        {annotations.length > 0 && (
                            <span className="tab-badge">{annotations.length}</span>
                        )}
                    </button>
                </div>

                <div className="sidebar-content">
                    {activeSidebarTab === 'configure' && (
                        <ConfigureTab
                            activeAnnotationId={activeAnnotationId}
                            annotations={annotations}
                        />
                    )}
                    {activeSidebarTab === 'pipeline' && (
                        <PipelineTab activeTabId={activeTabId} />
                    )}
                </div>
            </div>
        </div>
    );
}
