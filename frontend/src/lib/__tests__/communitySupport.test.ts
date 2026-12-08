import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));

import { apiFetch } from '@/lib/api';
import {
  COMMUNITY_SUPPORT_REPOSITORY_URL,
  CommunitySupportRequestError,
  deferCommunitySupportPrompt,
  dismissCommunitySupportPrompt,
  fetchCommunitySupportState,
  isCommunitySupportCardVisible,
  isCommunitySupportReminderPhaseFinished,
  optOutCommunitySupport,
  recordCommunitySupportRepoOpened,
  reserveCommunitySupportPrompt,
  selfReportCommunitySupport,
  shouldShowCommunitySupportCard,
  type CommunitySupportState,
} from '../communitySupport';

const mockedFetch = vi.mocked(apiFetch);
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

function bodyOfLastCall(): unknown {
  const [, options] = mockedFetch.mock.calls[mockedFetch.mock.calls.length - 1];
  return JSON.parse(String(options?.body));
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

    await fetchCommunitySupportState({ expectedUserId: 7 });
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/state?expectedUserId=7', { localOnly: true });

    await fetchCommunitySupportState({ manual: true, expectedUserId: 7 });
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/state?manual=1&expectedUserId=7', { localOnly: true });
  });

  it('reserves a display with the expected account', async () => {
    const active = makeState({
      status: 'active',
      promptCount: 1,
      displayCount: 1,
      promptActive: true,
      promptId: 'p1',
      revision: 2,
    });
    mockedFetch.mockImplementation(() => json({ ok: true, state: active }));

    const result = await reserveCommunitySupportPrompt(7);

    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/shown', {
      method: 'POST',
      localOnly: true,
      body: JSON.stringify({ expectedUserId: 7 }),
    });
    expect(result.promptId).toBe('p1');
    expect(result.promptActive).toBe(true);
  });

  it('posts deferrals with the active prompt id and expected account', async () => {
    const state = makeState({ status: 'suppressed', promptDue: false, revision: 3 });
    mockedFetch.mockImplementation(() => json({ ok: true, state }));

    await deferCommunitySupportPrompt({ expectedUserId: 7, promptId: 'p1' });
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/later', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    }));
    expect(bodyOfLastCall()).toEqual({ expectedUserId: 7, promptId: 'p1' });

    await dismissCommunitySupportPrompt({ expectedUserId: 7, promptId: 'p1' });
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/dismiss', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    }));
    expect(bodyOfLastCall()).toEqual({ expectedUserId: 7, promptId: 'p1' });
  });

  it('posts the remaining transitions with the expected account', async () => {
    const state = makeState({ status: 'suppressed', promptDue: false, revision: 3 });
    mockedFetch.mockImplementation(() => json({ ok: true, state }));

    await optOutCommunitySupport(7);
    expect(bodyOfLastCall()).toEqual({ expectedUserId: 7 });

    await selfReportCommunitySupport(7);
    expect(bodyOfLastCall()).toEqual({ expectedUserId: 7 });

    await recordCommunitySupportRepoOpened(7);
    expect(mockedFetch).toHaveBeenLastCalledWith('/community-support/open-repo', expect.objectContaining({
      method: 'POST',
      localOnly: true,
    }));
    expect(bodyOfLastCall()).toEqual({ expectedUserId: 7 });
  });

  it('carries the HTTP status on a refused request', async () => {
    mockedFetch.mockImplementation(() => json({ error: 'IDENTITY_CHANGED', code: 'IDENTITY_CHANGED' }, 409));

    await expect(optOutCommunitySupport(7)).rejects.toMatchObject({
      name: 'CommunitySupportRequestError',
      status: 409,
      code: 'IDENTITY_CHANGED',
    });
    await expect(optOutCommunitySupport(7)).rejects.toBeInstanceOf(CommunitySupportRequestError);
  });
});

describe('communitySupport state helpers', () => {
  it('reserves no room for the card when it is hidden', () => {
    const due = makeState({ promptId: 'p1', promptActive: true, promptCount: 1 });
    expect(isCommunitySupportCardVisible({ state: due, error: null, operationSuppressed: false })).toBe(true);
    expect(isCommunitySupportCardVisible({ state: due, error: null, operationSuppressed: true })).toBe(false);
    expect(isCommunitySupportCardVisible({ state: due, error: 'boom', operationSuppressed: false })).toBe(false);
    expect(isCommunitySupportCardVisible({ state: { ...due, promptId: null }, error: null, operationSuppressed: false })).toBe(false);
    expect(isCommunitySupportCardVisible({ state: null, error: null, operationSuppressed: false })).toBe(false);
  });

  it('shows the card for an active or prompt-due eligible state', () => {
    expect(shouldShowCommunitySupportCard(makeState())).toBe(true);
    expect(shouldShowCommunitySupportCard(makeState({
      status: 'active',
      promptActive: true,
      promptId: 'p1',
      promptCount: 1,
      displayCount: 1,
    }))).toBe(true);
    // A sibling session sees promptActive while another operation is in
    // flight, but the server's due decision stays authoritative.
    expect(shouldShowCommunitySupportCard(makeState({
      status: 'active',
      promptActive: true,
      promptId: 'p1',
      promptCount: 1,
      displayCount: 1,
      promptDue: false,
    }))).toBe(false);
    expect(shouldShowCommunitySupportCard(makeState({ enabled: false }))).toBe(false);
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
      displayCount: 3,
      promptDue: false,
      nextPromptAt: null,
      suppressionUntil: null,
    }))).toBe(true);
    expect(isCommunitySupportReminderPhaseFinished(makeState({ promptCount: 1 }))).toBe(false);
    expect(isCommunitySupportReminderPhaseFinished(makeState({
      status: 'opted_out',
      optedOutAt: 1,
      promptCount: 3,
      displayCount: 3,
      promptDue: false,
      nextPromptAt: null,
    }))).toBe(false);
  });
});
