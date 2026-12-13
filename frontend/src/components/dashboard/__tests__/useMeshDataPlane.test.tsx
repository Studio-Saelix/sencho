import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const apiFetchMock = vi.fn();
const pollMock = vi.fn();

vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const useExperimentalMock = vi.fn(() => ({ experimental: true, experimentalReady: true }));
vi.mock('@/hooks/useExperimental', () => ({
  useExperimental: () => useExperimentalMock(),
}));

// Community license: the dashboard poll must not depend on a paid tier.
vi.mock('@/context/LicenseContext', () => ({
  useLicense: () => ({ isPaid: false, isAdmiral: false, licenseStatus: 'ready' as const }),
}));

vi.mock('@/lib/utils', async () => {
  const actual = await vi.importActual<typeof import('@/lib/utils')>('@/lib/utils');
  return {
    ...actual,
    visibilityInterval: (callback: () => void) => { pollMock.mockImplementation(callback); return () => {}; },
  };
});

import { useMeshDataPlane } from '../useMeshDataPlane';

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function statusJson(status: number, payload: unknown = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  apiFetchMock.mockReset();
  pollMock.mockReset();
  useExperimentalMock.mockReset();
  useExperimentalMock.mockReturnValue({ experimental: true, experimentalReady: true });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useMeshDataPlane', () => {
  it('fetches once on mount and surfaces the localDataPlane payload', async () => {
    apiFetchMock.mockResolvedValue(okJson({
      localDataPlane: { ok: true, reason: null, lastChecked: 1000 },
    }));

    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(apiFetchMock).toHaveBeenCalledWith('/mesh/status', expect.objectContaining({ localOnly: true }));
    expect(result.current.status).toEqual({ ok: true, reason: null, lastChecked: 1000 });
    expect(result.current.unavailable).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('keeps status null on a 403 response without raising an error', async () => {
    apiFetchMock.mockResolvedValue(statusJson(403, { error: 'forbidden' }));

    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(result.current.status).toBeNull();
    expect(result.current.unavailable).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('falls back to null when the response omits localDataPlane', async () => {
    apiFetchMock.mockResolvedValue(okJson({ nodes: [] }));

    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(result.current.status).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('exposes the error code and message on a 500 response', async () => {
    apiFetchMock.mockResolvedValue(statusJson(500, { code: 'internal', error: 'Failed to load mesh status' }));
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => {});

    expect(result.current.unavailable).toEqual({ code: 'internal', message: 'Failed to load mesh status' });
    expect(result.current.status).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it.each([
    statusJson(502, {}),
    statusJson(500, { code: 123, error: {} }),
    new Response('Bad Gateway', { status: 502 }),
  ])('uses a stable fallback for an error response without a valid envelope', async (response) => {
    apiFetchMock.mockResolvedValue(response);
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => {});

    expect(result.current.unavailable).toEqual({ code: 'http_error', message: 'Failed to load mesh status' });
  });

  it('exposes network failure without leaking exception details', async () => {
    apiFetchMock.mockRejectedValue(new Error('private transport details'));
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => {});

    expect(result.current.unavailable).toEqual({ code: 'network_error', message: 'Failed to load mesh status' });
    expect(result.current.status).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('clears stale down status on failure and clears unavailable after recovery', async () => {
    const down = { ok: false, reason: 'attach_failed', message: null, subnet: '10.88.0.0/16' };
    apiFetchMock.mockResolvedValueOnce(okJson({ localDataPlane: down }))
      .mockResolvedValueOnce(statusJson(500, { code: 'internal', error: 'Failed to load mesh status' }))
      .mockResolvedValueOnce(okJson({ localDataPlane: down }));
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => {});
    expect(result.current.status).toEqual(down);

    await act(async () => { pollMock(); });
    expect(result.current.status).toBeNull();
    expect(result.current.unavailable?.code).toBe('internal');

    await act(async () => { pollMock(); });
    expect(result.current.status).toEqual(down);
    expect(result.current.unavailable).toBeNull();
  });

  it('clears a prior unavailable warning when a later poll is unauthorized', async () => {
    apiFetchMock.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(statusJson(403));
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => {});
    expect(result.current.unavailable).not.toBeNull();

    await act(async () => { pollMock(); });
    expect(result.current.status).toBeNull();
    expect(result.current.unavailable).toBeNull();
  });

  describe.each(['healthy', 'forbidden'] as const)('after a newer %s poll', (latest) => {
    it.each(['http_failure', 'network_failure', 'success_body', 'error_body', 'parse_failure', 'forbidden'] as const)(
      'ignores an older %s completion', async (older) => {
        const healthy = { ok: true, reason: 'ok', message: null, subnet: '10.88.0.0/16' };
        const response = deferred<Response>();
        const body = deferred<unknown>();
        const parsing = older === 'success_body' || older === 'error_body' || older === 'parse_failure';
        const oldResponse = statusJson(older === 'error_body' ? 500 : 200);
        if (parsing) vi.spyOn(oldResponse, 'json').mockReturnValueOnce(body.promise);
        apiFetchMock.mockReturnValueOnce(parsing ? Promise.resolve(oldResponse) : response.promise)
          .mockResolvedValueOnce(latest === 'healthy' ? okJson({ localDataPlane: healthy }) : statusJson(403));
        const { result } = renderHook(() => useMeshDataPlane());
        await act(async () => {});

        await act(async () => { pollMock(); });
        expect(result.current.status).toEqual(latest === 'healthy' ? healthy : null);
        expect(result.current.unavailable).toBeNull();

        await act(async () => {
          if (older === 'network_failure') response.reject(new Error('late network failure'));
          else if (older === 'parse_failure') body.reject(new Error('late parse failure'));
          else if (older === 'success_body') body.resolve({ localDataPlane: { ...healthy, ok: false, reason: 'attach_failed' } });
          else if (older === 'error_body') body.resolve({ code: 'internal', error: 'late failure' });
          else response.resolve(statusJson(older === 'forbidden' ? 403 : 500, { code: 'internal', error: 'late failure' }));
        });

        expect(result.current.status).toEqual(latest === 'healthy' ? healthy : null);
        expect(result.current.unavailable).toBeNull();
        expect(result.current.loading).toBe(false);
      },
    );
  });

  it('keeps loading until the newest request settles', async () => {
    const older = deferred<Response>();
    const newer = deferred<Response>();
    apiFetchMock.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => { pollMock(); });

    await act(async () => { older.resolve(statusJson(500)); });
    expect(result.current.loading).toBe(true);
    expect(result.current.unavailable).toBeNull();

    await act(async () => { newer.resolve(okJson({ nodes: [] })); });
    expect(result.current.loading).toBe(false);
  });

  it.each(['response', 'body', 'rejection'] as const)(
    'invalidates a pending %s and stops requests when experimental discovery is disabled', async (pending) => {
      const response = deferred<Response>();
      const body = deferred<unknown>();
      const oldResponse = statusJson(500);
      if (pending === 'body') vi.spyOn(oldResponse, 'json').mockReturnValueOnce(body.promise);
      apiFetchMock.mockReturnValueOnce(pending === 'body' ? Promise.resolve(oldResponse) : response.promise);
      const { result, rerender } = renderHook(() => useMeshDataPlane());
      await act(async () => {});

      useExperimentalMock.mockReturnValue({ experimental: false, experimentalReady: true });
      rerender();
      await act(async () => {
        pollMock();
        if (pending === 'rejection') response.reject(new Error('late network failure'));
        else if (pending === 'body') body.resolve({ code: 'internal', error: 'late failure' });
        else response.resolve(oldResponse);
      });

      expect(apiFetchMock).toHaveBeenCalledTimes(1);
      expect(result.current.status).toBeNull();
      expect(result.current.unavailable).toBeNull();
      expect(result.current.loading).toBe(false);
    },
  );

  it('does not fetch when experimental discovery is off', async () => {
    useExperimentalMock.mockReturnValue({ experimental: false, experimentalReady: true });
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(apiFetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBeNull();
    expect(result.current.unavailable).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('does not fetch while experimental metadata is still loading', async () => {
    useExperimentalMock.mockReturnValue({ experimental: false, experimentalReady: false });
    const { result } = renderHook(() => useMeshDataPlane());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(apiFetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBeNull();
  });
});
