import { StateStorage } from 'zustand/middleware';
import { db, auth } from '../services/firebase';
import { doc, getDoc, setDoc } from 'firebase/firestore';

// A second site on the same Firebase project (the auto-mode site) sets this, so a user
// signed in on both keeps separate documents there. Covered by the per-user rules.
const SPACE: string | undefined = import.meta.env.VITE_STORAGE_SPACE;
const userDoc = (collection: string, uid: string) =>
    SPACE ? doc(db!, collection, uid, 'spaces', SPACE) : doc(db!, collection, uid);

// --- SHARED CUSTOM FIRESTORE STORAGE ---
// Stores the full Zustand persist envelope (including {state, version}) as a
// single string field in Firestore. This guarantees getItem returns exactly
// what setItem wrote, preserving the roundtrip contract.
//
// Firestore writes are debounced (2s) so rapid state changes don't spam the
// API. localStorage is always updated immediately for offline / guest mode.
//
// Parameterized by `collection` so multiple stores (editor, annotations) can
// each persist to their own per-user document without clobbering each other.
// Each call gets its OWN debounce timer (closure-local) so concurrent writes
// to different collections don't cancel one another.
export function createFirestoreStorage(collection: string): StateStorage {
    let saveTimeout: ReturnType<typeof setTimeout> | null = null;

    return {
        getItem: async (name: string): Promise<string | null> => {
            const user = auth?.currentUser;
            if (user && db) {
                try {
                    const docRef = userDoc(collection, user.uid);
                    const docSnap = await getDoc(docRef);
                    if (docSnap.exists()) {
                        const data = docSnap.data();
                        if (data._zustand) {
                            return data._zustand as string;
                        }
                    }
                } catch (err) {
                    console.error(`Firestore load error (${collection}):`, err);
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
                if (saveTimeout) clearTimeout(saveTimeout);
                saveTimeout = setTimeout(async () => {
                    try {
                        const docRef = userDoc(collection, user.uid);
                        await setDoc(docRef, { _zustand: value });
                    } catch (err) {
                        console.error(`Firestore save error (${collection}):`, err);
                    }
                }, 2000);
            }
        },

        removeItem: async (name: string): Promise<void> => {
            localStorage.removeItem(name);
        },
    };
}
