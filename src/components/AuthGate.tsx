import React, { useState, useEffect } from 'react';
import { useAuth } from '../hooks/useAuth';
import { signInWithGoogle, signOut, isConfigured } from '../services/firebase';
import { syncTrajectoryWithCloud, clearLocalData } from '../store/useEditorStore';

interface AuthGateProps {
  children: React.ReactNode;
}

/**
 * AuthGate wraps the entire application.
 * It ALWAYS renders children — login is optional.
 * When a user logs in, their data syncs to Firebase.
 * When not logged in, data stays in localStorage (guest mode).
 */
export function AuthGate({ children }: AuthGateProps) {
  const { user } = useAuth();

  // Sync editor state from cloud when user logs in
  useEffect(() => {
    if (user) {
      syncTrajectoryWithCloud();
    }
  }, [user]);

  return <>{children}</>;
}

// The Google sign-in entry point is hidden: the app runs in guest mode, keeping
// data in localStorage. AuthGate still syncs for a session that is already
// signed in, and such a session keeps its avatar menu so it can sign out — only
// the entry point into signing in is gone. Flip to true to restore it.
const SIGN_IN_ENABLED = false;

/**
 * Compact auth button for the app toolbar.
 * - Not configured, or sign-in disabled while a guest: renders nothing
 * - Guest: shows "Sign in" button
 * - Logged in: shows avatar with dropdown (sign out)
 */
export function AuthButton() {
  const { user } = useAuth();
  const [showMenu, setShowMenu] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const buttonRef = React.useRef<HTMLButtonElement>(null);
  const [menuPos, setMenuPos] = useState({ top: 0, right: 0 });

  // Don't render anything if Firebase isn't configured (pure local dev)
  if (!isConfigured) return null;

  const handleGoogleLogin = async () => {
    setSigningIn(true);
    try {
      await signInWithGoogle();
    } catch (err: any) {
      if (err.code !== 'auth/popup-closed-by-user') {
        console.error('Sign-in failed:', err.message);
      }
    } finally {
      setSigningIn(false);
    }
  };

  const toggleMenu = () => {
    if (!showMenu && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setMenuPos({
        top: rect.bottom + 4,
        right: window.innerWidth - rect.right,
      });
    }
    setShowMenu(!showMenu);
  };

  // Guest — show sign-in button
  if (!user) {
    if (!SIGN_IN_ENABLED) return null;
    return (
      <button
        onClick={handleGoogleLogin}
        disabled={signingIn}
        style={styles.signInButton}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = '#f0f4ff';
          e.currentTarget.style.borderColor = '#93c5fd';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = '#ffffff';
          e.currentTarget.style.borderColor = '#e2e8f0';
        }}
        title="Sign in to sync your work across devices"
      >
        <svg width="14" height="14" viewBox="0 0 48 48">
          <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
          <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
          <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
          <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
        </svg>
        <span>{signingIn ? 'Signing in...' : 'Sign in'}</span>
      </button>
    );
  }

  // Logged in — show avatar + dropdown
  return (
    <>
      <button
        ref={buttonRef}
        onClick={toggleMenu}
        style={styles.avatarButton}
        title={user.displayName || user.email || 'Account'}
      >
        {user.photoURL && !imgFailed ? (
          <img
            src={user.photoURL}
            alt=""
            style={styles.avatarImg}
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div style={styles.avatarFallback}>
            {(user.displayName || user.email || '?')[0].toUpperCase()}
          </div>
        )}
      </button>

      {showMenu && (
        <>
          {/* Invisible overlay to close menu when clicking outside */}
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 9998 }}
            onClick={() => setShowMenu(false)}
          />
          <div style={{
            ...styles.dropdown,
            position: 'fixed',
            top: menuPos.top,
            right: menuPos.right,
          }}>
            <div style={styles.dropdownHeader}>
              {user.photoURL && (
                <img
                  src={user.photoURL}
                  alt=""
                  referrerPolicy="no-referrer"
                  style={{ width: 36, height: 36, borderRadius: '50%', marginBottom: 8 }}
                />
              )}
              <div style={{ fontWeight: 600, fontSize: 13, color: '#0f172a' }}>
                {user.displayName || 'User'}
              </div>
              <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                {user.email}
              </div>
            </div>
            <div style={styles.dropdownDivider} />
            <button
              onClick={() => { clearLocalData(); signOut(); setShowMenu(false); }}
              style={styles.dropdownItem}
              onMouseEnter={(e) => { e.currentTarget.style.background = '#fef2f2'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
            >
              Sign out
            </button>
          </div>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Inline styles
// ---------------------------------------------------------------------------
const styles: Record<string, React.CSSProperties> = {
  signInButton: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '5px 12px',
    borderRadius: 8,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    border: '1px solid #e2e8f0',
    background: '#ffffff',
    color: '#475569',
    transition: 'all 0.2s',
    fontFamily: 'inherit',
    whiteSpace: 'nowrap' as const,
  },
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
    width: 28,
    height: 28,
    borderRadius: '50%',
    border: '2px solid #e2e8f0',
  },
  avatarFallback: {
    width: 28,
    height: 28,
    borderRadius: '50%',
    background: '#3b82f6',
    color: '#fff',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 13,
    fontWeight: 600,
  },
  dropdown: {
    position: 'absolute' as const,
    top: 36,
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
    transition: 'background 0.15s',
  },
};
