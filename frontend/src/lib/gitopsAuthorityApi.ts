/**
 * The decomposed authority actions for a Git-managed Blueprint application.
 *
 * Keyed by the same portfolio id the read model uses (`bp:<blueprintId>`), so
 * the surfaces that render an application's authority are also the ones that
 * can act on it without a second identity. All three are hub-owned writes:
 * the application, its approvals, and its rollout generations live on the hub.
 */
import { apiFetch } from './api';
import type { PreviewAction } from './blueprintsApi';
import type { SourceConfirmationClaim } from './gitopsApprovedScope';
import type { HealthRolloutPolicy } from '@/types/gitops';

export type { SourceConfirmationClaim };

/** The portfolio identity of a Blueprint-backed application. */
export function blueprintApplicationId(blueprintId: number): string {
  return `bp:${blueprintId}`;
}

export type RolloutAuthorizationResult = {
  /** Whether the sequential rollout actually started. */
  dispatched: boolean;
  /** Why a granted authorization did not dispatch; null when it started. */
  note: string | null;
};

/** An authority-action failure, carrying the server's status and any fresh preview. */
export type GitOpsAuthorityError = Error & {
  status?: number;
  preview?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function postAuthorityAction(
  endpoint: string,
  body: unknown,
  fallbackMessage: string,
): Promise<Record<string, unknown>> {
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(body),
    localOnly: true,
  });
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = isRecord(payload) && typeof payload.error === 'string' ? payload.error : fallbackMessage;
    const error = new Error(message) as GitOpsAuthorityError;
    error.status = res.status;
    if (isRecord(payload) && payload.preview !== undefined) error.preview = payload.preview;
    throw error;
  }
  return isRecord(payload) ? payload : { ok: true };
}

/** What the accept route prepared, and whether it started the rollout. */
export interface GitOpsSourceAcceptResult {
  ok: boolean;
  materialized: boolean;
  artifactResolved: boolean;
  dispatched: boolean;
  note: string | null;
}

/**
 * What settlement did after the fetch. `started` means a rollout was handed
 * off, not that it finished.
 */
export interface GitOpsSourceFetchAuthority {
  status: 'not_applicable' | 'fetched_only' | 'held' | 'accepted';
  rollout: 'started' | 'held' | 'not_started' | null;
  note: string | null;
}

/** The fetch outcome plus the settlement that followed it. */
export interface GitOpsSourceFetchResult {
  outcome: string;
  reason: string;
  nextAction: string;
  commitSha: string | null;
  candidateGenerationId: string | null;
  authority: GitOpsSourceFetchAuthority;
}

const NO_FETCH_AUTHORITY: GitOpsSourceFetchAuthority = {
  status: 'not_applicable',
  rollout: null,
  note: null,
};

function readFetchAuthority(payload: Record<string, unknown>): GitOpsSourceFetchAuthority {
  if (!isRecord(payload.authority)) return NO_FETCH_AUTHORITY;
  const authority = payload.authority;
  const status = authority.status === 'fetched_only' || authority.status === 'held' || authority.status === 'accepted'
    ? authority.status
    : 'not_applicable';
  const rollout = authority.rollout === 'started' || authority.rollout === 'held' || authority.rollout === 'not_started'
    ? authority.rollout
    : null;
  const note = typeof authority.note === 'string' && authority.note.length > 0 ? authority.note : null;
  return { status, rollout, note };
}

/**
 * The portfolio id for a Blueprint revision that this hub owns.
 *
 * A stack sheet can be reading another node's projection. That projection's
 * blueprint number is that node's, and these writes stay on this hub, so a
 * remote row must not be turned into `bp:<n>` here.
 */
export function claimedBlueprintAuthorityId(
  revision: { targetMode: string; blueprintId?: number | null },
  owner: { type: string } | null,
): string | null {
  if (revision.targetMode !== 'blueprint' || owner?.type !== 'local') return null;
  const blueprintId = revision.blueprintId;
  if (blueprintId == null || !Number.isSafeInteger(blueprintId) || blueprintId <= 0) return null;
  return blueprintApplicationId(blueprintId);
}

/**
 * Pull the next commit for a Git-managed Blueprint.
 *
 * `confirmation` is the claim the operator read before confirming. Only an
 * automatic source sends one, because only an automatic source can record the
 * commit from this request; a manual or review pull only fetches and asks for
 * nothing.
 */
export async function fetchGitOpsSource(
  applicationId: string,
  confirmation?: SourceConfirmationClaim | null,
): Promise<GitOpsSourceFetchResult> {
  const payload = await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/source/fetch`,
    confirmation ? { confirmation } : {},
    'Failed to pull the source',
  );
  return {
    outcome: typeof payload.outcome === 'string' ? payload.outcome : 'unknown',
    reason: typeof payload.reason === 'string' ? payload.reason : '',
    nextAction: typeof payload.nextAction === 'string' ? payload.nextAction : 'none',
    commitSha: typeof payload.commitSha === 'string' ? payload.commitSha : null,
    candidateGenerationId: typeof payload.candidateGenerationId === 'string' ? payload.candidateGenerationId : null,
    authority: readFetchAuthority(payload),
  };
}

/** Accept the waiting candidate generation as source content. */
export async function acceptGitOpsSource(
  applicationId: string,
  generationId: string,
  confirmation: SourceConfirmationClaim,
): Promise<GitOpsSourceAcceptResult> {
  const payload = await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/source/accept`,
    { generationId, confirmation },
    'Failed to accept the source revision',
  );
  return {
    ok: payload.ok === true,
    materialized: payload.materialized === true,
    artifactResolved: payload.artifactResolved === true,
    dispatched: payload.dispatched === true,
    note: typeof payload.note === 'string' && payload.note.length > 0 ? payload.note : null,
  };
}

