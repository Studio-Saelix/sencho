import { apiFetch } from '@/lib/api';

/** Browser-first Community Support campaign endpoints. The session cookie
 *  authenticates every call; no GitHub token is read, stored or sent. */
const ENDPOINT = '/community-support';

export const COMMUNITY_SUPPORT_REPOSITORY_URL = 'https://github.com/Studio-Saelix/sencho';

export type CommunitySupportStatus = 'eligible' | 'active' | 'suppressed' | 'opted_out';

/** Mirrors the backend campaign state view. A browser open records an outcome
 *  only; nothing in this shape claims a confirmed star or a completion. */
export interface CommunitySupportState {
  campaignId: string;
  /** False when an operator disables the card on this instance. */
  enabled?: boolean;
  eligible: boolean;
  eligibleAt: number | null;
  status: CommunitySupportStatus;
  promptCount: number;
  promptDue: boolean;
  lastPromptAt: number | null;
  nextPromptAt: number | null;
  suppressionUntil: number | null;
  optedOutAt: number | null;
  selfReportedAt: number | null;
  revision: number;
  repositoryUrl: string;
  manual: boolean;
}

export interface CommunitySupportTransition {
  ok: true;
  state: CommunitySupportState;
}

export interface CommunitySupportOpenResult {
  ok: true;
  cooldownUntil: number;
  state: CommunitySupportState;
}

async function readBody<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) {
    let message = fallback;
    try {
      const body = (await response.json()) as { error?: unknown } | null;
      if (body && typeof body.error === 'string' && body.error.trim().length > 0) {
        message = body.error;
      }
    } catch {
      // Keep the caller-supplied fallback when the body is not JSON.
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

function stateRequest(options: { manual?: boolean } = {}): string {
  return `${ENDPOINT}/state${options.manual ? '?manual=1' : ''}`;
}

/** Read the campaign state. A manual read is the read-only Settings path. */
export async function fetchCommunitySupportState(
  options: { manual?: boolean } = {},
): Promise<CommunitySupportState> {
  const response = await apiFetch(stateRequest(options), { localOnly: true });
  return readBody<CommunitySupportState>(response, 'Could not load Community Support.');
}

export async function deferCommunitySupportPrompt(): Promise<CommunitySupportState> {
  const response = await apiFetch(`${ENDPOINT}/later`, { method: 'POST', localOnly: true });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not defer the Community Support prompt.',
  );
  return body.state;
}

export async function dismissCommunitySupportPrompt(): Promise<CommunitySupportState> {
  const response = await apiFetch(`${ENDPOINT}/dismiss`, { method: 'POST', localOnly: true });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not dismiss the Community Support prompt.',
  );
  return body.state;
}

export async function optOutCommunitySupport(): Promise<CommunitySupportState> {
  const response = await apiFetch(`${ENDPOINT}/opt-out`, { method: 'POST', localOnly: true });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not opt out of the Community Support campaign.',
  );
  return body.state;
}

/** Records the person's own note that they starred the repository. This is
 *  unverified and never a confirmed star. */
export async function selfReportCommunitySupport(): Promise<CommunitySupportState> {
  const response = await apiFetch(`${ENDPOINT}/self-report`, { method: 'POST', localOnly: true });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not record the Community Support self-report.',
  );
  return body.state;
}

/** Record that the repository was opened in the browser. It never completes
 *  the campaign and never changes prompt state. */
export async function recordCommunitySupportRepoOpened(): Promise<CommunitySupportOpenResult> {
  const response = await apiFetch(`${ENDPOINT}/open-repo`, { method: 'POST', localOnly: true });
  return readBody<CommunitySupportOpenResult>(response, 'Could not record the repository open.');
}

/**
 * Whether the global card may render. Only a successful, prompt-due state shows
 * it: suppressed, opted-out, self-reported, exhausted and ineligible states are
 * all silent.
 */
export function shouldShowCommunitySupportCard(
  state: CommunitySupportState | null,
  now = Date.now(),
): boolean {
  if (!state) return false;
  if (!state.eligible) return false;
  if (state.status === 'opted_out' || state.optedOutAt !== null) return false;
  if (state.selfReportedAt !== null) return false;
  if (state.suppressionUntil !== null && state.suppressionUntil > now) return false;
  return state.promptDue;
}

/** The reminder phase has run out without a self-report or opt-out. */
export function isCommunitySupportReminderPhaseFinished(
  state: CommunitySupportState,
  now = Date.now(),
): boolean {
  return state.eligible
    && state.selfReportedAt === null
    && state.status !== 'opted_out'
    && state.promptCount >= 3
    && state.nextPromptAt === null
    && (state.suppressionUntil === null || state.suppressionUntil <= now);
}
