import { apiFetch } from '@/lib/api';

/** Browser-first Community Support campaign endpoints. The session cookie
 *  authenticates every call; no GitHub token is read, stored or sent. */
const ENDPOINT = '/community-support';

export const COMMUNITY_SUPPORT_REPOSITORY_URL = 'https://github.com/Studio-Saelix/sencho';

export type CommunitySupportStatus = 'eligible' | 'active' | 'suppressed' | 'opted_out';

/** An HTTP refusal from the campaign API, carrying the status so the caller
 *  can distinguish an identity change (409) from a transport or server error. */
export class CommunitySupportRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'CommunitySupportRequestError';
    this.status = status;
    this.code = code;
  }
}

/** Mirrors the backend campaign state view. A browser open records an outcome
 *  only; nothing in this shape claims a confirmed star or a completion. */
export interface CommunitySupportState {
  /** Owning account id. A response for another account is never applied. */
  userId: number;
  campaignId: string;
  /** False when an operator disables the card on this instance. */
  enabled?: boolean;
  eligible: boolean;
  eligibleAt: number | null;
  status: CommunitySupportStatus;
  promptCount: number;
  /** Alias of promptCount: displays this campaign has spent. */
  displayCount: number;
  promptActive: boolean;
  promptId: string | null;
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

export interface CommunitySupportDeferInput {
  expectedUserId: number;
  promptId: string;
}

async function readBody<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) {
    let message = fallback;
    let code: string | null = null;
    try {
      const body = (await response.json()) as { error?: unknown; code?: unknown } | null;
      if (body && typeof body.error === 'string' && body.error.trim().length > 0) {
        message = body.error;
      }
      if (body && typeof body.code === 'string' && body.code.trim().length > 0) {
        code = body.code;
      }
    } catch {
      // Keep the caller-supplied fallback when the body is not JSON.
    }
    throw new CommunitySupportRequestError(message, response.status, code);
  }
  return (await response.json()) as T;
}

function postJson(endpoint: string, payload: unknown): Promise<Response> {
  return apiFetch(endpoint, {
    method: 'POST',
    localOnly: true,
    body: JSON.stringify(payload),
  });
}

function stateRequest(options: { manual?: boolean; expectedUserId?: number } = {}): string {
  const params = new URLSearchParams();
  if (options.manual) params.set('manual', '1');
  if (options.expectedUserId !== undefined) {
    params.set('expectedUserId', String(options.expectedUserId));
  }
  const query = params.toString();
  return `${ENDPOINT}/state${query ? `?${query}` : ''}`;
}

/**
 * Read the campaign state. A manual read is the read-only Settings path.
 * `expectedUserId` binds the read to the account React currently shows; the
 * server answers 409 instead of returning another session's state.
 */
export async function fetchCommunitySupportState(
  options: { manual?: boolean; expectedUserId?: number } = {},
): Promise<CommunitySupportState> {
  const response = await apiFetch(stateRequest(options), { localOnly: true });
  return readBody<CommunitySupportState>(response, 'Could not load Community Support.');
}

/** Reserve the display currently due. The backend is atomic and idempotent
 *  while a prompt is active, and returns the same promptId without counting a
 *  reload. */
export async function reserveCommunitySupportPrompt(
  expectedUserId: number,
): Promise<CommunitySupportState> {
  const response = await postJson(`${ENDPOINT}/shown`, { expectedUserId });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not reserve the Community Support prompt.',
  );
  return body.state;
}

export async function deferCommunitySupportPrompt(
  input: CommunitySupportDeferInput,
): Promise<CommunitySupportState> {
  const response = await postJson(`${ENDPOINT}/later`, input);
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not defer the Community Support prompt.',
  );
  return body.state;
}

export async function dismissCommunitySupportPrompt(
  input: CommunitySupportDeferInput,
): Promise<CommunitySupportState> {
  const response = await postJson(`${ENDPOINT}/dismiss`, input);
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not dismiss the Community Support prompt.',
  );
  return body.state;
}

export async function optOutCommunitySupport(expectedUserId: number): Promise<CommunitySupportState> {
  const response = await postJson(`${ENDPOINT}/opt-out`, { expectedUserId });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not opt out of the Community Support campaign.',
  );
  return body.state;
}

/** Records the person's own note that they starred the repository. This is
 *  unverified and never a confirmed star. */
export async function selfReportCommunitySupport(expectedUserId: number): Promise<CommunitySupportState> {
  const response = await postJson(`${ENDPOINT}/self-report`, { expectedUserId });
  const body = await readBody<CommunitySupportTransition>(
    response,
    'Could not record the Community Support self-report.',
  );
  return body.state;
}

/** Record that the repository was opened in the browser. It never completes
 *  the campaign and never changes prompt state. */
export async function recordCommunitySupportRepoOpened(
  expectedUserId: number,
): Promise<CommunitySupportOpenResult> {
  const response = await postJson(`${ENDPOINT}/open-repo`, { expectedUserId });
  return readBody<CommunitySupportOpenResult>(response, 'Could not record the repository open.');
}

/**
 * Whether the global card may render. Only a successful, eligible, enabled
 * state the server says is prompt-due shows it; suppressed, opted-out,
 * self-reported and exhausted states are silent. `promptActive` alone is not
 * enough: while another operation is in flight the server reports an active
 * prompt with `promptDue: false`, and the card must stay hidden even in a
 * sibling session.
 */
export function shouldShowCommunitySupportCard(
  state: CommunitySupportState | null,
  now = Date.now(),
): boolean {
  if (!state) return false;
  if (state.enabled === false) return false;
  if (!state.eligible) return false;
  if (state.status === 'opted_out' || state.optedOutAt !== null) return false;
  if (state.selfReportedAt !== null) return false;
  if (state.suppressionUntil !== null && state.suppressionUntil > now) return false;
  return state.promptDue;
}

/** Whether the global card should be on screen now, for the card and the layout that makes room for it. */
export function isCommunitySupportCardVisible(input: {
  state: CommunitySupportState | null;
  error: string | null;
  /** A deploy or recovery panel is preparing, streaming or failed. */
  operationSuppressed: boolean;
}): boolean {
  return !input.operationSuppressed
    && input.error === null
    && shouldShowCommunitySupportCard(input.state)
    && input.state?.promptId !== null
    && input.state?.promptId !== undefined;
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
