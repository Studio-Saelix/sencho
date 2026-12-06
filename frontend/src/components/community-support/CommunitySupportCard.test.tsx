import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));

import { apiFetch } from '@/lib/api';
import { CommunitySupportProvider, useCommunitySupport } from '@/context/CommunitySupportContext';
import type { CommunitySupportState } from '@/lib/communitySupport';
import { CommunitySupportCard } from './CommunitySupportCard';

const mockedFetch = vi.mocked(apiFetch);
const REPO_URL = 'https://github.com/Studio-Saelix/sencho';
const DAY = 24 * 60 * 60 * 1000;

function makeState(overrides: Partial<CommunitySupportState> = {}): CommunitySupportState {
  const now = Date.now();
  return {
    campaignId: 'community-support-2026',
    eligible: true,
    eligibleAt: now - 1000,
    status: 'eligible',
    promptCount: 0,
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

interface ApiPlan {
  initial: CommunitySupportState;
  initialStatus?: number;
  later?: CommunitySupportState;
  dismiss?: CommunitySupportState;
  optOut?: CommunitySupportState;
  open?: CommunitySupportState;
}

function installApi(plan: ApiPlan) {
  mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
    const method = (options?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && endpoint === '/community-support/state') {
      if (plan.initialStatus && plan.initialStatus >= 400) {
        return json({ error: 'state unavailable' }, plan.initialStatus);
      }
      return json(plan.initial);
    }
    switch (`${method} ${endpoint}`) {
      case 'POST /community-support/later':
        return json({ ok: true, state: plan.later ?? makeState({ status: 'suppressed', promptDue: false }) });
      case 'POST /community-support/dismiss':
        return json({ ok: true, state: plan.dismiss ?? makeState({ status: 'suppressed', promptDue: false }) });
      case 'POST /community-support/opt-out':
        return json({
          ok: true,
          state: plan.optOut ?? makeState({ status: 'opted_out', optedOutAt: Date.now(), promptDue: false }),
        });
      case 'POST /community-support/open-repo':
        return json({ ok: true, cooldownUntil: Date.now() + 60_000, state: plan.open ?? plan.initial });
      default:
        return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    }
  });
}

function Probe() {
  const { state, loading, error } = useCommunitySupport();
  const label = loading ? 'loading' : error ? `error:${error}` : `${state?.status ?? 'none'}:${state?.promptCount ?? 0}`;
  return <span data-testid="probe">{label}</span>;
}

function renderCard(plan: ApiPlan) {
  installApi(plan);
  return render(
    <CommunitySupportProvider>
      <Probe />
      <CommunitySupportCard />
    </CommunitySupportProvider>,
  );
}

const card = () => screen.queryByTestId('community-support-card');

function suppressedState(overrides: Partial<CommunitySupportState> = {}) {
  const now = Date.now();
  return makeState({
    status: 'suppressed',
    promptDue: false,
    promptCount: 1,
    suppressionUntil: now + DAY,
    nextPromptAt: now + DAY,
    ...overrides,
  });
}

beforeEach(() => {
  mockedFetch.mockReset();
});

