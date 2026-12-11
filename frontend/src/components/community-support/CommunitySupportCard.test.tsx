import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
const auth = vi.hoisted(() => ({ userId: 7 }));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { userId: auth.userId } }),
}));
const deploy = vi.hoisted(() => ({
  panelState: { isOpen: false, status: 'succeeded' } as { isOpen: boolean; status: string },
}));
vi.mock('@/context/DeployFeedbackContext', () => ({
  useDeployFeedback: () => ({ panelState: deploy.panelState }),
}));

import { apiFetch } from '@/lib/api';
import { CommunitySupportProvider, useCommunitySupport } from '@/context/CommunitySupportContext';
import type { CommunitySupportState } from '@/lib/communitySupport';
import { CommunitySupportCard } from './CommunitySupportCard';
import { CommunitySupportSettings } from './CommunitySupportSettings';
import { shouldShowCommunitySupportCard } from '@/lib/communitySupport';
/**
 * Captured from the real backend after a prompt reservation while another
 * value action is in flight (promptActive true, promptDue false). The owning
 * `userId` is included because the current state view carries it.
 */
import siblingInflightState from './__fixtures__/sibling-inflight-state.json';

const mockedFetch = vi.mocked(apiFetch);
const REPO_URL = 'https://github.com/Studio-Saelix/sencho';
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
    revision: 3,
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
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

interface ApiPlan {
  initial: CommunitySupportState;
  initialStatus?: number;
  shown?: CommunitySupportState;
  later?: CommunitySupportState;
  dismiss?: CommunitySupportState;
  optOut?: CommunitySupportState;
  open?: CommunitySupportState;
}

function installApi(plan: ApiPlan) {
  mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
    const method = (options?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
      if (plan.initialStatus && plan.initialStatus >= 400) {
        return json({ error: 'state unavailable' }, plan.initialStatus);
      }
      return json(plan.initial);
    }
    switch (`${method} ${endpoint}`) {
      case 'POST /community-support/shown':
        return json({ ok: true, state: plan.shown ?? activeState() });
      case 'POST /community-support/later':
        return json({ ok: true, state: plan.later ?? suppressedState() });
      case 'POST /community-support/dismiss':
        return json({ ok: true, state: plan.dismiss ?? suppressedState() });
      case 'POST /community-support/opt-out':
        return json({ ok: true, state: plan.optOut ?? optedOutState() });
      case 'POST /community-support/open-repo':
        return json({ ok: true, cooldownUntil: Date.now() + 60_000, state: plan.open ?? activeState() });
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

function cardTree() {
  return (
    <CommunitySupportProvider>
      <Probe />
      <CommunitySupportCard />
    </CommunitySupportProvider>
  );
}

function renderCard(plan: ApiPlan) {
  installApi(plan);
  return render(cardTree());
}

const card = () => screen.queryByTestId('community-support-card');

async function waitForActivePrompt() {
  await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('active:1'));
}

beforeEach(() => {
  mockedFetch.mockReset();
  auth.userId = 7;
  deploy.panelState = { isOpen: false, status: 'succeeded' };
  FakeBroadcastChannel.instances = [];
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CommunitySupportCard visibility matrix', () => {
  it('renders for an eligible, prompt-due person and reserves the display once', async () => {
    renderCard({ initial: makeState() });

    const region = await screen.findByRole('region', { name: 'Support Sencho' });
    const link = within(region).getByRole('link', { name: /Open on GitHub/i });
    expect(link).toHaveAttribute('href', REPO_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(region).toHaveAttribute('aria-live', 'polite');

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/shown', {
      method: 'POST',
      localOnly: true,
      body: JSON.stringify({ expectedUserId: 7 }),
    }));
    await waitForActivePrompt();
    const shownCalls = mockedFetch.mock.calls.filter(([endpoint]) => endpoint === '/community-support/shown');
    expect(shownCalls).toHaveLength(1);
  });

  it('uses the bottom-right floating glass family, z-40 and entrance motion', async () => {
    renderCard({ initial: activeState() });
    const region = await screen.findByRole('region', { name: 'Support Sencho' });

    expect(region).toHaveClass('bottom-4');
    expect(region).toHaveClass('right-4');
    expect(region).not.toHaveClass('left-4');
    expect(region).toHaveClass('z-40');
    const zClasses = region.className.split(/\s+/).filter((token) => token.startsWith('z-'));
    expect(zClasses).toEqual(['z-40']);
    expect(Number(zClasses[0].slice(2))).toBeLessThanOrEqual(50);

    expect(region).toHaveClass('bg-popover/95');
    expect(region).toHaveClass('backdrop-blur-[10px]');
    expect(region).toHaveClass('backdrop-saturate-[1.15]');
    expect(region).toHaveClass('border');
    expect(region).toHaveClass('border-glass-border');
    expect(region).toHaveClass('border-t-[color:var(--glass-border)]');
    expect(region).toHaveClass('hover:border-t-[color:var(--glass-border)]');
    expect(region).not.toHaveClass('border-t-card-border-top');
    expect(region).toHaveClass('ring-1');
    expect(region).toHaveClass('ring-glass-border');
    expect(region).toHaveClass('drop-shadow-xl');
    expect(region).toHaveClass('!shadow-none');
    expect(region).toHaveClass('animate-fade-up');
    expect(region).toHaveAttribute('data-sn-glass', 'panel');
    expect(region).not.toHaveClass('bg-card');

    expect(region).toHaveClass('max-md:left-0');
    expect(region).toHaveClass('max-md:right-0');
    expect(region).toHaveClass('max-md:w-full');
    expect(region).toHaveClass('max-md:max-w-none');
  });

  it('stays visible while the reserved prompt is active', async () => {
    renderCard({ initial: activeState() });

    expect(await screen.findByTestId('community-support-card')).toBeInTheDocument();
    expect(mockedFetch.mock.calls.filter(([endpoint]) => endpoint === '/community-support/shown')).toHaveLength(0);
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
        displayCount: 3,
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
    renderCard({ initial: optedOutState() });

    await screen.findByText('opted_out:0');
    expect(card()).toBeNull();
  });

  it('never renders because of an error response', async () => {
    renderCard({ initial: makeState(), initialStatus: 500 });

    await screen.findByText('error:state unavailable');
    expect(card()).toBeNull();
    expect(mockedFetch.mock.calls.filter(([endpoint]) => endpoint === '/community-support/shown')).toHaveLength(0);
  });
});

