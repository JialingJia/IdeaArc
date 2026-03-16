import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { EditorState } from '../types';
import { v4 as uuidv4 } from 'uuid';

export const useEditorStore = create<EditorState>()(
    persist(
        (set, get) => ({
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

            restoreAsNewVersion: (tabId, trajectoryId) => {
                const nodeToRestore = get().trajectoryNodes[trajectoryId];
                const activeTab = get().tabs.find(t => t.id === tabId);
                
                if (!nodeToRestore || !activeTab) return;

                const newEventId = uuidv4();
                
                // Add the event using the existing method so it advances the cursor automatically
                get().addTrajectoryEvent({
                    id: newEventId,
                    timestamp: Date.now(),
                    scaffoldType: 'restored',
                    level: nodeToRestore.level,
                    stateBefore: activeTab.content,
                    stateAfter: nodeToRestore.stateAfter,
                    parentId: activeTab.historyCursor,
                    tabId: tabId
                });

                // Update tab content
                set((state) => ({
                    tabs: state.tabs.map(tab => 
                        tab.id === tabId ? { 
                            ...tab, 
                            content: nodeToRestore.stateAfter,
                            historyCursor: newEventId
                        } : tab
                    )
                }));

                // Dispatch event so Tiptap updates immediately
                window.dispatchEvent(new CustomEvent('editor:set-content', { detail: nodeToRestore.stateAfter }));
            },

            updateTrajectoryEventContent: (id, stateAfter) => set((state) => {
                const node = state.trajectoryNodes[id];
                if (!node) return state;
                return {
                    trajectoryNodes: {
                        ...state.trajectoryNodes,
                        [id]: { ...node, stateAfter, timestamp: Date.now() } // bump timestamp on update
                    }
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
