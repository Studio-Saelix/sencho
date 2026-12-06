import { createHash } from 'crypto';
import { isCompletePoint, latestVerificationFor } from './coverage';
import { pointRestoreEligibility } from './pointEligibility';
import type {
  IntegrityMethod,
  IntegrityResult,
  IntegrityVerification,
  PointHolderKind,
  RecoveryPoint,
  RecoveryPointHold,
  RecoveryPointKind,
  RecoveryPointStatus,
  StorageIdentity,
  StorageKind,
} from './types';

/**
 * Retention policy and its dry-run plan.
 *
 * This module is pure. It reads the evidence it is given and answers, for every
 * recorded point, whether retention would keep it and why. It removes nothing
 * and starts no helper, so an administrator previewing a plan and the guarded
 * execution that follows use exactly the same decision.
 *
 * The defaults are locked: path undo points are kept for 14 days and capped at
 * 100 per storage identity; verified root points are kept for 30 days and
 * capped at 10 per storage identity. The last verified good root and every held
 * or referenced point are kept beyond either limit. Root coverage freshness (7
 * days) is a display rule and never appears in this policy.
 *
 * Fail-closed rules:
 *   - only a complete, finalized capture can be a removal candidate;
 *   - a root must have a verified most recent check; unverified, errored and
 *     mismatched roots are kept;
 *   - a point outside the active repository is kept, because this plan cannot
 *     speak for a repository the node is no longer writing to;
 *   - a capture with a completion time in the future is treated as unknown.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** A completion further ahead than this is clock skew, not evidence. */
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

export const RETENTION_POLICY_VERSION = 1;
export const PATH_POINT_MAX_AGE_MS = 14 * DAY_MS;
export const PATH_POINT_MAX_COUNT = 100;
export const ROOT_POINT_MAX_AGE_MS = 30 * DAY_MS;
export const ROOT_POINT_MAX_COUNT = 10;

export interface RetentionRule {
  /** A point completed longer ago than this is over the age limit. */
  maxAgeMs: number;
  /** At most this many points of the kind are kept by count, newest first. */
  maxCount: number;
}

export interface RetentionPolicy {
  version: number;
  pathPoints: RetentionRule;
  rootPoints: RetentionRule;
}

export const DEFAULT_RETENTION_POLICY: Readonly<RetentionPolicy> = Object.freeze({
  version: RETENTION_POLICY_VERSION,
  pathPoints: Object.freeze({ maxAgeMs: PATH_POINT_MAX_AGE_MS, maxCount: PATH_POINT_MAX_COUNT }),
  rootPoints: Object.freeze({ maxAgeMs: ROOT_POINT_MAX_AGE_MS, maxCount: ROOT_POINT_MAX_COUNT }),
});

/**
 * Why a point is kept. These are deliberate, overlapping facts, so a point can
 * carry more than one (a held point may also be the last verified good root).
 */
export type RetentionKeepReason =
  | 'held'
  | 'referenced'
  | 'last_verified_good_root'
  | 'already_forgotten'
  | 'pending_capture'
  | 'partial_capture'
  | 'failed_capture'
  | 'completion_unknown'
  | 'integrity_unverified'
  | 'integrity_mismatch'
  | 'evidence_inconsistent'
  | 'inactive_repository'
  | 'within_retention';

/** Why a point is a removal candidate. A plan never executes these. */
export type RetentionRemoveReason = 'over_age_limit' | 'over_count_limit';

export type RetentionPlanReason = RetentionKeepReason | RetentionRemoveReason;

/** One point's evidence, as the plan reads it. */
export interface RetentionPointEvidence {
  point: RecoveryPoint;
  holds: readonly RecoveryPointHold[];
  verifications: readonly IntegrityVerification[];
  /** Restore intents that still name this point, even if a hold row is missing. */
  references: readonly string[];
  /**
   * True when a retention run already removed this point's snapshot. The point
   * row stays for audit, but its bytes are gone: it is kept, never counted and
   * never a removal candidate.
   */
  retired: boolean;
}

