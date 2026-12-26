import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthContext';

const authenticated = { user: { username: 'operator', role: 'admin' } };
const permissionData = {
  globalRole: 'viewer',
  globalPermissions: ['stack:read'],
  scopedPermissions: {},
};

function mockFetch(...responses: Array<Response | Promise<Response>>) {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ needsSetup: false }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify(authenticated), { status: 200 }))
    .mockImplementationOnce(() => responses.shift()));
}

describe('AuthContext permission metadata', () => {
  it('keeps authorization unavailable until permissions load', async () => {
    let resolvePermissions: (response: Response) => void;
    const pendingPermissions = new Promise<Response>((resolve) => { resolvePermissions = resolve; });
    mockFetch(pendingPermissions);

    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });

    await waitFor(() => expect(result.current.appStatus).toBe('authenticated'));
    expect(result.current.permissionsStatus).toBe('loading');
    expect(result.current.isAdmin).toBe(false);
    expect(result.current.can('stack:read')).toBe(false);

    await act(async () => resolvePermissions!(new Response(JSON.stringify(permissionData), { status: 200 })));

    await waitFor(() => expect(result.current.permissionsStatus).toBe('ready'));
    expect(result.current.can('stack:read')).toBe(true);
    expect(result.current.isAdmin).toBe(false);
  });

  it('fails closed and recovers after a retry', async () => {
    mockFetch(new Response(null, { status: 503 }));
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });

    await waitFor(() => expect(result.current.permissionsStatus).toBe('error'));
    expect(result.current.can('stack:read')).toBe(false);
    expect(result.current.isAdmin).toBe(false);

    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(permissionData), { status: 200 }));
    await act(async () => result.current.retryPermissions());

    expect(result.current.permissionsStatus).toBe('ready');
    expect(result.current.can('stack:read')).toBe(true);
  });
});

describe('AuthContext session reconciliation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('re-reads the account when a feature asks to reconcile an identity conflict', async () => {
    let account = { username: 'first', userId: 7, role: 'admin' };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/status')) {
        return new Response(JSON.stringify({ needsSetup: false }), { status: 200 });
      }
      if (url.endsWith('/api/auth/check')) {
        return new Response(JSON.stringify({ user: account }), { status: 200 });
      }
      if (url.endsWith('/api/permissions/me')) {
        return new Response(JSON.stringify(permissionData), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));

    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.user?.userId).toBe(7));

    account = { username: 'second', userId: 8, role: 'viewer' };
    act(() => {
      window.dispatchEvent(new Event('sencho:session-reconcile'));
    });

    await waitFor(() => expect(result.current.user?.userId).toBe(8));
    expect(result.current.user?.username).toBe('second');
  });
});

describe('AuthContext sign out', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubServer(logoutResponses: Array<() => Promise<Response>>) {
    const logoutCalls: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/status')) return new Response(JSON.stringify({ needsSetup: false }), { status: 200 });
      if (url.endsWith('/api/auth/check')) return new Response(JSON.stringify(authenticated), { status: 200 });
      if (url.endsWith('/api/permissions/me')) return new Response(JSON.stringify(permissionData), { status: 200 });
      if (url.endsWith('/api/auth/logout')) {
        logoutCalls.push(Date.now());
        const next = logoutResponses.shift();
        if (!next) throw new Error('unexpected sign out request');
        return next();
      }
      return new Response('{}', { status: 200 });
    }));
    return logoutCalls;
  }

  it('retries once and signs out when the second attempt reaches the server', async () => {
    const { toast } = await import('@/components/ui/toast-store');
    const toastError = vi.spyOn(toast, 'error');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = stubServer([
      () => Promise.reject(new TypeError('network down')),
      async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
    ]);
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.appStatus).toBe('authenticated'));

    await act(async () => result.current.logout());

    expect(calls).toHaveLength(2);
    expect(result.current.appStatus).toBe('notAuthenticated');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('stays signed in and says so when the server never confirms the sign out', async () => {
    const { toast } = await import('@/components/ui/toast-store');
    const toastError = vi.spyOn(toast, 'error');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = stubServer([
      async () => new Response('{}', { status: 502 }),
      () => Promise.reject(new TypeError('network down')),
    ]);
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.appStatus).toBe('authenticated'));

    await act(async () => result.current.logout());

    expect(calls).toHaveLength(2);
    expect(result.current.appStatus).toBe('authenticated');
    expect(toastError).toHaveBeenCalledWith('Could not sign out: the server could not confirm it. You are still signed in. Try again.');
  });

  it('keeps a cancelled two-factor challenge on screen and says so when the server never confirms', async () => {
    const { toast } = await import('@/components/ui/toast-store');
    const toastError = vi.spyOn(toast, 'error');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = stubServer([
      () => Promise.reject(new TypeError('network down')),
      () => Promise.reject(new TypeError('network down')),
    ]);
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.appStatus).toBe('authenticated'));

    await act(async () => result.current.cancelMfa());

    expect(calls).toHaveLength(2);
    expect(result.current.appStatus).toBe('authenticated');
    expect(toastError).toHaveBeenCalledWith('Could not cancel the sign-in: the server could not confirm it. Try again.');
  });

  it.each(['logout', 'cancelMfa'] as const)('%s shows the reason the server gives when its disk is full', async (action) => {
    const reason = 'Sencho\'s disk is full, so it cannot sign you out. Free up space on the disk that holds Sencho\'s data, then try again.';
    const { toast } = await import('@/components/ui/toast-store');
    const toastError = vi.spyOn(toast, 'error');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const full = async () => new Response(JSON.stringify({ error: reason }), { status: 507 });
    stubServer([full, full]);
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.appStatus).toBe('authenticated'));

    await act(async () => result.current[action]());

    expect(result.current.appStatus).toBe('authenticated');
    expect(toastError).toHaveBeenCalledExactlyOnceWith(reason);
  });
});
