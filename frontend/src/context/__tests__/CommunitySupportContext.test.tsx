import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));

import { apiFetch } from '@/lib/api';
import { CommunitySupportProvider, useCommunitySupport } from '../CommunitySupportContext';
import type { CommunitySupportState } from '@/lib/communitySupport';

const mockedFetch = vi.mocked(apiFetch);

function makeState(overrides: Partial<CommunitySupportState> = {}): CommunitySupportState {
  return {
    campaignId: 'community-support-2026',
    eligible: true,
    eligibleAt: Date.now() - 1000,
    status: 'eligible',
    promptCount: 0,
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

function json(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

function wrapper({ children }: { children: ReactNode }) {
  return <CommunitySupportProvider>{children}</CommunitySupportProvider>;
}

beforeEach(() => {
  mockedFetch.mockReset();
});

describe('CommunitySupportProvider', () => {
  it('loads once on mount and deduplicates concurrent refreshes', async () => {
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

    release({ ok: true, status: 200, json: async () => makeState() } as Response);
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
    expect(endpoint).toBe('/community-support/state');
    expect(options).toMatchObject({ localOnly: true });
  });

  it('clears state and exposes an error when the read fails', async () => {
    mockedFetch.mockImplementation(() => json({ error: 'state unavailable' }, 500));
    const { result } = renderHook(() => useCommunitySupport(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.state).toBeNull();
    expect(result.current.error).toBe('state unavailable');
  });
});
