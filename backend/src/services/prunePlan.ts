import { createHash } from 'crypto';

export type PruneTarget = 'images' | 'volumes' | 'networks' | 'containers';
export type PruneScope = 'managed' | 'all';

interface PrunePlanItemBase {
  id: string;
  name: string;
  sizeBytes?: number;
  managed: boolean;
  reason: string;
  stackName?: string;
}

export type PrunePlanItem =
  | (PrunePlanItemBase & { target: 'containers'; image?: never; volume?: never; network?: never })
  | (PrunePlanItemBase & {
    target: 'images';
    image: {
    references: string[];
    digest?: string;
    createdAt?: number;
    };
    volume?: never;
    network?: never;
  })
  | (PrunePlanItemBase & {
    target: 'volumes';
    volume: {
    driver?: string;
    /** Docker's creation time for the volume, so a replacement is not the reviewed item. */
    createdAt?: string;
    ownershipLabels?: Record<string, string>;
    };
    image?: never;
    network?: never;
  })
  | (PrunePlanItemBase & {
    target: 'networks';
    network: {
    driver?: string;
    scope?: string;
    ownershipLabels?: Record<string, string>;
    };
    image?: never;
    volume?: never;
  });

export interface PrunePlan {
  scope: PruneScope;
  /** Ordered execution sequence (dependency-safe when multi-target). */
  targets: PruneTarget[];
  items: PrunePlanItem[];
  reclaimableBytes: number;
  /**
   * sha256 of nodeId, scope, targets, and a sorted per-item identity key.
   * Non-image items use `target:id`. Images also bind digest and the full
   * sorted RepoTags set, so retagging an already-planned free image invalidates
   * the dry-run authorization (fleet preflight must reject the whole execute).
   */
  fingerprint: string;
  createdAt: number;
  nodeId: number;
}

/** Fields required to fingerprint one plan item (full PrunePlanItem is accepted). */
export type FingerprintPlanItem = {
  target: PruneTarget;
  id: string;
  /** The stack the review attributed the resource to. */
  stackName?: string;
  image?: {
    references: string[];
    digest?: string;
  };
  volume?: {
    createdAt?: string;
  };
};

export type PruneItemOutcome =
  | {
    id: string;
    target: PruneTarget;
    status: 'removed';
    sizeBytes?: number;
    /**
     * Where the size came from. The plan path reports the reviewed plan's
     * size as `planned`; paths that measure the daemon's own removal report
     * `evidenced`.
     */
    sizeBytesSource?: 'planned' | 'evidenced';
    /** Set with `evidenced` when shared layers make the byte count a lower bound. */
    sizeBytesEstimated?: boolean;
  }
  | { id: string; target: PruneTarget; status: 'skipped'; reason: string }
  | { id: string; target: PruneTarget; status: 'failed'; error: string };

export const PRUNE_TARGETS: readonly PruneTarget[] = ['images', 'volumes', 'networks', 'containers'];

/** Safe multi-target order: volumes while containers still hold refs, then containers, then images. */
export const PRUNE_EXECUTION_ORDER: readonly PruneTarget[] = ['volumes', 'containers', 'images', 'networks'];

export const PRUNEABLE_CONTAINER_STATES = new Set(['created', 'exited', 'dead']);

const COMPOSE_OWNERSHIP_LABEL_KEYS = new Set([
  'com.docker.compose.project',
  'com.docker.compose.project.working_dir',
  'com.docker.compose.project.config_files',
  'com.docker.compose.volume',
  'com.docker.compose.network',
  'com.docker.compose.service',
]);

/**
 * Disclosure allowlist for ownership evidence returned to API clients.
 * Do not broaden it without reviewing Docker label values for sensitive data.
 */
export function projectPruneOwnershipLabels(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const projected = Object.entries(value).filter(
    (entry): entry is [string, string] => COMPOSE_OWNERSHIP_LABEL_KEYS.has(entry[0])
      && typeof entry[1] === 'string' && entry[1].length > 0,
  );
  return projected.length > 0 ? Object.fromEntries(projected) : undefined;
}

