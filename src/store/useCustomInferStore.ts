import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** A user-defined Infer study component, saved to a local (browser) library so it
    persists across refreshes and can be reused by any infer annotation. `grounded`
    opts the component into gap-aware literature retrieval + inline citations. */
export interface SavedInferComponent {
    id: string;
    label: string;
    description: string;
    grounded: boolean;
}

interface CustomInferState {
    components: SavedInferComponent[];
    /** Create a blank component and return its id (caller opens it in edit state). */
    addComponent: () => string;
    updateComponent: (id: string, patch: Partial<Omit<SavedInferComponent, 'id'>>) => void;
    removeComponent: (id: string) => void;
}

export const useCustomInferStore = create<CustomInferState>()(
    persist(
        (set) => ({
            components: [],
            addComponent: () => {
                const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                set(state => ({
                    components: [...state.components, { id, label: '', description: '', grounded: false }],
                }));
                return id;
            },
            updateComponent: (id, patch) =>
                set(state => ({
                    components: state.components.map(c => (c.id === id ? { ...c, ...patch } : c)),
                })),
            removeComponent: (id) =>
                set(state => ({
                    components: state.components.filter(c => c.id !== id),
                })),
        }),
        { name: 'ideatracker-custom-infer' },
    ),
);
