import { createHash } from 'crypto';
import type Docker from 'dockerode';
import { errorMessageForLog, sanitizeForLog } from '../../utils/safeLog';
import { classifyRecoveryError, RecoveryError } from './redaction';
import {
  isRecoveryWorkDirName,
  RECOVERY_STAGING_TARGET_PREFIX,
  RECOVERY_WORK_DIR_PREFIX,
  RestoreIntentStore,
  type RestoreIntentRecord,
} from './restoreIntents';
import {
  abandonRestoreFence,
  applyRestoreFence,
  releaseRestoreFence,
  RestoreFenceStore,
  runAsFenceOwner,
  waitForWorkBeforeFence,
  type FenceMember,
  type FenceMemberInput,
  type RestartPolicy,
} from './restoreFence';
import { createLabelledVolume, removeLabelledVolume } from './restoreTargets';
import { HELPER_LABEL_RESTORE_INTENT } from './restic/helperRunner';
import { RESTIC_ENGINE_ID } from './restic/ResticEngine';
import { pointRestoreEligibility } from './pointEligibility';
import { StorageIdentityStore } from './storageIdentity';
import {
  describeIneligible,
  generationTokenMatchesVolume,
  inspectVolumeSource,
  knownStacksFor,
  probeGenerationToken,
  probeVolumeReport,
  resolveVolumeDependents,
  type DependentResolution,
} from './volumeSources';
import { runSwapStep, swapIncomingDir, swapWorkDir, type SwapRunResult, type SwapStatus } from './volumeSwap';
import {
  describeFsIneligible,
  findDeclaredFsRoot,
  fsTargetKey,
  isFsTargetKey,
  locateStoredFsRoot,
  matchContainerToRoot,
  nestedLeftoverWorkDirs,
  nestedMountExclusions,
  probeProvenRoot,
  proveHostRoot,
  readFsRootEnvironment,
  readOwnMounts,
  readVolumeBindSources,
  resolveFsRootDependents,
  type FsDependentResolution,
  type FsRootLocation,
  type VolumeBindSources,
  type FsTargetPaths,
} from './fsRoots';
import type { ProvenHostRoot } from './hostRoots';
import SelfIdentityService from '../SelfIdentityService';
import type { RecoveryHelperRunner } from './restic/helperRunner';
import type { RecoveryOperationStore } from './operations';
import type { RecoveryPointStore } from './recoveryPoints';
import type { RecoveryRepositoryStore } from './repositories';
import type {
  BackupEngine,
  EngineExecutionContext,
  OperationFinish,
  RecoveryErrorClass,
  RecoveryPoint,
  RecoveryProgress,
  RecoveryRefusalReason,
  RepositoryDescriptor,
  StorageIdentity,
} from './types';

/**
 * Restore over the existing volume.
 *
 * This is the only destructive recovery path, so it is one durable operation
 * with a fence and a journal rather than a sequence of best-effort calls:
 *
 *   1. the point is proven in a separate staging volume, with no workload
 *      touched;
 *   2. every container that mounts the target is recorded and fenced, with its
 *      restart policy pinned to `no` so a daemon restart cannot resurrect it on
 *      half-swapped data;
 *   3. a pre-restore root point is taken with the workloads stopped, and must be
 *      complete;
 *   4. the point is restored inside the target's own filesystem, in a hidden
 *      work directory;
 *   5. the swap renames entries through a journal, and the originals are deleted
 *      before any workload restarts;
 *   6. the fence is released, restoring every recorded restart policy and
 *      starting only the containers that were running.
 *
 * Every step before `swapped` can be rolled back. From `swapped` on the data is
 * committed, and a cleanup that fails leaves the workloads stopped until an
 * operator resolves it. Nothing here claims the swap is atomic: each rename is,
 * the set is not, and the preview says so.
 */

/** The preview's warnings, worded for the target: a volume or a directory. */
function swapWarnings(noun: 'volume' | 'directory'): string[] {
  return [
    `The containers that use this ${noun} stop while the restore runs. They start again afterwards if they were running before.`,
    'The restored data is crash consistent, not application consistent. A database may need to recover, replay or check its files on the next start.',
    `Your Compose files and environment files are not changed. Only the contents of the ${noun} change.`,
    'The recovery repository is on this host, in a Docker volume. Losing this host loses both the data and the points that protect it.',
    `Restoring to a new volume is the safer option: it never touches the running data. Use this overwrite only when the data has to stay in this ${noun}.`,
    `The swap is a series of renames, not one atomic step. Sencho stops the workloads and journals every step so a crash can be recovered, but the ${noun} is briefly in an intermediate state.`,
    'A container started outside Sencho after the fence is not stopped by it. The swap re-checks just before it starts and refuses if one is running.',
  ];
}

function workDirsUncheckedWarning(noun: 'volume' | 'directory'): string {
  return `Sencho could not check this ${noun} for a work directory left by an earlier restore. If one is there, the swap refuses it after the containers have stopped, and the restore rolls back and starts them again.`;
}

/**
 * The target no longer holds the generation the point was captured from. The
 * preview must say so and issue no token: admission recomputes the live token and
 * would refuse every token from this preview, so offering one would advertise an
 * operation that cannot run.
 */
const GENERATION_CHANGED_REASON =
  'This volume was recreated after this point was captured, so the point does not describe the data on it now. Take a new point of this volume, then preview again.';

/**
 * No probe could read the live generation. Docker's creation time alone cannot
 * prove the root inode is the point's, so the preview must not offer a token that
 * admission would compute from a different state.
 */
const GENERATION_UNVERIFIED_REASON =
  'Sencho could not read this volume\'s storage generation, so it cannot prove the point still describes the data on it. Try the preview again when the node can run the recovery helper.';

/** Phases in which the live volume has not been touched. */
const PRE_FENCE_PHASES = ['recorded', 'staging', 'staged_verified'];
/** Phases whose fence is applied or may have been applied. */
const FENCED_PHASES = ['fenced', 'protecting', 'materializing'];

export interface OverwriteContainerFact {
  id: string;
  name: string;
  stack: string | null;
  project: string | null;
  running: boolean;
  restartPolicy: RestartPolicy;
}

/** What the preview names as the target: a volume by name, or a directory by its host path. */
export type OverwritePreviewTarget = {
  storageKey: string;
  generation: number;
  generationToken: string;
  eligible: boolean;
  ineligibleReason: string | null;
} & (
  | { kind: 'named_volume'; volumeName: string; hostPath: null }
  /** The host path is what the confirmation types back. */
  | { kind: 'bind_root'; volumeName: null; hostPath: string }
);

export interface OverwritePreview {
  point: {
    id: string;
    completedAt: number | null;
    consistency: string;
    capture: { fileCount: number; byteCount: number; skippedCount: number } | null;
    latestVerification: string | null;
    generation: number;
    isCurrentGeneration: boolean;
  };
  node: { id: number; name: string; transport: string };
  target: OverwritePreviewTarget;
  dependents: {
    stacks: string[];
    containers: OverwriteContainerFact[];
    /** Containers that read the directory through a read-only ancestor: shown, never stopped. */
    observers: string[];
  };
  /** Mount points below a host directory. Any one of them refuses the overwrite. */
  nestedMounts: string[];
  inUse: boolean;
  swap: { method: 'fenced_rename'; atomic: false; supported: boolean; reason: string | null };
  space: { requiredBytes: number; freeBytes: number | null; sufficient: boolean | null };
  preRestorePoint: { required: true; consistency: 'crash_consistent_stopped' };
  warnings: string[];
  /** Null when the target is not eligible: there is no admissible operation to confirm. */
  confirmation: { token: string | null };
}

/**
 * What every preview, admission and reconciliation needs from the node. The
 * runner is a getter so a test can substitute one without the engine having
 * started a container.
 */
export interface OverwriteDeps {
  nodeId: number;
  nodeName: string;
  /** The forwarding hub's id and name for this node, when a hub sent them; the preview names it. */
  hubNode?: { id: number; name: string };
  transport: string;
  docker: Docker;
  runner: () => RecoveryHelperRunner;
  points: RecoveryPointStore;
  repositories: RecoveryRepositoryStore;
  intents: RestoreIntentStore;
  fence: RestoreFenceStore;
  ownerNodeKey: string;
  knownStackNames: string[];
  actor: string;
  authorizeStack: (stackName: string) => boolean;
  /** The node-wide check, for a mounting container no stack owns. */
  authorizeGlobal: () => boolean;
}

type FulfilledPoint = Extract<RecoveryPoint, { status: 'succeeded' | 'partial' }>;

interface TargetObservation {
  storage: StorageIdentity;
  point: FulfilledPoint;
  repository: RepositoryDescriptor;
  /** The value the intent records: the volume name, or a host directory's `fs:` key. */
  volumeName: string;
  /** What the confirmation must type back: the volume name or the host path. */
  confirmTarget: string;
  /** A host directory's paths in both namespaces; null for a volume. */
  targetPaths: FsTargetPaths | null;
  observers: string[];
  nestedMounts: string[];
  eligible: boolean;
  ineligibleReason: string | null;
  /** The refusal token an admission answers with when the target is not eligible. */
  refusalReason?: RecoveryRefusalReason;
  /** A host directory's token from the proof this observation ran; null for a volume. */
  liveGenerationToken: string | null;
  generationToken: string;
  isCurrentGeneration: boolean;
  /** True when the live volume is a different generation from the point's. */
  generationChanged: boolean;
  containers: OverwriteContainerFact[];
  stacks: string[];
  /** The members of `stacks` that are only closed to a deploy: nothing ties them to the target. */
  lockOnlyStacks: string[];
  /** Free bytes on the volume's filesystem, or null when the probe could not say. */
  freeBytes: number | null;
  /** False when the volume root could not be listed for a leftover work directory. */
  workDirsChecked: boolean;
}

/** How many work directory names the helper probe reports at most (`maxReportedWorkDirs` in the probe). */
const MAX_REPORTED_WORK_DIRS = 8;

/**
 * A name at the volume root that the swap would refuse, shown in a sentence. The
 * names come from the volume, so anything that is not plain printable text is
 * replaced rather than echoed.
 */
function describeWorkDirs(names: readonly string[], noun: 'volume' | 'directory' = 'volume'): string {
  const shown = names.map((name) => (/^[\x20-\x7e]{1,255}$/.test(name) ? name : `${RECOVERY_WORK_DIR_PREFIX}…`));
  const label = shown.length === 1
    ? `a work directory (${shown[0]})`
    : `work directories (${shown.join(', ')}${names.length >= MAX_REPORTED_WORK_DIRS ? ', and possibly more' : ''})`;
  return `A restore that did not finish left ${label} in this ${noun}, and it may hold the data that restore replaced. A point of this ${noun} does not include it, so copy out anything you need, remove it from the ${noun}, then preview again. Until then another overwrite of this ${noun} would stop the containers and fail.`;
}

/**
 * Work directories an overwrite of a directory inside this one left behind,
 * shown in a sentence. The swap would not refuse them: it would move them with
 * the rest of the data and remove them, which is why the overwrite is refused.
 */
function describeNestedWorkDirs(paths: readonly string[]): string {
  const shown = paths.map((entry) => (/^[\x20-\x7e]{1,4096}$/.test(entry) ? entry : `…/${RECOVERY_WORK_DIR_PREFIX}…`));
  const label = shown.length === 1 ? `a work directory (${shown[0]})` : `work directories (${shown.join(', ')})`;
  return `A restore of a directory inside this one did not finish and left ${label}, and it may hold the data that restore replaced. A point of this directory does not include it, and overwriting this directory would remove it, so copy out anything you need, remove it, then preview again.`;
}

function requirePoint(deps: OverwriteDeps, pointId: string): TargetObservation["point"] {
  const point = deps.points.get(pointId);
  if (!point) throw new RecoveryError('invalid_request');
  const storage = StorageIdentityStore.getInstance().getById(point.storageId);
  const repository = deps.repositories.get(point.repositoryId);
  const eligibility = pointRestoreEligibility({
    point,
    storage,
    repository: repository
      ? { id: repository.id, active: deps.repositories.getActive()?.id === repository.id }
      : null,
    retired: deps.points.isRetired(point.id),
  });
  if (!eligibility.usable) {
    if (eligibility.reason === 'storage_missing') throw new RecoveryError('identity_unknown');
    if (eligibility.reason === 'repository_missing') throw new RecoveryError('repository_unavailable');
    if (eligibility.reason === 'repository_replaced') {
      throw new RecoveryError('repository_unavailable', {
        reason: 'repository_replaced',
        detail: 'This point is in a recovery repository that has been replaced, and it can no longer be restored here.',
      });
    }
    if (eligibility.reason === 'forgotten') {
      throw new RecoveryError('invalid_request', { reason: 'point_not_readable' });
    }
    throw new RecoveryError('invalid_request');
  }
  return eligibility.point;
}

function requireStorage(deps: OverwriteDeps, point: FulfilledPoint): StorageIdentity {
  const storage = StorageIdentityStore.getInstance().getById(point.storageId);
  if (!storage) throw new RecoveryError('identity_unknown');
  if (storage.state !== 'current') throw new RecoveryError('identity_unknown');
  return storage;
}

function requireRepository(deps: OverwriteDeps, point: FulfilledPoint): RepositoryDescriptor {
  const repository = deps.repositories.get(point.repositoryId);
  if (!repository) throw new RecoveryError('repository_unavailable');
  if (deps.repositories.getActive()?.id !== repository.id) {
    throw new RecoveryError('repository_unavailable', {
      reason: 'repository_replaced',
      detail: 'This point is in a recovery repository that has been replaced, and it can no longer be restored here.',
    });
  }
  return repository;
}

