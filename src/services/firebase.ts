// Firebase initialization — single source of truth for the app.
// Env vars should be set in .env.local (Vite will expose VITE_* vars).
// When no config is set, Firebase is NOT initialized (local dev mode).

import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getFirestore, type Firestore } from 'firebase/firestore';
import {
  getAuth,
  GoogleAuthProvider,
  GithubAuthProvider,
  signInWithPopup,
  signOut as firebaseSignOut,
  onAuthStateChanged,
  type User,
  type Auth,
} from 'firebase/auth';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
};

// Only initialize Firebase when a valid API key is provided
const isConfigured = !!firebaseConfig.apiKey;

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;

if (isConfigured) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

// Auth helpers — no-op when Firebase is not configured
const googleProvider = new GoogleAuthProvider();
const githubProvider = new GithubAuthProvider();

export const signInWithGoogle = () => {
  if (!auth) return Promise.reject(new Error('Firebase not configured'));
  return signInWithPopup(auth, googleProvider);
};

export const signInWithGitHub = () => {
  if (!auth) return Promise.reject(new Error('Firebase not configured'));
  return signInWithPopup(auth, githubProvider);
};

export const signOut = () => {
  if (!auth) return Promise.resolve();
  return firebaseSignOut(auth);
};

export { auth, db, isConfigured, onAuthStateChanged };
export type { User };