describe('CommunitySupportCard dismiss actions', () => {
  it('Maybe later sends the promptId and updates local state', async () => {
    renderCard({ initial: makeState(), later: suppressedState({ promptCount: 1, revision: 3 }) });
    await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    fireEvent.click(screen.getByRole('button', { name: 'Maybe later' }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/later', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const laterCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/later');
    expect(JSON.parse(String(laterCall?.[1]?.body))).toEqual({ expectedUserId: 7, promptId: 'p1' });
    await screen.findByText('suppressed:1');
    expect(card()).toBeNull();
  });

  it('Escape inside the card calls dismiss and updates local state', async () => {
    renderCard({ initial: makeState(), dismiss: suppressedState({ promptCount: 1, revision: 3 }) });
    await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Maybe later' }), { key: 'Escape' });

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/dismiss', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const dismissCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/dismiss');
    expect(JSON.parse(String(dismissCall?.[1]?.body))).toEqual({ expectedUserId: 7, promptId: 'p1' });
    await screen.findByText('suppressed:1');
    expect(card()).toBeNull();
  });

  it('Escape outside the card does not dismiss it', async () => {
    renderCard({ initial: makeState() });
    await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/dismiss', expect.anything());
    expect(card()).not.toBeNull();
  });

  it('takes focus when its body is clicked, then Escape dismisses it', async () => {
    renderCard({ initial: makeState(), dismiss: suppressedState({ promptCount: 1, revision: 3 }) });
    const region = await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    fireEvent.click(within(region).getByText(/Sencho is built in the open/i));

    expect(region).toHaveFocus();
    fireEvent.keyDown(region, { key: 'Escape' });

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/dismiss', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    await screen.findByText('suppressed:1');
    expect(card()).toBeNull();
  });

  it('keeps focus on a control clicked inside the card', async () => {
    renderCard({ initial: makeState(), later: activeState({ revision: 3 }) });
    const region = await screen.findByTestId('community-support-card');
    await waitForActivePrompt();
    const later = within(region).getByRole('button', { name: 'Maybe later' });
    later.focus();

    fireEvent.click(later);

    expect(later).toHaveFocus();
    expect(region).not.toHaveFocus();
  });

  it('the close control calls dismiss', async () => {
    renderCard({ initial: makeState(), dismiss: suppressedState({ promptCount: 1, revision: 3 }) });
    await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss support card' }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/dismiss', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const dismissCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/dismiss');
    expect(JSON.parse(String(dismissCall?.[1]?.body))).toEqual({ expectedUserId: 7, promptId: 'p1' });
  });

  it("Don't show again calls opt-out and updates local state", async () => {
    renderCard({ initial: makeState() });
    await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    fireEvent.click(screen.getByRole('button', { name: "Don't show again" }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/opt-out', {
      method: 'POST',
      localOnly: true,
      body: JSON.stringify({ expectedUserId: 7 }),
    }));
    await screen.findByText('opted_out:0');
    expect(card()).toBeNull();
  });
});

