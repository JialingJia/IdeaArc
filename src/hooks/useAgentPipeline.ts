import { useCallback, useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/react';
import { apiPostSSE } from '../services/api';
import { applyAnnotationMark } from '../annotationActions';
import { findTextRange } from '../tiptap/findTextRange';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import type { AnnotationConfig, FunctionType } from '../types';

export type AgentMode = 'plan' | 'iterative';

interface PlanStep {
    id: string;
    functionType: FunctionType;
    selectedText: string;
    rationale?: string;
    config?: any;
}

/**
 * Map the planner's declarative per-step config onto the AnnotationConfig shape the
 * Configure tab renders. The concrete distill/frame selections arrive later via
 * `step_selected`; here we only fill what's known up front. `planSteps` lets a
 * synthesize step resolve sourceStepIndices -> annotation ids for display.
 */
function mapAgentConfig(
    functionType: FunctionType,
    cfg: any,
    planSteps: PlanStep[],
): Partial<AnnotationConfig> {
    cfg = cfg || {};
    switch (functionType) {
        case 'critique':
            // Display-only mapping (autonomous execution happens backend-side). Show
            // freeform if the planner targeted a span, else the chosen standard sets.
            if (cfg.mode === 'freeform' && typeof cfg.freeformPrompt === 'string') {
                return { mode: 'freeform', freeformPrompt: cfg.freeformPrompt };
            }
            return Array.isArray(cfg.selectedSets) && cfg.selectedSets.length
                ? { mode: 'direct', selectedSets: cfg.selectedSets } : {};
        case 'infer':
            return {
                ...(Array.isArray(cfg.inferenceTypes) ? { inferenceTypes: cfg.inferenceTypes } : {}),
                ...(cfg.direction ? { direction: cfg.direction } : {}),
            };
        case 'elaborate':
            return cfg.motivation ? { motivation: cfg.motivation } : {};
        case 'synthesize': {
            const ids = Array.isArray(cfg.sourceStepIndices)
                ? cfg.sourceStepIndices
                      .map((i: number) => planSteps[i]?.id)
                      .filter(Boolean)
                : [];
            return { ...(ids.length ? { selectedAnnotationIds: ids } : {}), ...(cfg.direction ? { direction: cfg.direction } : {}) };
        }
        case 'frame':
            return cfg.refinement ? { refinement: cfg.refinement } : {};
        case 'distill':
        default:
            return {};
    }
}

/**
 * Live visualizer for the backend autonomous scaffolding pipeline.
 *
 * Instantiated inside DocumentEditor (which owns the live `editor`). It opens the
 * /api/pipeline/auto SSE stream and translates each event into the SAME annotation +
 * pipeline UI the human uses — drawing annotation marks, filling Configure-tab configs,
 * lighting up Pipeline-tab steps, and appending each step's output to the document.
 * It never re-executes the scaffolding functions; the backend is the single engine.
 *
 * Triggered by a window 'agent-pipeline:start' event (dispatched by the sidebar button)
 * carrying { mode, plannerModel }.
 */
export function useAgentPipeline(editor: Editor | null, activeTabId: string | null) {
    const abortRef = useRef<AbortController | null>(null);
    const planStepsRef = useRef<PlanStep[]>([]);

    const start = useCallback(async (mode: AgentMode, plannerModel?: string) => {
        if (!editor || !activeTabId) return;

        const {
            addAnnotation, updateAnnotationConfig, updateAnnotationOptions, setUserOrder,
            setRunState, setCurrentStep, setStepProgress, setActiveSidebarTab,
            resetPipelineState,
        } = useAnnotationStore.getState();
        const { setGraphDelta } = useUiStore.getState();

        // Fresh run.
        resetPipelineState();
        planStepsRef.current = [];
        setActiveSidebarTab('pipeline');
        setRunState('running');

        const tab = useEditorStore.getState().tabs.find(t => t.id === activeTabId);
        const titleMatch = (tab?.content || '').match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
        const title = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : (tab?.title || 'Untitled');
        // Send PLAIN TEXT (not editor HTML) so the planner copies verbatim spans that
        // findTextRange can locate back in the ProseMirror doc.
        const description = editor.getText();

        // Anchor a step onto the editor text and register it as an annotation + pipeline step.
        const materializeStep = (step: PlanStep) => {
            const range = findTextRange(editor.state.doc, step.selectedText);
            if (range) {
                applyAnnotationMark(editor, range.from, range.to, step.id, step.functionType);
            } else {
                console.warn('[agent-pipeline] span not found in editor, skipping mark:', step.selectedText);
            }
            addAnnotation({
                id: step.id,
                tabId: activeTabId,
                functionType: step.functionType,
                selectedText: step.selectedText,
                loadingState: 'ready',
                options: null,
            });
            const patch = mapAgentConfig(step.functionType, step.config, planStepsRef.current);
            if (Object.keys(patch).length) updateAnnotationConfig(step.id, patch);
        };

        const onEvent = (ev: any) => {
            switch (ev.type) {
                case 'plan': {
                    const steps: PlanStep[] = ev.steps || [];
                    planStepsRef.current = steps;
                    steps.forEach(materializeStep);
                    setUserOrder(steps.map(s => s.id));
                    break;
                }
                case 'step_decided': {
                    // Iterative mode: one step at a time; may anchor onto generated text.
                    const step: PlanStep = ev.step;
                    planStepsRef.current = [...planStepsRef.current, step];
                    materializeStep(step);
                    setUserOrder(planStepsRef.current.map(s => s.id));
                    break;
                }
                case 'step_start':
                    setCurrentStep(ev.stepId);
                    setStepProgress(ev.stepId, 'running');
                    // NOTE: deliberately do NOT call setActiveAnnotationId here — it would
                    // force the sidebar to the Configure tab (see useAnnotationStore) and
                    // yank the user off the Pipeline tab every step. Keeping the Pipeline
                    // tab visible lets them watch steps light up running -> done.
                    break;
                case 'step_options':
                    updateAnnotationOptions(ev.stepId, ev.options, 'ready');
                    break;
                case 'step_selected': {
                    const sel = ev.selection || {};
                    if (Array.isArray(sel.selectedConcepts)) {
                        updateAnnotationConfig(ev.stepId, { selectedConcepts: sel.selectedConcepts });
                    }
                    if (typeof sel.selectedIndex === 'number') {
                        updateAnnotationConfig(ev.stepId, { selectedIndex: sel.selectedIndex });
                    }
                    break;
                }
                case 'step_output': {
                    // Use the SAME in-place presentation as the manual pipeline:
                    // replace-type scaffolds supersede the annotated text, additive
                    // ones attach below it (DocumentEditor handles layout + refs).
                    window.dispatchEvent(new CustomEvent('editor:replace-annotation', {
                        detail: {
                            nodeId: activeTabId,
                            annotationId: ev.stepId,
                            content: ev.sectionHtml,
                            scaffoldType: ev.functionType,
                            refsStructured: ev.refsStructured || [],
                        },
                    }));
                    break;
                }
                case 'step_done':
                    setStepProgress(ev.stepId, 'done');
                    break;
                case 'graph_delta':
                    if (ev.graphDelta) setGraphDelta(ev.graphDelta);
                    break;
                case 'done':
                    setCurrentStep(null);
                    setRunState('done');
                    break;
                case 'error':
                    console.error('[agent-pipeline] backend error:', ev.error);
                    setRunState('error');
                    break;
                default:
                    break;
            }
        };

        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        try {
            await apiPostSSE('/api/pipeline/auto', {
                idea: { title, description },
                mode,
                plannerModel: plannerModel || '',
                nodeId: activeTabId,
            }, onEvent, controller.signal);
        } catch (err) {
            if ((err as any)?.name !== 'AbortError') {
                console.error('[agent-pipeline] stream failed:', err);
                useAnnotationStore.getState().setRunState('error');
            }
        }
    }, [editor, activeTabId]);

    // Listen for the sidebar trigger.
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent).detail || {};
            start(detail.mode || 'iterative', detail.plannerModel);
        };
        window.addEventListener('agent-pipeline:start', handler);
        return () => window.removeEventListener('agent-pipeline:start', handler);
    }, [start]);

    return { start };
}
