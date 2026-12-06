import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
const auth = vi.hoisted(() => ({ userId: 7 }));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { userId: auth.userId } }),
}));

import { apiFetch } from '@/lib/api';
import { CommunitySupportProvider, useCommunitySupport } from '@/context/CommunitySupportContext';
import type { CommunitySupportState } from '@/lib/communitySupport';
import { CommunitySupportSettings } from './CommunitySupportSettings';

const mockedFetch = vi.mocked(apiFetch);
const REPO_URL = 'https://github.com/Studio-Saelix/sencho';
const DAY = 24 * 60 * 60 * 1000;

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
    nextPromptAt: now,
    suppressionUntil: null,
    optedOutAt: null,
    selfReportedAt: null,
    revision: 1,
    repositoryUrl: REPO_URL,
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

function installApi(initial: CommunitySupportState, initialStatus = 200, selfReported?: CommunitySupportState) {
  mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
    const method = (options?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
      return json(initialStatus >= 400 ? { error: 'state unavailable' } : initial, initialStatus);
    }
    if (method === 'POST' && endpoint === '/community-support/self-report') {
      return json({
        ok: true,
        state: selfReported ?? makeState({
          status: 'suppressed',
          promptDue: false,
          selfReportedAt: Date.now(),
          nextPromptAt: null,
          suppressionUntil: null,
        }),
      });
    }
    return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
  });
}

function Probe() {
  const { state, loading } = useCommunitySupport();
  return (
    <span data-testid="probe">
      {loading ? 'loading' : `${state?.status ?? 'none'}:${state?.promptCount ?? 0}`}
    </span>
  );
}

function renderSettings(initial: CommunitySupportState, initialStatus = 200, selfReported?: CommunitySupportState) {
  installApi(initial, initialStatus, selfReported);
  return render(
    <CommunitySupportProvider>
      <Probe />
      <CommunitySupportSettings />
    </CommunitySupportProvider>,
  );
}

beforeEach(() => {
  mockedFetch.mockReset();
  auth.userId = 7;
});

describe('CommunitySupportSettings availability', () => {
  it('is always present with a direct browser link and a neutral status', async () => {
    renderSettings(makeState());

    expect(await screen.findByText('Community Support')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /Open Sencho on GitHub/i });
    expect(link).toHaveAttribute('href', REPO_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText(/Reminders are on after meaningful actions/i)).toBeInTheDocument();
  });

  it('stays available after opt-out', async () => {
    renderSettings(makeState({ status: 'opted_out', optedOutAt: Date.now(), promptDue: false }));

    expect(await screen.findByText(/Reminders are off\. You can still open the repository/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();
  });

  it('stays available after the reminder phase is complete', async () => {
    renderSettings(makeState({
      status: 'suppressed',
      promptCount: 3,
      promptDue: false,
      lastPromptAt: Date.now() - DAY,
      nextPromptAt: null,
      suppressionUntil: null,
    }));

    expect(await screen.findByText(/Reminders are finished\. You can still open the repository/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();
  });

  it('stays available after a self-report with an unverified, non-claiming status', async () => {
    renderSettings(makeState({
      status: 'suppressed',
      promptDue: false,
      selfReportedAt: Date.now(),
      nextPromptAt: null,
      suppressionUntil: null,
    }));

    expect(await screen.findByText(/your note, not a verified star/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();
  });

  it('stays available on every error state', async () => {
    renderSettings(makeState(), 500);

    expect(await screen.findByText(/Campaign status is unavailable\. You can still open the repository/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();
  });
});

describe('CommunitySupportSettings campaign counters', () => {
  it('does not change prompt counts, suppression, opt-out or completion when opened', async () => {
    renderSettings(makeState());

    expect(await screen.findByText('eligible:0')).toBeInTheDocument();
    const writes = mockedFetch.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(writes).toHaveLength(0);
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();
  });
});

describe('CommunitySupportSettings self-report', () => {
  it('calls self-report and updates local state without claiming a confirmed star', async () => {
    renderSettings(makeState());

    const button = await screen.findByRole('button', { name: /I've starred Sencho/i });
    fireEvent.click(button);

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/self-report', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const selfReportCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/self-report');
    expect(JSON.parse(String(selfReportCall?.[1]?.body))).toEqual({ expectedUserId: 7 });
    await screen.findByText('suppressed:0');
    expect(await screen.findByText(/your note, not a verified star/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /I've starred Sencho/i })).toBeNull();
    expect(screen.queryByText(/confirmed star|completed/i)).toBeNull();
  });
});

describe('CommunitySupportSettings browser link', () => {
  it('records the open outcome when the direct link is used', async () => {
    renderSettings(makeState());
    const link = await screen.findByRole('link', { name: /Open Sencho on GitHub/i });

    fireEvent.click(link);

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/open-repo', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const openCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/open-repo');
    expect(JSON.parse(String(openCall?.[1]?.body))).toEqual({ expectedUserId: 7 });
    expect(link).not.toHaveTextContent(/starred|completed/i);
  });
});
