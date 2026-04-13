import React, { useState, useEffect } from 'react';
import { useAuth } from '../hooks/useAuth';
import { signInWithGoogle, signInWithGitHub, signOut } from '../services/firebase';
import { syncTrajectoryWithCloud } from '../store/useEditorStore';

interface AuthGateProps {
  children: React.ReactNode;
}

/**
 * AuthGate wraps the entire application.
 * - If Firebase is not configured (no API key), it renders children directly (local dev mode).
 * - If Firebase is configured but user is not authenticated, shows a polished login page.
 * - If authenticated, renders children.
 */
export function AuthGate({ children }: AuthGateProps) {
  const firebaseConfigured = !!import.meta.env.VITE_FIREBASE_API_KEY;

  // In local dev mode without Firebase, skip auth entirely
  if (!firebaseConfigured) {
    return <>{children}</>;
  }

  return <AuthGateInner>{children}</AuthGateInner>;
}

function AuthGateInner({ children }: AuthGateProps) {
  const { user, loading, error } = useAuth();
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  // Sync editor state from cloud when user logs in
  useEffect(() => {
    if (user) {
      syncTrajectoryWithCloud();
    }
  }, [user]);

  const handleGoogleLogin = async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err: any) {
      if (err.code !== 'auth/popup-closed-by-user') {
        setAuthError(err.message || 'Google sign-in failed');
      }
    } finally {
      setSigningIn(false);
    }
  };

  const handleGitHubLogin = async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithGitHub();
    } catch (err: any) {
      if (err.code !== 'auth/popup-closed-by-user') {
        setAuthError(err.message || 'GitHub sign-in failed');
      }
    } finally {
      setSigningIn(false);
    }
  };

  // Loading state
  if (loading) {
    return (
      <div style={styles.container}>
        <div style={styles.spinner} />
      </div>
    );
  }

  // Authenticated — render app
  if (user) {
    return <>{children}</>;
  }

  // Not authenticated — show login page
  return (
    <div style={styles.container}>
      <div style={styles.card}>
        {/* Logo / Title */}
        <div style={styles.logoSection}>
          <div style={styles.logoIcon}>💡</div>
          <h1 style={styles.title}>IdeaTracker</h1>
          <p style={styles.subtitle}>
            AI-powered research scaffolding for academic ideation
          </p>
        </div>

        <div style={styles.divider} />

        {/* Sign-in buttons */}
        <div style={styles.buttonGroup}>
          <button
            onClick={handleGoogleLogin}
            disabled={signingIn}
            style={{ ...styles.authButton, ...styles.googleButton }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = 'translateY(-2px)';
              e.currentTarget.style.boxShadow = '0 8px 25px rgba(0, 0, 0, 0.12)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.08)';
            }}
          >
            <svg width="18" height="18" viewBox="0 0 48 48">
              <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
              <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
              <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
              <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
            </svg>
            <span>{signingIn ? 'Signing in...' : 'Continue with Google'}</span>
          </button>

          <button
            onClick={handleGitHubLogin}
            disabled={signingIn}
            style={{ ...styles.authButton, ...styles.githubButton }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = 'translateY(-2px)';
              e.currentTarget.style.boxShadow = '0 8px 25px rgba(0, 0, 0, 0.2)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.15)';
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="white">
              <path d="M12 0C5.374 0 0 5.373 0 12c0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23A11.509 11.509 0 0 1 12 5.803c1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576C20.566 21.797 24 17.3 24 12c0-6.627-5.373-12-12-12z"/>
            </svg>
            <span>{signingIn ? 'Signing in...' : 'Continue with GitHub'}</span>
          </button>
        </div>

        {/* Error display */}
        {(authError || error) && (
          <div style={styles.errorBanner}>
            {authError || error}
          </div>
        )}

        <p style={styles.footer}>
          Your data is private and only accessible to you.
        </p>
      </div>
    </div>
  );
}

/**
 * Small user avatar + sign-out button for the top of the app.
 * Import and place in the app header when needed.
 */
