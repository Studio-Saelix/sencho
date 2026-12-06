import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
const auth = vi.hoisted(() => ({ userId: 7 }));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { userId: auth.userId } }),
}));

import { apiFetch } from '@/lib/api';
import { CommunitySupportProvider, useCommunitySupport } from '../CommunitySupportContext';
import type { CommunitySupportState } from '@/lib/communitySupport';

const mockedFetch = vi.mocked(apiFetch);
const DAY = 24 * 60 * 60 * 1000;

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];

  readonly name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.push(this);
  }

  postMessage(data: unknown) {
    for (const instance of FakeBroadcastChannel.instances) {
      if (instance !== this && instance.name === this.name) {
        instance.onmessage?.({ data } as MessageEvent);
      }
    }
  }

  close() {
    FakeBroadcastChannel.instances = FakeBroadcastChannel.instances.filter((instance) => instance !== this);
  }
}

function makeState(overrides: Partial<CommunitySupportState> = {}): CommunitySupportState {
  const now = Date.now();
  return {
    userId: 7,
    campaignId: 'community-support-2026',
    eligible: true,
    eligibleAt: now - 1000,
    status: 'eligible',
    promptCount: 0,
    displayCount: 0,
    promptActive: false,
    promptId: null,
    promptDue: true,
    lastPromptAt: null,
    nextPromptAt: null,
    suppressionUntil: null,
    optedOutAt: null,
    selfReportedAt: null,
    revision: 1,
    repositoryUrl: 'https://github.com/Studio-Saelix/sencho',
    manual: false,
    ...overrides,
  };
}

function activeState(overrides: Partial<CommunitySupportState> = {}): CommunitySupportState {
  return makeState({
    status: 'active',
    promptCount: 1,
    displayCount: 1,
    promptActive: true,
    promptId: 'p1',
    promptDue: true,
    revision: 2,
    ...overrides,
  });
}

function suppressedState(overrides: Partial<CommunitySupportState> = {}): CommunitySupportState {
  const now = Date.now();
  return makeState({
    status: 'suppressed',
    promptDue: false,
    promptCount: 1,
    displayCount: 1,
    promptActive: false,
    promptId: null,
    suppressionUntil: now + DAY,
    nextPromptAt: now + DAY,
    revision: 2,
    ...overrides,
  });
}

function optedOutState(overrides: Partial<CommunitySupportState> = {}): CommunitySupportState {
  return makeState({
    status: 'opted_out',
    promptDue: false,
    optedOutAt: Date.now(),
    revision: 4,
    ...overrides,
  });
}

function json(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(responseOf(body, status));
}

function responseOf(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function wrapper({ children }: { children: ReactNode }) {
  return <CommunitySupportProvider>{children}</CommunitySupportProvider>;
}

beforeEach(() => {
  mockedFetch.mockReset();
  auth.userId = 7;
  FakeBroadcastChannel.instances = [];
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CommunitySupportProvider account loading', () => {
  it('loads once per account and deduplicates concurrent refreshes', async () => {
    mockedFetch.mockImplementation(() => json(makeState()));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    let release: (response: Response) => void = () => {};
    mockedFetch.mockImplementation(() => new Promise((resolve) => {
      release = resolve;
    }));

    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.refresh();
      second = result.current.refresh();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(first).toBe(second);

    release(responseOf(makeState()));
    await Promise.all([first, second]);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it('refreshes once after a burst of value-action events and never polls', async () => {
    mockedFetch.mockImplementation(() => json(makeState()));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    mockedFetch.mockClear();
    window.dispatchEvent(new Event('sencho:value-action'));
    window.dispatchEvent(new Event('sencho:value-action'));
    window.dispatchEvent(new Event('sencho:value-action'));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledTimes(1), { timeout: 2000 });
    const [endpoint, options] = mockedFetch.mock.calls[0];
    expect(endpoint).toBe('/community-support/state?expectedUserId=7');
    expect(options).toMatchObject({ localOnly: true });
  });

  it('rejects a state view that names another account', async () => {
    mockedFetch.mockImplementation(() => json(activeState({ userId: 8, revision: 9 })));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.state).toBeNull();
  });

  it('clears state and exposes an error when the read fails', async () => {
    mockedFetch.mockImplementation(() => json({ error: 'state unavailable' }, 500));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.state).toBeNull();
    expect(result.current.error).toBe('state unavailable');
  });
});

