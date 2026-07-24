import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { createFirestoreStorage } from './firestoreStorage';
import type { Annotation, FunctionType, AnnotationConfig, PipelineRunState, StepProgress } from '../types';

// Per-user Firestore-backed storage for annotations + pipeline state.
const annotationFirestoreStorage = createFirestoreStorage('annotation_state');

export function defaultConfig(type: FunctionType): AnnotationConfig {
    switch (type) {
        // The *Source fields start at 'none': an unconfigured steer is neither
        // adopted AI direction nor a manual one — the model chooses for itself.
        case 'frame':           return { type: 'frame', selectedIndex: -1, selectedFraming: '', framingSource: 'none', refinement: '' };
        case 'associate':       return { type: 'associate', seed: '', seedSource: 'none', adoptedSeed: '' };
        case 'thinkOutsideBox': return { type: 'thinkOutsideBox', seed: '', seedSource: 'none', adoptedSeed: '' };
        case 'elaborate':       return { type: 'elaborate', motivation: '', paperIds: [], paperObjects: [], searchQueries: [], paperQueries: {} };
        case 'decompose':       return { type: 'decompose', selectedConcepts: [], appendExplanations: true };
        case 'critique':        return { type: 'critique', mode: 'direct', selectedSets: [], freeformPrompt: '' };
        case 'synthesize':      return { type: 'synthesize', selectedAnnotationIds: [], direction: '', sourceItems: [] };
    }
}

interface AnnotationStoreState {
    annotations: Annotation[];
    activeAnnotationId: string | null;
    /** Annotation IDs sharing the clicked span, for the Configure pager. */
    overlapGroup: string[];
    activeSidebarTab: 'configure' | 'pipeline';
    // run state — keyed by annotation ID (string), not FunctionType
    runState: PipelineRunState;
    currentStep: string | null;
    stepProgress: Record<string, StepProgress>;
    /** Fine-grained backend progress for the running step (e.g. "Searching
     * papers…"), shown inside the Run button. Empty when idle. */
    runStatusText: string;

    // annotation CRUD
    addAnnotation: (annotation: Omit<Annotation, 'config'>) => void;
    updateAnnotationOptions: (id: string, options: any, loadingState: Annotation['loadingState'], refsStructured?: Annotation['refsStructured']) => void;
    updateAnnotationConfig: (id: string, config: Partial<AnnotationConfig>) => void;
    setAnnotationOutput: (id: string, output: string) => void;
    setAnnotationTheories: (id: string, theories: Record<string, string[]>) => void;
    removeAnnotation: (id: string) => void;
    removeAnnotationsForTab: (tabId: string) => void;
    removeAnnotationsByType: (tabId: string, functionType: FunctionType) => void;
    setActiveAnnotationId: (id: string | null) => void;
    setOverlapGroup: (ids: string[]) => void;
    setActiveSidebarTab: (tab: 'configure' | 'pipeline') => void;

    // run controls
    setRunState: (state: PipelineRunState) => void;
    setCurrentStep: (annotationId: string | null) => void;
    setStepProgress: (annotationId: string, progress: StepProgress) => void;
    setRunStatusText: (text: string) => void;
    resetPipelineState: () => void;

    // derived helpers
    getAnnotationsForTab: (tabId: string) => Annotation[];
}