describe('CommunitySupportCard browser open', () => {
  it('records open-repo only and never claims a star or completion', async () => {
    renderCard({ initial: makeState() });
    const region = await screen.findByRole('region', { name: 'Support Sencho' });
    await waitForActivePrompt();

    fireEvent.click(within(region).getByRole('link', { name: /Open on GitHub/i }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/open-repo', {
      method: 'POST',
      localOnly: true,
      body: JSON.stringify({ expectedUserId: 7 }),
    }));
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/later', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/opt-out', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/self-report', expect.anything());
    expect(card()).toBeInTheDocument();
    expect(screen.getByTestId('probe')).toHaveTextContent('active:1');
    expect(screen.queryByText(/starred|completed|confirmed star/i)).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Opened the Sencho repository on GitHub');
  });
});

describe('CommunitySupportCard contextual suppression', () => {
  it('hides throughout preparing, streaming and failed operations while Settings stays available', async () => {
    installApi({ initial: makeState() });
    const view = render(
      <CommunitySupportProvider>
        <Probe />
        <CommunitySupportCard />
        <CommunitySupportSettings />
      </CommunitySupportProvider>,
    );
    await screen.findByTestId('community-support-card');
    await waitForActivePrompt();

    deploy.panelState = { isOpen: true, status: 'preparing' };
    view.rerender(
      <CommunitySupportProvider>
        <Probe />
        <CommunitySupportCard />
        <CommunitySupportSettings />
      </CommunitySupportProvider>,
    );
    expect(card()).toBeNull();
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();

    deploy.panelState = { isOpen: true, status: 'streaming' };
    view.rerender(
      <CommunitySupportProvider>
        <Probe />
        <CommunitySupportCard />
        <CommunitySupportSettings />
      </CommunitySupportProvider>,
    );
    expect(card()).toBeNull();

    deploy.panelState = { isOpen: true, status: 'failed' };
    view.rerender(
      <CommunitySupportProvider>
        <Probe />
        <CommunitySupportCard />
        <CommunitySupportSettings />
      </CommunitySupportProvider>,
    );
    expect(card()).toBeNull();
    expect(screen.getByRole('link', { name: /Open Sencho on GitHub/i })).toBeInTheDocument();

    deploy.panelState = { isOpen: false, status: 'failed' };
    view.rerender(
      <CommunitySupportProvider>
        <Probe />
        <CommunitySupportCard />
        <CommunitySupportSettings />
      </CommunitySupportProvider>,
    );
    expect(await screen.findByTestId('community-support-card')).toBeInTheDocument();
  });
});

describe('CommunitySupportCard cross-tab suppression', () => {
  it('hides promptly when another tab opts out', async () => {
    renderCard({ initial: activeState() });
    await screen.findByTestId('community-support-card');

    const otherTab = new FakeBroadcastChannel('community-support');
    otherTab.postMessage({ accountId: 7, state: optedOutState({ revision: 4 }) });

    await waitFor(() => expect(card()).toBeNull());
  });
});

