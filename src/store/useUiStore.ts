import { create } from 'zustand';
import type { RefEntry } from '../types';

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: number;
    refsStructured?: RefEntry[];
}

// Whether the scaffolding AI skills are switched on. Remembered across reloads;
// off until the user turns them on, except on the auto-mode site, which is all about them.
const SCAFFOLDS_KEY = 'scaffoldsEnabled';
function loadScaffoldsEnabled(): boolean {
    try { return (localStorage.getItem(SCAFFOLDS_KEY) ?? import.meta.env.VITE_AUTO_MODE) === '1'; } catch { return false; }
}

interface UiState {
    // Study condition: on = scaffold, off = baseline. Set by the switch in the chat
    // header or the editor toolbar, and stamped on every logged event (see services/logger.ts).
    scaffoldsEnabled: boolean;
    setScaffoldsEnabled: (v: boolean) => void;
    // Baseline chat history (plain chat only)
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
}

export const useUiStore = create<UiState>((set) => ({
    scaffoldsEnabled: loadScaffoldsEnabled(),
    setScaffoldsEnabled: (v) => {
        try { localStorage.setItem(SCAFFOLDS_KEY, v ? '1' : '0'); } catch { /* keep the in-memory value */ }
        set({ scaffoldsEnabled: v });
    },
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
}));
