import { useEffect } from 'react';
import { ChevronLeft, ChevronRight, Play, Trash2, X, Loader2 } from 'lucide-react';
import { useAnnotationStore, defaultConfig } from '../store/useAnnotationStore';
import { useUiStore } from '../store/useUiStore';
import { usePipelineRunner } from '../hooks/usePipelineRunner';
import type { Annotation } from '../types';
import { FUNCTION_DESCRIPTIONS } from '../types';
import { SKILL_COLORS, skillByKey } from '../skills';
import { ScaffoldConfig } from './scaffoldConfig';

/** Key-order-independent structural compare, for the untouched-config check. */
const sameShape = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(k => k in (b as any) && sameShape((a as any)[k], (b as any)[k]));
};

// ---------------------------------------------------------------------------
// Configure Tab
// ---------------------------------------------------------------------------
function ConfigureTab({ activeAnnotationId, annotations, activeTabId }: { activeAnnotationId: string | null; annotations: Annotation[]; activeTabId: string | null }) {
    const annotation = annotations.find(a => a.id === activeAnnotationId);
    const removeAnnotation = useAnnotationStore(s => s.removeAnnotation);
    const overlapGroup = useAnnotationStore(s => s.overlapGroup);
    const setActiveAnnotationId = useAnnotationStore(s => s.setActiveAnnotationId);
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    const updateAnnotationOptions = useAnnotationStore(s => s.updateAnnotationOptions);
    const setAnnotationTheories = useAnnotationStore(s => s.setAnnotationTheories);
    const stepProgress = useAnnotationStore(s => s.stepProgress);
    const runStatusText = useAnnotationStore(s => s.runStatusText);
    const synthSelectAnnotationId = useUiStore(s => s.synthSelectAnnotationId);
    const setSynthSelectAnnotationId = useUiStore(s => s.setSynthSelectAnnotationId);
    const { runOne } = usePipelineRunner(activeTabId);

    // Leave passage-select mode when the configured annotation changes (or closes),
    // so hover Select buttons don't linger while configuring something else.
    useEffect(() => {
        if (synthSelectAnnotationId && synthSelectAnnotationId !== activeAnnotationId) {
            setSynthSelectAnnotationId(null);
        }
    }, [activeAnnotationId, synthSelectAnnotationId, setSynthSelectAnnotationId]);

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

    const color = SKILL_COLORS[annotation.functionType];
    const label = skillByKey[annotation.functionType]?.label ?? annotation.functionType;

    const handleRemove = () => {
        window.dispatchEvent(new CustomEvent('annotation:remove', { detail: { annotationId: annotation.id } }));
        removeAnnotation(annotation.id);
    };

    // Closing discards only an annotation the user never engaged with — a fresh
    // highlight opened and abandoned, the editor's equivalent of dismissing an
    // armed chat chip. Once it has been configured or run it is real work, so
    // closing merely deselects; the trash button stays the only way to delete it.
    const untouched = !annotation.output
        && !stepProgress[annotation.id]
        && sameShape(annotation.config, defaultConfig(annotation.functionType));
    const handleClose = () => {
        if (untouched) handleRemove();
        else setActiveAnnotationId(null);
    };

    const progress = stepProgress[annotation.id];
    const isRunning = progress === 'running';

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
                    <div className="annotation-header-actions">
                        <button className="btn-icon danger annotation-remove-btn" onClick={handleRemove} title="Remove this annotation">
                            <Trash2 size={13} />
                        </button>
                        <button className="btn-icon" onClick={handleClose} title={untouched ? 'Discard this annotation' : 'Close'}>
                            <X size={14} />
                        </button>
                    </div>
                </div>
                <p className="annotation-fn-desc">{FUNCTION_DESCRIPTIONS[annotation.functionType]}</p>
                <p className="scaffold-config-theory">{skillByKey[annotation.functionType]?.theoryRoot}</p>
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
                <ScaffoldConfig
                    functionType={annotation.functionType}
                    config={annotation.config}
                    options={annotation.options}
                    theoreticalFrameworks={annotation.theoreticalFrameworks}
                    onFrameworksChange={(fw) => setAnnotationTheories(annotation.id, fw)}
                    selectedText={annotation.selectedText}
                    tabId={annotation.tabId}
                    onConfigChange={patch => updateAnnotationConfig(annotation.id, patch as any)}
                    onOptionsChange={(opts, state) => updateAnnotationOptions(annotation.id, opts, state ?? 'ready')}
                    sources={annotations
                        .filter(a => a.id !== annotation.id)
                        .map(a => ({ id: a.id, functionType: a.functionType, selectedText: a.selectedText, output: a.output }))}
                    externalSelection={annotation.functionType === 'synthesize'}
                    selectMode={synthSelectAnnotationId === annotation.id}
                    onToggleSelectMode={() => setSynthSelectAnnotationId(synthSelectAnnotationId === annotation.id ? null : annotation.id)}
                    onRemoveSource={(id) => updateAnnotationConfig(annotation.id, {
                        sourceItems: (((annotation.config as any).sourceItems || []) as { id: string }[]).filter(s => s.id !== id),
                    } as any)}
                    selectionHint="Turn on “Select sources”, then hover a passage in the document and click Select."
                />
            )}

            {/* The editor's counterpart to the chat's Send button: run just this annotation. */}
            {annotation.loadingState === 'ready' && (
                <div className="annotation-run-row">
                    <button
                        className="btn-run primary"
                        onClick={() => runOne(annotation.id)}
                        disabled={isRunning}
                    >
                        {isRunning
                            ? <><Loader2 size={14} className="spin" /> {runStatusText || 'Running…'}</>
                            : <><Play size={14} /> {progress === 'done' ? 'Run again' : 'Run'}</>}
                    </button>
                    {progress === 'error' && <span className="annotation-run-error">Failed — try again.</span>}
                </div>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// Main Sidebar — a floating Configure modal that exists only while an annotation
// is selected, matching the chat's floating scaffold card.
// ---------------------------------------------------------------------------
export function AnnotationSidebar({ activeTabId }: { activeTabId: string | null }) {
    const activeAnnotationId = useAnnotationStore(s => s.activeAnnotationId);
    const annotations = useAnnotationStore(s => s.annotations.filter(a => a.tabId === activeTabId));

    if (!activeAnnotationId) return null;
    return (
        <aside className="chat-config-card scaffold-config-modal">
            <ConfigureTab
                activeAnnotationId={activeAnnotationId}
                annotations={annotations}
                activeTabId={activeTabId}
            />
        </aside>
    );
}
