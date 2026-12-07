import si from 'systeminformation';
import DockerController from '../DockerController';
import { errorMessageForLog } from '../../utils/safeLog';
import { getLocalVolumeProtectionStatus } from './capability';
import { generationOfLocator } from './localRepository';
import { MaintenanceRunStore, type MaintenanceRun } from './maintenanceRuns';
import { SAME_FAILURE_DOMAIN_WARNING } from './operationRunner';
import { RecoveryOperationStore } from './operations';
import { RecoveryPointStore } from './recoveryPoints';
import { RecoveryRepositoryStore } from './repositories';
import { nextRetentionOccurrence } from './retentionCron';
import { RetentionSettingsStore } from './retentionSettings';
import { SchedulerStateStore, type SchedulerOutcome } from './schedulerState';
import type { RecoveryLock } from './types';

/**
 * A read of the recovery machinery's own state, for an operator deciding what to
 * do next without taking a point first.
 *
 * The read starts no helper and runs no restic command. It reports the active
 * repository, the latest repository-wide check, recent maintenance runs, every
 * lock, and measured disk capacity. Capacity is the only part that talks to the
 * daemon, and it is cached for a minute so repeated reads do not; a daemon call
 * that fails degrades that field to `unknown` with a warning instead of failing
 * the whole answer.
 */

/** Warn at or above this used percentage of the Docker root filesystem. */
export const DEFAULT_CAPACITY_WARN_PERCENT = 85;
export const CAPACITY_CACHE_TTL_MS = 60_000;
/** How many recent maintenance runs the status carries. */
export const MAINTENANCE_RUNS_SHOWN = 10;

export const SECONDARY_COPY_WARNING = 'Only repositories on this host exist. A lost host loses the points with the data they protect; keep a separate off-host copy.';

export interface RepositoryCapacity {
  status: 'measured' | 'unknown';
  path: string | null;
  usedBytes: number | null;
  totalBytes: number | null;
  percent: number | null;
  warning: string | null;
}

export interface RepositoryVolumeCapacity {
  status: 'measured' | 'unknown';
  name: string | null;
  sizeBytes: number | null;
  warning: string | null;
}

export interface MaintenanceCapacity {
  measuredAt: number | null;
  dockerRoot: RepositoryCapacity;
  repositoryVolume: RepositoryVolumeCapacity;
  warning: string | null;
}

export interface MaintenanceSchedule {
  enabled: boolean;
  cron: string;
  /** The next occurrence strictly after this read, in UTC. Null when the cron is unreadable. */
  nextRun: number | null;
  /** The most recent occurrence the scheduler handled. */
  lastSlot: number | null;
  lastRunAt: number | null;
  lastOutcome: SchedulerOutcome | null;
  lastMessage: string | null;
  /** The retention policy version the stored settings carry. */
  policyVersion: number;
}

export type MaintenanceLockView = RecoveryLock & {
  /** The operation kind that owns the lock, when its row still exists. */
  ownerOperationKind: string | null;
  /** An expired lease held by this live process, or a stale lock, needs a person. */
  needsReview: boolean;
  reviewReason: 'stale' | 'lease_expired' | null;
};

export interface RecoveryMaintenanceStatus {
  repository: {
    id: string | null;
    locator: string | null;
    generation: number | null;
    fingerprint: string | null;
    secretState: 'absent' | 'stored' | null;
    health: string;
    reason: string;
    failureDomain: string;
    warning: string;
    lastCheck: { method: string; result: string; checkedAt: number } | null;
  };
  missingSecondaryCopy: { warning: string; onlyLocalVolumes: boolean };
  maintenanceRuns: MaintenanceRun[];
  locks: MaintenanceLockView[];
  capacity: MaintenanceCapacity;
  schedule: MaintenanceSchedule;
  warnings: string[];
}

interface DockerRootInfo {
  DockerRootDir?: unknown;
}

interface DockerDf {
  Volumes?: Array<{ Name?: string; UsageData?: { Size?: number } }>;
}

interface RawCapacity {
  measuredAt: number;
  dockerRoot: RepositoryCapacity;
  repositoryVolume: RepositoryVolumeCapacity;
}

const capacityCache = new Map<string, { expiresAt: number; value: RawCapacity }>();

