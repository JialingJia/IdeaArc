import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { EditorState } from '../types';
import { v4 as uuidv4 } from 'uuid';
import { createFirestoreStorage } from './firestoreStorage';
import { syncAnnotationsWithCloud, clearAnnotationData } from './useAnnotationStore';
import { logOutputRender, editorResultType } from '../services/logger';

// Per-user Firestore-backed storage for the editor state (see firestoreStorage.ts).
const firestoreStorage = createFirestoreStorage('editor_state');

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
            updateTabReferences: (id, references) => set((state) => ({
                tabs: state.tabs.map((tab) =>
                    tab.id === id ? { ...tab, references } : tab
                ),
            })),
            
            setTabHistoryCursor: (tabId, cursorId) => set((state) => ({
                tabs: state.tabs.map((tab) =>
                    tab.id === tabId ? { ...tab, historyCursor: cursorId } : tab
                ),
            })),

            addTrajectoryEvent: (event) => set((state) => {
                const parentNode = event.parentId ? state.trajectoryNodes[event.parentId] : null;
                let version: string;

                if (!parentNode) {
                    version = `${state.nextMajorVersion}.0`;
                } else if (parentNode.tabId !== event.tabId) {
                    version = `${state.nextMajorVersion}.0`;
                } else {
                    const [major, minor] = parentNode.version.split('.').map(Number);
                    version = `${major}.${minor + 1}`;
                }

                const usedNewMajor = !parentNode || parentNode.tabId !== event.tabId;

                // Study log: an editor `output` — the rendered result plus the full
                // editor content before/after. resultType distinguishes a scaffolded
                // result from a manual edit / added message / restore.
                const tabTitle = state.tabs.find((t) => t.id === event.tabId)?.title ?? '';
                logOutputRender(event.tabId, tabTitle, {
                    response: event.stateAfter,
                    resultType: editorResultType(event.scaffoldType),
                    scaffold: event.scaffoldType,
                    level: event.level,
                    stateBefore: event.stateBefore,
                    stateAfter: event.stateAfter,
                });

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

                set((state) => ({
                    tabs: state.tabs.map(tab => 
                        tab.id === tabId ? { 
                            ...tab, 
                            content: nodeToRestore.stateAfter,
                            historyCursor: newEventId
                        } : tab
                    )
                }));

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
                        [id]: { ...node, stateAfter, timestamp: Date.now() }
                    }
                };
            }),
            setShowOnlyCurrentTrajectory: (show) => set({ showOnlyCurrentTrajectory: show }),
            openTutorialTab: () => {
                const existing = get().tabs.find(t => t.isTutorial);
                if (existing) { get().setActiveTab(existing.id); return; }
                set(state => ({
                    tabs: [...state.tabs, {
                        id: 'tutorial',
                        title: 'Guide',
                        content: '',
                        historyCursor: null,
                        colorIndex: 0,
                        isTutorial: true,
                    }],
                    activeTabId: 'tutorial',
                }));
            },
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
            storage: createJSONStorage(() => firestoreStorage),
        }
    )
);

const EDITOR_STORAGE_KEY = 'ideatracker-editor-storage';

// --- CROSS-TAB SYNC ---
// zustand's persist keeps each browser tab's store independent — a write in one
// tab isn't seen by the others. But chat and editor can run in separate tabs
// (e.g. "Add to editor" from the chat tab while the editor tab is open), and the
// firestoreStorage always mirrors to localStorage immediately, so we can pick up
// another tab's write via the `storage` event and rehydrate. The event only
// fires in tabs OTHER than the writer, and rehydrate re-writing the identical
// value doesn't emit another event, so this can't loop.
//
// Without this, the editor tab (a) never reflects the chat tab's append live, and
// (b) later persists its own stale in-memory state back over localStorage, so a
// refresh loses the appended content.
if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
        if (e.key === EDITOR_STORAGE_KEY && e.newValue) {
            useEditorStore.persist.rehydrate();
        }
    });
}

/**
 * Utility to manually trigger a re-sync when auth state changes.
 * This should be called by the AuthGate or top-level component.
 */
export async function syncTrajectoryWithCloud() {
    await Promise.all([
        useEditorStore.persist.rehydrate(),
        syncAnnotationsWithCloud(),
    ]);
}

/**
 * Clears all app-owned localStorage keys and resets the in-memory Zustand
 * store to a blank state. Call this on explicit sign-out so that the next
 * session (guest or a different user) starts fresh.
 */
export function clearLocalData() {
    // Remove all persisted app keys
    localStorage.removeItem('ideatracker-editor-storage');
    // Baseline chat history is stored per tab (baselineChatHistory:<tabId>); remove
    // every variant plus the legacy single key.
    localStorage.removeItem('baselineChatHistory');
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key.startsWith('baselineChatHistory:')) localStorage.removeItem(key);
    }

    // Reset in-memory store so the UI empties immediately
    useEditorStore.getState().resetSession();
    // Also clear annotations + pipeline state
    clearAnnotationData();
}
