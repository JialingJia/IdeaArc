import { create } from 'zustand';
import type { Suggestion } from '../types';

interface SuggestionStoreState {
    suggestions: Suggestion[];
    loading: boolean;

    setSuggestions: (suggestions: Suggestion[]) => void;
    clearSuggestions: () => void;
    removeSuggestion: (id: string) => void;
    setLoading: (loading: boolean) => void;
    getForTab: (tabId: string | null) => Suggestion[];
}

export const useSuggestionStore = create<SuggestionStoreState>((set, get) => ({
    suggestions: [],
    loading: false,

    setSuggestions: (suggestions) => set({ suggestions }),
    clearSuggestions: () => set({ suggestions: [] }),
    removeSuggestion: (id) => set(state => ({ suggestions: state.suggestions.filter(s => s.id !== id) })),
    setLoading: (loading) => set({ loading }),
    getForTab: (tabId) => get().suggestions.filter(s => s.tabId === tabId),
}));