/** Approve the reviewed placement plan for the current intent and candidate. */
export async function approveGitOpsPlacement(
  applicationId: string,
  confirm: {
    planFingerprint: string;
    actions: Array<{ nodeId: number; action: PreviewAction }>;
  },
): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/placement/approve`,
    confirm,
    'Failed to record the placement approval',
  );
}

/** Record the rollout authorization and start the sequential rollout. */
export async function authorizeGitOpsRollout(applicationId: string): Promise<RolloutAuthorizationResult> {
  const payload = await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/authorize`,
    {},
    'Failed to authorize the rollout',
  );
  return {
    dispatched: payload.dispatched === true,
    note: typeof payload.note === 'string' ? payload.note : null,
  };
}

/** Which targets a rollback recovers. */
export type RolloutRollbackScope =
  | { kind: 'target'; nodeId: number }
  | { kind: 'failed' }
  | { kind: 'all_changed' };

export type RolloutRollbackTargetResult = {
  nodeId: number;
  status: 'restored' | 'failed';
  error?: string;
  /** What the previous version had and lacks now, on a restore that did not bring back all of it. */
  notRestored?: string;
  /** Services left stopped because they were not running when the node captured them. */
  stoppedServices?: string[];
  /** Where the node kept what the restore replaced in files a service mounts, relative to the stack folder. */
  keptFiles?: string[];
};

export type RolloutRollbackResult = {
  /** True only when every in-scope target restored. */
  ok: boolean;
  results: RolloutRollbackTargetResult[];
  /** Targets the rollback left alone, and why. */
  skipped: { nodeId: number; reason: string }[];
};

/** Pause the rollout application-wide. */
export async function pauseGitOpsRollout(applicationId: string, options: { reason: string }): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/pause`,
    options,
    'Failed to pause the rollout',
  );
}

/** Resume a paused rollout and continue the queue when one is authorized. */
export async function resumeGitOpsRollout(applicationId: string): Promise<RolloutAuthorizationResult> {
  const payload = await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/resume`,
    {},
    'Failed to resume the rollout',
  );
  return {
    dispatched: payload.dispatched === true,
    note: typeof payload.note === 'string' ? payload.note : null,
  };
}

/**
 * Set the health-and-rollout policy for an application.
 *
 * Takes effect at the next rollout authorization, not immediately: a rollout
 * already running keeps the policy it was authorized under, so changing this
 * cannot change what a fleet is doing halfway through.
 */
export async function setGitOpsHealthRolloutPolicy(
  applicationId: string,
  policy: HealthRolloutPolicy,
): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/health-policy`,
    { policy },
    'Failed to set the health rollout policy',
  );
}

/**
 * The three authority policies, as the wire spells them.
 *
 * Spelled here rather than imported from the projection's own union because
 * these are the values a write may send, and the projection's read types are
 * deliberately looser: a status that crossed the wire may belong to a
 * vocabulary this build has never seen, and a read type has to survive that.
 * A write cannot, because the server refuses what it does not recognize.
 */
export type GitOpsSourcePolicy = 'manual' | 'review' | 'automatic';
export type GitOpsPlacementPolicy = 'operator' | 'bounded_auto';
export type GitOpsRolloutAuthorizationPolicy = 'manual' | 'automatic';

/**
 * Set the placement policy: whether a placement change may be approved without
 * an operator.
 */
export async function setGitOpsPlacementPolicy(
  applicationId: string,
  policy: GitOpsPlacementPolicy,
): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/placement-policy`,
    { policy },
    'Failed to set the placement policy',
  );
}

/**
 * Set the rollout authorization policy: whether a rollout may be authorized
 * without an operator.
 */
export async function setGitOpsRolloutAuthorizationPolicy(
  applicationId: string,
  policy: GitOpsRolloutAuthorizationPolicy,
): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/authorization-policy`,
    { policy },
    'Failed to set the rollout authorization policy',
  );
}

/** Re-derive placement for the current Blueprint and open a fresh review. */
export async function replanGitOpsRollout(applicationId: string): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/replan`,
    {},
    'Failed to replan the rollout',
  );
}

/** Withdraw the live rollout authorization. */
export async function supersedeGitOpsRollout(applicationId: string): Promise<void> {
  await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/supersede`,
    {},
    'Failed to supersede the rollout',
  );
}

/** Restore the selected application generation on the requested target scope. */
export async function rollbackGitOpsRollout(
  applicationId: string,
  confirm: { generationId: string; scope: RolloutRollbackScope },
): Promise<RolloutRollbackResult> {
  const payload = await postAuthorityAction(
    `/gitops/applications/${encodeURIComponent(applicationId)}/rollout/rollback`,
    confirm,
    'Failed to roll back the rollout',
  );
  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const results: RolloutRollbackTargetResult[] = [];
  for (const entry of rawResults) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { nodeId, status, error, stoppedServices, notRestored, keptFiles } = entry as Record<string, unknown>;
    if (typeof nodeId !== 'number' || (status !== 'restored' && status !== 'failed')) continue;
    results.push({
      nodeId,
      status,
      ...(typeof error === 'string' ? { error } : {}),
      ...(typeof notRestored === 'string' && notRestored ? { notRestored } : {}),
      ...(Array.isArray(stoppedServices) ? { stoppedServices: stoppedServices.map(String) } : {}),
      ...(Array.isArray(keptFiles) && keptFiles.length > 0 ? { keptFiles: keptFiles.map(String) } : {}),
    });
  }
  const skipped = (Array.isArray(payload.skipped) ? payload.skipped : [])
    .filter((entry): entry is { nodeId: number; reason: string } => (
      typeof entry?.nodeId === 'number' && typeof entry.reason === 'string'
    ));
  return { ok: payload.ok === true, results, skipped };
}