/** One stable storage identity and every point recorded against it. */
export interface RetentionStorageEvidence {
  storageKey: string;
  kind: StorageKind;
  locator: string;
  /** Every identity row id that exists for this storage key, current and older. */
  storageIds: readonly string[];
  /** The identity row that represents the current generation. */
  currentStorageId: string;
  currentGeneration: number;
  points: readonly RetentionPointEvidence[];
}

export interface RetentionEvaluationInput {
  now: number;
  /**
   * The repository this node writes to. Points of another repository are kept,
   * because their evidence lives in a repository this plan is not about.
   */
  activeRepositoryId: string | null;
  storages: readonly RetentionStorageEvidence[];
  policy?: Readonly<RetentionPolicy>;
}

export interface RetentionPointPlan {
  pointId: string;
  kind: RecoveryPointKind;
  /** The path a `path` point covers, relative to its root. Null for a root point. */
  pathScope: string | null;
  status: RecoveryPointStatus;
  storage: {
    id: string;
    storageKey: string;
    generation: number;
    state: StorageIdentity['state'];
  };
  repositoryId: string;
  completedAt: number | null;
  /** Age at `generatedAt`; negative for a completion in the future. Null when there is none. */
  ageMs: number | null;
  decision: 'keep' | 'remove';
  reasons: RetentionPlanReason[];
  /** 1-based position among snapshot-bearing points of this kind, newest first. Null without a snapshot. */
  rank: number | null;
  holds: Array<{ kind: PointHolderKind; ref: string }>;
  references: string[];
  latestVerification: {
    method: IntegrityMethod;
    result: IntegrityResult;
    verifiedAt: number;
  } | null;
}

export interface RetentionStoragePlan {
  storageKey: string;
  kind: StorageKind;
  locator: string;
  currentStorageId: string;
  currentGeneration: number;
  points: RetentionPointPlan[];
}

export interface RetentionPlan {
  /** Always true: this value is the decision, and `POST /retention/execute` is the run. */
  dryRun: true;
  generatedAt: number;
  /**
   * A stable hash of the decisions and the repository generation, excluding the
   * clock. An execution request names it, so a plan that changed between the
   * preview and the run is refused instead of forgetting a different set.
   */
  digest: string;
  policy: RetentionPolicy;
  activeRepositoryId: string | null;
  storages: RetentionStoragePlan[];
  summary: {
    storageCount: number;
    pointCount: number;
    keep: number;
    remove: number;
    held: number;
    lastVerifiedGoodRoot: number;
  };
  warnings: string[];
}

const RULE_FOR_KIND: Readonly<Record<RecoveryPointKind, 'rootPoints' | 'pathPoints'>> = {
  root: 'rootPoints',
  path: 'pathPoints',
};

/** Format version of the plan digest. Changing what is hashed changes this. */
export const RETENTION_PLAN_DIGEST_VERSION = 1;

export type RetentionPlanDigestSource = Pick<RetentionPlan, 'policy' | 'activeRepositoryId' | 'storages'>;

/** JSON with object keys in a fixed order, so two equal objects hash the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * A stable hash of the plan's exact decisions and the repository generation it
 * read. It binds every point, kept and removed, so a new point, a new hold or a
 * changed decision changes the digest. The transient clock (`generatedAt`), the
 * derived age and rank, the reasons and the warnings are deliberately excluded:
 * a plan generated a minute later for the same evidence hashes the same.
 */
