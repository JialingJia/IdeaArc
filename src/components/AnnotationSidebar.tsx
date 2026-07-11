import { useRef, useEffect } from 'react';
import { ChevronLeft, ChevronRight, Play, Pause, RotateCcw, Plus, Trash2, X, GripVertical, Circle, CheckCircle2, Loader2 } from 'lucide-react';
import { useAnnotationStore, defaultConfig } from '../store/useAnnotationStore';
import { useUiStore } from '../store/useUiStore';
import { usePipelineRunner } from '../hooks/usePipelineRunner';
import type { Annotation } from '../types';
import { FUNCTION_DESCRIPTIONS } from '../types';
import { SKILL_COLORS, skillByKey } from '../skills';
import { ScaffoldConfig } from './scaffoldConfig';

// The Pipeline surface (batch run, drag-reorder, breakpoints) is turned off:
// each annotation is configured and run on its own from the Configure modal,
// mirroring the chat's one-scaffold-at-a-time flow (see BaselineChat's
// SEQUENCE_MODE_ENABLED). Flip to true to restore it.
const PIPELINE_MODE_ENABLED = false;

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

            {/* The editor's counterpart to the chat's Send button: run just this
                annotation. Only shown while the Pipeline (batch run) is hidden. */}
            {!PIPELINE_MODE_ENABLED && annotation.loadingState === 'ready' && (
                <div className="annotation-run-row">
                    <button
                        className="btn-run primary"
                        onClick={() => runOne(annotation.id)}
                        disabled={isRunning}
                    >
                        {isRunning
                            ? <><Loader2 size={14} className="spin" /> Running…</>
                            : <><Play size={14} /> {progress === 'done' ? 'Run again' : 'Run'}</>}
                    </button>
                    {progress === 'error' && <span className="annotation-run-error">Failed — try again.</span>}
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
    const resetStep = useAnnotationStore(s => s.resetStep);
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
                    const color = isDoneStep ? '#94a3b8' : SKILL_COLORS[annotation.functionType];
                    const snippet = annotation.selectedText.length > 22
                        ? annotation.selectedText.slice(0, 22) + '…'
                        : annotation.selectedText;

                    return (
                        <div key={annotationId} style={isDoneStep && idx < liveSteps.length - 1 ? { marginBottom: 8 } : undefined}>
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
                                        {(skillByKey[annotation.functionType]?.label ?? annotation.functionType)}
                                    </span>
                                    <span className="step-snippet" style={{ opacity: isDoneStep ? 0.4 : 0.65 }}>
                                        "{snippet}"
                                    </span>
                                </div>
                                {getStepIcon(annotationId)}
                                {!isRunning && isDoneStep && (
                                    <button
                                        className="btn-icon step-reset-btn"
                                        onClick={e => {
                                            e.stopPropagation();
                                            resetStep(annotationId);
                                        }}
                                        title="Reset this step"
                                    >
                                        <RotateCcw size={11} />
                                    </button>
                                )}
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

                            {idx < liveSteps.length - 1 && !isDoneStep && (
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
                                    <span>Paused after {(skillByKey[annotation.functionType]?.label ?? annotation.functionType)}</span>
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
                        <span>Running {currentAnnotation ? (skillByKey[currentAnnotation.functionType]?.label ?? currentAnnotation.functionType) : ''}…</span>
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

    // With the Pipeline hidden there is no tab strip and nothing to collapse: the
    // Configure panel is a floating modal that exists only while an annotation is
    // selected, matching the chat's floating scaffold card.
    if (!PIPELINE_MODE_ENABLED) {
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
                            activeTabId={activeTabId}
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
