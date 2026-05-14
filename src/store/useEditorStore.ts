import { create } from 'zustand';
import { persist, createJSONStorage, StateStorage } from 'zustand/middleware';
import { EditorState } from '../types';
import { v4 as uuidv4 } from 'uuid';
import { db, auth } from '../services/firebase';
import { doc, getDoc, setDoc } from 'firebase/firestore';

// --- CUSTOM FIRESTORE STORAGE ---
// Stores the full Zustand persist envelope (including {state, version}) as a
// single string field in Firestore. This guarantees getItem returns exactly
// what setItem wrote, preserving the roundtrip contract.
//
// Firestore writes are debounced (2s) so rapid state changes (e.g. typing)
// don't spam the API. localStorage is always updated immediately for
// offline / guest mode.

let _firestoreSaveTimeout: ReturnType<typeof setTimeout> | null = null;

const firestoreStorage: StateStorage = {
    getItem: async (name: string): Promise<string | null> => {
        const user = auth?.currentUser;
        if (user && db) {
            try {
                const docRef = doc(db!, 'editor_state', user.uid);
                const docSnap = await getDoc(docRef);
                if (docSnap.exists()) {
                    const data = docSnap.data();
                    // Return the raw Zustand envelope string
                    if (data._zustand) {
                        return data._zustand as string;
                    }
                }
            } catch (err) {
                console.error('Firestore load error:', err);
            }
        }
        // Fallback to localStorage (guest mode or first-time cloud user)
        return localStorage.getItem(name);
    },

    setItem: async (name: string, value: string): Promise<void> => {
        // Always update localStorage immediately (instant offline backup)
        localStorage.setItem(name, value);

        // Debounced Firestore write — at most once every 2 seconds
        const user = auth?.currentUser;
        if (user && db) {
            if (_firestoreSaveTimeout) clearTimeout(_firestoreSaveTimeout);
            _firestoreSaveTimeout = setTimeout(async () => {
                try {
                    const docRef = doc(db!, 'editor_state', user.uid);
                    // Store the full Zustand envelope as a single string field
                    await setDoc(docRef, { _zustand: value });
                } catch (err) {
                    console.error('Firestore save error:', err);
                }
            }, 2000);
        }
    },

    removeItem: async (name: string): Promise<void> => {
        localStorage.removeItem(name);
    },
};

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

/**
 * Utility to manually trigger a re-sync when auth state changes.
 * This should be called by the AuthGate or top-level component.
 */
export async function syncTrajectoryWithCloud() {
    await useEditorStore.persist.rehydrate();
}

/**
 * Clears all app-owned localStorage keys and resets the in-memory Zustand
 * store to a blank state. Call this on explicit sign-out so that the next
 * session (guest or a different user) starts fresh.
 */
export function clearLocalData() {
    // Remove all persisted app keys
    localStorage.removeItem('ideatracker-editor-storage');
    localStorage.removeItem('baselineChatHistory');

    // Reset in-memory store so the UI empties immediately
    useEditorStore.getState().resetSession();
}
