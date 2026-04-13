import { useState, useEffect, useCallback } from 'react';
import { auth, isConfigured, onAuthStateChanged, type User } from '../services/firebase';

interface AuthState {
  user: User | null;
  loading: boolean;
  error: string | null;
}

/**
 * React hook for Firebase authentication state.
 * When Firebase is not configured, immediately returns { user: null, loading: false }.
 */
export function useAuth() {
  const [state, setState] = useState<AuthState>({
    user: null,
    loading: isConfigured, // Only show loading spinner if Firebase is active
    error: null,
  });

  useEffect(() => {
    if (!auth || !isConfigured) {
      // Firebase not configured — skip auth entirely
      setState({ user: null, loading: false, error: null });
      return;
    }

    const unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        setState({ user, loading: false, error: null });
      },
      (error) => {
        console.error('Auth state error:', error);
        setState({ user: null, loading: false, error: error.message });
      }
    );

    return () => unsubscribe();
  }, []);

  const getIdToken = useCallback(async (): Promise<string | null> => {
    if (state.user) {
      try {
        return await state.user.getIdToken();
      } catch {
        return null;
      }
    }
    return null;
  }, [state.user]);

  return {
    user: state.user,
    loading: state.loading,
    error: state.error,
    isAuthenticated: !!state.user,
    getIdToken,
  };
}