function capacityCacheKey(nodeId: number, repositoryLocator: string | null, warnPercent: number): string {
  return `${nodeId}:${repositoryLocator ?? ''}:${warnPercent}`;
}

/** Test seam: forget every cached capacity reading. */
export function resetMaintenanceStatusCacheForTests(): void {
  capacityCache.clear();
}

function warningForPercent(percent: number | null, warnPercent: number): string | null {
  if (percent === null || percent < warnPercent) return null;
  return `The Docker root filesystem is ${percent.toFixed(1)}% full, at or above the ${warnPercent}% warning threshold.`;
}

/**
 * The filesystem backing a directory, from a `systeminformation` fsSize list:
 * the longest mount that is a prefix of the path, then `/`, then the first.
 * A mount that reports no comparable figures is not a reading.
 */
function backingMount(
  sizes: Array<{ mount?: string; size?: number; used?: number; use?: number }>,
  dir: string | null,
): { size: number; used: number; use: number } | null {
  const usable = sizes.filter((entry): entry is { mount: string; size: number; used: number; use: number } =>
    typeof entry.mount === 'string'
    && Number.isFinite(entry.size) && Number.isFinite(entry.used) && Number.isFinite(entry.use));
  if (usable.length === 0) return null;
  const target = dir ?? '/';
  const match = usable
    .filter((entry) => target === entry.mount
      || target.startsWith(entry.mount.endsWith('/') ? entry.mount : `${entry.mount}/`))
    .sort((a, b) => b.mount.length - a.mount.length)[0]
    ?? usable.find((entry) => entry.mount === '/')
    ?? usable[0];
  return match ?? null;
}

function unknownDockerRoot(warning: string): RepositoryCapacity {
  return { status: 'unknown', path: null, usedBytes: null, totalBytes: null, percent: null, warning };
}

function unknownRepositoryVolume(name: string | null, warning: string): RepositoryVolumeCapacity {
  return { status: 'unknown', name, sizeBytes: null, warning };
}

async function measureCapacity(
  nodeId: number,
  repositoryLocator: string | null,
  now: number,
  warnPercent: number,
): Promise<RawCapacity> {
  const docker = DockerController.getInstance(nodeId).getDocker();
  let dockerRootPath: string | null = null;
  let infoWarning: string | null = null;
  try {
    const info = await docker.info() as DockerRootInfo;
    dockerRootPath = typeof info?.DockerRootDir === 'string' && info.DockerRootDir.trim() !== ''
      ? info.DockerRootDir
      : null;
    if (dockerRootPath === null) infoWarning = 'Docker did not report its data root.';
  } catch (err) {
    infoWarning = 'Docker did not answer when asked for its data root.';
    console.warn('[Recovery] Maintenance status could not read Docker\'s data root:', errorMessageForLog(err));
  }

  let dockerRoot: RepositoryCapacity;
  if (infoWarning !== null) {
    dockerRoot = unknownDockerRoot(infoWarning);
  } else {
    try {
      const mount = backingMount(await si.fsSize(), dockerRootPath);
      dockerRoot = mount
        ? {
            status: 'measured',
            path: dockerRootPath,
            usedBytes: mount.used,
            totalBytes: mount.size,
            percent: mount.use,
            warning: warningForPercent(mount.use, warnPercent),
          }
        : unknownDockerRoot('No filesystem reported the Docker root path.');
    } catch (err) {
      console.warn('[Recovery] Maintenance status could not read filesystem sizes:', errorMessageForLog(err));
      dockerRoot = unknownDockerRoot('Filesystem sizes could not be read.');
    }
  }

  let repositoryVolume: RepositoryVolumeCapacity;
  try {
    const df = await docker.df() as DockerDf;
    const volume = repositoryLocator === null
      ? undefined
      : df?.Volumes?.find((entry) => entry?.Name === repositoryLocator);
    const size = volume?.UsageData?.Size;
    repositoryVolume = typeof size === 'number' && Number.isFinite(size) && size >= 0
      ? { status: 'measured', name: repositoryLocator, sizeBytes: size, warning: null }
      : unknownRepositoryVolume(repositoryLocator, 'Docker did not report a size for the repository volume.');
  } catch (err) {
    console.warn('[Recovery] Maintenance status could not read Docker disk usage:', errorMessageForLog(err));
    repositoryVolume = unknownRepositoryVolume(repositoryLocator, 'Docker disk usage could not be read.');
  }

  return { measuredAt: now, dockerRoot, repositoryVolume };
}