export function UserMenu() {
  const { user } = useAuth();
  const [showMenu, setShowMenu] = useState(false);

  if (!user) return null;

  return (
    <div style={{ position: 'relative' }}>
      <button
        onClick={() => setShowMenu(!showMenu)}
        style={styles.avatarButton}
        title={user.displayName || user.email || 'Account'}
      >
        {user.photoURL ? (
          <img
            src={user.photoURL}
            alt=""
            style={styles.avatarImg}
          />
        ) : (
          <div style={styles.avatarFallback}>
            {(user.displayName || user.email || '?')[0].toUpperCase()}
          </div>
        )}
      </button>

      {showMenu && (
        <div style={styles.dropdown}>
          <div style={styles.dropdownHeader}>
            <div style={{ fontWeight: 600, fontSize: 13, color: '#0f172a' }}>
              {user.displayName || 'User'}
            </div>
            <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
              {user.email}
            </div>
          </div>
          <div style={styles.dropdownDivider} />
          <button
            onClick={() => { signOut(); setShowMenu(false); }}
            style={styles.dropdownItem}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Inline styles
// ---------------------------------------------------------------------------
const styles: Record<string, React.CSSProperties> = {
  container: {
    width: '100vw',
    height: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'linear-gradient(135deg, #f0f4ff 0%, #e8f0fe 30%, #f8fafc 100%)',
    fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
  },
  spinner: {
    width: 32,
    height: 32,
    border: '3px solid #e2e8f0',
    borderTopColor: '#3b82f6',
    borderRadius: '50%',
    animation: 'spin 0.7s linear infinite',
  },
  card: {
    background: '#ffffff',
    borderRadius: 16,
    padding: '48px 40px 36px',
    width: 380,
    maxWidth: '90vw',
    boxShadow:
      '0 4px 6px -1px rgba(0,0,0,0.05), 0 20px 50px -12px rgba(0,0,0,0.1)',
    textAlign: 'center' as const,
  },
  logoSection: {
    marginBottom: 4,
  },
  logoIcon: {
    fontSize: 40,
    marginBottom: 8,
  },
  title: {
    margin: '0 0 6px',
    fontSize: 26,
    fontWeight: 700,
    color: '#0f172a',
    letterSpacing: '-0.02em',
  },
  subtitle: {
    margin: 0,
    fontSize: 14,
    color: '#64748b',
    lineHeight: 1.5,
  },
  divider: {
    height: 1,
    background: '#e2e8f0',
    margin: '24px 0',
  },
  buttonGroup: {
    display: 'flex',
    flexDirection: 'column' as const,
    gap: 12,
  },
  authButton: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    padding: '12px 20px',
    borderRadius: 10,
    fontSize: 14,
    fontWeight: 600,
    cursor: 'pointer',
    border: 'none',
    transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
    fontFamily: 'inherit',
  },
  googleButton: {
    background: '#ffffff',
    color: '#334155',
    border: '1px solid #e2e8f0',
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.08)',
  },
  githubButton: {
    background: '#24292f',
    color: '#ffffff',
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15)',
  },
  errorBanner: {
    marginTop: 16,
    padding: '10px 14px',
    borderRadius: 8,
    background: '#fef2f2',
    color: '#dc2626',
    fontSize: 13,
    border: '1px solid #fee2e2',
  },
  footer: {
    marginTop: 20,
    marginBottom: 0,
    fontSize: 11,
    color: '#94a3b8',
  },
  // UserMenu styles
  avatarButton: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    padding: 2,
    borderRadius: '50%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarImg: {
    width: 32,
    height: 32,
    borderRadius: '50%',
    border: '2px solid #e2e8f0',
  },
  avatarFallback: {
    width: 32,
    height: 32,
    borderRadius: '50%',
    background: '#3b82f6',
    color: '#fff',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 14,
    fontWeight: 600,
  },
  dropdown: {
    position: 'absolute' as const,
    top: 40,
    right: 0,
    background: '#fff',
    borderRadius: 10,
    boxShadow: '0 10px 40px rgba(0,0,0,0.12)',
    border: '1px solid #e2e8f0',
    minWidth: 200,
    zIndex: 9999,
    overflow: 'hidden',
  },
  dropdownHeader: {
    padding: '12px 16px',
  },
  dropdownDivider: {
    height: 1,
    background: '#f1f5f9',
  },
  dropdownItem: {
    display: 'block',
    width: '100%',
    padding: '10px 16px',
    background: 'none',
    border: 'none',
    textAlign: 'left' as const,
    fontSize: 13,
    color: '#dc2626',
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontWeight: 500,
  },
};
