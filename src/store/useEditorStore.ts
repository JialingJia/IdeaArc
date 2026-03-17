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
            showOnlyCurrentTrajectory: false,
            nextMajorVersion: 0,

            addTab: (tab) => set((state) => ({
                tabs: [...state.tabs, { ...tab, colorIndex: state.tabs.length % 6 }],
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

            addTrajectoryEvent: (event) => set((state) => {
                // ------- VERSION CALCULATION -------
                // Determine if this is the first event in a new branch (different tabId from parent)
                const parentNode = event.parentId ? state.trajectoryNodes[event.parentId] : null;
                let version: string;

                if (!parentNode) {
                    // Very first event ever, or first event in a tab with no parent → start a new major
                    version = `${state.nextMajorVersion}.0`;
                } else if (parentNode.tabId !== event.tabId) {
                    // Branching: new tab, new major version
                    version = `${state.nextMajorVersion}.0`;
                } else {
                    // Same tab: increment minor version
                    const [major, minor] = parentNode.version.split('.').map(Number);
                    version = `${major}.${minor + 1}`;
                }

                // Bump nextMajorVersion only when we used a new major slot
                const usedNewMajor = !parentNode || parentNode.tabId !== event.tabId;

                return {
                    nextMajorVersion: usedNewMajor ? state.nextMajorVersion + 1 : state.nextMajorVersion,
                    trajectoryNodes: {
                        ...state.trajectoryNodes,
                        [event.id]: { ...event, version },
                    },
                    tabs: state.tabs.map((tab) =>
                        tab.id === event.tabId ? { ...tab, historyCursor: event.id } : tab
                    ),
                };
            }),

            restoreAsNewVersion: (tabId: string, trajectoryId: string) => {
                const nodeToRestore = get().trajectoryNodes[trajectoryId];
                const activeTab = get().tabs.find(t => t.id === tabId);
                
                if (!nodeToRestore || !activeTab) return;

                const newEventId = uuidv4();
                
                // Add the event using the existing method so it advances the cursor automatically
                get().addTrajectoryEvent({
                    id: newEventId,
                    timestamp: Date.now(),
                    scaffoldType: `Restored to version v${nodeToRestore.version}`,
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

            updateTrajectoryEventLabel: (id: string, label: string) => set((state) => {
                const node = state.trajectoryNodes[id];
                if (!node) return state;
                return {
                    trajectoryNodes: {
                        ...state.trajectoryNodes,
                        [id]: { ...node, scaffoldType: label }
                    }
                };
            }),
            updateTrajectoryEventContent: (id: string, stateAfter: string) => set((state) => {
                const node = state.trajectoryNodes[id];
                if (!node) return state;
                return {
                    trajectoryNodes: {
                        ...state.trajectoryNodes,
                        [id]: { ...node, stateAfter, timestamp: Date.now() } // bump timestamp on update
                    }
                };
            }),
            setShowOnlyCurrentTrajectory: (show) => set({ showOnlyCurrentTrajectory: show }),
            resetSession: () => set({
                activeTabId: null,
                tabs: [],
                trajectoryNodes: {},
                showOnlyCurrentTrajectory: false,
                nextMajorVersion: 0,
            }),
        }),
        {
            name: 'ideatracker-editor-storage',
        }
    )
);