async function capacityFor(
  nodeId: number,
  repositoryLocator: string | null,
  now: number,
  warnPercent: number,
): Promise<RawCapacity> {
  const key = capacityCacheKey(nodeId, repositoryLocator, warnPercent);
  const cached = capacityCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = await measureCapacity(nodeId, repositoryLocator, now, warnPercent);
  capacityCache.set(key, { expiresAt: now + CAPACITY_CACHE_TTL_MS, value });
  return value;
}

function lockNeedsReview(lock: RecoveryLock, now: number, currentEpoch: string): MaintenanceLockView['reviewReason'] {
  if (lock.staleSince !== null) return 'stale';
  if (lock.leaseExpiresAt !== null && lock.leaseExpiresAt < now && lock.processEpoch === currentEpoch) return 'lease_expired';
  return null;
}

/**
 * Assemble the status. Never throws for a degraded capacity read: the rest of
 * the answer stands and the warning says what could not be measured.
 */
export async function getRecoveryMaintenanceStatus(
  nodeId: number,
  now: number = Date.now(),
): Promise<RecoveryMaintenanceStatus> {
  const operationStore = RecoveryOperationStore.getInstance();
  const active = RecoveryRepositoryStore.getInstance().getActive();
  const lastCheck = active ? RecoveryPointStore.getInstance().latestRepositoryCheck(active.id) : null;
  const maintenanceRuns = active ? MaintenanceRunStore.getInstance().listRecent(MAINTENANCE_RUNS_SHOWN, active.id) : [];
  const settings = RetentionSettingsStore.getInstance().read();
  const capacity = await capacityFor(nodeId, active?.locator ?? null, now, settings.settings.capacityWarnPercent);
  const schedulerState = SchedulerStateStore.getInstance().read();

  const locks: MaintenanceLockView[] = operationStore.listLocks().map((lock) => {
    const operation = operationStore.get(lock.ownerOperationId);
    const reviewReason = lockNeedsReview(lock, now, operationStore.processEpoch);
    return {
      ...lock,
      ownerOperationKind: operation?.kind ?? null,
      needsReview: reviewReason !== null,
      reviewReason,
    };
  });

  const protection = getLocalVolumeProtectionStatus();
  const warnings: string[] = [];
  if (active) warnings.push(SECONDARY_COPY_WARNING);
  if (capacity.dockerRoot.warning) warnings.push(capacity.dockerRoot.warning);
  if (capacity.repositoryVolume.warning) warnings.push(capacity.repositoryVolume.warning);
  for (const lock of locks) {
    if (lock.needsReview) warnings.push(`A ${lock.scope} lock on ${lock.resourceKey} needs review.`);
  }

  return {
    repository: {
      id: active?.id ?? null,
      locator: active?.locator ?? null,
      generation: active ? generationOfLocator(active.locator) : null,
      fingerprint: active?.repositoryFingerprint ?? null,
      secretState: active?.secretState ?? null,
      health: protection.state,
      reason: protection.reason,
      failureDomain: active?.failureDomain ?? 'unknown',
      warning: SAME_FAILURE_DOMAIN_WARNING,
      lastCheck: lastCheck
        ? { method: lastCheck.method, result: lastCheck.result, checkedAt: lastCheck.checkedAt }
        : null,
    },
    missingSecondaryCopy: {
      warning: SECONDARY_COPY_WARNING,
      onlyLocalVolumes: true,
    },
    maintenanceRuns,
    locks,
    capacity: {
      measuredAt: capacity.measuredAt,
      dockerRoot: capacity.dockerRoot,
      repositoryVolume: capacity.repositoryVolume,
      warning: capacity.dockerRoot.warning ?? capacity.repositoryVolume.warning,
    },
    schedule: {
      enabled: settings.settings.enabled,
      cron: settings.settings.cron,
      nextRun: nextRetentionOccurrence(settings.settings.cron, now),
      lastSlot: schedulerState.lastSlot,
      lastRunAt: schedulerState.lastRunAt,
      lastOutcome: schedulerState.lastOutcome,
      lastMessage: schedulerState.lastMessage,
      policyVersion: settings.settings.policy.version,
    },
    warnings,
  };
}
