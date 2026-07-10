import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { createFirestoreStorage } from './firestoreStorage';
import type { Annotation, FunctionType, AnnotationConfig, PipelineRunState, StepProgress } from '../types';

// Per-user Firestore-backed storage for annotations + pipeline state.
const annotationFirestoreStorage = createFirestoreStorage('annotation_state');

export function defaultConfig(type: FunctionType): AnnotationConfig {
    switch (type) {
        case 'frame':           return { type: 'frame', selectedIndex: -1, refinement: '' };
        case 'associate':       return { type: 'associate', seed: '' };
        case 'thinkOutsideBox': return { type: 'thinkOutsideBox', seed: '' };
        case 'elaborate':       return { type: 'elaborate', motivation: '', paperIds: [], paperObjects: [] };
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
    // pipeline — all keyed by annotation ID (string), not FunctionType
    userOrder: string[];
    breakpoints: Set<string>;
    runState: PipelineRunState;
    currentStep: string | null;
    stepProgress: Record<string, StepProgress>;
    pauseResumeRef: { resolve: (() => void) | null };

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

    // pipeline controls
    setUserOrder: (order: string[]) => void;
    toggleBreakpoint: (annotationId: string) => void;
    setRunState: (state: PipelineRunState) => void;
    setCurrentStep: (annotationId: string | null) => void;
    setStepProgress: (annotationId: string, progress: StepProgress) => void;
    resetStep: (annotationId: string) => void;
    resetPipelineState: () => void;

    // derived helpers
    getAnnotationsForTab: (tabId: string) => Annotation[];
    /** Returns ordered annotation IDs for the pipeline (one step per annotation) */
    getOrderedStepsForTab: (tabId: string) => string[];
}

export const useAnnotationStore = create<AnnotationStoreState>()(
  persist(
    (set, get) => ({
    annotations: [],
    activeAnnotationId: null,
    overlapGroup: [],
    activeSidebarTab: 'configure',
    userOrder: [],
    breakpoints: new Set(),
    runState: 'idle',
    currentStep: null,
    stepProgress: {},
    pauseResumeRef: { resolve: null },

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
            userOrder: state.userOrder.filter(oid => oid !== id),
            breakpoints: (() => { const s = new Set(state.breakpoints); s.delete(id); return s; })(),
            stepProgress: (() => { const p = { ...state.stepProgress }; delete p[id]; return p; })(),
        })),

    removeAnnotationsForTab: (tabId) =>
        set(state => {
            const removedIds = new Set(state.annotations.filter(a => a.tabId === tabId).map(a => a.id));
            const newBreakpoints = new Set(state.breakpoints);
            removedIds.forEach(id => newBreakpoints.delete(id));
            const newProgress = { ...state.stepProgress };
            removedIds.forEach(id => delete newProgress[id]);
            return {
                annotations: state.annotations.filter(a => a.tabId !== tabId),
                activeAnnotationId: null,
                userOrder: state.userOrder.filter(id => !removedIds.has(id)),
                breakpoints: newBreakpoints,
                stepProgress: newProgress,
            };
        }),

    removeAnnotationsByType: (tabId, functionType) =>
        set(state => {
            const removed = state.annotations.filter(a => a.tabId === tabId && a.functionType === functionType);
            const removedIds = new Set(removed.map(a => a.id));
            const newBreakpoints = new Set(state.breakpoints);
            removedIds.forEach(id => newBreakpoints.delete(id));
            const newProgress = { ...state.stepProgress };
            removedIds.forEach(id => delete newProgress[id]);
            return {
                annotations: state.annotations.filter(a => !removedIds.has(a.id)),
                activeAnnotationId: removedIds.has(state.activeAnnotationId ?? '') ? null : state.activeAnnotationId,
                userOrder: state.userOrder.filter(id => !removedIds.has(id)),
                breakpoints: newBreakpoints,
                stepProgress: newProgress,
            };
        }),

    setActiveAnnotationId: (id) =>
        set({ activeAnnotationId: id, activeSidebarTab: 'configure' }),

    setOverlapGroup: (ids) => set({ overlapGroup: ids }),

    setActiveSidebarTab: (tab) => set({ activeSidebarTab: tab }),

    setUserOrder: (order) => set({ userOrder: order }),

    toggleBreakpoint: (annotationId) =>
        set(state => {
            const next = new Set(state.breakpoints);
            if (next.has(annotationId)) next.delete(annotationId);
            else next.add(annotationId);
            return { breakpoints: next };
        }),

    setRunState: (runState) => set({ runState }),
    setCurrentStep: (currentStep) => set({ currentStep }),
    setStepProgress: (annotationId, progress) =>
        set(state => ({
            stepProgress: { ...state.stepProgress, [annotationId]: progress },
        })),

    resetStep: (annotationId) =>
        set(state => {
            const stepProgress = { ...state.stepProgress };
            delete stepProgress[annotationId];
            const wasFinished = state.runState === 'done' || state.runState === 'error';
            return {
                stepProgress,
                // Re-enable the Run button so the now-pending step can re-run
                ...(wasFinished ? { runState: 'idle' as PipelineRunState, currentStep: null } : {}),
                ...(state.currentStep === annotationId ? { currentStep: null } : {}),
            };
        }),

    resetPipelineState: () =>
        set({
            runState: 'idle',
            currentStep: null,
            stepProgress: {},
        }),

    getAnnotationsForTab: (tabId) =>
        get().annotations.filter(a => a.tabId === tabId),

    getOrderedStepsForTab: (tabId) => {
        const { userOrder } = get();
        const tabAnnotations = get().annotations.filter(a => a.tabId === tabId);
        const tabIds = new Set(tabAnnotations.map(a => a.id));
        // User-reordered IDs that still exist for this tab
        const ordered = userOrder.filter(id => tabIds.has(id));
        // New annotations not yet in userOrder, appended in creation order
        const remaining = tabAnnotations.filter(a => !userOrder.includes(a.id)).map(a => a.id);
        return [...ordered, ...remaining];
    },
    }),
    {
        name: 'ideatracker-annotation-storage',
        // breakpoints is a Set — convert to/from array for JSON storage.
        storage: createJSONStorage(() => annotationFirestoreStorage, {
            replacer: (_key, value) =>
                value instanceof Set ? { __set: Array.from(value) } : value,
            reviver: (_key, value: any) =>
                value && value.__set ? new Set(value.__set) : value,
        }),
        // Persist annotations + pipeline structure, but NOT transient runtime state
        // (runState/currentStep reset on load; pauseResumeRef is non-serializable).
        partialize: (state) => ({
            annotations: state.annotations,
            userOrder: state.userOrder,
            breakpoints: state.breakpoints,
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
        userOrder: [],
        breakpoints: new Set(),
        runState: 'idle',
        currentStep: null,
        stepProgress: {},
        pauseResumeRef: { resolve: null },
    });
}
