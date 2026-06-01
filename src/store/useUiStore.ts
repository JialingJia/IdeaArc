import { create } from 'zustand';
import type { RefEntry } from '../types';

// Actions
export type TextAction = 'distill' | 'elevate' | 'revise';
export type NodeAction = 'reframe' | 'elaborate' | 'critique' | 'associate' | 'think-outside-the-box' | 'chatgpt-import';

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: number;
    refsStructured?: RefEntry[];
}

interface UiState {
    activeModal: {
        type: TextAction | NodeAction | null;
        nodeId: string | null;
        selectedText: string | null;
    };
    chatHistory: ChatMessage[];
    openModal: (type: TextAction | NodeAction, nodeId?: string | null, selectedText?: string | null) => void;
    closeModal: () => void;
    addChatMessage: (role: 'user' | 'assistant', content: string, id?: string) => void;
    updateChatMessage: (id: string, content: string, refsStructured?: RefEntry[]) => void;
    removeChatMessage: (id: string) => void;
    clearChatHistory: () => void;
    graphDelta: import('../types').GraphDelta | null;
    setGraphDelta: (delta: import('../types').GraphDelta | null) => void;
    sidebarCollapsed: boolean;
    setSidebarCollapsed: (collapsed: boolean) => void;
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
}

export const useUiStore = create<UiState>((set) => ({
    activeModal: {
        type: null,
        nodeId: null,
        selectedText: null,
    },
    chatHistory: [],
    openModal: (type, nodeId = null, selectedText = null) => {
        set({
            activeModal: { type, nodeId, selectedText },
            chatHistory: [] // Clear chat when opening a new modal
        });
    },
    closeModal: () => {
        set({
            activeModal: { type: null, nodeId: null, selectedText: null },
            chatHistory: [] // Clear chat when closing
        });
    },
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
    sidebarCollapsed: false,
    setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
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
}));
