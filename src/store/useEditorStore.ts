import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { EditorState } from '../types';

export const useEditorStore = create<EditorState>()(
    persist(
        (set) => ({
            activeTabId: null,
            tabs: [],
            trajectoryNodes: {},

            addTab: (tab) => set((state) => ({
                tabs: [...state.tabs, tab],
                activeTabId: tab.id,
            })),

            closeTab: (id) => set((state) => {
                const newTabs = state.tabs.filter(t => t.id !== id);
                return {
                    tabs: newTabs,
                    activeTabId: state.activeTabId === id ? (newTabs[newTabs.length - 1]?.id || null) : state.activeTabId,
                };
            }),

            setActiveTab: (id) => set({ activeTabId: id }),

            updateTabContent: (id, content, title) => set((state) => ({
                tabs: state.tabs.map((tab) =>
                    tab.id === id ? { ...tab, content, title: title ?? tab.title } : tab
                ),
            })),
            
            setTabHistoryCursor: (tabId, cursorId) => set((state) => ({
                tabs: state.tabs.map((tab) =>
                    tab.id === tabId ? { ...tab, historyCursor: cursorId } : tab
                ),
            })),

            addTrajectoryEvent: (event) => set((state) => ({
                trajectoryNodes: {
                    ...state.trajectoryNodes,
                    [event.id]: event,
                },
                tabs: state.tabs.map((tab) =>
                    tab.id === event.tabId ? { ...tab, historyCursor: event.id } : tab
                ),
            })),

            revertToState: (tabId, trajectoryId) => set((state) => {
                const node = state.trajectoryNodes[trajectoryId];
                if (!node) return state;

                return {
                    tabs: state.tabs.map(tab => 
                        tab.id === tabId ? { 
                            ...tab, 
                            content: node.stateAfter,
                            historyCursor: trajectoryId
                        } : tab
                    )
                };
            }),
            resetSession: () => set({
                activeTabId: null,
                tabs: [],
                trajectoryNodes: {},
            }),
        }),
        {
            name: 'ideatracker-editor-storage',
        }
    )
);