describe('CommunitySupportCard accessibility', () => {
  it('labels its controls, uses a live region, and does not steal focus', async () => {
    const before = document.createElement('button');
    before.textContent = 'Before the card';
    document.body.appendChild(before);
    before.focus();

    renderCard({ initial: activeState() });
    const region = await screen.findByRole('region', { name: 'Support Sencho' });

    expect(document.activeElement).toBe(before);
    expect(region).toHaveAttribute('tabindex', '0');
    expect(within(region).getByRole('link', { name: /Open on GitHub/i })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Maybe later' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: "Don't show again" })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Dismiss support card' })).toBeInTheDocument();

    before.remove();
  });
});

describe('CommunitySupportCard server suppression', () => {
  it('stays hidden for a sibling in-flight state even while a prompt is active', async () => {
    expect(siblingInflightState.promptDue).toBe(false);
    expect(siblingInflightState.promptActive).toBe(true);
    expect(shouldShowCommunitySupportCard(siblingInflightState as unknown as CommunitySupportState)).toBe(false);

    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        return json(siblingInflightState);
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    render(cardTree());
    await screen.findByText('active:1');

    expect(card()).toBeNull();
    expect(mockedFetch.mock.calls.filter(([endpoint]) => !String(endpoint).startsWith('/community-support/state'))).toHaveLength(0);
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/shown', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/later', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/dismiss', expect.anything());
  });
});

describe('CommunitySupportCard reservation lifecycle', () => {
  it('keeps a slow reservation hidden and only then offers a working Later', async () => {
    let releaseShown: (response: Response) => void = () => {};
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) return json(makeState());
      if (method === 'POST' && endpoint === '/community-support/shown') {
        return new Promise<Response>((resolve) => { releaseShown = resolve; });
      }
      if (method === 'POST' && endpoint === '/community-support/later') {
        return json({ ok: true, state: suppressedState({ promptCount: 1, revision: 3 }) });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    render(cardTree());
    await waitFor(() => expect(mockedFetch.mock.calls.some(([endpoint]) => endpoint === '/community-support/shown')).toBe(true));

    // The state is due but not reserved: nothing actionable may be visible.
    expect(card()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Maybe later' })).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/later', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/dismiss', expect.anything());

    await act(async () => {
      releaseShown({ ok: true, status: 200, json: async () => ({ ok: true, state: activeState() }) } as Response);
    });

    await screen.findByTestId('community-support-card');
    fireEvent.click(screen.getByRole('button', { name: 'Maybe later' }));

    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/later', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const laterCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/later');
    expect(JSON.parse(String(laterCall?.[1]?.body))).toEqual({ expectedUserId: 7, promptId: 'p1' });
  });

  it('retries an unreserved success after a later due refresh and allows Later', async () => {
    let shownCalls = 0;
    let getCalls = 0;
    const captured: { current: ReturnType<typeof useCommunitySupport> | null } = { current: null };
    function Capture() {
      captured.current = useCommunitySupport();
      return <CommunitySupportCard />;
    }

    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) {
        getCalls += 1;
        return json(makeState({ revision: getCalls }));
      }
      if (method === 'POST' && endpoint === '/community-support/shown') {
        shownCalls += 1;
        if (shownCalls === 1) {
          // A competing operation answered successfully but reserved nothing.
          return json({ ok: true, state: makeState({ promptDue: false, revision: 2 }) });
        }
        return json({ ok: true, state: activeState({ revision: 3 }) });
      }
      if (method === 'POST' && endpoint === '/community-support/later') {
        return json({ ok: true, state: suppressedState({ promptCount: 1, revision: 4 }) });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    render(<CommunitySupportProvider><Capture /></CommunitySupportProvider>);

    await waitFor(() => expect(shownCalls).toBe(1));
    expect(card()).toBeNull();
    expect(captured.current!.state?.promptId).toBeNull();

    await act(async () => {
      await captured.current!.refresh();
    });

    await waitFor(() => expect(shownCalls).toBe(2));
    const view = await screen.findByTestId('community-support-card');
    expect(captured.current!.state?.promptId).toBe('p1');

    fireEvent.click(within(view).getByRole('button', { name: 'Maybe later' }));
    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/community-support/later', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    })));
    const laterCall = mockedFetch.mock.calls.find(([endpoint]) => endpoint === '/community-support/later');
    expect(JSON.parse(String(laterCall?.[1]?.body))).toEqual({ expectedUserId: 7, promptId: 'p1' });
  });

  it('shows no card while a due state has no prompt id', async () => {
    mockedFetch.mockImplementation((endpoint: string, options?: { method?: string }) => {
      const method = (options?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && endpoint.startsWith('/community-support/state')) return json(makeState());
      if (method === 'POST' && endpoint === '/community-support/shown') {
        // Successful but unreserved, as during a competing operation.
        return json({ ok: true, state: makeState({ promptDue: false, revision: 2 }) });
      }
      return json({ error: `unexpected request: ${method} ${endpoint}` }, 500);
    });

    render(cardTree());
    await waitFor(() => expect(mockedFetch.mock.calls.some(([endpoint]) => endpoint === '/community-support/shown')).toBe(true));
    await act(async () => { await Promise.resolve(); });

    expect(card()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Maybe later' })).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/later', expect.anything());
    expect(mockedFetch).not.toHaveBeenCalledWith('/community-support/dismiss', expect.anything());
  });
});
