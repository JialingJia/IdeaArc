import { useCallback, useRef } from 'react';
import { apiPostSSE } from '../services/api';
import { useUiStore } from '../store/useUiStore';
import { planConfigToAnnotation, normalizeStepConfig } from '../pipeline/planConfig';
import type { FunctionType, PlanStep, RefEntry } from '../types';

export interface Idea { title: string; description: string }

/** A single step's finished output, delivered to the chat as one result message. */
export interface StepOutput {
    stepId: string;
    functionType: FunctionType;
    rationale: string;
    sectionHtml: string;
    plainText: string;
    refsStructured: RefEntry[];
}

interface PlanHandlers {
    /** Fired as each frame/decompose step's options are pre-generated. */
    onHydrate?: (stepId: string, options: any, selection: any) => void;
}

interface ExecuteHandlers {
    onStepStart?: (stepId: string) => void;
    onStep: (out: StepOutput) => void;
    onDone?: () => void;
    onError?: (err: string) => void;
}

/**
 * Chat-surface driver for the human-in-the-loop scaffold pipeline. Sibling of
 * useAgentPipeline (which renders into the editor); this one is transport-only and
 * hands results back to the caller (BaselineChat) via callbacks, so the chat owns
 * how the plan preview and result bubbles are rendered.
 *
 *   plan(...)    -> POST /api/pipeline/plan     (hard-constrained + hydrated)
 *   execute(...) -> POST /api/pipeline/execute  (streams per-step results)
 *   stop()       -> aborts the active stream
 */
export function useChatPipeline() {
    const abortRef = useRef<AbortController | null>(null);

    const plan = useCallback(async (
        idea: Idea,
        selectedFunctions: FunctionType[],
        nodeId: string | null,
        handlers: PlanHandlers = {},
    ): Promise<PlanStep[]> => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        let steps: PlanStep[] = [];
        await apiPostSSE('/api/pipeline/plan', { idea, selectedFunctions, nodeId }, (ev: any) => {
            if (ev.type === 'plan_step_hydrated') {
                handlers.onHydrate?.(ev.stepId, ev.options, ev.selection);
            } else if (ev.type === 'plan') {
                const raw: any[] = ev.steps || [];
                steps = raw.map((s) => ({
                    id: s.id,
                    functionType: s.functionType as FunctionType,
                    selectedText: s.selectedText || '',
                    rationale: s.rationale || '',
                    options: s.options,
                    config: planConfigToAnnotation(s.functionType, s.config, raw),
                }));
            } else if (ev.type === 'error') {
                console.error('[chat-pipeline] plan error:', ev.error);
            } else if (ev.type === 'graph_delta' && ev.graphDelta) {
                useUiStore.getState().setGraphDelta(ev.graphDelta);
            }
        }, controller.signal);
        return steps;
    }, []);

    const execute = useCallback(async (
        idea: Idea,
        orderedSteps: PlanStep[],
        nodeId: string | null,
        handlers: ExecuteHandlers,
    ): Promise<void> => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        // Send back the approved plan with each config normalized to the backend's
        // execute schema; options are carried verbatim so frame/decompose finalize
        // against the exact framings/concepts the user approved (no re-generation).
        const plan = orderedSteps.map((s, idx) => ({
            id: s.id,
            functionType: s.functionType,
            selectedText: s.selectedText,
            rationale: s.rationale,
            options: s.options,
            config: normalizeStepConfig(s.functionType, s.config, orderedSteps, idx),
        }));
        const byId = new Map(orderedSteps.map(s => [s.id, s]));

        try {
            await apiPostSSE('/api/pipeline/execute', { idea, plan, nodeId }, (ev: any) => {
                switch (ev.type) {
                    case 'step_start':
                        handlers.onStepStart?.(ev.stepId);
                        break;
                    case 'step_output':
                        handlers.onStep({
                            stepId: ev.stepId,
                            functionType: ev.functionType,
                            rationale: byId.get(ev.stepId)?.rationale || '',
                            sectionHtml: ev.sectionHtml || '',
                            plainText: ev.plainText || '',
                            refsStructured: ev.refsStructured || [],
                        });
                        break;
                    case 'graph_delta':
                        if (ev.graphDelta) useUiStore.getState().setGraphDelta(ev.graphDelta);
                        break;
                    case 'done':
                        handlers.onDone?.();
                        break;
                    case 'error':
                        handlers.onError?.(ev.error);
                        break;
                }
            }, controller.signal);
        } catch (err) {
            if ((err as any)?.name !== 'AbortError') {
                handlers.onError?.((err as Error).message);
            }
        }
    }, []);

    const stop = useCallback(() => {
        abortRef.current?.abort();
        abortRef.current = null;
    }, []);

    return { plan, execute, stop };
}