describe('CommunitySupportProvider display reservation', () => {
  it('reserves a due display once and not again while the prompt is active', async () => {
    let shownCalls = 0;
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) return json(makeState());
      if (method === 'POST' && endpoint === '/community-support/shown') {
        shownCalls += 1;
        return json({ ok: true, state: activeState({ revision: 2 }) });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.reserveDisplay();
      await result.current.reserveDisplay();
    });

    expect(shownCalls).toBe(1);
    expect(result.current.state?.promptActive).toBe(true);
    expect(result.current.state?.promptId).toBe('p1');
  });

  it('does not reserve an already-active prompt after a reload', async () => {
    let shownCalls = 0;
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) return json(activeState());
      if (method === 'POST' && endpoint === '/community-support/shown') shownCalls += 1;
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const first = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(first.result.current.state?.promptActive).toBe(true);

    await act(async () => {
      await first.result.current.reserveDisplay();
    });
    expect(shownCalls).toBe(0);

    first.unmount();
    const second = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(second.result.current.loading).toBe(false));
    await act(async () => {
      await second.result.current.reserveDisplay();
    });
    expect(shownCalls).toBe(0);
  });
});

describe('CommunitySupportProvider mutations', () => {
  it('sends the active promptId and ignores a stale deferral response', async () => {
    let laterResolve: (response: Response) => void = () => {};
    let getCalls = 0;
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        return json(getCalls === 1 ? activeState() : optedOutState());
      }
      if (method === 'POST' && endpoint === '/community-support/later') {
        return new Promise<Response>((resolve) => {
          laterResolve = resolve;
        });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.state?.promptActive).toBe(true));

    let laterPromise: Promise<CommunitySupportState | null> = Promise.resolve(null);
    act(() => {
      laterPromise = result.current.later();
    });

    const laterCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/later');
    expect(JSON.parse(String(laterCall?.[1]?.body))).toEqual({ expectedUserId: 7, promptId: 'p1' });

    const otherTab = new FakeBroadcastChannel('community-support');
    act(() => {
      otherTab.postMessage({ accountId: 7, state: optedOutState({ revision: 4 }) });
    });
    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));

    act(() => {
      laterResolve(responseOf({ ok: true, state: suppressedState({ revision: 3 }) }));
    });
    await act(async () => {
      await laterPromise;
    });

    expect(result.current.state?.status).toBe('opted_out');
    expect(result.current.state?.revision).toBe(4);
  });

  it('ignores a delayed state read that lands after an acknowledged opt-out', async () => {
    let releaseRead: (response: Response) => void = () => {};
    let getCalls = 0;
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        if (getCalls === 1) return json(activeState());
        return new Promise<Response>((resolve) => { releaseRead = resolve; });
      }
      if (method === 'POST' && endpoint === '/community-support/opt-out') {
        return json({ ok: true, state: optedOutState({ revision: 4 }) });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.state?.promptActive).toBe(true));

    let read: Promise<void> = Promise.resolve();
    act(() => {
      read = result.current.refresh();
    });
    await act(async () => {
      await result.current.optOut();
    });
    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));

    await act(async () => {
      releaseRead(responseOf(activeState()));
      await read;
    });

    expect(result.current.state?.status).toBe('opted_out');
    expect(result.current.state?.revision).toBe(4);
  });

  it('switches accounts cleanly, ignores the old response and tags new mutations', async () => {
    let oldResolve: (response: Response) => void = () => {};
    let getCalls = 0;
    const user8State = optedOutState({ revision: 9, userId: 8 });
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        if (getCalls === 1) {
          return new Promise<Response>((resolve) => {
            oldResolve = resolve;
          });
        }
        return json(user8State);
      }
      if (method === 'POST' && endpoint === '/community-support/opt-out') {
        return json({ ok: true, state: user8State });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const { result, rerender } = renderHook(() => useCommunitySupport(), { wrapper });
    expect(result.current.loading).toBe(true);

    auth.userId = 8;
    rerender();

    expect(result.current.state).toBeNull();
    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));
    expect(result.current.state?.revision).toBe(9);
    expect(getCalls).toBe(2);

    act(() => {
      oldResolve(responseOf(makeState({ status: 'eligible', revision: 1 })));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.state?.status).toBe('opted_out');
    expect(result.current.state?.revision).toBe(9);

    await act(async () => {
      await result.current.optOut();
    });
    const optOutCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/opt-out');
    expect(JSON.parse(String(optOutCall?.[1]?.body))).toEqual({ expectedUserId: 8 });
  });

  it('never installs account B state under A after a 409 state read', async () => {
    const reconcile = vi.fn();
    window.addEventListener('sencho:session-reconcile', reconcile);
    let getCalls = 0;
    const stateB = activeState({ userId: 8, revision: 5, promptId: 'b-prompt' });
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        // React still shows A; the cookie now belongs to B.
        if (endpoint.includes('expectedUserId=7')) {
          return json({ error: 'IDENTITY_CHANGED', code: 'IDENTITY_CHANGED' }, 409);
        }
        return json(stateB);
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const { result, rerender } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.state).toBeNull();
    expect(getCalls).toBe(1);
    expect(reconcile).toHaveBeenCalled();

    // No retry under the stale account.
    await act(async () => { await Promise.resolve(); });
    expect(getCalls).toBe(1);

    auth.userId = 8;
    rerender();

    await waitFor(() => expect(result.current.state?.userId).toBe(8));
    expect(result.current.state?.promptId).toBe('b-prompt');
    expect(getCalls).toBe(2);
    const lastStateCall = mockedFetch.mock.calls
      .filter(([endpoint]) => String(endpoint).startsWith('/community-support/state'))
      .at(-1);
    expect(String(lastStateCall?.[0])).toContain('expectedUserId=8');
    window.removeEventListener('sencho:session-reconcile', reconcile);
  });

  it('does not refresh under the stale account after a mutation 409', async () => {
    const reconcile = vi.fn();
    window.addEventListener('sencho:session-reconcile', reconcile);
    let getCalls = 0;
    const stateB = optedOutState({ userId: 8, revision: 6 });
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        return json(endpoint.includes('expectedUserId=7') ? makeState() : stateB);
      }
      if (method === 'POST' && endpoint === '/community-support/opt-out') {
        return json({ error: 'IDENTITY_CHANGED', code: 'IDENTITY_CHANGED' }, 409);
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    const { result, rerender } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.optOut();
    });

    expect(result.current.state).toBeNull();
    expect(getCalls).toBe(1);
    expect(reconcile).toHaveBeenCalled();

    auth.userId = 8;
    rerender();
    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));
    expect(result.current.state?.revision).toBe(6);
    expect(getCalls).toBe(2);
    window.removeEventListener('sencho:session-reconcile', reconcile);
  });
});