export const useAnnotationStore = create<AnnotationStoreState>()(
  persist(
    (set, get) => ({
    annotations: [],
    activeAnnotationId: null,
    overlapGroup: [],
    activeSidebarTab: 'configure',
    runState: 'idle',
    currentStep: null,
    stepProgress: {},
    runStatusText: '',

    addAnnotation: (annotation) =>
        set(state => {
            const wasFinished = state.runState === 'done' || state.runState === 'error';
            return {
                annotations: [...state.annotations, { ...annotation, config: defaultConfig(annotation.functionType) }],
                // Re-enable the Run button without wiping completed step progress
                ...(wasFinished ? {
                    runState: 'idle' as PipelineRunState,
                    currentStep: null,
                } : {}),
            };
        }),

    updateAnnotationOptions: (id, options, loadingState, refsStructured) =>
        set(state => ({
            annotations: state.annotations.map(a =>
                a.id === id
                    ? { ...a, options, loadingState, ...(refsStructured !== undefined ? { refsStructured } : {}) }
                    : a
            ),
        })),

    updateAnnotationConfig: (id, patch) =>
        set(state => ({
            annotations: state.annotations.map(a => {
                if (a.id !== id) return a;
                return { ...a, config: { ...a.config, ...patch } as AnnotationConfig };
            }),
        })),

    setAnnotationOutput: (id, output) =>
        set(state => ({
            annotations: state.annotations.map(a =>
                a.id === id ? { ...a, output } : a
            ),
        })),

    setAnnotationTheories: (id, theories) =>
        set(state => ({
            annotations: state.annotations.map(a =>
                a.id === id ? { ...a, theoreticalFrameworks: theories } : a
            ),
        })),

    removeAnnotation: (id) =>
        set(state => ({
            annotations: state.annotations.filter(a => a.id !== id),
            activeAnnotationId: state.activeAnnotationId === id ? null : state.activeAnnotationId,
            stepProgress: (() => { const p = { ...state.stepProgress }; delete p[id]; return p; })(),
        })),

    removeAnnotationsForTab: (tabId) =>
        set(state => {
            const removedIds = new Set(state.annotations.filter(a => a.tabId === tabId).map(a => a.id));
            const newProgress = { ...state.stepProgress };
            removedIds.forEach(id => delete newProgress[id]);
            return {
                annotations: state.annotations.filter(a => a.tabId !== tabId),
                activeAnnotationId: null,
                stepProgress: newProgress,
            };
        }),

    removeAnnotationsByType: (tabId, functionType) =>
        set(state => {
            const removed = state.annotations.filter(a => a.tabId === tabId && a.functionType === functionType);
            const removedIds = new Set(removed.map(a => a.id));
            const newProgress = { ...state.stepProgress };
            removedIds.forEach(id => delete newProgress[id]);
            return {
                annotations: state.annotations.filter(a => !removedIds.has(a.id)),
                activeAnnotationId: removedIds.has(state.activeAnnotationId ?? '') ? null : state.activeAnnotationId,
                stepProgress: newProgress,
            };
        }),

    setActiveAnnotationId: (id) =>
        set({ activeAnnotationId: id, activeSidebarTab: 'configure' }),

    setOverlapGroup: (ids) => set({ overlapGroup: ids }),

    setActiveSidebarTab: (tab) => set({ activeSidebarTab: tab }),

    setRunState: (runState) => set({ runState }),
    setRunStatusText: (runStatusText) => set({ runStatusText }),
    setCurrentStep: (currentStep) => set({ currentStep }),
    setStepProgress: (annotationId, progress) =>
        set(state => ({
            stepProgress: { ...state.stepProgress, [annotationId]: progress },
        })),

    resetPipelineState: () =>
        set({
            runState: 'idle',
            currentStep: null,
            stepProgress: {},
        }),

    getAnnotationsForTab: (tabId) =>
        get().annotations.filter(a => a.tabId === tabId),
    }),
    {
        name: 'ideatracker-annotation-storage',
        storage: createJSONStorage(() => annotationFirestoreStorage),
        // Persist annotations + step progress, but NOT transient runtime state
        // (runState/currentStep reset on load).
        partialize: (state) => ({
            annotations: state.annotations,
            stepProgress: state.stepProgress,
            activeAnnotationId: state.activeAnnotationId,
            activeSidebarTab: state.activeSidebarTab,
        }),
    }
));

/**
 * Re-sync annotations + pipeline state from the cloud (call on auth change).
 */
export async function syncAnnotationsWithCloud() {
    await useAnnotationStore.persist.rehydrate();
}

/**
 * Clear locally persisted annotation state and reset the in-memory store.
 * Call on explicit sign-out so the next session starts fresh.
 */
export function clearAnnotationData() {
    localStorage.removeItem('ideatracker-annotation-storage');
    useAnnotationStore.setState({
        annotations: [],
        activeAnnotationId: null,
        activeSidebarTab: 'configure',
        runState: 'idle',
        currentStep: null,
        stepProgress: {},
    });
}