function containerName(container: { Names?: string[] }): string {
  const first = Array.isArray(container.Names) ? container.Names[0] : undefined;
  return typeof first === 'string' ? first.replace(/^\//, '') : '';
}

/** The containers that mount an overwrite target. */
interface MountingContainers {
  containers: OverwriteContainerFact[];
  /**
   * The stacks whose project name one of them carries without being that stack's
   * own. The container belongs to no stack, so it decides no access for them, but
   * a deploy of the stack would act on it: the overwrite closes them too.
   */
  sharedProjectStacks: string[];
}

async function inspectContainer(
  deps: OverwriteDeps,
  containerId: string,
): Promise<{ name: string; running: boolean; restartPolicy: RestartPolicy } | null> {
  try {
    const inspected = await deps.docker.getContainer(containerId).inspect() as {
      Name?: string;
      State?: { Running?: boolean };
      HostConfig?: { RestartPolicy?: RestartPolicy };
    };
    return {
      name: typeof inspected.Name === 'string' ? inspected.Name.replace(/^\//, '') : '',
      running: inspected.State?.Running === true,
      restartPolicy: inspected.HostConfig?.RestartPolicy ?? { Name: 'no' },
    };
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

/** When Docker last started the container, or null when it is gone or reports no start time. */
async function startedAtFor(deps: OverwriteDeps, containerId: string): Promise<string | null> {
  try {
    const inspected = await deps.docker.getContainer(containerId).inspect() as {
      State?: { StartedAt?: string };
    };
    return typeof inspected.State?.StartedAt === 'string' ? inspected.State.StartedAt : null;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

/** What an overwrite writes: a volume by name, or a host directory where it lives. */
type OverwriteTarget =
  | { kind: 'named_volume'; volumeName: string }
  | { kind: 'bind_root'; location: FsRootLocation };

/** The overwrite target an intent recorded. */
function targetOfIntent(intent: Pick<RestoreIntentRecord, 'targetVolume' | 'targetPaths'>): OverwriteTarget {
  if (!isFsTargetKey(intent.targetVolume)) return { kind: 'named_volume', volumeName: intent.targetVolume ?? '' };
  if (!intent.targetPaths) throw new RecoveryError('identity_unknown');
  return { kind: 'bind_root', location: intent.targetPaths };
}

/**
 * The proven host directory an intent writes, or undefined for a volume. Every
 * helper step re-proves it, and the guard checks the same identity inside the
 * step's own container. Throws `identity_unknown` when it cannot be proven now.
 */
async function intentHostRoot(
  deps: OverwriteDeps,
  intent: Pick<RestoreIntentRecord, 'targetVolume' | 'targetPaths' | 'expectedGenerationToken'>,
  operationId: string,
): Promise<ProvenHostRoot | undefined> {
  if (!isFsTargetKey(intent.targetVolume)) return undefined;
  const paths = intent.targetPaths;
  if (!paths || !intent.expectedGenerationToken) throw new RecoveryError('identity_unknown');
  const proven = await proveHostRoot({
    runner: deps.runner(),
    operationId,
    senchoPath: paths.senchoPath,
    hostPath: paths.hostPath,
    followSenchoPath: true,
  });
  // The proof only says both namespaces see the same directory at the path now.
  // It must be the directory the operator confirmed: a directory recreated or
  // swapped in (or an empty mount point, after a reboot that has not mounted the
  // real filesystem yet) is never written, and the step settles unknown. The
  // swap renames entries inside the root, so the root's own identity holds
  // across the whole overwrite.
  if (proven.generationToken !== intent.expectedGenerationToken) {
    console.warn('[Recovery] The directory of a restore is not the one it was admitted for; refusing to touch it');
    throw new RecoveryError('identity_unknown');
  }
  return proven.root;
}

const FS_VOLUMES_UNREADABLE_DETAIL =
  'Docker did not list the volumes of this node, so Sencho cannot tell whether one of them points into this directory. Check the Docker endpoint, then try again.';
const FS_VOLUME_OVERLAP_DETAIL =
  'A container on this node reaches this directory through a Docker volume created with o=bind, so Sencho cannot prove the directory is clear to overwrite. Remove that container, or have it bind the directory directly, then preview again. You can also restore the point into a new volume.';
const FS_VOLUME_UNKNOWN_DETAIL =
  'A container on this node mounts a Docker volume that Sencho cannot compare with this directory: Docker does not list the volume, or its device is not a plain absolute path. Remove that container, or create the volume again with an absolute device path, then preview again. You can also restore the point into a new volume.';

/**
 * Every container that mounts the target, with the facts the preview shows. For
 * a host directory, a container depends on it by the rule in `dependsOnRoot`;
 * a read-only ancestor is not fenced, and Sencho's own container never is. A
 * container that cannot be proven clear of the directory, or that reaches it
 * through a named volume, throws `identity_unknown`, and so does a node whose
 * volumes cannot be listed: at the preview and the admission that refuses the
 * overwrite, and on a later check it settles the restore as a rollback.
 */
async function listMountingContainers(deps: OverwriteDeps, target: OverwriteTarget | string): Promise<MountingContainers> {
  const resolved: OverwriteTarget = typeof target === 'string' ? { kind: 'named_volume', volumeName: target } : target;
  const listed = await deps.docker.listContainers({ all: true }) as Array<{
    Id: string;
    Names?: string[];
    State?: string;
    Labels?: Record<string, string>;
    Mounts?: Array<{ Type?: string; Name?: string; Source?: string; RW?: boolean }>;
  }>;
  // Imported lazily: DockerController imports the recovery fence, and this
  // module is loaded by the engine that imports the controller.
  const { default: DockerController } = await import('../DockerController');
  const ownershipOf = await DockerController.getInstance(deps.nodeId).containerOwnershipResolver(deps.knownStackNames);
  const ownMounts = resolved.kind === 'bind_root' ? await readOwnMounts() : null;
  const volumeBinds: VolumeBindSources = resolved.kind === 'bind_root' ? await readVolumeBindSources(deps.docker) : new Map();
  if (volumeBinds === 'unreadable') throw new RecoveryError('identity_unknown', { detail: FS_VOLUMES_UNREADABLE_DETAIL });
  const facts: OverwriteContainerFact[] = [];
  const sharedProjectStacks = new Set<string>();
  for (const container of listed) {
    if (resolved.kind === 'named_volume') {
      if (!(container.Mounts ?? []).some((m) => m.Type === 'volume' && m.Name === resolved.volumeName)) continue;
    } else {
      if (SelfIdentityService.getInstance().isOwnContainer(container.Id)) continue;
      const match = await matchContainerToRoot(container, resolved.location, ownMounts, volumeBinds);
      // A container whose mounts cannot be proven clear of the directory could be
      // writing it under another spelling: the overwrite cannot say which
      // workloads to stop, so it is refused rather than run beside one. One that
      // reaches it through a named volume is refused too, never stopped. A
      // container removed since the list was read is neither.
      if (match.unproven) {
        if (!await inspectContainer(deps, container.Id)) continue;
        // The container is named in the log only: this runs before the caller is
        // authorized against its stack, so the answer carries no name.
        console.warn(
          '[Recovery] Cannot prove that container %s stays clear of the directory; refusing the overwrite.',
          sanitizeForLog(containerName(container) || container.Id),
        );
        if (match.throughVolume) throw new RecoveryError('identity_unknown', { detail: FS_VOLUME_OVERLAP_DETAIL });
        throw new RecoveryError('identity_unknown', match.unknownVolume ? { detail: FS_VOLUME_UNKNOWN_DETAIL } : {});
      }
      if (!match.depends) continue;
    }
    const inspect = await inspectContainer(deps, container.Id);
    if (!inspect) continue;
    const { owner, claimed } = await ownershipOf(container.Labels);
    if (claimed !== null && owner === null) sharedProjectStacks.add(claimed);
    facts.push({
      id: container.Id,
      name: containerName(container) || inspect.name,
      stack: owner,
      // Kept whatever the stack is: a caller can key the workload by either name.
      project: container.Labels?.['com.docker.compose.project'] || null,
      running: inspect.running,
      restartPolicy: inspect.restartPolicy,
    });
  }
  return { containers: facts, sharedProjectStacks: [...sharedProjectStacks] };
}

/**
 * The Docker-endpoint guard's answer for one mounting container, or null when
 * the container is ordinary. Stopping the container that carries the Docker API
 * would take Sencho offline in the middle of its own restore, so any refusal is
 * a refusal of the target.
 *
 * `unresolved` is not the same fact as `sencho`: the guard could not identify
 * Sencho's own container at all, so it cannot prove this volume is not the one
 * Sencho runs on. The refusal stands either way; the sentence differs, because
 * the operator's next step does.
 */
async function dockerEndpointRefusal(
  deps: OverwriteDeps,
  containerId: string,
): Promise<{ unresolved: boolean } | null> {
  const { evaluateDockerEndpointContainer } = await import('../../helpers/dockerEndpointGuard');
  try {
    const refusal = await evaluateDockerEndpointContainer(containerId, 'stop', deps.docker);
    if (!refusal) return null;
    return { unresolved: refusal.reason === 'unresolved' };
  } catch {
    // A guard that cannot answer must not become a "yes": eligibility and the
    // fence still protect the volume.
    return null;
  }
}

/**
 * The facts behind a preview and an admission. Authorization is part of it,
 * because the facts name dependent stacks and containers, and the same call
 * decides both surfaces so they cannot disagree.
 */
async function observeTarget(deps: OverwriteDeps, pointId: string): Promise<TargetObservation> {
  const point = requirePoint(deps, pointId);
  const storage = requireStorage(deps, point);
  const repository = requireRepository(deps, point);
  if (storage.kind === 'bind_root') return observeFsTarget(deps, point, storage, repository);
  const source = await inspectVolumeSource(deps.docker, storage.locator);
  const resolution = await resolveVolumeDependents({
    nodeId: deps.nodeId,
    ownerNodeKey: deps.ownerNodeKey,
    knownStackNames: deps.knownStackNames,
    volumeName: storage.locator,
    volumeLabels: source?.labels ?? {},
    render: true,
    docker: deps.docker,
  });
  const { containers, sharedProjectStacks } = await listMountingContainers(deps, storage.locator);
  const stacks = new Set<string>();
  for (const dependent of resolution.dependents) stacks.add(dependent.stackName);
  for (const container of containers) if (container.stack) stacks.add(container.stack);
  // Closed too, and kept apart, because none of them uses the volume.
  const lockOnlyStacks = sharedProjectStacks.filter((stackName) => !stacks.has(stackName));
  for (const stackName of lockOnlyStacks) stacks.add(stackName);
  // A model that cannot be rendered may own the volume, so the operator is held
  // to the node-wide check rather than a narrower set.
  if (resolution.kind === 'unrenderable' || resolution.unownedContainer) {
    if (!deps.authorizeGlobal()) throw new RecoveryError('permission_denied');
  }
  for (const stackName of stacks) {
    if (!deps.authorizeStack(stackName)) throw new RecoveryError('permission_denied');
  }
  if (containers.some((container) => container.stack === null) && !deps.authorizeGlobal()) {
    throw new RecoveryError('permission_denied');
  }
  // A volume no stack and no container names is a node-wide decision; without
  // this an unowned volume would be described to any caller.
  if (stacks.size === 0 && containers.length === 0 && !deps.authorizeGlobal()) {
    throw new RecoveryError('permission_denied');
  }

  let endpointRefusal: { unresolved: boolean } | null = null;
  for (const container of containers) {
    endpointRefusal = await dockerEndpointRefusal(deps, container.id);
    if (endpointRefusal) break;
  }

  let freeBytes: number | null = null;
  let leftoverWorkDirs: string[] = [];
  let workDirsChecked = true;
  /** The token the admission probe recomputes, or null when no probe could read it. */
  let liveGenerationToken: string | null = null;
  if (source) {
    const probe = (listWorkDirs: boolean) => probeVolumeReport({
      runner: deps.runner(),
      operationId: `overwrite-preview-${point.id}`,
      volumeName: storage.locator,
      listWorkDirs,
    });
    try {
      const report = await probe(true);
      freeBytes = report.free;
      // The same token admission recomputes: the volume's creation time plus the
      // mounted root's device and inode, which a same-second recreate changes.
      liveGenerationToken = `${source.createdAt ?? 'unknown'}|${report.dev}:${report.ino}`;
      if (report.workDirs === null) {
        // The probe answered without the list it was asked for: not an empty volume.
        workDirsChecked = false;
        console.warn('[Recovery] The probe did not list the work directories of %s', sanitizeForLog(storage.locator));
      } else {
        // The work directory of the restore that owns the volume now is its own;
        // anything else was left by one that did not settle, and the swap refuses a
        // volume that holds it after the workloads have already stopped. Only an
        // intent-id name is a work directory: a user's `.sencho-restore-*` entry
        // with any other name is ordinary data.
        const live = deps.fence.liveIntentForVolume(storage.locator);
        leftoverWorkDirs = report.workDirs
          .filter((name) => isRecoveryWorkDirName(name))
          .filter((name) => name !== (live ? swapWorkDir(live) : null));
      }
    } catch (err) {
      // Neither answer is required to describe the volume. The preview says the
      // listing was not made, and the swap's own refusal is the backstop: it rolls back.
      workDirsChecked = false;
      console.warn('[Recovery] Could not list the work directories of %s:', sanitizeForLog(storage.locator), errorMessageForLog(err));
      try {
        // The space estimate does not depend on the listing.
        const report = await probe(false);
        freeBytes = report.free;
        liveGenerationToken = `${source.createdAt ?? 'unknown'}|${report.dev}:${report.ino}`;
      } catch (spaceErr) {
        // A probe that cannot run makes the space answer unknown, and admission
        // checks again only when it has a number.
        console.warn('[Recovery] Could not read free space for %s:', sanitizeForLog(storage.locator), errorMessageForLog(spaceErr));
      }
    }
  }
  // A missing volume is the other generation problem: the bytes are gone, so the
  // point cannot describe a target that does not exist. No probe runs then: a
  // helper mount by name is what would make Docker create the empty volume.
  const generationVerified = source !== null && liveGenerationToken !== null;
  const isCurrentGeneration = source === null
    ? false
    : liveGenerationToken !== null
      ? liveGenerationToken === storage.generationToken
      // A probe that could not answer leaves Docker's creation time as the only
      // evidence; it can prove a change, never that the inode is the same.
      : generationTokenMatchesVolume(storage.generationToken, source.createdAt);
  const generationChanged = source !== null && source.eligible && !isCurrentGeneration;
  const eligible = source?.eligible === true
    && generationVerified
    && !generationChanged
    && endpointRefusal === null
    && leftoverWorkDirs.length === 0;
  let ineligibleReason: string | null = null;
  if (!eligible) {
    if (source === null) ineligibleReason = describeIneligible('volume_missing');
    else if (!source.eligible) ineligibleReason = describeIneligible(source.ineligibleReason);
    else if (generationChanged) ineligibleReason = GENERATION_CHANGED_REASON;
    else if (!generationVerified) ineligibleReason = GENERATION_UNVERIFIED_REASON;
    else if (endpointRefusal) {
      ineligibleReason = endpointRefusal.unresolved
        ? 'Sencho cannot prove this volume is not the one it runs on, because it could not identify its own container. Check the Docker endpoint permissions, then try again.'
        : 'This volume is mounted by the container that runs the Docker endpoint, so overwriting it would take Sencho offline with it.';
    } else if (leftoverWorkDirs.length > 0) ineligibleReason = describeWorkDirs(leftoverWorkDirs);
  }

  return {
    storage,
    point,
    repository,
    volumeName: storage.locator,
    confirmTarget: storage.locator,
    targetPaths: null,
    observers: [],
    nestedMounts: [],
    liveGenerationToken: null,
    lockOnlyStacks,
    eligible,
    ineligibleReason,
    generationToken: storage.generationToken,
    isCurrentGeneration,
    generationChanged,
    containers,
    stacks: [...stacks].sort(),
    freeBytes,
    workDirsChecked,
  };
}

const FS_NOT_DECLARED_REASON =
  'No stack on this node declares this directory as a bind it may write, so Sencho will not write it. Restore the point into a new volume instead.';
const FS_STACK_SOURCE_REASON =
  'This is a stack\'s own source directory. Its Compose files belong to configuration recovery, so a point of it restores into a new volume, never over it.';
const FS_NESTED_MOUNT_REASON =
  'A mount sits below this directory, and an overwrite would write across it. Unmount it, or restore the point into a new volume.';
const FS_GENERATION_CHANGED_REASON =
  'This directory was removed and made again after this point was captured, so the point does not describe the data in it now. Take a new point of it, then preview again.';
const FS_UNPROVEN_REASON =
  'Sencho could not prove that the host path the Docker daemon uses is this directory, so it will not write it.';

/**
 * The facts of an overwrite of a host directory. The directory must be one a
 * stack declares now as a bind it may write, its host path must be proven, and
 * no mount may sit below it. Authorization runs first, against every stack and
 * container that depends on it, before any helper probes it.
 */
async function observeFsTarget(
  deps: OverwriteDeps,
  point: FulfilledPoint,
  storage: StorageIdentity,
  repository: RepositoryDescriptor,
): Promise<TargetObservation> {
  const environment = await readFsRootEnvironment(deps.nodeId, deps.docker);
  let located: FsRootLocation | null = null;
  try {
    located = await locateStoredFsRoot(storage.locator);
  } catch (err) {
    console.warn('[Recovery] Could not place %s in Sencho\'s namespace:', sanitizeForLog(storage.locator), errorMessageForLog(err));
  }
  const declared = located
    ? await findDeclaredFsRoot({
      nodeId: deps.nodeId,
      knownStackNames: deps.knownStackNames,
      environment,
      senchoPath: located.senchoPath,
    })
    : { candidates: [], unrenderable: null, unplaced: false };
  const aliases = [...new Set(declared.candidates.flatMap((candidate) => candidate.aliases))].sort();
  const location: FsRootLocation | null = located ? { ...located, aliases } : null;
  const resolution = location
    ? await resolveFsRootDependents({
      nodeId: deps.nodeId,
      storageKey: storage.storageKey,
      knownStackNames: deps.knownStackNames,
      root: location,
      // Every stack was just rendered to find the declarations; their roots
      // are in the cache from that pass.
      render: false,
      docker: deps.docker,
      environment,
    })
    : null;
  if (resolution?.volumesUnlisted) throw new RecoveryError('identity_unknown', { detail: FS_VOLUMES_UNREADABLE_DETAIL });
  const { containers, sharedProjectStacks }: MountingContainers = location
    ? await listMountingContainers(deps, { kind: 'bind_root', location })
    : { containers: [], sharedProjectStacks: [] };
  const stacks = new Set<string>();
  for (const dependent of resolution?.dependents ?? StorageIdentityStore.getInstance().listDependents(storage.storageKey)) {
    stacks.add(dependent.stackName);
  }
  for (const container of containers) if (container.stack) stacks.add(container.stack);
  // A deploy of one of these could reach the directory or a container that binds
  // it, so it is closed too. It is kept apart, because it does not count as using
  // the directory.
  const lockOnlyStacks = [...new Set([...(resolution?.uncomparedStacks ?? []), ...sharedProjectStacks])]
    .filter((stackName) => !stacks.has(stackName));
  for (const stackName of lockOnlyStacks) stacks.add(stackName);
  const unknownSet = location === null
    || declared.unrenderable !== null
    || resolution?.kind === 'unrenderable'
    || resolution?.unownedContainer === true;
  if (unknownSet && !deps.authorizeGlobal()) throw new RecoveryError('permission_denied');
  for (const stackName of stacks) {
    if (!deps.authorizeStack(stackName)) throw new RecoveryError('permission_denied');
  }
  if (containers.some((container) => container.stack === null) && !deps.authorizeGlobal()) {
    throw new RecoveryError('permission_denied');
  }
  if (stacks.size === 0 && containers.length === 0 && !deps.authorizeGlobal()) {
    throw new RecoveryError('permission_denied');
  }

  let endpointRefusal: { unresolved: boolean } | null = null;
  for (const container of containers) {
    endpointRefusal = await dockerEndpointRefusal(deps, container.id);
    if (endpointRefusal) break;
  }

  let refusalReason: RecoveryRefusalReason | undefined;
  let ineligibleReason: string | null = null;
  const refuse = (reason: RecoveryRefusalReason, sentence: string): void => {
    if (refusalReason === undefined) {
      refusalReason = reason;
      ineligibleReason = sentence;
    }
  };
  if (declared.candidates.some((candidate) => candidate.role === 'stack_source')) {
    refuse('unsupported_target', FS_STACK_SOURCE_REASON);
  }
  const writable = declared.candidates.some((candidate) => candidate.role === 'bind'
    && candidate.writable && candidate.ineligibleReason === null && candidate.hostPath === storage.locator);
  const writableAnySpelling = declared.candidates.some((candidate) => candidate.role === 'bind'
    && candidate.writable && candidate.ineligibleReason === null);
  // Docker not saying where its data root is withholds every directory, but that
  // is a question to ask again, not a stack that stopped declaring this one.
  const dockerRootUnknown = declared.candidates.some((candidate) => candidate.role === 'bind'
    && candidate.writable && candidate.ineligibleReason === 'docker_root_unknown');
  if (!writable && !writableAnySpelling) {
    if (dockerRootUnknown) refuse('path_mapping_unproven', describeFsIneligible('docker_root_unknown') ?? FS_UNPROVEN_REASON);
    // A declaration whose identity could not be read may be this directory under
    // another spelling: the answer is unknown, the same refusal a container that
    // cannot be placed gets, never "no stack declares it".
    else if (declared.unplaced && refusalReason === undefined) throw new RecoveryError('identity_unknown');
    else refuse('root_not_authorized', FS_NOT_DECLARED_REASON);
  }

  let liveGenerationToken: string | null = null;
  let freeBytes: number | null = null;
  let workDirsChecked = false;
  let leftoverWorkDirs: string[] = [];
  let nestedLeftovers: string[] = [];
  let nestedMounts: string[] = [];
  if (refusalReason === undefined && location) {
    try {
      const proven = await proveHostRoot({
        runner: deps.runner(),
        operationId: `overwrite-preview-${point.id}`,
        senchoPath: location.senchoPath,
        hostPath: location.hostPath,
        aliases: location.aliases,
        followSenchoPath: true,
      });
      liveGenerationToken = proven.generationToken;
      const nested = await nestedMountExclusions({
        runner: deps.runner(),
        operationId: `overwrite-preview-${point.id}`,
        root: proven.root,
      });
      nestedMounts = nested.map((exclusion) => exclusion.path);
      if (nestedMounts.length > 0) refuse('nested_mount', FS_NESTED_MOUNT_REASON);
      const probed = await probeProvenRoot({
        runner: deps.runner(),
        operationId: `overwrite-preview-${point.id}`,
        root: proven.root,
      });
      freeBytes = probed.free ?? proven.report.free;
      if (probed.workDirs !== null) {
        workDirsChecked = true;
        const live = deps.fence.liveIntentForVolume(fsTargetKey(storage.storageKey));
        leftoverWorkDirs = probed.workDirs
          .filter((name) => isRecoveryWorkDirName(name))
          .filter((name) => name !== (live ? swapWorkDir(live) : null));
      }
      // A directory inside this one that was overwritten keeps its own work
      // directory, below the top level the probe lists.
      nestedLeftovers = await nestedLeftoverWorkDirs(location);
    } catch (err) {
      console.warn('[Recovery] Could not prove the directory %s for an overwrite:', sanitizeForLog(storage.locator), errorMessageForLog(err));
      refuse('path_mapping_unproven', FS_UNPROVEN_REASON);
    }
  } else if (!location) {
    refuse('path_mapping_unproven', FS_UNPROVEN_REASON);
  }

  const isCurrentGeneration = liveGenerationToken !== null && liveGenerationToken === storage.generationToken;
  const generationChanged = liveGenerationToken !== null && !isCurrentGeneration;
  if (generationChanged) refuse('generation_changed', FS_GENERATION_CHANGED_REASON);
  // These two refuse the target for what it is, as they do for a volume, with
  // no refusal token: neither is a state the operator's confirmation moved.
  let plainRefusal: string | null = null;
  if (endpointRefusal) {
    plainRefusal = endpointRefusal.unresolved
      ? 'Sencho cannot prove this directory is not one it runs on, because it could not identify its own container. Check the Docker endpoint permissions, then try again.'
      : 'This directory is mounted by the container that runs the Docker endpoint, so overwriting it would take Sencho offline with it.';
  } else if (leftoverWorkDirs.length > 0) {
    plainRefusal = describeWorkDirs(leftoverWorkDirs, 'directory');
  } else if (nestedLeftovers.length > 0) {
    plainRefusal = describeNestedWorkDirs(nestedLeftovers);
  }
  if (plainRefusal !== null && ineligibleReason === null) ineligibleReason = plainRefusal;
  const eligible = refusalReason === undefined && plainRefusal === null && liveGenerationToken !== null;

  return {
    storage,
    point,
    repository,
    volumeName: fsTargetKey(storage.storageKey),
    confirmTarget: storage.locator,
    targetPaths: location ? { senchoPath: location.senchoPath, hostPath: location.hostPath, aliases: [...location.aliases] } : null,
    observers: resolution?.observers ?? [],
    nestedMounts,
    liveGenerationToken,
    lockOnlyStacks,
    eligible,
    ineligibleReason: eligible ? null : (ineligibleReason ?? FS_UNPROVEN_REASON),
    refusalReason: eligible ? undefined : refusalReason,
    generationToken: storage.generationToken,
    isCurrentGeneration,
    generationChanged,
    containers,
    stacks: [...stacks].sort(),
    freeBytes,
    workDirsChecked,
  };
}

/**
 * The confirmation is bound to the exact state the operator saw: the point, the
 * storage generation, the repository and the set of containers with the stack
 * each belongs to. A container that appears, a stack that changes, a volume
 * recreated or a repository replaced all change it.
 */
export function confirmationTokenFor(input: {
  pointId: string;
  storageKey: string;
  generationToken: string;
  repositoryId: string;
  containers: ReadonlyArray<{
    id: string;
    stack: string | null;
    running: boolean;
    restartPolicy: RestartPolicy;
  }>;
  /**
   * A host directory also binds the dependent stacks, its host path, its
   * declared aliases and the mounts below it, so a stack that starts or stops
   * declaring it, or a mount that appears, moves the token. Omitted for a volume,
   * whose token is unchanged.
   */
  hostDirectory?: {
    stacks: readonly string[];
    /** Named apart as well, so one of them that starts using the directory moves the token. */
    lockOnlyStacks: readonly string[];
    hostPath: string;
    aliases: readonly string[];
    nestedMounts: readonly string[];
  };
}): string {
  // Running state and restart policy are part of what the operator saw: a
  // container that stops or changes policy after the preview would otherwise
  // be admitted with a token that no longer describes what it promised to do.
  const canonical = [
    input.pointId,
    input.storageKey,
    input.generationToken,
    input.repositoryId,
    ...[...input.containers].map((container) => [
      container.id,
      container.stack ?? '',
      container.running ? 'running' : 'stopped',
      container.restartPolicy?.Name ?? '',
      container.restartPolicy?.MaximumRetryCount ?? 0,
    ].join(':')).sort(),
  ];
  if (input.hostDirectory) {
    canonical.push(JSON.stringify({
      stacks: [...input.hostDirectory.stacks].sort(),
      lockOnlyStacks: [...input.hostDirectory.lockOnlyStacks].sort(),
      hostPath: input.hostDirectory.hostPath,
      aliases: [...input.hostDirectory.aliases].sort(),
      nestedMounts: [...input.hostDirectory.nestedMounts].sort(),
    }));
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** The confirmation token for an observation, the same in the preview and the admission. */
function tokenForObservation(observed: TargetObservation, generationToken: string): string {
  return confirmationTokenFor({
    pointId: observed.point.id,
    storageKey: observed.storage.storageKey,
    generationToken,
    repositoryId: observed.repository.id,
    containers: observed.containers,
    hostDirectory: observed.targetPaths
      ? {
        stacks: observed.stacks,
        lockOnlyStacks: observed.lockOnlyStacks,
        hostPath: observed.targetPaths.hostPath,
        aliases: observed.targetPaths.aliases,
        nestedMounts: observed.nestedMounts,
      }
      : undefined,
  });
}

/** The staging volume name for an intent, derived before the row exists. */
export function stagingVolumeFor(intentId: string): string {
  return `${RECOVERY_STAGING_TARGET_PREFIX}${intentId}`;
}

/** Read-only facts for the confirmation screen. Writes no row. */
export async function previewOverwrite(deps: OverwriteDeps, pointId: string): Promise<OverwritePreview> {
  if (!deps.points.get(pointId) && !deps.authorizeGlobal()) throw new RecoveryError('permission_denied');
  const observed = await observeTarget(deps, pointId);
  const requiredBytes = observed.point.capture.byteCount;
  const sufficient = observed.freeBytes === null ? null : observed.freeBytes >= requiredBytes;
  const verifications = deps.points.listVerifications(observed.point.id);
  return {
    point: {
      id: observed.point.id,
      completedAt: observed.point.completedAt,
      consistency: observed.point.consistency,
      capture: observed.point.capture,
      latestVerification: verifications.length > 0 ? verifications[verifications.length - 1].result : null,
      generation: observed.storage.generation,
      isCurrentGeneration: observed.isCurrentGeneration,
    },
    node: { id: deps.hubNode?.id ?? deps.nodeId, name: deps.hubNode?.name ?? deps.nodeName, transport: deps.transport },
    target: {
      storageKey: observed.storage.storageKey,
      generation: observed.storage.generation,
      generationToken: observed.generationToken,
      eligible: observed.eligible,
      ineligibleReason: observed.ineligibleReason,
      ...(observed.storage.kind === 'bind_root'
        ? { kind: 'bind_root' as const, volumeName: null, hostPath: observed.confirmTarget }
        : { kind: 'named_volume' as const, volumeName: observed.volumeName, hostPath: null }),
    },
    dependents: { stacks: observed.stacks, containers: observed.containers, observers: observed.observers },
    nestedMounts: observed.nestedMounts,
    inUse: observed.containers.some((container) => container.running),
    swap: {
      method: 'fenced_rename',
      atomic: false,
      supported: observed.eligible,
      reason: observed.eligible ? null : observed.ineligibleReason,
    },
    space: { requiredBytes, freeBytes: observed.freeBytes, sufficient },
    preRestorePoint: { required: true, consistency: 'crash_consistent_stopped' },
    warnings: observed.workDirsChecked
      ? swapWarnings(observed.storage.kind === 'bind_root' ? 'directory' : 'volume')
      : [
        ...swapWarnings(observed.storage.kind === 'bind_root' ? 'directory' : 'volume'),
        workDirsUncheckedWarning(observed.storage.kind === 'bind_root' ? 'directory' : 'volume'),
      ],
    confirmation: {
      // No token for a target admission would refuse: an ineligible volume has no
      // state an overwrite could be admitted against.
      token: observed.eligible ? tokenForObservation(observed, observed.generationToken) : null,
    },
  };
}

export interface AdmittedOverwrite {
  storage: StorageIdentity;
  point: FulfilledPoint;
  repository: RepositoryDescriptor;
  /** The containers whose restart policies the fence will own. */
  fenceMembers: FenceMemberInput[];
  /** Every stack whose model declares the volume, with or without containers. */
  stacks: string[];
  /** The members of `stacks` that are only closed to a deploy. */
  lockOnlyStacks: string[];
  storageKey: string;
  liveGenerationToken: string;
  /** What the intent records as its target: the volume name, or the directory's `fs:` key. */
  targetVolume: string;
  /** A host directory's paths, recorded with the intent; null for a volume. */
  targetPaths: FsTargetPaths | null;
}

/**
 * Everything an admission must prove before it records anything. It is the
 * preview's own observation plus the live generation probe, so a state that
 * moved between the two is refused with `precondition_failed` and writes no
 * row.
 */
export async function prepareOverwriteAdmission(deps: OverwriteDeps, input: {
  pointId: string;
  confirmationToken: string;
  /** The volume name typed back; for a host directory, `confirmHostPath` instead. */
  confirmVolumeName?: string;
  confirmHostPath?: string;
}): Promise<AdmittedOverwrite> {
  if (!deps.points.get(input.pointId) && !deps.authorizeGlobal()) throw new RecoveryError('permission_denied');
  const observed = await observeTarget(deps, input.pointId);
  if (!observed.eligible) {
    // A recreated volume is a moved precondition, not a malformed request: the
    // caller's token was valid for the point, and the repair is a new point.
    if (observed.generationChanged) {
      // Another refusal may have been found first; the sentence follows the reason.
      throw new RecoveryError('precondition_failed', {
        reason: 'generation_changed',
        detail: observed.storage.kind === 'bind_root'
          ? FS_GENERATION_CHANGED_REASON
          : (observed.ineligibleReason ?? GENERATION_CHANGED_REASON),
      });
    }
    // For a host directory, a mount that appeared below it, a stack that stopped
    // declaring it, and a host path that no longer proves are all a state that
    // moved since the preview, so they answer as one. A stack source directory
    // never becomes overwritable: that is a request the route never accepts.
    if (observed.storage.kind === 'bind_root' && observed.refusalReason !== undefined
      && observed.refusalReason !== 'unsupported_target') {
      throw new RecoveryError('precondition_failed', {
        reason: observed.refusalReason,
        detail: observed.ineligibleReason ?? undefined,
      });
    }
    throw new RecoveryError('invalid_request', {
      reason: observed.refusalReason,
      detail: observed.ineligibleReason ?? undefined,
    });
  }
  // The typed confirmation is compared with the derived value only: the
  // volume's name, or the directory's host path. It never selects the target.
  const typed = observed.storage.kind === 'bind_root' ? input.confirmHostPath : input.confirmVolumeName;
  if (typed !== observed.confirmTarget) throw new RecoveryError('invalid_request', { reason: 'confirmation_mismatch' });

  // A host directory was proven by the observation this admission just ran;
  // a volume reads its token again, as it always has.
  const liveGenerationToken = observed.liveGenerationToken ?? await probeGenerationToken({
    runner: deps.runner(),
    operationId: `overwrite-admission-${observed.point.id}`,
    volumeName: observed.volumeName,
    createdAt: (await inspectVolumeSource(deps.docker, observed.volumeName))?.createdAt ?? null,
  });
  if (liveGenerationToken !== observed.generationToken) {
    throw new RecoveryError('precondition_failed', {
      reason: 'generation_changed',
      detail: observed.storage.kind === 'bind_root' ? FS_GENERATION_CHANGED_REASON : GENERATION_CHANGED_REASON,
    });
  }
  const expected = tokenForObservation(observed, observed.generationToken);
  if (expected !== input.confirmationToken) {
    throw new RecoveryError('precondition_failed', {
      reason: 'confirmation_mismatch',
      // The token is a digest, so a mismatch cannot say which fact moved: it may
      // be a token from another preview, or the containers or the repository may
      // have changed since this one was issued (a recreated volume was refused
      // above, as `generation_changed`).
      detail: `The confirmation token does not match this ${observed.storage.kind === 'bind_root' ? 'directory' : 'volume'} as it is now: it came from another preview, or something changed since the preview. Ask for a new preview and confirm again.`,
    });
  }

  if (observed.freeBytes !== null && observed.freeBytes < observed.point.capture.byteCount) {
    throw new RecoveryError('insufficient_space');
  }
  if (deps.fence.liveIntentForVolume(observed.volumeName)) {
    throw new RecoveryError('lock_held', {
      detail: `Another restore of this ${observed.storage.kind === 'bind_root' ? 'directory' : 'volume'} has not finished. Wait for it, or resolve it, then preview again.`,
    });
  }

  return {
    storage: observed.storage,
    point: observed.point,
    repository: observed.repository,
    stacks: observed.stacks,
    lockOnlyStacks: observed.lockOnlyStacks,
    fenceMembers: observed.containers.map((container) => ({
      containerId: container.id,
      containerName: container.name,
      stackName: container.stack,
      projectName: container.project,
      restartPolicy: container.restartPolicy,
      wasRunning: container.running,
    })),
    storageKey: observed.storage.storageKey,
    liveGenerationToken,
    targetVolume: observed.volumeName,
    targetPaths: observed.targetPaths,
  };
}

/**
 * The rows an admission writes, in one place so the route and the tests can
 * reach the same shape: the intent, the source hold and the exact fence set.
 * Runs inside the operation's own transaction.
 */
export function recordOverwriteIntent(
  deps: OverwriteDeps,
  input: {
    intentId: string;
    operationId: string;
    pointId: string;
    targetVolume: string;
    actor: string;
    processEpoch: string;
    expectedGenerationToken: string;
    fenceMembers: readonly FenceMemberInput[];
    /** Every stack whose model declares the volume, with or without containers. */
    dependentStacks?: readonly string[];
    /** The members of `dependentStacks` that are only closed to a deploy. */
    lockOnlyStacks?: readonly string[];
    /** A host directory's paths; required when `targetVolume` is an `fs:` key. */
    targetPaths?: FsTargetPaths | null;
  },
): RestoreIntentRecord {
  const intent = deps.intents.recordOverwrite({
    id: input.intentId,
    operationId: input.operationId,
    pointId: input.pointId,
    targetVolume: input.targetVolume,
    actor: input.actor,
    processEpoch: input.processEpoch,
    stagingVolume: stagingVolumeFor(input.intentId),
    expectedGenerationToken: input.expectedGenerationToken,
    dependentStacks: input.dependentStacks ? [...input.dependentStacks] : undefined,
    lockOnlyStacks: input.lockOnlyStacks ? [...input.lockOnlyStacks] : undefined,
    targetPaths: input.targetPaths ?? undefined,
  });
  deps.points.addHold({ pointId: input.pointId, holderKind: 'restore_intent', holderRef: intent.id });
  deps.fence.recordMembers(intent.id, input.fenceMembers);
  return intent;
}

// --- The pipeline -----------------------------------------------------------

export interface OverwriteRunContext {
  deps: OverwriteDeps;
  operationId: string;
  intentId: string;
  repository: RepositoryDescriptor;
  engine: BackupEngine;
  context: EngineExecutionContext;
  finish: (outcome: OperationFinish) => void;
  onProgress: (progress: RecoveryProgress) => void;
}

interface PipelineState {
  intent: RestoreIntentRecord;
  storage: StorageIdentity;
  members: FenceMember[];
  /** The start time each member had when the fence recorded it, to catch a restart before the point is finalised. */
  memberStartedAt: Map<string, string | null>;
  workDir: string;
}

/**
 * Run one staged overwrite. Every exit path settles the intent, the fence and
 * the operation exactly once; a thrown error is the last resort and leaves the
 * intent where it is for reconciliation, which is the truthful state.
 */
export async function runOverwritePipeline(input: OverwriteRunContext): Promise<void> {
  // Every exit settles through `finish`, so this is where a run that ends in this
  // process says why it did not succeed (a restart's reconciliation logs its own
  // result). The API answers a class only and the helper container is gone by
  // then. The line is written first and must never stop the operation settling.
  let step = 'starting';
  const ctx: OverwriteRunContext = {
    ...input,
    finish: (outcome) => {
      try {
        logOverwriteOutcome(input.deps, input.intentId, step, outcome, input.context.signal);
      } catch (err) {
        console.warn('[Recovery] Could not log the end of overwrite %s:', sanitizeForLog(input.intentId), errorMessageForLog(err));
      }
      input.finish(outcome);
    },
  };
  const deps = ctx.deps;
  const intent = deps.intents.get(ctx.intentId);
  if (!intent || intent.targetMode !== 'staged_overwrite' || !intent.targetVolume) {
    ctx.finish({ state: 'failed', errorClass: 'invalid_request' });
    return;
  }
  const point = deps.points.get(intent.pointId);
  const storage = point ? StorageIdentityStore.getInstance().getById(point.storageId) : null;
  if (!storage) {
    ctx.finish({ state: 'failed', errorClass: 'identity_unknown' });
    return;
  }
  const state: PipelineState = {
    intent,
    storage,
    members: deps.fence.listMembers(intent.id),
    memberStartedAt: new Map(),
    workDir: swapIncomingDir(intent.id),
  };

  step = 'staging the point';
  if (!await stagePoint(ctx, state)) return;
  step = 'removing the staging volume';
  if (!await removeStaging(ctx, state)) return;
  step = 'fencing the workloads';
  if (!await fenceWorkloads(ctx, state)) return;
  step = 'taking the pre-restore point';
  if (!await takePreRestorePoint(ctx, state)) return;
  step = 'copying the point into the volume';
  if (!await materializePoint(ctx, state)) return;
  step = 'swapping';
  await swapAndCleanup(ctx, state);
}

function logOverwriteOutcome(
  deps: OverwriteDeps,
  intentId: string,
  step: string,
  outcome: OperationFinish,
  signal: AbortSignal,
): void {
  if (outcome.state === 'succeeded') return;
  // A stop the operator asked for is not a failure. One nobody asked for (the
  // helper was signalled from outside) is worth a line.
  if (outcome.state === 'cancelled' && signal.aborted) return;
  const intent = deps.intents.get(intentId);
  console.warn(
    '[Recovery] Overwrite %s ended %s%s while %s (intent now %s, fence %s)',
    sanitizeForLog(intentId),
    outcome.state,
    'errorClass' in outcome ? ` with ${outcome.errorClass}` : '',
    step,
    intent?.phase ?? 'unknown',
    intent?.fenceState ?? 'unknown',
  );
}

/** An engine call that threw (a helper that could not start, say) keeps its cause in the log. */
function logEngineThrow(state: PipelineState, what: string, err: unknown): void {
  console.warn('[Recovery] %s for %s failed:', what, sanitizeForLog(state.intent.id), errorMessageForLog(err));
}

/**
 * Stage and verify the point in the separate volume. A wrong key, a missing or
 * corrupt pack, a full disk and unverified metadata all fail here, with the live
 * volume untouched and no container stopped.
 */
async function stagePoint(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  const deps = ctx.deps;
  const stagingVolume = state.intent.stagingVolume;
  if (!stagingVolume) {
    await settleRollback(ctx, state, 'internal');
    return false;
  }
  deps.intents.advance(state.intent.id, 'staging');
  let created;
  try {
    created = await createLabelledVolume(deps.docker, stagingVolume, state.intent.id);
  } catch (err) {
    console.warn('[Recovery] Could not create the staging volume for %s:', sanitizeForLog(state.intent.id), errorMessageForLog(err));
    // A create that failed after Docker made the volume (its answer was lost, or
    // the read-back failed) leaves a volume behind, so it is cleaned up like any
    // other staging failure.
    if (await stagingVolumeGone(deps, state.intent)) {
      deps.intents.advance(state.intent.id, 'rolled_back', { outcomeClass: classifyRecoveryError(err) });
      releaseHolds(deps, state.intent.id);
    } else {
      keepForCleanup(deps, state.intent.id);
    }
    ctx.finish({ state: 'failed', errorClass: classifyRecoveryError(err) });
    return false;
  }
  if (created.labels[HELPER_LABEL_RESTORE_INTENT] !== state.intent.id) {
    await settleRollback(ctx, state, 'identity_unknown');
    return false;
  }
  const point = deps.points.get(state.intent.pointId);
  if (!point || !point.snapshotId) {
    await settleRollback(ctx, state, 'invalid_request');
    return false;
  }
  ctx.onProgress({ operationId: ctx.operationId, phase: 'transferring', filesDone: 0, bytesDone: 0, bytesTotal: null });
  let result;
  try {
    result = await ctx.engine.restore(
      {
        id: state.intent.id,
        operationId: ctx.operationId,
        pointId: point.id,
        repositoryId: ctx.repository.id,
        snapshotId: point.snapshotId,
        target: { mode: 'new_volume', volumeName: stagingVolume },
        pathScope: null,
        phase: 'staging',
        actor: state.intent.actor,
        createdAt: state.intent.createdAt,
      },
      ctx.context,
    );
  } catch (err) {
    logEngineThrow(state, 'Restoring the point into the staging volume', err);
    result = { ok: false as const, errorClass: classifyRecoveryError(err) };
  }
  if (!result.ok) {
    if (await stagingVolumeGone(deps, state.intent)) {
      deps.intents.advance(state.intent.id, 'rolled_back', { outcomeClass: result.errorClass });
      releaseHolds(deps, state.intent.id);
    } else {
      keepForCleanup(deps, state.intent.id);
    }
    ctx.finish(
      result.errorClass === 'interrupted'
        ? { state: 'cancelled' }
        : { state: 'failed', errorClass: result.errorClass },
    );
    return false;
  }
  if (result.evidence.verified === false) {
    if (await stagingVolumeGone(deps, state.intent)) {
      deps.intents.advance(state.intent.id, 'rolled_back', { outcomeClass: 'attributes_not_restored' });
      releaseHolds(deps, state.intent.id);
    } else {
      keepForCleanup(deps, state.intent.id);
    }
    ctx.finish({ state: 'failed', errorClass: 'attributes_not_restored' });
    return false;
  }
  deps.intents.advance(state.intent.id, 'staged_verified', {
    filesRestored: result.evidence.filesRestored,
    bytesRestored: result.evidence.bytesRestored,
    verified: true,
    xattrWarnings: result.evidence.xattrWarnings ?? 0,
  });
  return true;
}

/** The staging volume proved the point; remove it before the workloads stop. */
async function removeStaging(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  const deps = ctx.deps;
  const stagingVolume = state.intent.stagingVolume;
  if (!stagingVolume) return true;
  if (await stagingVolumeGone(deps, state.intent)) return true;
  // The staging volume is a full copy of the point and is still on disk. The
  // intent stays in `staged_verified`, with its holds, so startup reconciliation
  // and a `retry` remove it later; settling now would make it unreachable. No
  // workload was touched.
  keepForCleanup(deps, state.intent.id);
  ctx.finish({ state: 'failed', errorClass: 'cleanup_failed' });
  return false;
}

/**
 * Remove the intent's staging volume and report whether it is gone. A volume
 * that carries another label is not Sencho's to remove and not Sencho's disk, so
 * it counts as gone; one that is in use or whose removal failed is still ours
 * and still holds a copy of the point, and its name is logged for the operator.
 */
async function stagingVolumeGone(
  deps: OverwriteDeps,
  intent: { id: string; stagingVolume: string | null },
): Promise<boolean> {
  if (!intent.stagingVolume) return true;
  const removed = await removeLabelledVolume(deps.docker, intent.stagingVolume, intent.id);
  if (removed === 'removed' || removed === 'missing') return true;
  if (removed === 'not_ours') {
    console.warn(
      '[Recovery] Left %s alone: it does not carry the label of restore %s.',
      sanitizeForLog(intent.stagingVolume),
      sanitizeForLog(intent.id),
    );
    return true;
  }
  console.warn(
    '[Recovery] The staging volume %s of restore %s was not removed (%s). It stays until a retry removes it.',
    sanitizeForLog(intent.stagingVolume),
    sanitizeForLog(intent.id),
    removed,
  );
  return false;
}

/**
 * Leave an intent in the non-terminal phase it is in, with its holds, because its
 * staging volume could not be removed. Such an intent is not terminal, so the
 * reconciler visits it again, and it keeps the target reserved until it settles.
 */
function keepForCleanup(deps: OverwriteDeps, intentId: string, now = Date.now()): void {
  deps.intents.update(intentId, { outcomeClass: 'cleanup_failed' }, now);
}

const UNFINISHED_WORK = {
  start: 'container start',
  file_operation: 'file operation on the directory',
  deploy: 'deploy that can reach the target',
} as const;

/**
 * Record the fence (already recorded at admission, refreshed here) and apply it.
 * A container set that changed since admission aborts before any policy change.
 */
async function fenceWorkloads(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  const deps = ctx.deps;
  // A container whose bind became unreadable since admission throws here; it
  // settles the restore like any other refusal instead of leaving the intent
  // open, which would hold the directory until a restart reconciled it.
  if (!await recheckDependentsOrSettle(ctx, state, { requireStopped: false }, 'Re-checking the dependents before the fence')) return false;
  deps.intents.advance(state.intent.id, 'fenced');
  // From here the workloads are being stopped, so the fence is live: every
  // Sencho path that could start or browse one is refused from this record.
  deps.fence.setFenceState(state.intent.id, 'held');
  // A start that passed its check before the fence was recorded is still on its
  // way, and so may be a stack file operation on the directory or a deploy that
  // reaches the target: the observation below has to see what a start or a deploy
  // brought up, and the pre-restore point and the swap must not run under the file
  // work, so all of it is waited for first.
  const unfinished = await waitForWorkBeforeFence(state.intent);
  // This restore has stopped and re-pinned nothing yet, so an abort from here
  // gives the fence up instead of releasing it: a release would restore the
  // admission-time policies and start members an operator stopped since. The fence
  // goes back to `none`, unless another restore handed a container over meanwhile:
  // it is then kept for that container alone, and the rollback gives it back.
  if (unfinished !== null) {
    console.warn(
      '[Recovery] A %s is still unanswered; refusing the fence on %s.',
      UNFINISHED_WORK[unfinished],
      sanitizeForLog(state.intent.id),
    );
    abandonRestoreFence(state.intent.id);
    await settleRollback(ctx, state, 'fence_unavailable');
    return false;
  }
  let current: OverwriteContainerFact[];
  try {
    current = (await listMountingContainers(deps, targetOfIntent(state.intent))).containers;
  } catch (err) {
    logEngineThrow(state, 'Listing the containers that use the target', err);
    abandonRestoreFence(state.intent.id);
    await settleRollback(ctx, state, classifyRecoveryError(err));
    return false;
  }
  const recorded = new Set(state.members.map((member) => member.containerId));
  if (current.length !== state.members.length || current.some((container) => !recorded.has(container.id))) {
    abandonRestoreFence(state.intent.id);
    await settleRollback(ctx, state, 'dependents_changed');
    return false;
  }
  // Refresh the recorded facts: a container may have restarted since admission,
  // including one a start in flight just brought up.
  deps.fence.recordMembers(state.intent.id, current.map((container) => ({
    containerId: container.id,
    containerName: container.name,
    stackName: container.stack,
    projectName: container.project,
    restartPolicy: container.restartPolicy,
    wasRunning: container.running,
  })));
  state.members = deps.fence.listMembers(state.intent.id);
  try {
    await applyRestoreFence(state.intent.id, deps.docker, state.members);
  } catch (err) {
    console.warn('[Recovery] Could not fence the workloads for %s:', sanitizeForLog(state.intent.id), errorMessageForLog(err));
    await settleRollback(ctx, state, classifyRecoveryError(err));
    return false;
  }
  // Recorded after the fence stopped them: if a member is started and stopped
  // again while the point is read, this time moves even though the final state
  // and the container set look the same. A start time that cannot be read is not
  // proof of anything, so the fence refuses before a point exists.
  try {
    for (const member of state.members) {
      const startedAt = await startedAtFor(deps, member.containerId);
      if (startedAt === null) throw new RecoveryError('identity_unknown');
      state.memberStartedAt.set(member.containerId, startedAt);
    }
  } catch (err) {
    logEngineThrow(state, 'Reading the start time of the fenced containers', err);
    await settleRollback(ctx, state, classifyRecoveryError(err));
    return false;
  }
  deps.intents.advance(state.intent.id, 'protecting');
  return true;
}

/** A complete root point of the target's current generation, taken stopped. */
async function takePreRestorePoint(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  const deps = ctx.deps;
  // The fence stopped the set admission recorded. A container or stack that
  // appeared since must abort before a point exists, or the point would describe
  // a volume whose dependents no longer match what the fence stopped.
  if (!await recheckDependentsOrSettle(
    ctx, state, { requireStopped: true }, 'Re-checking the dependents before the pre-restore point',
  )) return false;
  // The fence is already held, so a store that refuses the row must settle the
  // restore here rather than leave the workloads stopped until reconciliation.
  let point: RecoveryPoint | null = null;
  try {
    point = deps.points.begin({
      kind: 'root',
      storageId: state.storage.id,
      expectedGenerationToken: state.intent.expectedGenerationToken ?? state.storage.generationToken,
      repositoryId: ctx.repository.id,
      trigger: 'pre_restore',
      actor: state.intent.actor,
      sourceOperationId: ctx.operationId,
      sourceNodeKey: deps.ownerNodeKey,
      engineId: RESTIC_ENGINE_ID,
    });
    // Still `protecting`: the point id is evidence for this phase, not a move.
    // Recorded before the hold so a throw cannot leave the hold unreachable.
    deps.intents.update(state.intent.id, { preRestorePointId: point.id });
    deps.points.addHold({ pointId: point.id, holderKind: 'restore_intent', holderRef: state.intent.id });
  } catch (err) {
    logEngineThrow(state, 'Recording the pre-restore point', err);
    if (point) settleFailedPoint(deps, point.id, 'pre_restore_failed');
    await settleRollback(ctx, state, classifyRecoveryError(err));
    return false;
  }
  let result;
  try {
    result = await ctx.engine.createPoint(
      { storage: state.storage, repository: ctx.repository, trigger: 'pre_restore', actor: state.intent.actor, kind: 'root' },
      { ...ctx.context, pointId: point.id },
    );
  } catch (err) {
    logEngineThrow(state, 'Taking the pre-restore point', err);
    result = { ok: false as const, errorClass: classifyRecoveryError(err) };
  }
  if (!result.ok) {
    settleFailedPoint(deps, point.id, result.errorClass);
    // An operator's cancel aborts this capture. That is a stop, not a point that
    // came out incomplete, so it ends `cancelled` like a cancel at any other step.
    if (result.errorClass === 'interrupted') {
      await settleRollback(ctx, state, 'interrupted');
    } else {
      console.warn('[Recovery] The pre-restore point for %s failed with %s.', sanitizeForLog(state.intent.id), result.errorClass);
      await settleRollback(ctx, state, 'pre_restore_failed');
    }
    return false;
  }
  // The fence stopped the workloads admission recorded, but a container that
  // appeared since can still be running while the point is read. The engine's
  // own before/after observation labels `crash_consistent_live` when a container
  // is running at either check, and `unknown` means it could not make the
  // observation; a container that starts and stops between the two checks is
  // caught below. Anything other than `crash_consistent_stopped` is not the
  // stopped copy this step promises, so it is discarded rather than kept beside
  // a rollback that might need it.
  if (result.evidence.consistency !== 'crash_consistent_stopped') {
    console.warn(
      '[Recovery] The pre-restore point for %s was not captured with the workloads proven stopped (%s).',
      sanitizeForLog(state.intent.id),
      result.evidence.consistency,
    );
    settleFailedPoint(deps, point.id, 'pre_restore_failed');
    await settleRollback(ctx, state, 'pre_restore_failed');
    return false;
  }
  // A container that started and stopped between the engine's two observations
  // can be missed by the consistency label. It is still in Docker's container
  // list while it exists, so the set the fence recorded is compared again after
  // the read: a new, removed or running container means the point was not taken
  // with every workload the fence knows about stopped.
  if (!await containersStillFenced(ctx, state)) {
    console.warn(
      '[Recovery] The container set could not be proven unchanged while the pre-restore point for %s was taken; discarding it.',
      sanitizeForLog(state.intent.id),
    );
    settleFailedPoint(deps, point.id, 'pre_restore_failed');
    await settleRollback(ctx, state, 'pre_restore_failed');
    return false;
  }
  // A point with a skipped file, or with anything left out that the operator
  // did not choose to exclude, is not the complete stopped copy this step
  // promises. It is settled failed before it can be stored as complete, so it
  // is never later selectable as a safety copy.
  if (result.evidence.capture.skippedCount > 0
    || result.evidence.exclusions.some((exclusion) => exclusion.reason !== 'policy_excluded')) {
    console.warn(
      '[Recovery] The pre-restore point for %s was not complete (%d skipped).',
      sanitizeForLog(state.intent.id),
      result.evidence.capture.skippedCount,
    );
    settleFailedPoint(deps, point.id, 'pre_restore_failed');
    await settleRollback(ctx, state, 'pre_restore_failed');
    return false;
  }
  try {
    deps.points.finalize(point.id, { status: 'succeeded', evidence: result.evidence });
  } catch (err) {
    // The store refused the terminal write. The fence is already held, so the
    // restore is rolled back here rather than left for reconciliation.
    logEngineThrow(state, 'Finalizing the pre-restore point', err);
    settleFailedPoint(deps, point.id, 'pre_restore_failed');
    await settleRollback(ctx, state, 'pre_restore_failed');
    return false;
  }
  return true;
}

function settleFailedPoint(deps: OverwriteDeps, pointId: string, errorClass: RecoveryErrorClass): void {
  try {
    deps.points.finalize(pointId, { status: 'failed', errorClass });
  } catch (err) {
    console.warn('[Recovery] Could not settle the pre-restore point:', errorMessageForLog(err));
  }
}

/**
 * Whether the container set the fence recorded still mounts the volume, none of
 * it is running, no member's start time moved, and all of that could be read.
 * Used after the point is read, where the engine's own observation can miss a
 * container that started and stopped inside its window but Docker still lists,
 * or a fenced member that was restarted and stopped again.
 */
async function containersStillFenced(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  try {
    const { containers: current } = await listMountingContainers(ctx.deps, targetOfIntent(state.intent));
    const recorded = new Set(state.members.map((member) => member.containerId));
    if (current.length !== state.members.length) return false;
    for (const container of current) {
      if (!recorded.has(container.id) || container.running) return false;
      const startedAt = state.memberStartedAt.get(container.id);
      // A null start time is an unprovable observation, not proof that nothing
      // ran; Docker normally reports one for every container it lists.
      if (startedAt === undefined || startedAt === null) return false;
      if (await startedAtFor(ctx.deps, container.id) !== startedAt) return false;
    }
    return true;
  } catch (err) {
    logEngineThrow(state, 'Re-checking the containers after the pre-restore point', err);
    return false;
  }
}

/** Restore the point inside the target's own work directory. */
async function materializePoint(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  const deps = ctx.deps;
  deps.intents.advance(state.intent.id, 'materializing');
  const point = deps.points.get(state.intent.pointId);
  if (!point || !point.snapshotId || !state.intent.targetVolume) {
    await settleRollback(ctx, state, 'invalid_request');
    return false;
  }
  let result;
  try {
    const hostRoot = await intentHostRoot(deps, state.intent, ctx.operationId);
    result = await ctx.engine.restore(
      {
        id: state.intent.id,
        operationId: ctx.operationId,
        pointId: point.id,
        repositoryId: ctx.repository.id,
        snapshotId: point.snapshotId,
        target: {
          hostRoot,
          mode: 'staged_overwrite',
          storageId: state.storage.id,
          expectedGenerationToken: state.intent.expectedGenerationToken ?? state.storage.generationToken,
          workDir: state.workDir,
          volumeName: state.intent.targetVolume,
        },
        pathScope: null,
        phase: 'materializing',
        actor: state.intent.actor,
        createdAt: state.intent.createdAt,
      },
      ctx.context,
    );
  } catch (err) {
    logEngineThrow(state, 'Copying the point into the volume', err);
    result = { ok: false as const, errorClass: classifyRecoveryError(err) };
  }
  if (!result.ok) {
    await settleRollback(ctx, state, result.errorClass);
    return false;
  }
  if (result.evidence.verified === false) {
    await settleRollback(ctx, state, 'attributes_not_restored');
    return false;
  }
  deps.intents.update(state.intent.id, {
    filesRestored: result.evidence.filesRestored,
    bytesRestored: result.evidence.bytesRestored,
    verified: true,
    xattrWarnings: result.evidence.xattrWarnings ?? 0,
  });
  return true;
}

/** Prepare, re-check, commit, clean up and release. */
async function swapAndCleanup(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  const deps = ctx.deps;
  const volumeName = state.intent.targetVolume ?? '';
  let hostRoot: ProvenHostRoot | undefined;
  try {
    hostRoot = await intentHostRoot(deps, state.intent, ctx.operationId);
  } catch (err) {
    logEngineThrow(state, 'Proving the directory before the swap', err);
    await settleRollback(ctx, state, 'identity_unknown');
    return false;
  }
  const prepared = await runSwapStep({
    runner: deps.runner(),
    operationId: ctx.operationId,
    volumeName,
    hostRoot,
    intentId: state.intent.id,
    action: 'prepare',
    signal: ctx.context.signal,
  });
  if (!prepared.ok || prepared.report?.status !== 'planned') {
    const failure = prepared.errorClass === 'interrupted' || prepared.errorClass === 'identity_unknown'
      ? prepared.errorClass
      : 'node_error';
    await settleRollback(ctx, state, failure);
    return false;
  }
  deps.intents.advance(state.intent.id, 'swapping');

  if (!await recheckDependentsOrSettle(
    ctx, state, { requireStopped: true }, 'Re-checking the dependents before the swap',
  )) return false;

  const committed = await runSwapStep({
    runner: deps.runner(),
    operationId: ctx.operationId,
    volumeName,
    hostRoot,
    intentId: state.intent.id,
    action: 'commit',
    signal: ctx.context.signal,
  });
  let finalStatus = await readSwapStatus(ctx, volumeName, state.intent.id, committed.report?.status ?? null, hostRoot);
  if (finalStatus === 'metadata_pending') {
    // Every entry moved but the journal never recorded the commit, so the root
    // metadata is not proven. One more commit finishes it; it is idempotent.
    await runSwapStep({
      runner: deps.runner(),
      operationId: ctx.operationId,
      volumeName,
      hostRoot,
      intentId: state.intent.id,
      action: 'commit',
      signal: ctx.context.signal,
    });
    finalStatus = await readSwapStatus(ctx, volumeName, state.intent.id, null, hostRoot);
  }
  if (finalStatus !== 'swapped') {
    if (finalStatus === 'inconsistent') {
      deps.intents.advance(state.intent.id, 'completion_unknown', { outcomeClass: 'identity_unknown' });
      ctx.finish({ state: 'completion_unknown' });
      return false;
    }
    await settleRollback(ctx, state, committed.errorClass === 'interrupted' ? 'interrupted' : 'node_error');
    return false;
  }
  deps.intents.advance(state.intent.id, 'swapped');

  // The originals are deleted before any workload restarts: some engines treat
  // an unknown directory in their data root as data.
  const cleaned = await runClosingSwapStep({
    runner: deps.runner(),
    operationId: ctx.operationId,
    volumeName,
    hostRoot,
    intentId: state.intent.id,
    action: 'cleanup',
    signal: ctx.context.signal,
  });
  if (!cleaned.ok) {
    deps.intents.update(state.intent.id, { outcomeClass: 'cleanup_failed' });
    ctx.finish({ state: 'partial', errorClass: 'cleanup_failed' });
    return false;
  }

  const released = await releaseAfterCommit(ctx, state);
  // The data is committed either way. A fence that could not be released is
  // still held, so the intent says so rather than clearing the class, and the
  // volume stays reserved until a retry or the next boot releases it.
  deps.intents.advance(state.intent.id, 'committed', { outcomeClass: released ? null : 'fence_unavailable' });
  releaseHolds(deps, state.intent.id);
  ctx.finish(released ? { state: 'succeeded' } : { state: 'partial', errorClass: 'fence_unavailable' });
  return released;
}

async function readSwapStatus(
  ctx: OverwriteRunContext,
  volumeName: string,
  intentId: string,
  fallback: SwapStatus | null,
  hostRoot?: ProvenHostRoot,
): Promise<SwapStatus> {
  const status = await runSwapStep({
    runner: ctx.deps.runner(),
    operationId: ctx.operationId,
    volumeName,
    hostRoot,
    intentId,
    action: 'status',
  });
  return status.report?.status ?? fallback ?? 'inconsistent';
}

async function releaseAfterCommit(ctx: OverwriteRunContext, state: PipelineState): Promise<boolean> {
  try {
    await releaseRestoreFence(state.intent.id, ctx.deps.docker, { restart: true, nodeId: ctx.deps.nodeId });
    return true;
  } catch (err) {
    console.warn(
      '[Recovery] The fence on %s could not be released:',
      sanitizeForLog(state.intent.targetVolume ?? ''),
      errorMessageForLog(err),
    );
    return false;
  }
}

/**
 * Roll a pre-commit intent back: undo the journal, remove the staging volume,
 * release the fence, then settle the intent and the operation. The workloads are
 * restarted only when the volume is proven to hold the original entries. An
 * intent whose staging volume is still on disk before the fence is not settled:
 * it stays open for the next pass, and the operation reports its own failure.
 */
async function settleRollback(
  ctx: OverwriteRunContext,
  state: PipelineState,
  errorClass: RecoveryErrorClass,
): Promise<void> {
  const outcome = await rollbackIntent(ctx.deps, state.intent.id);
  // `cleanup_pending` means the live volume is as it was and only the staging
  // volume is left, so the operation reports its own failure.
  if (outcome === 'unknown') {
    ctx.finish({ state: 'completion_unknown' });
    return;
  }
  ctx.finish(errorClass === 'interrupted' ? { state: 'cancelled' } : { state: 'failed', errorClass });
}

/**
 * Keep the intent where the journal left it, and record why. Called from the
 * live pipeline and from `retry`, so it is idempotent: re-running it on an
 * intent that is already `completion_unknown` only refreshes the class.
 */
function markUnknown(
  deps: OverwriteDeps,
  intent: RestoreIntentRecord,
  outcomeClass: RecoveryErrorClass,
  now = Date.now(),
): void {
  if (intent.phase === 'completion_unknown') {
    deps.intents.update(intent.id, { outcomeClass }, now);
    return;
  }
  deps.intents.advance(intent.id, 'completion_unknown', { outcomeClass }, now);
}

/**
 * Run `rollback` or `cleanup`, the two steps that end by removing the work
 * directory and its journal. The helper removes it before its closing syncs, so
 * a step that reports a failure may already have done all of its work, and with
 * the journal gone nothing could ever prove the volume again: an intent parked
 * `completion_unknown` would read an absent journal as unproven on every retry.
 * An absent journal after a failed step is that step having finished, so it is
 * taken as done and the answer is the status read, not the failed run's. Any
 * other answer keeps the failure.
 */
async function runClosingSwapStep(
  input: Parameters<typeof runSwapStep>[0] & { action: 'rollback' | 'cleanup' },
): Promise<SwapRunResult> {
  const result = await runSwapStep(input);
  if (result.ok) return result;
  const after = await runSwapStep({ ...input, action: 'status' });
  if (after.ok && after.report?.status === 'absent') {
    console.warn(
      '[Recovery] Swap helper %s for %s reported a failure after it removed the work directory; taking it as done.',
      input.action,
      sanitizeForLog(input.intentId),
    );
    return after;
  }
  return result;
}

/** `cleanup_pending`: rolled back, but the staging volume is still on disk, so the intent stays open. */
type RollbackOutcome = 'rolled_back' | 'unknown' | 'cleanup_pending';

/** Shared by the live pipeline, reconciliation and the resolve retry. */
export async function rollbackIntent(deps: OverwriteDeps, intentId: string): Promise<RollbackOutcome> {
  const intent = deps.intents.get(intentId);
  if (!intent || !intent.targetVolume) return 'unknown';
  // Only these phases can have a work directory or a journal to undo. Before
  // materializing nothing was written into the live volume at all.
  const swapMayHaveRun = intent.phase === 'materializing'
    || intent.phase === 'swapping'
    || intent.phase === 'swapped';
  if (swapMayHaveRun) {
    let hostRoot: ProvenHostRoot | undefined;
    try {
      hostRoot = await intentHostRoot(deps, intent, `overwrite-rollback-${intentId}`);
    } catch (err) {
      // A directory that cannot be proven is never written: the rollback waits.
      console.warn('[Recovery] Could not prove the directory of restore %s for a rollback:', sanitizeForLog(intentId), errorMessageForLog(err));
      deps.intents.advance(intentId, 'completion_unknown', { outcomeClass: 'identity_unknown' });
      return 'unknown';
    }
    const swap = await runClosingSwapStep({
      runner: deps.runner(),
      operationId: `overwrite-rollback-${intentId}`,
      volumeName: intent.targetVolume,
      hostRoot,
      intentId,
      action: 'rollback',
    });
    if (!swap.ok) {
      deps.intents.advance(intentId, 'completion_unknown', { outcomeClass: 'identity_unknown' });
      return 'unknown';
    }
  }
  // The staging volume is removed before the fence goes up, so past that point a
  // leftover is not something the intent can wait on: the swap journal is gone and
  // a later pass would read the missing journal as an unproven state. It is still
  // removed here when it somehow exists, and its name is logged when it is not.
  const stagingOwed = PRE_FENCE_PHASES.includes(intent.phase);
  const stagingGone = (await stagingVolumeGone(deps, intent)) || !stagingOwed;
  const released = await releaseFence(deps, intentId, true);
  if (!stagingGone) {
    keepForCleanup(deps, intentId);
    return released ? 'cleanup_pending' : 'unknown';
  }
  try {
    deps.intents.advance(intentId, 'rolled_back', { outcomeClass: released ? null : 'fence_unavailable' });
  } catch (err) {
    // A phase that already settled is not an error on a retry.
    console.warn('[Recovery] Restore intent %s could not settle rolled_back:', sanitizeForLog(intentId), errorMessageForLog(err));
  }
  releaseHolds(deps, intentId);
  return released ? 'rolled_back' : 'unknown';
}

/** A settled intent stops reporting `fence_unavailable` once its fence is released. */
function clearFenceOutcome(deps: OverwriteDeps, intent: RestoreIntentRecord): void {
  if (intent.outcomeClass === 'fence_unavailable') deps.intents.update(intent.id, { outcomeClass: null });
}

async function releaseFence(deps: OverwriteDeps, intentId: string, restart: boolean): Promise<boolean> {
  const intent = deps.intents.get(intentId);
  if (!intent) return false;
  if (intent.fenceState === 'none' || intent.fenceState === 'released') return true;
  try {
    await releaseRestoreFence(intentId, deps.docker, { restart, nodeId: deps.nodeId });
    return true;
  } catch (err) {
    console.warn('[Recovery] Could not release the restore fence on intent %s:', sanitizeForLog(intentId), errorMessageForLog(err));
    return false;
  }
}

/**
 * Drop both holds an intent owns. The row is re-read rather than taken from the
 * caller's snapshot: the pre-restore point is recorded mid-pipeline, so a
 * snapshot taken at the start would leave its hold behind forever.
 */
function releaseHolds(deps: OverwriteDeps, intentId: string): void {
  try {
    const intent = deps.intents.get(intentId);
    if (!intent) return;
    deps.points.removeHold({ pointId: intent.pointId, holderKind: 'restore_intent', holderRef: intentId });
    if (intent.preRestorePointId) {
      deps.points.removeHold({ pointId: intent.preRestorePointId, holderKind: 'restore_intent', holderRef: intentId });
    }
  } catch (err) {
    console.warn('[Recovery] Could not release the restore holds on %s:', sanitizeForLog(intentId), errorMessageForLog(err));
  }
}

/** Whether the dependents changed since the fence, and whether any is running. */
async function recheckDependents(
  ctx: OverwriteRunContext,
  state: PipelineState,
  options: { requireStopped: boolean },
): Promise<'ok' | 'changed' | 'unknown'> {
  // The stacks are listed again: one created since admission counts too.
  const deps = { ...ctx.deps, knownStackNames: await knownStacksFor(ctx.deps.nodeId) };
  const volumeName = state.intent.targetVolume ?? '';
  const target = targetOfIntent(state.intent);
  const source = target.kind === 'named_volume' ? await inspectVolumeSource(deps.docker, volumeName) : null;
  const resolution: DependentResolution & Partial<FsDependentResolution> = target.kind === 'named_volume'
    ? await resolveVolumeDependents({
      nodeId: deps.nodeId,
      ownerNodeKey: deps.ownerNodeKey,
      knownStackNames: deps.knownStackNames,
      volumeName,
      volumeLabels: source?.labels ?? {},
      render: true,
      docker: deps.docker,
    })
    : await resolveFsRootDependents({
      nodeId: deps.nodeId,
      storageKey: state.storage.storageKey,
      knownStackNames: deps.knownStackNames,
      root: target.location,
      render: true,
      docker: deps.docker,
      environment: await readFsRootEnvironment(deps.nodeId, deps.docker),
    });
  if (resolution.volumesUnlisted) return 'unknown';
  if (resolution.kind === 'unrenderable') return 'changed';
  // An unowned container the admission accepted is already a fence member: the
  // set comparison below is what proves it is still the same one. A container
  // that started depending on the directory since admission is not recorded,
  // so the comparison refuses it.
  const { containers: current } = await listMountingContainers(deps, target);
  const recorded = new Set(state.members.map((member) => member.containerId));
  if (current.length !== state.members.length) return 'changed';
  if (current.some((container) => !recorded.has(container.id))) return 'changed';
  if (options.requireStopped && current.some((container) => container.running)) return 'changed';
  // A dependent is a stack whose model declares the volume, and a stack that was
  // taken down still does. It has no fence member, so the set to compare with is
  // the one admission recorded (every declaring stack), plus the stacks of the
  // containers the fence owns. A stack that appeared after admission is in
  // neither, and that is what aborts here. A stack recorded as only closed to a
  // deploy may stay as it was; one that now declares the target counts as new.
  const lockOnlyStacks = new Set<string>(state.intent.lockOnlyStacks);
  const recordedStacks = new Set<string>(state.intent.dependentStacks.filter((stackName) => !lockOnlyStacks.has(stackName)));
  for (const member of state.members) {
    if (member.stackName !== null) recordedStacks.add(member.stackName);
  }
  if (resolution.dependents.some((dependent) => !recordedStacks.has(dependent.stackName))) return 'changed';
  if (resolution.uncomparedStacks?.some((stackName) => !recordedStacks.has(stackName) && !lockOnlyStacks.has(stackName))) return 'changed';
  try {
    const live = target.kind === 'named_volume'
      ? await probeGenerationToken({
        runner: deps.runner(),
        operationId: ctx.operationId,
        volumeName,
        createdAt: source?.createdAt ?? null,
      })
      : (await proveHostRoot({
        runner: deps.runner(),
        operationId: ctx.operationId,
        senchoPath: target.location.senchoPath,
        hostPath: target.location.hostPath,
        followSenchoPath: true,
      })).generationToken;
    if (live !== state.intent.expectedGenerationToken) return 'unknown';
  } catch {
    // A token that cannot be read proves nothing; the caller settles unknown.
    return 'unknown';
  }
  return 'ok';
}

/**
 * Every recheck shares one rule: a recheck that cannot answer must not escape
 * the pipeline, because only reconciliation would then settle the intent (and,
 * after the fence, release the stopped workloads). A throw, a changed set and an
 * unknown generation all settle the restore the same way an ordinary refusal does.
 */
async function recheckDependentsOrSettle(
  ctx: OverwriteRunContext,
  state: PipelineState,
  options: { requireStopped: boolean },
  step: string,
): Promise<boolean> {
  let dependency: 'ok' | 'changed' | 'unknown';
  try {
    // The re-check renders the dependent stacks while this restore's fence is
    // held and before its swap: run as the fence's owner, so its own fence
    // does not refuse those renders (another restore's still does).
    dependency = await runAsFenceOwner(ctx.intentId, () => recheckDependents(ctx, state, options));
  } catch (err) {
    logEngineThrow(state, step, err);
    await settleRollback(ctx, state, classifyRecoveryError(err));
    return false;
  }
  if (dependency === 'ok') return true;
  await settleRollback(ctx, state, dependency === 'changed' ? 'dependents_changed' : 'identity_unknown');
  return false;
}

// --- Reconciliation and resolve --------------------------------------------

export interface OverwriteReconciliation {
  rolledBack: number;
  committed: number;
  unknown: number;
}

/**
 * Settle every overwrite a previous process left open. The direction is decided
 * by the journal, never only by how far a phase name got: a `swapping` intent
 * whose journal says `swapped` is rolled forward.
 */
export async function reconcileOverwriteIntentsAtStartup(
  deps: OverwriteDeps,
  now = Date.now(),
): Promise<OverwriteReconciliation> {
  const result: OverwriteReconciliation = { rolledBack: 0, committed: 0, unknown: 0 };
  const visited = new Set<string>();
  for (const intent of deps.intents.listUnsettled('staged_overwrite')) {
    visited.add(intent.id);
    const outcome = await reconcileOverwriteIntent(deps, intent, now);
    if (outcome === 'rolled_back') result.rolledBack += 1;
    else if (outcome === 'committed') result.committed += 1;
    else result.unknown += 1;
  }
  // A release that failed after the intent settled leaves a durable fence with
  // no unsettled row. It is still a fence: release it here, restarting what was
  // running, or the volume stays closed to every workload.
  for (const intent of deps.intents.listWithLiveFence('staged_overwrite')) {
    // Only a settled intent is released here. One that is still open (an unproven
    // swap, a leftover work directory) keeps its fence until the operator decides:
    // restarting its workloads would start them on data nobody has proven.
    if (intent.phase !== 'committed' && intent.phase !== 'rolled_back') {
      // The pass above counted every intent it visited. One it did not (parked
      // at `completion_unknown` with its fence held) is still an open restore.
      if (!visited.has(intent.id)) result.unknown += 1;
      continue;
    }
    const released = await releaseFence(deps, intent.id, true);
    if (released) {
      clearFenceOutcome(deps, intent);
      deps.points.removeHold({ pointId: intent.pointId, holderKind: 'restore_intent', holderRef: intent.id });
      if (intent.preRestorePointId) {
        deps.points.removeHold({
          pointId: intent.preRestorePointId, holderKind: 'restore_intent', holderRef: intent.id,
        });
      }
    } else if (!visited.has(intent.id)) {
      // A restore the pass above settled and counted is not counted again.
      result.unknown += 1;
    }
  }
  return result;
}

/**
 * One intent. Idempotent: the resolve route re-runs exactly this.
 *
 * Once the fence has been released (or its release failed part way) the workloads
 * may be running again: the operator starts them after `release_fence`, and boot
 * runs with whatever they started. No step here may then move data under them. A
 * rollback would take their writes back out of the volume and apply the old root
 * metadata over theirs, and a commit would write the new root metadata over theirs.
 * What the journal already proves committed is still finished (the hidden work
 * directory, which no workload depends on, is removed), a restore stopped before
 * the swap whose journal is gone is settled without a data step, and everything
 * else answers `unknown` without moving data or applying metadata.
 */
export async function reconcileOverwriteIntent(
  deps: OverwriteDeps,
  intent: RestoreIntentRecord,
  now = Date.now(),
): Promise<'rolled_back' | 'committed' | 'unknown'> {
  if (intent.targetMode !== 'staged_overwrite') return 'unknown';
  // Settled is settled: a retry answers the same ending and touches nothing.
  if (intent.phase === 'committed') return 'committed';
  if (intent.phase === 'rolled_back') return 'rolled_back';
  const volumeName = intent.targetVolume;
  if (!volumeName) {
    markUnknown(deps, intent, 'identity_unknown', now);
    return 'unknown';
  }

  /**
   * A host directory is proven again before any step touches it. A proof that
   * cannot run (Sencho's mounts unreadable, no helper) or that answers a
   * different directory both leave the fence held and the intent unknown, and a
   * `retry` proves it again.
   */
  const proveTarget = async (): Promise<{ ok: true; hostRoot: ProvenHostRoot | undefined } | { ok: false }> => {
    try {
      return { ok: true, hostRoot: await intentHostRoot(deps, intent, `overwrite-reconcile-${intent.id}`) };
    } catch (err) {
      console.warn('[Recovery] Could not prove the directory of restore %s:', sanitizeForLog(intent.id), errorMessageForLog(err));
      return { ok: false };
    }
  };

  if (PRE_FENCE_PHASES.includes(intent.phase)) {
    // Nothing in the live volume has moved. Remove the staging volume if it is
    // ours and unused, and leave the workloads exactly as they were. A fence that
    // was recorded but never applied is released here too, which is a no-op on
    // a container that was never stopped.
    const stagingGone = await stagingVolumeGone(deps, intent);
    const released = await releaseFence(deps, intent.id, true);
    // An open staging volume wins over the fence: the phase stays reachable, so
    // the next pass retries both.
    if (!stagingGone) {
      keepForCleanup(deps, intent.id, now);
      return 'unknown';
    }
    return settleProven(deps, intent, 'rolled_back', released, now);
  }

  if (FENCED_PHASES.includes(intent.phase)) {
    // Nothing was renamed yet.
    const proven = await proveTarget();
    if (!proven.ok) {
      markUnknown(deps, intent, 'identity_unknown', now);
      return 'unknown';
    }
    const hostRoot = proven.hostRoot;
    if (workloadsMayRunNow(deps, intent)) {
      // A rollback that released its fence and did not settle (its staging volume was
      // still in use, or the process died): the workloads may be running, so the
      // journal is only read. With it gone the rollback finished and nothing in the
      // live volume ever moved; with it still there nothing may move now, and the
      // intent is parked so the volume is not held by a phase nobody visits.
      const read = await runSwapStep({
        runner: deps.runner(),
        operationId: `overwrite-reconcile-${intent.id}`,
        volumeName,
        hostRoot,
        intentId: intent.id,
        action: 'status',
      });
      // A helper that cannot answer proves nothing either way: the intent is left as it
      // is for the next pass, and only a journal that is really there parks it.
      if (!read.report) return 'unknown';
      if (read.report.status !== 'absent') {
        refuseUnderWorkloads(intent, 'roll back');
        markUnknown(deps, intent, 'identity_unknown', now);
        return 'unknown';
      }
    } else {
      // The workloads are stopped.
      const rollback = await runClosingSwapStep({
        runner: deps.runner(),
        operationId: `overwrite-reconcile-${intent.id}`,
        volumeName,
        hostRoot,
        intentId: intent.id,
        action: 'rollback',
      });
      if (!rollback.ok) {
        markUnknown(deps, intent, 'identity_unknown', now);
        return 'unknown';
      }
    }
    const stagingGone = await stagingVolumeGone(deps, intent);
    const released = await releaseFence(deps, intent.id, true);
    if (!stagingGone) {
      keepForCleanup(deps, intent.id, now);
      return 'unknown';
    }
    return settleProven(deps, intent, 'rolled_back', released, now);
  }

  // swapping, swapped: the journal decides.
  const provenForSwap = await proveTarget();
  if (!provenForSwap.ok) {
    // A `swapped` intent keeps its phase: the journal's commit marker was read,
    // and a directory that cannot be proven now does not undo that.
    if (intent.phase !== 'swapped') markUnknown(deps, intent, 'identity_unknown', now);
    return 'unknown';
  }
  const hostRoot = provenForSwap.hostRoot;
  const status = await runSwapStep({
    runner: deps.runner(),
    operationId: `overwrite-reconcile-${intent.id}`,
    volumeName,
    hostRoot,
    intentId: intent.id,
    action: 'status',
  });
  const swapStatus = status.report?.status ?? null;
  // Read after the helper answered: a `release_fence` that landed meanwhile counts.
  const workloadsMayRun = workloadsMayRunNow(deps, intent);
  if (swapStatus === 'absent' && intent.phase === 'swapped') {
    // Cleanup only removes the work directory after the journal says the swap
    // committed, so an absent journal on a `swapped` intent means the clean-up
    // finished and the process died before the fence was released. There is
    // nothing left to move, and the data is proven: finish the release.
    const released = await releaseFence(deps, intent.id, true);
    return settleProven(deps, intent, 'committed', released, now);
  }
  if (swapStatus === null || swapStatus === 'inconsistent' || swapStatus === 'absent') {
    // A `swapped` phase was reached on the journal's commit marker, and a volume a
    // workload has written to since (or a helper that cannot answer) does not undo
    // that. The intent keeps its phase and class, so it still owns the volume and
    // the originals it has left are still owed.
    if (intent.phase === 'swapped') return 'unknown';
    markUnknown(deps, intent, 'identity_unknown', now);
    return 'unknown';
  }
  if (swapStatus === 'swapped' || swapStatus === 'metadata_pending') {
    // Roll forward: finish the commit (idempotent: it applies the root metadata and
    // writes the marker), delete the work directory, then release the fence and
    // restart what was running. A pending commit is not a committed swap, but the
    // entries have all moved, so forward is the only direction that cannot lose
    // them. With workloads possibly running the commit is not run: a `swapped`
    // journal has its marker and the helper's commit would change nothing, and a
    // `metadata_pending` one cannot be finished without writing the root metadata
    // over what the workloads set.
    if (workloadsMayRun && swapStatus === 'metadata_pending') return refuseUnderWorkloads(intent, 'finish committing');
    const commit = workloadsMayRun
      ? { ok: true }
      : await runSwapStep({
        runner: deps.runner(),
        operationId: `overwrite-reconcile-${intent.id}`,
        volumeName,
        hostRoot,
        intentId: intent.id,
        action: 'commit',
      });
    if (!commit.ok) {
      markUnknown(deps, intent, 'integrity_mismatch', now);
      return 'unknown';
    }
    if (intent.phase === 'swapping') deps.intents.advance(intent.id, 'swapped', {}, now);
    const cleaned = await runClosingSwapStep({
      runner: deps.runner(),
      operationId: `overwrite-reconcile-${intent.id}`,
      volumeName,
      hostRoot,
      intentId: intent.id,
      action: 'cleanup',
    });
    if (!cleaned.ok) {
      deps.intents.update(intent.id, { outcomeClass: 'cleanup_failed' }, now);
      return 'unknown';
    }
    const released = await releaseFence(deps, intent.id, true);
    if (!released) {
      const current = deps.intents.get(intent.id);
      if (current?.phase === 'swapped') {
        // The data is committed and cleaned; only the fence is left. Keeping the
        // phase lets a retry finish it instead of pinning it as unknown.
        deps.intents.update(intent.id, { outcomeClass: 'fence_unavailable' }, now);
      } else {
        markUnknown(deps, intent, 'fence_unavailable', now);
      }
      return 'unknown';
    }
    deps.intents.advance(intent.id, 'committed', { outcomeClass: null }, now);
    releaseHolds(deps, intent.id);
    return 'committed';
  }

  // The journal says the swap did not commit. Roll the originals back.
  if (workloadsMayRun) return refuseUnderWorkloads(intent, 'roll back');
  const rollback = await runClosingSwapStep({
    runner: deps.runner(),
    operationId: `overwrite-reconcile-${intent.id}`,
    volumeName,
    hostRoot,
    intentId: intent.id,
    action: 'rollback',
  });
  if (!rollback.ok) {
    markUnknown(deps, intent, 'identity_unknown', now);
    return 'unknown';
  }
  const released = await releaseFence(deps, intent.id, true);
  return settleProven(deps, intent, 'rolled_back', released, now);
}

/**
 * Whether the workloads may be running: the fence was released, or its release
 * started and did not finish. Read from the row, not from the caller's snapshot,
 * so a `release_fence` that landed while a helper step was running counts.
 */
function workloadsMayRunNow(deps: OverwriteDeps, intent: RestoreIntentRecord): boolean {
  const state = (deps.intents.get(intent.id) ?? intent).fenceState;
  return state === 'released' || state === 'release_failed';
}

/** A step that would move data refuses when the workloads may be running: the intent stays as it is. */
function refuseUnderWorkloads(intent: RestoreIntentRecord, step: string): 'unknown' {
  console.warn(
    '[Recovery] Restore %s will not %s: its fence is released, so its workloads may be running. Restore again from a point to replace the volume.',
    sanitizeForLog(intent.id),
    step,
  );
  return 'unknown';
}

/**
 * Settle an intent whose data is proven (the journal or the phase says which
 * way it went). A fence that could not be released is not a reason to call the
 * data unknown: the intent settles with `fence_unavailable`, the volume stays
 * reserved and closed to workloads while the fence is held, and a later release
 * (boot or `retry`) clears the class. This is the same ending the live pipeline
 * records for the same state.
 */
function settleProven(
  deps: OverwriteDeps,
  intent: RestoreIntentRecord,
  phase: 'committed' | 'rolled_back',
  released: boolean,
  now: number,
): 'committed' | 'rolled_back' {
  deps.intents.advance(intent.id, phase, { outcomeClass: released ? null : 'fence_unavailable' }, now);
  releaseHolds(deps, intent.id);
  return phase;
}

/**
 * How the operation of an overwrite that reads `completion_unknown` ends, once the
 * intent's own reconciliation has proven the data. `null` while the data is not
 * proven or the fence is still held over a rolled back volume: the operation then
 * keeps reading `completion_unknown` and its lock stays stale.
 *
 * A committed swap is `succeeded`, or `partial` while its clean-up or fence
 * release is owed, as the live pipeline reports it. A rollback is `failed` with
 * the class `interrupted` in every case, because the operation lost the process
 * that would have named a real class (the live pipeline reports `cancelled` or the
 * failing class for a rollback it ran itself, and that ending is never rewritten).
 */
export function overwriteEndingFor(
  intent: Pick<RestoreIntentRecord, 'phase' | 'outcomeClass'>,
): Exclude<OperationFinish, { state: 'completion_unknown' }> | null {
  const fenceOwed = intent.outcomeClass === 'fence_unavailable';
  switch (intent.phase) {
    case 'committed':
      return fenceOwed ? { state: 'partial', errorClass: 'fence_unavailable' } : { state: 'succeeded' };
    case 'rolled_back':
      return fenceOwed ? null : { state: 'failed', errorClass: 'interrupted' };
    case 'swapped':
      // The journal proved the swap committed; only a clean-up or a release is owed.
      if (intent.outcomeClass === 'cleanup_failed') return { state: 'partial', errorClass: 'cleanup_failed' };
      return fenceOwed ? { state: 'partial', errorClass: 'fence_unavailable' } : null;
    default:
      return null;
  }
}

/**
 * Bring the operation of every overwrite that reads `completion_unknown` (parked
 * by boot, or ended so by the live pipeline) in line with what its intent has
 * proven since. Idempotent, and a no-op for an intent that is still open. One
 * intent that cannot be settled is logged and does not stop the others.
 */
export function settleInterruptedOverwriteOperations(
  intents: Pick<RestoreIntentStore, 'listWithInterruptedOperation' | 'get'>,
  operations: Pick<RecoveryOperationStore, 'settleReconciled'>,
  intentId?: string,
): number {
  let candidates: RestoreIntentRecord[];
  if (intentId) {
    const intent = intents.get(intentId);
    candidates = intent ? [intent] : [];
  } else {
    candidates = intents.listWithInterruptedOperation('staged_overwrite');
  }
  let settled = 0;
  for (const intent of candidates) {
    if (!intent.operationId) continue;
    const ending = overwriteEndingFor(intent);
    if (!ending) continue;
    try {
      const stored = operations.settleReconciled(intent.operationId, ending);
      if (stored.state === ending.state) settled += 1;
    } catch (err) {
      console.warn('[Recovery] Could not settle the operation of restore %s:', sanitizeForLog(intent.id), errorMessageForLog(err));
    }
  }
  return settled;
}

export type ResolveAction = 'retry' | 'release_fence';

/**
 * The operator's answer to an overwrite that did not settle.
 *
 * `retry` re-runs the reconciler, which is idempotent; once the fence is released
 * it only finishes a swap the journal proves committed. `release_fence` is the
 * explicit acceptance of the volume as it now is: it restores the recorded
 * restart policies, starts nothing, and leaves the intent `completion_unknown`
 * unless the journal proves the data committed.
 */
export async function resolveOverwriteIntent(
  deps: OverwriteDeps,
  input: { intentId: string; action: ResolveAction },
): Promise<{ outcome: 'rolled_back' | 'committed' | 'unknown' | 'fence_released' }> {
  const intent = deps.intents.get(input.intentId);
  if (!intent || intent.targetMode !== 'staged_overwrite') throw new RecoveryError('invalid_request');
  if (input.action === 'retry') {
    if (intent.phase === 'committed' || intent.phase === 'rolled_back') {
      // The data is settled; the only thing a retry can still finish is a fence a
      // failed release left behind, and that never starts a workload on unproven
      // data by itself (the release restarts only what the record says ran).
      if (intent.fenceState === 'held' || intent.fenceState === 'release_failed') {
        const released = await releaseFence(deps, intent.id, true);
        if (!released) throw new RecoveryError('fence_unavailable');
        clearFenceOutcome(deps, intent);
      }
      return { outcome: intent.phase === 'committed' ? 'committed' : 'rolled_back' };
    }
    return { outcome: await reconcileOverwriteIntent(deps, intent) };
  }
  if (intent.phase === 'committed' || intent.phase === 'rolled_back') throw new RecoveryError('invalid_request');
  // Until the fence is held nothing was stopped, so there is nothing to release, and
  // accepting the volume here would leave the staging volume with no owner.
  if (intent.fenceState === 'none' && (PRE_FENCE_PHASES.includes(intent.phase) || FENCED_PHASES.includes(intent.phase))) {
    throw new RecoveryError('invalid_request', {
      reason: 'no_fence',
      detail: 'This restore never stopped a workload, so there is no fence to release. Retry it to finish its clean-up.',
    });
  }
  // Once the fence has been released, the workloads may be running again, so no
  // reconciliation step may move data under them.
  if (intent.fenceState === 'released') {
    if (intent.phase === 'swapped' && intent.outcomeClass === 'cleanup_failed') {
      throw new RecoveryError('invalid_request', {
        reason: 'fence_released',
        detail: 'The fence is already released, but the originals are still in the volume. Retry this restore to remove them.',
      });
    }
    throw new RecoveryError('invalid_request', {
      reason: 'fence_released',
      detail: 'The fence on this restore has been released, so it can no longer roll forward or back. Restore again from a point if you need different data.',
    });
  }
  const released = await releaseFence(deps, intent.id, false);
  if (!released) throw new RecoveryError('fence_unavailable');

  // Acceptance changes who runs the workloads, not what the data is. Only the
  // journal can prove the swap committed; anything else stays unknown.
  let hostRoot: ProvenHostRoot | undefined;
  let proven = true;
  try {
    hostRoot = await intentHostRoot(deps, intent, `overwrite-resolve-${intent.id}`);
  } catch (err) {
    // An unproven directory is not read: its journal stays unknown.
    console.warn('[Recovery] Could not prove the directory of restore %s:', sanitizeForLog(intent.id), errorMessageForLog(err));
    proven = false;
  }
  const status = intent.targetVolume && proven
    ? (await runSwapStep({
        runner: deps.runner(),
        operationId: `overwrite-resolve-${intent.id}`,
        volumeName: intent.targetVolume,
        hostRoot,
        intentId: intent.id,
        action: 'status',
      })).report?.status ?? null
    : null;
  if (status === 'swapped' && intent.phase === 'swapped' && intent.targetVolume) {
    // `committed` is terminal, and nothing visits a settled intent again, so it
    // is reached only once the work directory (a full copy of the data this
    // overwrite replaced) is gone. The journal says the swap committed, which is
    // what `cleanup` needs. If it cannot run, the operator's choice to release
    // the fence still stands, but the intent stays `swapped` with the class set,
    // so the next boot or a `retry` finishes the clean-up and the volume stays
    // reserved until then.
    const cleaned = await runClosingSwapStep({
      runner: deps.runner(),
      operationId: `overwrite-resolve-${intent.id}`,
      volumeName: intent.targetVolume,
      hostRoot,
      intentId: intent.id,
      action: 'cleanup',
    });
    if (!cleaned.ok) {
      console.warn(
        '[Recovery] Fence released on %s, but the originals could not be removed (%s); retry the restore to finish.',
        sanitizeForLog(intent.id),
        cleaned.errorClass ?? 'helper_failed',
      );
      deps.intents.update(intent.id, { outcomeClass: 'cleanup_failed' });
      return { outcome: 'fence_released' };
    }
    deps.intents.advance(intent.id, 'committed', { outcomeClass: null });
    releaseHolds(deps, intent.id);
    return { outcome: 'committed' };
  }
  if (intent.phase === 'swapped') {
    // The phase was reached on the journal's commit marker, and an answer that is
    // not `swapped` (a helper that could not answer, a missing image) does not undo
    // it. It keeps its phase and class, so it still owns the volume and the
    // originals it owes are removed by the next `retry` or start. The class says so,
    // which is what points the operator at `retry` and ends the operation `partial`.
    deps.intents.update(intent.id, { outcomeClass: intent.outcomeClass ?? 'cleanup_failed' });
  } else if (intent.phase !== 'completion_unknown') {
    deps.intents.advance(intent.id, 'completion_unknown', { outcomeClass: intent.outcomeClass ?? null });
  } else {
    deps.intents.update(intent.id, { outcomeClass: intent.outcomeClass ?? undefined });
  }
  return { outcome: 'fence_released' };
}

/**
 * Who an overwrite touched: the stacks it recorded at admission and the stacks
 * of the containers its fence owns, plus whether the fence owns one that no
 * stack claims. The live dependents of the volume are not this set, because a
 * stack can drop the volume or be renamed after the fence stopped its containers,
 * and the decisions that start those containers again (resolve, cancel) must be
 * held to the stacks that were actually stopped. A stack that was only closed to
 * a deploy is left out: the storage keeps no record of it, so it decides no access.
 */
export interface OverwriteIntentScope {
  stacks: string[];
  unowned: boolean;
}

export function overwriteIntentScope(
  intent: Pick<RestoreIntentRecord, 'id' | 'dependentStacks' | 'lockOnlyStacks'>,
  fence: Pick<RestoreFenceStore, 'listMembers'>,
): OverwriteIntentScope {
  const stacks = new Set<string>(intent.dependentStacks.filter((stackName) => !intent.lockOnlyStacks.includes(stackName)));
  let unowned = false;
  for (const member of fence.listMembers(intent.id)) {
    if (member.stackName) stacks.add(member.stackName);
    else unowned = true;
  }
  return { stacks: [...stacks].sort(), unowned };
}

/** The paths a preview or a support response may name, relative to the volume. */
export function workDirFor(intentId: string): string {
  return swapIncomingDir(intentId);
}
