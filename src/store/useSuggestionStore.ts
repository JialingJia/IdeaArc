import { create } from 'zustand';
import type { Suggestion } from '../types';

interface PendingApply {
    tabId: string;
    suggestions: Suggestion[];
}

interface SuggestionStoreState {
    suggestions: Suggestion[];
    loading: boolean;
    pendingApply: PendingApply | null;

    setSuggestions: (suggestions: Suggestion[]) => void;
    clearSuggestions: () => void;
    setLoading: (loading: boolean) => void;
    setPendingApply: (pending: PendingApply) => void;
    clearPendingApply: () => void;
    getForTab: (tabId: string | null) => Suggestion[];
}

export const useSuggestionStore = create<SuggestionStoreState>((set, get) => ({
    suggestions: [],
    loading: false,
    pendingApply: null,

    setSuggestions: (suggestions) => set({ suggestions }),
    clearSuggestions: () => set({ suggestions: [] }),
    setLoading: (loading) => set({ loading }),
    setPendingApply: (pending) => set({ pendingApply: pending }),
    clearPendingApply: () => set({ pendingApply: null }),
    getForTab: (tabId) => get().suggestions.filter(s => s.tabId === tabId),
}));
