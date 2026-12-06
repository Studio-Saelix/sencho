import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));

import { apiFetch } from '@/lib/api';
import {
  COMMUNITY_SUPPORT_REPOSITORY_URL,
  deferCommunitySupportPrompt,
  dismissCommunitySupportPrompt,
  fetchCommunitySupportState,
  isCommunitySupportReminderPhaseFinished,
  optOutCommunitySupport,
  recordCommunitySupportRepoOpened,
  selfReportCommunitySupport,
  shouldShowCommunitySupportCard,
  type CommunitySupportState,
} from '../communitySupport';

const mockedFetch = vi.mocked(apiFetch);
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
    repositoryUrl: COMMUNITY_SUPPORT_REPOSITORY_URL,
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

beforeEach(() => {
  mockedFetch.mockReset();
});

describe('communitySupport client', () => {
  it('reads state locally and supports the manual Settings read', async () => {
    mockedFetch.mockImplementation(() => json(makeState()));

    await fetchCommunitySupportState();
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/state', { localOnly: true });

    await fetchCommunitySupportState({ manual: true });
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/state?manual=1', { localOnly: true });
  });

  it('posts each transition to the right browser-only endpoint', async () => {
    const state = makeState({ status: 'suppressed', promptDue: false });
    mockedFetch.mockImplementation(() => json({ ok: true, state }));

    await deferCommunitySupportPrompt();
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/later', { method: 'POST', localOnly: true });

    await dismissCommunitySupportPrompt();
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/dismiss', { method: 'POST', localOnly: true });

    await optOutCommunitySupport();
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/opt-out', { method: 'POST', localOnly: true });

    await selfReportCommunitySupport();
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/self-report', { method: 'POST', localOnly: true });
  });

  it('records a repository open and returns the unchanged state and cooldown', async () => {
    const state = makeState();
    mockedFetch.mockImplementation(() => json({ ok: true, cooldownUntil: 12345, state }));

    const result = await recordCommunitySupportRepoOpened();

    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/open-repo', { method: 'POST', localOnly: true });
    expect(result.cooldownUntil).toBe(12345);
    expect(result.state.promptCount).toBe(state.promptCount);
  });

  it('throws the server message on a refused request', async () => {
    mockedFetch.mockImplementation(() => json({ error: 'campaign refused' }, 403));

    await expect(fetchCommunitySupportState()).rejects.toThrow('campaign refused');
  });
});

describe('communitySupport state helpers', () => {
  it('shows the card only for a successful prompt-due eligible state', () => {
    expect(shouldShowCommunitySupportCard(makeState())).toBe(true);
    expect(shouldShowCommunitySupportCard(makeState({ eligible: false, promptDue: false }))).toBe(false);
    expect(shouldShowCommunitySupportCard(makeState({ status: 'opted_out', optedOutAt: 1, promptDue: false }))).toBe(false);
    expect(shouldShowCommunitySupportCard(makeState({ selfReportedAt: 1, promptDue: false }))).toBe(false);
    expect(shouldShowCommunitySupportCard(makeState({
      status: 'suppressed',
      promptDue: false,
      suppressionUntil: Date.now() + DAY,
    }))).toBe(false);
    expect(shouldShowCommunitySupportCard(null)).toBe(false);
  });

  it('recognises the completed reminder phase without calling it a star', () => {
    expect(isCommunitySupportReminderPhaseFinished(makeState({
      status: 'suppressed',
      promptCount: 3,
      promptDue: false,
      nextPromptAt: null,
      suppressionUntil: null,
    }))).toBe(true);
    expect(isCommunitySupportReminderPhaseFinished(makeState({ promptCount: 1 }))).toBe(false);
    expect(isCommunitySupportReminderPhaseFinished(makeState({
      status: 'opted_out',
      optedOutAt: 1,
      promptCount: 3,
      promptDue: false,
      nextPromptAt: null,
    }))).toBe(false);
  });
});
