import { create } from 'zustand';
import type { RefEntry } from '../types';

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: number;
    refsStructured?: RefEntry[];
}

interface UiState {
    // Baseline chat history (baseline route only)
    chatHistory: ChatMessage[];
    addChatMessage: (role: 'user' | 'assistant', content: string, id?: string) => void;
    updateChatMessage: (id: string, content: string, refsStructured?: RefEntry[]) => void;
    removeChatMessage: (id: string) => void;
    clearChatHistory: () => void;
    graphDelta: import('../types').GraphDelta | null;
    setGraphDelta: (delta: import('../types').GraphDelta | null) => void;
    // Floating References Panel
    activeReferences: RefEntry[];
    refsPanelExpanded: boolean;
    refsPanelHighlightedPaperId: string | null;
    setActiveReferences: (refs: RefEntry[]) => void;
    setRefsPanelExpanded: (v: boolean) => void;
    focusReference: (paperId: string) => void;
    // Trajectory markers overlay
    trajectoryMarkersVisible: boolean;
    toggleTrajectoryMarkers: () => void;
    // Synthesize passage-select mode: the id of the synthesize annotation currently
    // collecting document passages, or null when off. Read by DocumentEditor to show
    // per-passage Select buttons.
    synthSelectAnnotationId: string | null;
    setSynthSelectAnnotationId: (id: string | null) => void;
    // Chat scaffold composer variant: 'chips' is the original skill-bar + gear
    // config card; 'slash' is the experimental "/"-triggered slash-menu composer.
    // Toggled live in the chat composer header (scaffold condition only) so the
    // two interaction models can be A/B compared without a route change.
    scaffoldComposer: 'chips' | 'slash';
    setScaffoldComposer: (v: 'chips' | 'slash') => void;
}

export const useUiStore = create<UiState>((set) => ({
    chatHistory: [],
    addChatMessage: (role, content, id) => {
        set((state) => ({
            chatHistory: [
                ...state.chatHistory,
                { id: id || crypto.randomUUID(), role, content, timestamp: Date.now() }
            ]
        }));
    },
    updateChatMessage: (id, content, refsStructured) => {
        set((state) => ({
            chatHistory: state.chatHistory.map(msg =>
                msg.id === id ? { ...msg, content, ...(refsStructured !== undefined ? { refsStructured } : {}) } : msg
            )
        }));
    },
    removeChatMessage: (id) => {
        set((state) => ({
            chatHistory: state.chatHistory.filter(msg => msg.id !== id)
        }));
    },
    clearChatHistory: () => {
        set({ chatHistory: [] });
    },
    graphDelta: null,
    setGraphDelta: (delta) => set({ graphDelta: delta }),
    activeReferences: [],
    refsPanelExpanded: false,
    refsPanelHighlightedPaperId: null,
    setActiveReferences: (refs) => set({ activeReferences: refs || [] }),
    setRefsPanelExpanded: (v) => set({ refsPanelExpanded: v }),
    focusReference: (paperId) => set({
        refsPanelExpanded: true,
        refsPanelHighlightedPaperId: paperId,
    }),
    trajectoryMarkersVisible: false,
    toggleTrajectoryMarkers: () => set(state => ({ trajectoryMarkersVisible: !state.trajectoryMarkersVisible })),
    synthSelectAnnotationId: null,
    setSynthSelectAnnotationId: (id) => set({ synthSelectAnnotationId: id }),
    scaffoldComposer: 'slash',
    setScaffoldComposer: (v) => set({ scaffoldComposer: v }),
}));