describe('CommunitySupportCard visibility matrix', () => {
  it('renders for an eligible, prompt-due person with a direct browser link', async () => {
    renderCard({ initial: makeState() });

    const region = await screen.findByRole('region', { name: 'Support Sencho' });
    const link = within(region).getByRole('link', { name: /Open on GitHub/i });
    expect(link).toHaveAttribute('href', REPO_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(region).toHaveAttribute('aria-live', 'polite');
  });

  it('renders when a later prompt is due', async () => {
    renderCard({
      initial: makeState({
        status: 'active',
        promptCount: 1,
        promptDue: true,
        nextPromptAt: Date.now() - 1,
      }),
    });

    expect(await screen.findByTestId('community-support-card')).toBeInTheDocument();
  });

  it('stays hidden while temporarily suppressed', async () => {
    renderCard({ initial: suppressedState() });

    await screen.findByText('suppressed:1');
    expect(card()).toBeNull();
  });

  it('stays hidden after the reminder phase is complete', async () => {
    renderCard({
      initial: makeState({
        status: 'suppressed',
        promptCount: 3,
        promptDue: false,
        lastPromptAt: Date.now() - DAY,
        nextPromptAt: null,
        suppressionUntil: null,
      }),
    });

    await screen.findByText('suppressed:3');
    expect(card()).toBeNull();
  });

  it('stays hidden after opt-out', async () => {
    renderCard({
      initial: makeState({
        status: 'opted_out',
        promptDue: false,
        optedOutAt: Date.now(),
      }),
    });

    await screen.findByText('opted_out:0');
    expect(card()).toBeNull();
  });

  it('never renders because of an error response', async () => {
    renderCard({ initial: makeState(), initialStatus: 500 });

    await screen.findByText('error:state unavailable');
    expect(card()).toBeNull();
  });
});

describe('CommunitySupportCard dismiss actions', () => {
  it('Maybe later calls later and updates local state', async () => {
    renderCard({ initial: makeState(), later: suppressedState({ promptCount: 1 }) });
    await screen.findByTestId('community-support-card');

    fireEvent.click(screen.getByRole('button', { name: 'Maybe later' }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/later', {
      method: 'POST',
      localOnly: true,
    }));
    await screen.findByText('suppressed:1');
    expect(card()).toBeNull();
  });

  it('Escape calls dismiss and updates local state', async () => {
    renderCard({ initial: makeState(), dismiss: suppressedState({ promptCount: 1 }) });
    await screen.findByTestId('community-support-card');

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/dismiss', {
      method: 'POST',
      localOnly: true,
    }));
    await screen.findByText('suppressed:1');
    expect(card()).toBeNull();
  });

  it('the close control calls dismiss', async () => {
    renderCard({ initial: makeState(), dismiss: suppressedState({ promptCount: 1 }) });
    await screen.findByTestId('community-support-card');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss support card' }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/dismiss', {
      method: 'POST',
      localOnly: true,
    }));
  });

  it("Don't show again calls opt-out and updates local state", async () => {
    renderCard({ initial: makeState() });
    await screen.findByTestId('community-support-card');

    fireEvent.click(screen.getByRole('button', { name: "Don't show again" }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/opt-out', {
      method: 'POST',
      localOnly: true,
    }));
    await screen.findByText('opted_out:0');
    expect(card()).toBeNull();
  });
});

describe('CommunitySupportCard browser open', () => {
  it('records open-repo only and never claims a star or completion', async () => {
    renderCard({ initial: makeState() });
    const region = await screen.findByRole('region', { name: 'Support Sencho' });

    fireEvent.click(within(region).getByRole('link', { name: /Open on GitHub/i }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/open-repo', {
      method: 'POST',
      localOnly: true,
    }));
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/later', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/opt-out', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/self-report', expect.anything());
    expect(card()).toBeInTheDocument();
    expect(screen.getByTestId('probe')).toHaveTextContent('eligible:0');
    expect(screen.queryByText(/starred|completed|confirmed star/i)).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Opened the Sencho repository on GitHub');
  });
});

describe('CommunitySupportCard accessibility', () => {
  it('labels its controls, uses a live region, and does not steal focus', async () => {
    const before = document.createElement('button');
    before.textContent = 'Before the card';
    document.body.appendChild(before);
    before.focus();

    renderCard({ initial: makeState() });
    const region = await screen.findByRole('region', { name: 'Support Sencho' });

    expect(document.activeElement).toBe(before);
    expect(within(region).getByRole('link', { name: /Open on GitHub/i })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Maybe later' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: "Don't show again" })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Dismiss support card' })).toBeInTheDocument();

    before.remove();
  });
});