export function hasOnlyPruneOwnershipLabels(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, label]) => COMPOSE_OWNERSHIP_LABEL_KEYS.has(key) && typeof label === 'string' && label.length > 0,
  );
}

export function isPruneTarget(value: unknown): value is PruneTarget {
  return typeof value === 'string' && (PRUNE_TARGETS as readonly string[]).includes(value);
}

/**
 * Single-target plans keep caller order. Multi-target plans normalize to the
 * dependency-safe sequence so reclaim never deletes a volume still held by a
 * planned container, and images become free after planned container removals.
 */
export function normalizePruneTargets(targets: PruneTarget[]): PruneTarget[] {
  const unique = [...new Set(targets)];
  if (unique.length <= 1) return unique;
  const rank = new Map(PRUNE_EXECUTION_ORDER.map((t, i) => [t, i]));
  return unique.sort((a, b) => (rank.get(a) ?? 99) - (rank.get(b) ?? 99));
}

/**
 * Docker's volume creation time in whole seconds, or null when it cannot prove
 * an incarnation. Docker has no volume ID and serializes this timestamp to whole
 * seconds, so the value is an equality check, not a unique identity. Missing,
 * zero-date ("0001-01-01T00:00:00Z"), invalid and non-positive values are
 * unknown.
 */
export function volumeCreationSecond(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /^0001-01-01/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const seconds = Math.floor(ms / 1000);
  return seconds > 0 ? seconds : null;
}

/**
 * Whether a volume provably existed before the review. A volume created in the
 * plan's own second could be a replacement made after review began, and Docker
 * cannot tell the two apart, so it is not eligible.
 */
export function volumeCreationPrecedesPlan(value: unknown, planCreatedAt: number): boolean {
  const seconds = volumeCreationSecond(value);
  if (seconds === null) return false;
  return seconds < Math.floor(planCreatedAt / 1000);
}

/**
 * Canonical identity line for one planned resource. Image lines include the
 * full reviewed reference set so a tag add/remove on the same image Id is
 * detectable as plan drift (not merely an Id match).
 */
export function fingerprintPlanItemKey(item: FingerprintPlanItem): string {
  if (item.target === 'images') {
    const refs = [...(item.image?.references ?? [])]
      .filter((ref) => Boolean(ref) && ref !== '<none>:<none>')
      .sort((a, b) => a.localeCompare(b));
    const digest = item.image?.digest ?? '';
    return `images:${item.id}\t${digest}\t${refs.join('\t')}`;
  }
  if (item.target === 'volumes') {
    // A volume name is not an incarnation: bind the reviewed owner and Docker's
    // creation time so a replacement or reassignment cannot reuse the review.
    return `volumes:${item.id}\t${item.volume?.createdAt ?? ''}\t${item.stackName ?? ''}`;
  }
  return `${item.target}:${item.id}\t${item.stackName ?? ''}`;
}

export function fingerprintPrunePlan(
  nodeId: number,
  scope: PruneScope,
  targets: PruneTarget[],
  items: FingerprintPlanItem[],
): string {
  const lines = items
    .map((item) => fingerprintPlanItemKey(item))
    .sort((a, b) => a.localeCompare(b));
  const canonical = `${nodeId}|${scope}|${targets.join(',')}|${lines.join('\n')}`;
  return createHash('sha256').update(canonical).digest('hex');
}

/** Sorted live RepoTags comparable to a plan item's image.references. */
export function normalizePruneImageReferences(refs: string[] | null | undefined): string[] {
  if (!refs) return [];
  return [...refs]
    .filter((ref) => Boolean(ref) && ref !== '<none>:<none>')
    .sort((a, b) => a.localeCompare(b));
}

export function pruneImageReferencesEqual(
  planned: string[] | null | undefined,
  live: string[] | null | undefined,
): boolean {
  const a = normalizePruneImageReferences(planned);
  const b = normalizePruneImageReferences(live);
  if (a.length !== b.length) return false;
  return a.every((ref, index) => ref === b[index]);
}

export class PrunePlanStaleError extends Error {
  readonly code = 'PRUNE_PLAN_STALE' as const;

  constructor(message = 'Prune plan is stale; refresh and confirm again') {
    super(message);
    this.name = 'PrunePlanStaleError';
  }
}