describe('CommunitySupportProvider cross-tab sync', () => {
  it('applies an opt-out broadcast from another tab', async () => {
    mockedFetch.mockImplementation(() => json(activeState()));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.state?.promptActive).toBe(true));

    const otherTab = new FakeBroadcastChannel('community-support');
    act(() => {
      otherTab.postMessage({ accountId: 7, state: optedOutState({ revision: 4 }) });
    });

    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));
    expect(result.current.state?.revision).toBe(4);
  });

  it('ignores a broadcast for another account or an older revision', async () => {
    mockedFetch.mockImplementation(() => json(activeState()));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.state?.revision).toBe(2));

    const otherTab = new FakeBroadcastChannel('community-support');
    act(() => {
      otherTab.postMessage({ accountId: 8, state: optedOutState({ revision: 9 }) });
      otherTab.postMessage({ accountId: 7, state: suppressedState({ revision: 1 }) });
    });

    expect(result.current.state?.status).toBe('active');
    expect(result.current.state?.revision).toBe(2);
  });

  it('refreshes once on window focus when the state may be stale', async () => {
    let getCalls = 0;
    mockedFetch.mockImplementation((endpoint: string) => {
      if (endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        return json(getCalls === 1 ? suppressedState() : optedOutState({ revision: 5 }));
      }
      return json({ error: `unexpected request: ${endpoint}` }, 500);
    });

    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.state?.status).toBe('suppressed'));

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));
    expect(getCalls).toBe(2);
  });

  it('refreshes once on visibilitychange to visible when the state may be stale', async () => {
    let getCalls = 0;
    mockedFetch.mockImplementation((endpoint: string) => {
      if (endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        return json(getCalls === 1 ? suppressedState() : optedOutState({ revision: 5 }));
      }
      return json({ error: `unexpected request: ${endpoint}` }, 500);
    });

    const { result } = renderHook(() => useCommunitySupport(), { wrapper });
    await waitFor(() => expect(result.current.state?.status).toBe('suppressed'));

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(result.current.state?.status).toBe('opted_out'));
    expect(getCalls).toBe(2);
  });
});