export function retentionPlanDigest(plan: RetentionPlanDigestSource): string {
  const points = plan.storages
    .flatMap((storage) => storage.points.map((point) => ({
      storageKey: storage.storageKey,
      currentStorageId: storage.currentStorageId,
      currentGeneration: storage.currentGeneration,
      pointId: point.pointId,
      repositoryId: point.repositoryId,
      storageId: point.storage.id,
      storageGeneration: point.storage.generation,
      decision: point.decision,
    })))
    .sort((a, b) => a.storageKey.localeCompare(b.storageKey) || a.pointId.localeCompare(b.pointId));
  const payload = {
    version: RETENTION_PLAN_DIGEST_VERSION,
    policy: plan.policy,
    activeRepositoryId: plan.activeRepositoryId,
    points: points.map((point) => [
      point.storageKey,
      point.currentStorageId,
      point.currentGeneration,
      point.pointId,
      point.repositoryId,
      point.storageId,
      point.storageGeneration,
      point.decision,
    ]),
  };
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function newestFirst(a: RecoveryPoint, b: RecoveryPoint): number {
  return ((b.completedAt ?? 0) - (a.completedAt ?? 0)) || a.id.localeCompare(b.id);
}

function verificationOf(evidence: RetentionPointEvidence) {
  return latestVerificationFor(evidence.point.id, evidence.verifications);
}

/**
 * The shared restore-usability facts, expressed for one storage group. The
 * reader only builds a group from identity rows it resolved, so every point's
 * storage id must be one of the group's rows. The active repository is the only
 * repository a restore can use.
 */
function retentionRestoreEligibility(
  evidence: RetentionPointEvidence,
  storage: RetentionStorageEvidence,
  activeRepositoryId: string | null,
) {
  const point = evidence.point;
  return pointRestoreEligibility({
    point,
    storage: storage.storageIds.includes(point.storageId) ? { id: point.storageId } : null,
    repository: activeRepositoryId === null
      ? null
      : { id: activeRepositoryId, active: point.repositoryId === activeRepositoryId },
    retired: evidence.retired,
  });
}

/**
 * A point may take a count rank only when its evidence is trusted: a complete
 * capture with an established completion time that is not clock skew, a usable
 * restore source, and, for a root, a verified check. A point kept because its
 * evidence is unknown, partial, corrupt or not restorable must not consume the
 * count and make a trustworthy point removable.
 */
function isRankEligible(
  evidence: RetentionPointEvidence,
  storage: RetentionStorageEvidence,
  input: RetentionEvaluationInput,
): boolean {
  const point = evidence.point;
  if (point.completedAt === null) return false;
  if (point.completedAt > input.now + CLOCK_SKEW_TOLERANCE_MS) return false;
  if (!isCompletePoint(point)) return false;
  if (!retentionRestoreEligibility(evidence, storage, input.activeRepositoryId).usable) return false;
  const latest = verificationOf(evidence);
  if (point.kind === 'root') return latest?.result === 'verified';
  return latest === null || latest.result === 'verified';
}

function isVerifiedGoodRoot(
  evidence: RetentionPointEvidence,
  storage: RetentionStorageEvidence,
  activeRepositoryId: string | null,
  now: number,
): boolean {
  const point = evidence.point;
  return point.kind === 'root'
    && point.completedAt !== null
    && point.completedAt <= now + CLOCK_SKEW_TOLERANCE_MS
    && isCompletePoint(point)
    && retentionRestoreEligibility(evidence, storage, activeRepositoryId).usable
    && verificationOf(evidence)?.result === 'verified';
}

/**
 * The last verified good root of a storage identity, within the active
 * repository.
 *
 * It is the newest verified, complete root point of the current generation, so
 * it is also the point coverage would pick while that generation is the live
 * one. When the current generation has no verified root yet, the newest
 * verified root of an older generation is held instead: a recreated volume must
 * not make the only known-good point a deletion candidate.
 *
 * Points of an inactive repository are kept by their own rule, so this search
 * stays inside the active repository. Otherwise a newer point in an old
 * repository could take the "last good" label and let the active repository's
 * only verified root expire.
 */
function lastVerifiedGoodRoot(
  storage: RetentionStorageEvidence,
  activeRepositoryId: string | null,
  now: number,
): RetentionPointEvidence | null {
  const inScope = activeRepositoryId === null
    ? storage.points
    : storage.points.filter((evidence) => evidence.point.repositoryId === activeRepositoryId);
  const verified = inScope
    .filter((evidence) => isVerifiedGoodRoot(evidence, storage, activeRepositoryId, now))
    .sort((a, b) => newestFirst(a.point, b.point));
  const current = verified.find((evidence) => evidence.point.storageId === storage.currentStorageId);
  return current ?? verified[0] ?? null;
}

/**
 * The facts that make a point's own evidence unusable for removal. This is
 * evaluated separately from protection so a held, referenced or last-good point
 * still records a mismatch, an unverifiable root or a rejected completion time
 * beside the reason it is kept. It never adds an age or count removal reason.
 */
function evidenceReasons(
  evidence: RetentionPointEvidence,
  storage: RetentionStorageEvidence,
  input: RetentionEvaluationInput,
): RetentionKeepReason[] {
  const point = evidence.point;
  if (point.status === 'pending') return ['pending_capture'];
  if (point.status === 'failed') return ['failed_capture'];
  if (point.status === 'completion_unknown') return ['completion_unknown'];
  const reasons: RetentionKeepReason[] = [];
  if (point.status === 'partial' || !isCompletePoint(point)) {
    reasons.push('partial_capture');
  }
  const restore = retentionRestoreEligibility(evidence, storage, input.activeRepositoryId);
  if (!restore.usable
    && (restore.reason === 'snapshot_missing' || restore.reason === 'storage_missing' || restore.reason === 'point_missing')) {
    // The identity or snapshot the restore path needs is missing. That is the
    // fact that makes the evidence unusable, so no check result is claimed on
    // top of it.
    reasons.push('evidence_inconsistent');
    return reasons;
  }
  if (point.completedAt === null) {
    reasons.push('evidence_inconsistent');
    return reasons;
  }
  if (point.completedAt > input.now + CLOCK_SKEW_TOLERANCE_MS) {
    reasons.push('evidence_inconsistent');
  }
  // A verification that exists and is not "verified" is evidence the point may
  // be corrupt or unreadable. That is unknown evidence, so it is kept for both
  // kinds. A root also needs a verification: an unverified root is not known to
  // be good. A path point with no verification is still a usable undo point, and
  // its age and count rules are what retire it.
  const latest = verificationOf(evidence);
  if (latest?.result === 'mismatch') reasons.push('integrity_mismatch');
  else if (latest?.result === 'error') reasons.push('integrity_unverified');
  else if (point.kind === 'root' && !latest) reasons.push('integrity_unverified');
  return reasons;
}

function persistentReasons(
  evidence: RetentionPointEvidence,
  storage: RetentionStorageEvidence,
  input: RetentionEvaluationInput,
  lastGood: RetentionPointEvidence | null,
): RetentionKeepReason[] {
  const point = evidence.point;
  const reasons: RetentionKeepReason[] = [];
  if (evidence.holds.length > 0) reasons.push('held');
  if (evidence.references.length > 0) reasons.push('referenced');
  // A forgotten point's snapshot is gone. The point stays as an audit row, so it
  // must never be selected again, counted, or named as a removal candidate.
  if (evidence.retired) reasons.push('already_forgotten');
  if (lastGood?.point.id === point.id) reasons.push('last_verified_good_root');
  // Protection does not hide a bad check or a completion the evaluator rejected.
  // The reason list is the contract an administrator reviews before an execution.
  reasons.push(...evidenceReasons(evidence, storage, input));
  if (input.activeRepositoryId === null || point.repositoryId !== input.activeRepositoryId) {
    reasons.push('inactive_repository');
  }
  return reasons;
}

function evaluateStoragePoint(
  evidence: RetentionPointEvidence,
  input: RetentionEvaluationInput,
  policy: RetentionPolicy,
  storage: RetentionStorageEvidence,
  ranks: ReadonlyMap<string, number>,
  lastGood: RetentionPointEvidence | null,
): RetentionPointPlan {
  const point = evidence.point;
  const latest = verificationOf(evidence);
  const reasons: RetentionPlanReason[] = persistentReasons(evidence, storage, input, lastGood);
  const ageMs = point.completedAt === null ? null : input.now - point.completedAt;

  if (reasons.length === 0) {
    const rule = policy[RULE_FOR_KIND[point.kind]];
    const removeReasons: RetentionRemoveReason[] = [];
    if (ageMs !== null && ageMs > rule.maxAgeMs) removeReasons.push('over_age_limit');
    const rank = ranks.get(point.id);
    if (rank !== undefined && rank > rule.maxCount) removeReasons.push('over_count_limit');
    if (removeReasons.length > 0) reasons.push(...removeReasons);
    else reasons.push('within_retention');
  }

  const remove = reasons.includes('over_age_limit') || reasons.includes('over_count_limit');
  return {
    pointId: point.id,
    kind: point.kind,
    pathScope: point.kind === 'path' ? point.pathScope : null,
    status: point.status,
    storage: {
      id: point.storageId,
      storageKey: storage.storageKey,
      generation: point.storageGeneration,
      state: point.storageId === storage.currentStorageId ? 'current' : 'superseded',
    },
    repositoryId: point.repositoryId,
    completedAt: point.completedAt,
    ageMs,
    decision: remove ? 'remove' : 'keep',
    reasons,
    rank: ranks.get(point.id) ?? null,
    holds: evidence.holds.map((hold) => ({ kind: hold.holderKind, ref: hold.holderRef })),
    references: [...evidence.references],
    latestVerification: latest
      ? { method: latest.method, result: latest.result, verifiedAt: latest.verifiedAt }
      : null,
  };
}

/** Evaluate one consistent snapshot of points. Pure and deterministic. */
export function evaluateRetentionPlan(input: RetentionEvaluationInput): RetentionPlan {
  const policy: RetentionPolicy = input.policy ?? DEFAULT_RETENTION_POLICY;
  const storages: RetentionStoragePlan[] = [];
  const warnings: string[] = [];
  let inactivePoints = 0;

  for (const storage of [...input.storages].sort((a, b) => a.storageKey.localeCompare(b.storageKey))) {
    const scoped = input.activeRepositoryId === null
      ? [...storage.points]
      : storage.points.filter((evidence) => evidence.point.repositoryId === input.activeRepositoryId);
    const ranks = new Map<string, number>();
    for (const kind of ['root', 'path'] as const) {
      scoped
        .filter((evidence) => evidence.point.kind === kind && isRankEligible(evidence, storage, input))
        .sort((a, b) => newestFirst(a.point, b.point))
        .forEach((evidence, index) => ranks.set(evidence.point.id, index + 1));
    }
    const lastGood = lastVerifiedGoodRoot(storage, input.activeRepositoryId, input.now);
    const points = [...storage.points]
      .sort((a, b) => {
        if (a.point.kind !== b.point.kind) return a.point.kind === 'root' ? -1 : 1;
        return newestFirst(a.point, b.point);
      })
      .map((evidence) => {
        const plan = evaluateStoragePoint(evidence, input, policy, storage, ranks, lastGood);
        if (plan.reasons.includes('inactive_repository')) inactivePoints += 1;
        return plan;
      });
    if (points.length === 0) continue;
    storages.push({
      storageKey: storage.storageKey,
      kind: storage.kind,
      locator: storage.locator,
      currentStorageId: storage.currentStorageId,
      currentGeneration: storage.currentGeneration,
      points,
    });
  }

  if (input.activeRepositoryId === null) {
    warnings.push('No active repository is recorded, so every point is kept.');
  } else if (inactivePoints > 0) {
    warnings.push('Points recorded against a repository that is no longer active are kept.');
  }

  const all = storages.flatMap((storage) => storage.points);
  const plan: RetentionPlan = {
    dryRun: true,
    generatedAt: input.now,
    digest: '',
    policy,
    activeRepositoryId: input.activeRepositoryId,
    storages,
    summary: {
      storageCount: storages.length,
      pointCount: all.length,
      keep: all.filter((point) => point.decision === 'keep').length,
      remove: all.filter((point) => point.decision === 'remove').length,
      held: all.filter((point) => point.reasons.includes('held')).length,
      lastVerifiedGoodRoot: all.filter((point) => point.reasons.includes('last_verified_good_root')).length,
    },
    warnings,
  };
  plan.digest = retentionPlanDigest(plan);
  return plan;
}
