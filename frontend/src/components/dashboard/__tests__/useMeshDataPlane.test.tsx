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
