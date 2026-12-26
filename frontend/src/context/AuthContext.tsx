import { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { markMilestone } from '@/lib/hydrationTiming';
import { clearStackStatusesFetch } from '@/lib/stackStatusesFetch';
import { resolveCan } from '@/lib/resolveCan';
import { toast } from '@/components/ui/toast-store';
import { bumpGeneration, resetPreferenceSync } from '@/lib/preferences/preferenceEvents';

type AppStatus = 'loading' | 'needsSetup' | 'notAuthenticated' | 'mfaChallenge' | 'authenticated';

export type UserRole = 'admin' | 'viewer' | 'deployer' | 'node-admin' | 'auditor';

export type PermissionsStatus = 'loading' | 'ready' | 'error';

export type PermissionAction =
  | 'stack:read' | 'stack:edit' | 'stack:deploy' | 'stack:create' | 'stack:delete'
  | 'node:read' | 'node:manage'
  | 'system:settings' | 'system:users' | 'system:license' | 'system:webhooks'
  | 'system:tokens' | 'system:console' | 'system:audit' | 'system:registries';

interface UserInfo {
  username: string;
  /** Numeric account id (stable across renames, changes when the account is
   *  deleted and recreated under the same name). Used by the preference sync
   *  layer to own cached per-user state. */
  userId: number;
  role: UserRole;
}

interface PermissionsData {
  globalRole: UserRole;
  globalPermissions: PermissionAction[];
  scopedPermissions: Record<string, PermissionAction[]>;
}

interface AuthContextType {
  appStatus: AppStatus;
  isAuthenticated: boolean;
  needsSetup: boolean;
  user: UserInfo | null;
  isAdmin: boolean;
  permissions: PermissionsData | null;
  permissionsStatus: PermissionsStatus;
  permissionsReady: boolean;
  can: (action: PermissionAction, resourceType?: string, resourceId?: string, nodeId?: number | null) => boolean;
  retryPermissions: () => Promise<void>;
  login: (username: string, password: string, remember?: boolean) => Promise<{ success: boolean; error?: string; mfaRequired?: boolean }>;
  ssoLdapLogin: (username: string, password: string, remember?: boolean) => Promise<{ success: boolean; error?: string; mfaRequired?: boolean }>;
  submitMfa: (code: string, opts?: { isBackupCode?: boolean }) => Promise<{ success: boolean; error?: string; retryAfter?: number }>;
  cancelMfa: () => Promise<void>;
  logout: () => Promise<void>;
  completeSetup: () => void;
  checkAuth: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/** localStorage signal key: login/logout writes it so other tabs re-run
 *  checkAuth (cookies are not visible across tabs via storage events). */
const AUTH_SIGNAL_KEY = 'sencho.auth.signal';

/** Called by login/logout paths to wake other tabs. */
function signalAuthChanged(): void {
  try {
    localStorage.setItem(AUTH_SIGNAL_KEY, String(Date.now()));
  } catch {
    // ignore; cross-tab refresh is best-effort
  }
}

/** How long one sign-out request may wait for the server. */
const SIGN_OUT_TIMEOUT_MS = 10_000;

/** The server's status for a write that failed because its disk is full. */
const DISK_FULL_STATUS = 507;

/**
 * Ask the server to end this browser's session, retrying once. `ok` is true
 * only when the server confirmed it. The session cookie is httpOnly, so the
 * page cannot drop it itself: until the server answers, the session is live.
 * `reason` is the server's own message when its disk is full.
 */
async function requestSignOut(): Promise<{ ok: boolean; reason?: string }> {
  let reason: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    reason = undefined;
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS),
      });
      if (response.ok) return { ok: true };
      console.error('Sign out failed with status', response.status);
      if (response.status === DISK_FULL_STATUS) {
        const data = await response.json() as { error?: string };
        reason = data.error;
      }
    } catch (error) {
      console.error('Sign out error:', error);
    }
  }
  return { ok: false, reason };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [appStatus, setAppStatus] = useState<AppStatus>('loading');
  const [user, setUser] = useState<UserInfo | null>(null);
  // The last resolved account id, so a re-check that lands on a different
  // user (cross-tab login of another account, deleted-and-recreated account)
  // is detectable as an identity transition.
  const resolvedUserIdRef = useRef<number | null>(null);
  const [permissions, setPermissions] = useState<PermissionsData | null>(null);
  const [permissionsStatus, setPermissionsStatus] = useState<PermissionsStatus>('loading');
  const permissionRequestRef = useRef(0);

  const resetPermissions = useCallback(() => {
    permissionRequestRef.current += 1;
    setPermissions(null);
    setPermissionsStatus('loading');
  }, []);

  // Identity transitions invalidate all async preference work captured under
  // the previous identity AND clear the sync bus state (queued edits, failed
  // operations, unsaved episodes): a stale Retry under a new account must
  // never replay the previous account's writes.
  const noteIdentityTransition = useCallback(() => {
    bumpGeneration();
    resetPreferenceSync();
  }, []);

  const loadPermissions = useCallback(async () => {
    const requestId = ++permissionRequestRef.current;
    setPermissions(null);
    setPermissionsStatus('loading');

    try {
      const response = await fetch('/api/permissions/me', { credentials: 'include' });
      if (!response.ok) {
        console.error('[Auth] Permission metadata request failed:', response.status);
        if (requestId === permissionRequestRef.current) setPermissionsStatus('error');
        return;
      }
      const data = await response.json();
      if (requestId !== permissionRequestRef.current) return;
      setPermissions(data);
      setPermissionsStatus('ready');
    } catch (error) {
      console.error('[Auth] Permission metadata request failed:', error);
      if (requestId === permissionRequestRef.current) setPermissionsStatus('error');
    }
  }, []);

  const checkAuth = async () => {
    resetPermissions();
    try {
      const statusResponse = await fetch('/api/auth/status', {
        credentials: 'include',
      });
      const statusData = await statusResponse.json();

      if (statusData.needsSetup) {
        setAppStatus('needsSetup');
        setUser(null);
        resetPermissions();
        resolvedUserIdRef.current = null;
        noteIdentityTransition();
        return;
      }

      if (statusData.mfaPending) {
        setUser(null);
        resetPermissions();
        resolvedUserIdRef.current = null;
        setAppStatus('mfaChallenge');
        noteIdentityTransition();
        return;
      }

      const authResponse = await fetch('/api/auth/check', { credentials: 'include' });
      if (authResponse.ok) {
        const data = await authResponse.json();
        setUser(data.user ?? null);
        setAppStatus('authenticated');
        // A successful check that resolves to a DIFFERENT account than the
        // last one (cross-tab login of another user, account swap) is an
        // identity transition: stale preference work captured for the old
        // account must be invalidated before the new account's state loads.
        const nextUserId = typeof data.user?.userId === 'number' ? data.user.userId : null;
        if (nextUserId !== resolvedUserIdRef.current) {
          resolvedUserIdRef.current = nextUserId;
          noteIdentityTransition();
        }
        await loadPermissions();
      } else {
        setUser(null);
        resetPermissions();
        resolvedUserIdRef.current = null;
        setAppStatus('notAuthenticated');
        noteIdentityTransition();
      }
    } catch {
      setUser(null);
      resetPermissions();
      resolvedUserIdRef.current = null;
      setAppStatus('notAuthenticated');
      noteIdentityTransition();
    }
  };

  // One-shot boot milestone: the auth gate has resolved to a terminal status
  // (setup, login, MFA, or authenticated), so the app can leave the splash.
  useEffect(() => {
    if (appStatus === 'loading') return;
    markMilestone('auth_resolved');
  }, [appStatus]);

  useEffect(() => {
    checkAuth();
    const handleUnauthorized = () => {
      clearStackStatusesFetch();
      setUser(null);
      resetPermissions();
      resolvedUserIdRef.current = null;
      setAppStatus('notAuthenticated');
      noteIdentityTransition();
    };
    // A feature that sees a 409 identity conflict asks the shell to re-read
    // the authenticated account before using the session cookie again.
    const handleReconcile = () => {
      void checkAuth();
    };
    window.addEventListener('sencho-unauthorized', handleUnauthorized);
    window.addEventListener('sencho:session-reconcile', handleReconcile);
    return () => {
      window.removeEventListener('sencho-unauthorized', handleUnauthorized);
      window.removeEventListener('sencho:session-reconcile', handleReconcile);
    };
  }, []);

  // Cross-tab identity changes: cookies are not storage events, so a second
  // tab's login/logout writes a signal key and this tab re-runs checkAuth.
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key !== AUTH_SIGNAL_KEY || event.newValue === null) return;
      try {
        localStorage.removeItem(AUTH_SIGNAL_KEY);
      } catch {
        // ignore; the signal still processed this tab
      }
      void checkAuth();
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const can = useCallback((
    action: PermissionAction,
    resourceType?: string,
    resourceId?: string,
    nodeId?: number | null,
  ): boolean => {
    if (permissionsStatus !== 'ready' || !permissions) return false;
    return resolveCan(permissions, action, resourceType, resourceId, nodeId);
  }, [permissions, permissionsStatus]);

  const login = async (username: string, password: string, remember = false): Promise<{ success: boolean; error?: string; mfaRequired?: boolean }> => {
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ username, password, remember }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        signalAuthChanged();
        if (data.mfaRequired) {
          await checkAuth();
          return { success: true, mfaRequired: true };
        }
        setAppStatus('authenticated');
        await checkAuth();
        return { success: true };
      } else {
        return { success: false, error: data.error || 'Login failed' };
      }
    } catch {
      return { success: false, error: 'Network error. Please try again.' };
    }
  };

  const ssoLdapLogin = async (username: string, password: string, remember = false): Promise<{ success: boolean; error?: string; mfaRequired?: boolean }> => {
    try {
      const response = await fetch('/api/auth/sso/ldap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ username, password, remember }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        signalAuthChanged();
        if (data.mfaRequired) {
          await checkAuth();
          return { success: true, mfaRequired: true };
        }
        setAppStatus('authenticated');
        await checkAuth();
        return { success: true };
      } else {
        return { success: false, error: data.error || 'LDAP login failed' };
      }
    } catch {
      return { success: false, error: 'Network error. Please try again.' };
    }
  };

  const submitMfa = async (
    code: string,
    opts: { isBackupCode?: boolean } = {},
  ): Promise<{ success: boolean; error?: string; retryAfter?: number }> => {
    try {
      const response = await fetch('/api/auth/login/mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ code, isBackupCode: opts.isBackupCode === true }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.success) {
        await checkAuth();
        return { success: true };
      }
      const retryAfter = typeof data.retryAfter === 'number' ? data.retryAfter : undefined;
      return { success: false, error: data.error || 'Verification failed', retryAfter };
    } catch {
      return { success: false, error: 'Network error. Please try again.' };
    }
  };

  const cancelMfa = async () => {
    const { ok, reason } = await requestSignOut();
    if (!ok) {
      toast.error(reason || 'Could not cancel the sign-in: the server could not confirm it. Try again.');
      return;
    }
    clearStackStatusesFetch();
    setUser(null);
    resetPermissions();
    resolvedUserIdRef.current = null;
    setAppStatus('notAuthenticated');
    noteIdentityTransition();
  };

  const logout = async () => {
    const { ok, reason } = await requestSignOut();
    if (!ok) {
      toast.error(reason || 'Could not sign out: the server could not confirm it. You are still signed in. Try again.');
      return;
    }
    clearStackStatusesFetch();
    setUser(null);
    resetPermissions();
    resolvedUserIdRef.current = null;
    setAppStatus('notAuthenticated');
    noteIdentityTransition();
    signalAuthChanged();
  };

  const completeSetup = () => {
    checkAuth();
  };

  return (
    <AuthContext.Provider value={{
      appStatus,
      isAuthenticated: appStatus === 'authenticated',
      needsSetup: appStatus === 'needsSetup',
      user,
      isAdmin: permissionsStatus === 'ready' && permissions?.globalRole === 'admin',
      permissions,
      permissionsStatus,
      permissionsReady: permissionsStatus === 'ready',
      can,
      retryPermissions: loadPermissions,
      login,
      ssoLdapLogin,
      submitMfa,
      cancelMfa,
      logout,
      completeSetup,
      checkAuth
    }}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
