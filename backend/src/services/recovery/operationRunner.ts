import { createHash, randomUUID } from 'crypto';
import type Docker from 'dockerode';
import DockerController, { normalizeComposeProjectName } from '../DockerController';
import { DatabaseService } from '../DatabaseService';
import { errorMessageForLog, sanitizeForLog } from '../../utils/safeLog';
import type { LocalVolumeProtectionHealth } from './capability';
import {
  RepositoryProvisioner,
  type RepositoryOpenResult,
  checkRepository,
  forgetSnapshots,
  generationOfLocator,
  listSnapshotIds,
  ownerNodeKeyFor,
  pruneRepository,
  readRepositoryConfig,
  recordRepositoryCheck,
  unlockRepository,
} from './localRepository';
import { RecoveryHelperRunner, HELPER_LABEL_RESTORE_INTENT } from './restic/helperRunner';
import {
  helperImageCanBePulled, inspectHelperImage, pullHelperImage, resolveHelperImageRef, type HelperImageState,
} from './restic/helperImage';
import { RESTIC_ENGINE_ID, ResticEngine } from './restic/ResticEngine';
import { RecoveryOperationStore, LOCK_LEASE_TTL_MS } from './operations';
import { RecoveryPointStore } from './recoveryPoints';
import { pointRestoreEligibility } from './pointEligibility';
import { buildRetentionPlan } from './retentionPlan';
import type { RetentionPlan } from './retention';
import {
  MaintenanceRunStore,
  type ExpectedSnapshot,
} from './maintenanceRuns';
import { RecoveryRepositoryStore } from './repositories';
import { classifyRecoveryError, RecoveryError } from './redaction';
import { getRecoveryAuthorityId } from './recoveryDb';
import { RestoreIntentStore, isRecoveryWorkDirName, reconcileRestoreIntentsAtStartup } from './restoreIntents';
import { StorageIdentityStore, canonicalizeLocator, deriveStorageKey } from './storageIdentity';
import SelfIdentityService from '../SelfIdentityService';
import {
  assertNoOverlappingFsWork,
  describeFsIneligible,
  fsTargetKey,
  listStackFsRootCandidates,
  locateStoredFsRoot,
  proveHostRoot,
  readFsRootEnvironment,
  resolveFsRootDependents,
} from './fsRoots';
import { hostRootEngineDeps, storageAccessTargetFor, storageAdapterFor } from './storageAdapters';
import { StackOpLockService } from '../StackOpLockService';
import {
  checkRecordedVolumeDeclarations,
  describeVolumeLocator,
  knownStacksFor,
  mapLimited,
  observeVolumeInUse,
  probeGenerationToken,
  RENDER_CONCURRENCY,
  renderStackModel,
  resolveVolumeDependents,
  type DependentResolution,
} from './volumeSources';
import {
  prepareOverwriteAdmission,
  previewOverwrite as buildOverwritePreview,
  overwriteIntentScope,
  recordOverwriteIntent,
  reconcileOverwriteIntentsAtStartup,
  settleInterruptedOverwriteOperations,
  resolveOverwriteIntent,
  runOverwritePipeline,
  type OverwriteDeps,
  type OverwriteIntentScope,
  type OverwritePreview,
  type ResolveAction,
} from './overwriteRestore';
import { RestoreFenceStore } from './restoreFence';
import {
  POINT_BROWSE_PAGE_SIZE,
  POINT_READ_CONCURRENCY,
  acquirePointReadSlot,
  activeReadCount,
  beginRepositoryMaintenance,
  describePointReadEvidence,
  endRepositoryMaintenance,
  pointReadEligibility,
  skippedInDirectory,
} from './pointContents';
import { existingDependents, pointContentReadTargetFor, type PointContentReadTarget, type StorageAuthorizationContext } from './authorization';
import type {
  BackupEngine,
  ContentChunkSink,
  ContentDump,
  ContentReadContext,
  ContentReadRequest,
  EngineExecutionContext,
  EngineResult,
  IntegrityMethod,
  OperationFinish,
  PointContentReader,
  PointEntry,
  PointListing,
  ReadablePoint,
  RecoveryErrorClass,
  RecoveryOperation,
  RecoveryPoint,
  RecoveryProgress,
  RepositoryDescriptor,
  StorageDependent,
  StorageIdentity,
} from './types';

/**
 * Runs recovery work on the node that owns the data.
 *
 * Two halves. The *admission* half is synchronous: a route validates, checks
 * readiness, resolves dependents, authorizes, probes the generation, records the
 * operation and takes the locks, and only then answers `202`. That is where a
 * real `409` (a lock is held, or is stale) and a real `503` (the engine is not
 * ready) come from, because a background task cannot answer an HTTP request.
 *
 * The *work* half is asynchronous, keyed by operation id, with one abort
 * controller and one progress record per running operation. It ends the point
 * first and the operation second, so an interruption can never leave a point
 * that looks finished next to an operation that is not.
 *
 * Boot is a gate as well as a sequence: until it finishes, every mutating route
 * answers `503 capability_unavailable` with reason `engine_starting`.
 */

/** The warning every repository and create-point answer carries. */
export const SAME_FAILURE_DOMAIN_WARNING =
  'Recovery points live on this node, in a Docker volume on the same host as the data they protect. They are not an off-host copy: losing this host loses both.';

export const RECOVERY_FAILURE_DOMAIN = 'same_failure_domain' as const;

export interface BootState {
  ready: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  /** Why boot has not finished, when it has not. */
  reason: 'engine_starting' | null;
}

interface HealthSnapshot {
  health: LocalVolumeProtectionHealth;
  checkedAt: number;
  lastDeepCheckAt: number | null;
}

interface RunningWork {
  controller: AbortController;
  progress: RecoveryProgress | null;
}

/** How stale the cached health may be before a read refreshes it in the background. */
const HEALTH_TTL_MS = 60_000;
/**
 * At most this many recorded spellings sharing a directory's token are proven
 * for an alias merge, each one helper probe. Several current identities with one
 * token are rare (a directory moved, a second Sencho mount); this bounds the
 * probes a capture can start.
 */
const MAX_ALIAS_IDENTITIES = 4;
/** How long boot waits for a missing helper image to download before it carries on without it. */
const BOOT_HELPER_PULL_TIMEOUT_MS = 60_000;

export interface AdmissionResult {
  operation: RecoveryOperation;
  replayed: boolean;
  /** The restore intent an overwrite created, so a client can resolve it later. */
  intentId?: string;
}

/** What a retention execution answer reports about the run it admitted or replayed. */
export interface RetentionMaintenanceSummary {
  planDigest: string;
  storageKeys: string[];
  expectedSnapshots: ExpectedSnapshot[];
}

export interface RetentionAdmissionResult {
  operation: RecoveryOperation;
  replayed: boolean;
  maintenance: RetentionMaintenanceSummary;
}

/** A regular file with a known size: the only entry a download serves. */
export type PointFileEntry = PointEntry & { type: 'file'; size: number };

/**
 * A download proven to be a regular file, with the run that streams its bytes.
 * The read slot is held until `release`, which the caller runs on every ending.
 */
export interface PointContentDownload {
  entry: PointFileEntry;
  stream: (sink: ContentChunkSink) => Promise<EngineResult<ContentDump>>;
  release: () => void;
}

/** What a content read is given by its route: how to authorize, and when to stop. */
export interface PointReadInput {
  pointId: string;
  /** A path `parsePointPath` already accepted. */
  path: string;
  authorize: (target: PointContentReadTarget) => boolean;
  /** Whether this caller may be told that an id names no point. */
  mayLearnIdIsUnknown: () => boolean;
  signal: AbortSignal;
}

/** One opened read: the proven point and the engine that reads it, holding a slot. */
interface OpenedPointRead {
  point: ReadablePoint;
  storage: StorageIdentity;
  reader: PointContentReader;
  request: ContentReadRequest;
  ctx: ContentReadContext;
  release: () => void;
}

/**
 * A test seam: the engine every operation uses. Production always builds a
 * `ResticEngine`; a test can substitute one to exercise the runner's own logic
 * (settling, locking, verification, rollback) without a daemon.
 */
export type EngineFactory = (context: {
  repository: RepositoryDescriptor;
  operationId: string;
  signal: AbortSignal;
}) => BackupEngine;

/** Every stack that proves ownership of a restore target name. */
interface RestoreTargetOwners {
  /** Effective Compose project name to every stack that claims it. */
  projects: Map<string, Set<string>>;
  /** Exact declared volume name to every stack that claims it. */
  volumes: Map<string, Set<string>>;
  /** A known stack's model could not be established, so the set is incomplete. */
  unknown: boolean;
}

function addOwner(map: Map<string, Set<string>>, key: string, owner: string): void {
  const owners = map.get(key) ?? new Set<string>();
  owners.add(owner);
  map.set(key, owners);
}

/**
 * Resolve every owner of a target volume name from each known stack's effective
 * model. Exact declared names and project prefixes stay separate: a declared
 * volume named `data` does not make every `data_*` name that stack's, and a
 * project named `data` does not make the exact name `data` its volume.
 * A stack whose model cannot be rendered makes the whole answer incomplete.
 */
async function collectRestoreTargetOwners(
  nodeId: number,
  knownStackNames: readonly string[],
): Promise<RestoreTargetOwners> {
  const projects = new Map<string, Set<string>>();
  const volumes = new Map<string, Set<string>>();
  let unknown = false;
  const models = await mapLimited(
    [...knownStackNames],
    RENDER_CONCURRENCY,
    // A volume used only by a disabled profile is still declared by the stack.
    (stackName) => renderStackModel(nodeId, stackName, { allProfiles: true }),
  );
  for (let index = 0; index < knownStackNames.length; index += 1) {
    const model = models[index];
    if (!model || model === 'unrenderable') {
      unknown = true;
      continue;
    }
    const stackName = knownStackNames[index];
    const project = normalizeComposeProjectName(model.projectName);
    if (project) addOwner(projects, project, stackName);
    for (const resource of Object.values(model.volumes)) {
      if (typeof resource.name === 'string' && resource.name.length > 0) {
        addOwner(volumes, resource.name, stackName);
      }
    }
  }
  return { projects, volumes, unknown };
}

export class RecoveryEngineService {
  private static instances = new Map<number, RecoveryEngineService>();
  private static engineFactory: EngineFactory | null = null;
  /** The restores being settled now, by intent id. Intents are shared by every node instance, so this is too. */
  private static readonly settling = new Set<string>();

  private readonly operations = RecoveryOperationStore.getInstance();
  private readonly points = RecoveryPointStore.getInstance();
  private readonly repositories = RecoveryRepositoryStore.getInstance();
  private readonly intents = RestoreIntentStore.getInstance();
  private readonly provisioner = new RepositoryProvisioner();

  private boot: BootState = { ready: false, startedAt: null, finishedAt: null, reason: 'engine_starting' };
  private healthSnapshot: HealthSnapshot | null = null;
  private healthRefresh: Promise<void> | null = null;
  private readonly work = new Map<string, RunningWork>();
  private readonly pending = new Map<string, Promise<void>>();
  private runner: RecoveryHelperRunner | null = null;

  private constructor(private readonly nodeId: number) {}

  static getInstance(nodeId: number): RecoveryEngineService {
    let instance = RecoveryEngineService.instances.get(nodeId);
    if (!instance) {
      instance = new RecoveryEngineService(nodeId);
      RecoveryEngineService.instances.set(nodeId, instance);
    }
    return instance;
  }

  /** Test seam: substitute the helper runner, so a probe needs no daemon. */
  setHelperRunnerForTests(helper: RecoveryHelperRunner | null): void {
    this.runner = helper;
  }

  /** Test seam: substitute the engine every operation builds. */
  static setEngineFactoryForTests(factory: EngineFactory | null): void {
    RecoveryEngineService.engineFactory = factory;
  }

  /** Test seam: open the boot gate without a daemon. */
  markReadyForTests(health: LocalVolumeProtectionHealth = { state: 'available' }): void {
    this.healthSnapshot = { health, checkedAt: Date.now(), lastDeepCheckAt: Date.now() };
    this.boot = { ready: true, startedAt: Date.now(), finishedAt: Date.now(), reason: null };
  }

  /** Test seam: drop every per-node instance and its cached state. */
  static resetForTests(): void {
    for (const instance of RecoveryEngineService.instances.values()) instance.shutdown();
    RecoveryEngineService.instances.clear();
    RecoveryEngineService.engineFactory = null;
  }

  private shutdown(): void {
    for (const running of this.work.values()) running.controller.abort();
    this.work.clear();
    this.pending.clear();
    this.healthSnapshot = null;
    this.runner = null;
    this.boot = { ready: false, startedAt: null, finishedAt: null, reason: 'engine_starting' };
  }

  get processEpoch(): string {
    return this.operations.processEpoch;
  }

  getBootState(): BootState {
    return this.boot;
  }

  isReady(): boolean {
    return this.boot.ready;
  }

  /**
   * Whether a boot sequence is running. One that is running may still prove an
   * interrupted overwrite and settle its operation. One that ended, with or
   * without opening the gate, will prove nothing more until the next start, so
   * what an operation reads then is the answer; and an engine whose boot never
   * started (no usable recovery schema, no node to run on) has nothing to wait
   * for either.
   */
  isSettlingAtBoot(): boolean {
    return this.boot.startedAt !== null && this.boot.finishedAt === null;
  }

  /** Test seam: put the boot gate in a given state without running the sequence. */
  setBootStateForTests(state: 'settling' | 'failed' | 'idle'): void {
    const now = Date.now();
    this.boot = {
      ready: false,
      startedAt: state === 'idle' ? null : now,
      finishedAt: state === 'failed' ? now : null,
      reason: 'engine_starting',
    };
  }

  // --- Health ---------------------------------------------------------------

  /**
   * The cached health answer, for a descriptor or a status read. Never awaits a
   * container: a read that finds the cache stale starts a refresh and answers
   * with what it has.
   */
  health(): LocalVolumeProtectionHealth {
    if (!this.boot.ready) return { state: 'unavailable', reason: 'engine_starting' };
    const snapshot = this.healthSnapshot;
    if (!snapshot) {
      void this.refreshHealth();
      return { state: 'unavailable', reason: 'engine_starting' };
    }
    if (snapshot.checkedAt + HEALTH_TTL_MS < Date.now()) void this.refreshHealth();
    return snapshot.health;
  }

  /** Cheap checks only: the image, the volume, the key, the fingerprint, the last check. */
  async refreshHealth(): Promise<void> {
    if (this.healthRefresh) return this.healthRefresh;
    this.healthRefresh = this.refreshHealthInternal()
      .catch((err: unknown) => {
        console.warn('[Recovery] Health refresh failed:', errorMessageForLog(err));
        this.healthSnapshot = {
          health: { state: 'unavailable', reason: 'repository_unavailable' },
          checkedAt: Date.now(),
          lastDeepCheckAt: this.healthSnapshot?.lastDeepCheckAt ?? null,
        };
      })
      .finally(() => {
        this.healthRefresh = null;
      });
    return this.healthRefresh;
  }

  private async refreshHealthInternal(): Promise<void> {
    const health = await this.computeCheapHealth();
    this.healthSnapshot = {
      health,
      checkedAt: Date.now(),
      lastDeepCheckAt: this.healthSnapshot?.lastDeepCheckAt ?? null,
    };
  }

  /**
   * A health check that opens the repository, with `restic cat config --no-lock`.
   * Provisioning and the end of an operation run it; it takes no lock itself. A
   * confirming provision (`runRepositoryConfirm`) opens the repository the same
   * way, without a lock.
   */
  async refreshHealthDeep(operationId: string): Promise<void> {
    const cheap = await this.computeCheapHealth();
    if (cheap.state === 'unavailable') {
      this.healthSnapshot = { health: cheap, checkedAt: Date.now(), lastDeepCheckAt: Date.now() };
      return;
    }
    const repository = this.repositories.getActive();
    if (!repository) {
      this.healthSnapshot = {
        health: { state: 'unavailable', reason: 'repository_not_initialized' },
        checkedAt: Date.now(),
        lastDeepCheckAt: Date.now(),
      };
      return;
    }
    try {
      const secret = this.repositories.readSecret(repository.id);
      const opened = await readRepositoryConfig({
        runner: this.helperRunner(),
        repositoryVolume: repository.locator,
        secret,
        operationId,
      });
      this.healthSnapshot = { health: healthForOpened(opened), checkedAt: Date.now(), lastDeepCheckAt: Date.now() };
    } catch (err) {
      const errorClass = classifyRecoveryError(err);
      this.healthSnapshot = {
        health: { state: 'unavailable', reason: healthReasonFor(errorClass) },
        checkedAt: Date.now(),
        lastDeepCheckAt: Date.now(),
      };
    }
  }

  private async computeCheapHealth(): Promise<LocalVolumeProtectionHealth> {
    const configured = resolveHelperImageRef();
    if (configured.kind === 'unpinned') return { state: 'unavailable', reason: 'helper_unavailable' };
    const image: HelperImageState = await inspectHelperImage(this.docker(), configured);
    if (image.state !== 'present') return { state: 'unavailable', reason: 'helper_unavailable' };
    const repository = this.repositories.getActive();
    if (!repository) return { state: 'unavailable', reason: 'repository_not_initialized' };
    if (repository.secretState !== 'stored') return { state: 'unavailable', reason: 'repository_key_unavailable' };
    try {
      this.repositories.readSecret(repository.id);
    } catch {
      // A key that no longer decrypts (the instance key was replaced) is a
      // missing key, and it is the one thing that makes every point unreadable.
      return { state: 'unavailable', reason: 'repository_key_unavailable' };
    }
    if (!repository.repositoryFingerprint) return { state: 'unavailable', reason: 'repository_not_initialized' };
    const present = await this.volumeExists(repository.locator);
    if (!present) return { state: 'unavailable', reason: 'repository_unavailable' };
    return { state: 'available' };
  }

  private async volumeExists(name: string): Promise<boolean> {
    try {
      await this.docker().getVolume(name).inspect();
      return true;
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return false;
      throw err;
    }
  }

  // --- Boot -----------------------------------------------------------------

  /**
   * Settle what a previous process left, in this order, and only then open the
   * gate. Nothing here can race this process's own work, because the gate is
   * closed until the sequence finishes.
   */
  async runBootSequence(): Promise<void> {
    this.boot = { ready: false, startedAt: Date.now(), finishedAt: null, reason: 'engine_starting' };
    try {
      this.operations.reconcileAtStartup();
      await this.registerOwnInfrastructure();
      await this.pullMissingHelperAtBoot();
      if (resolveHelperImageRef().kind === 'pinned') {
        const runner = this.helperRunner();
        const removed = await runner.removeForeignEpochHelpers();
        if (removed > 0) console.log('[Recovery] Removed %d helper containers from a previous process', removed);
        const unlocked = await this.unlockAfterRestart();
        // With the previous helpers gone and restic's own locks cleared, an
        // interrupted capture, check or restore leaves nothing in the repository
        // to review, and an interrupted provisioning is continued by the next
        // provision request, so none of their repository locks may keep every
        // volume closed until an administrator releases it. A helper that could
        // not be removed may still be writing, so nothing is released while one
        // remains.
        const remaining = await runner.countForeignEpochHelpers();
        if (remaining === 0) {
          const active = this.repositories.getActive();
          const released = this.operations.releaseInterruptedRepositoryLocks(unlocked && active ? active.id : null);
          if (released > 0) console.log('[Recovery] Released %d repository locks left by interrupted work', released);
        }
        if (this.operations.hasStaleRepositoryLock()) {
          console.warn(
            '[Recovery] Repository locks left by interrupted work stay held: restic locks cleared=%s, previous helpers remaining=%d',
            String(unlocked), remaining,
          );
        }
      }
      const intents = await reconcileRestoreIntentsAtStartup(this.docker());
      if (intents.rolledBack > 0 || intents.unknown > 0) {
        console.log(
          '[Recovery] Restore intents reconciled: %d rolled back, %d unknown',
          intents.rolledBack, intents.unknown,
        );
      }
      // Staged overwrites are settled by their own reconciler: they own a fence
      // and a swap journal, and a new-volume intent was skipped above. A node
      // whose daemon or compose directory cannot be read here keeps the intents
      // unsettled and still finishes boot, which is the truthful state.
      try {
        const overwrites = await reconcileOverwriteIntentsAtStartup(
          await this.overwriteDeps({
            actor: 'system:restore-reconcile',
            authorizeStack: () => true,
            authorizeGlobal: () => true,
          }),
        );
        if (overwrites.rolledBack > 0 || overwrites.committed > 0 || overwrites.unknown > 0) {
          console.log(
            '[Recovery] Overwrite restores reconciled: %d rolled back, %d committed, %d unknown',
            overwrites.rolledBack, overwrites.committed, overwrites.unknown,
          );
        }
      } catch (err) {
        console.warn('[Recovery] Overwrite reconciliation could not finish:', errorMessageForLog(err));
      }
      // Whatever the reconciler proved, even when it stopped part way, the
      // operation says the same: an operation parked as `completion_unknown` for
      // a restore that has since settled would keep its storage lock stale.
      try {
        const settled = settleInterruptedOverwriteOperations(this.intents, this.operations);
        if (settled > 0) console.log('[Recovery] Settled %d overwrite operations the reconciler proved', settled);
      } catch (err) {
        console.warn('[Recovery] Overwrite operations could not be settled:', errorMessageForLog(err));
      }
      // Before the gate opens, so no capture writes a row back that this removes.
      try {
        const removed = await checkRecordedVolumeDeclarations(this.nodeId);
        if (removed > 0) console.log('[Recovery] Removed %d saved volume declarations no Compose file confirms', removed);
      } catch (err) {
        console.warn('[Recovery] Saved volume declarations could not be checked:', errorMessageForLog(err));
      }
      await this.refreshHealth();
    } catch (err) {
      // Boot problems never stop Sencho; they keep recovery closed, which is the
      // truthful state, and the descriptor names why.
      console.error('[Recovery] Boot sequence failed:', errorMessageForLog(err));
      this.boot = { ready: false, startedAt: this.boot.startedAt, finishedAt: Date.now(), reason: 'engine_starting' };
      return;
    }
    this.boot = { ready: true, startedAt: this.boot.startedAt, finishedAt: Date.now(), reason: null };
  }

  /**
   * Tell `SelfIdentityService` which volumes and images are Sencho's own.
   *
   * One registration covers every existing guard: the prune plan, the managed
   * sweep, the itemized removal, the system prune, the fleet prune and the
   * remove-volume route all ask the same two predicates. The repository volume
   * holds every point this node has taken, and the helper is the only program
   * that can read them, so neither may be pruned as unused.
   */
  private async registerOwnInfrastructure(): Promise<void> {
    const self = SelfIdentityService.getInstance();
    try {
      await self.initialize();
    } catch (err) {
      console.warn('[Recovery] Could not settle self identity:', errorMessageForLog(err));
    }
    for (const repository of this.repositories.listForAuthority(getRecoveryAuthorityId())) {
      self.registerRecoveryVolume(repository.locator);
    }
    const configured = resolveHelperImageRef();
    if (configured.kind === 'pinned') {
      try {
        const inspected = await this.docker().getImage(configured.ref).inspect() as { Id?: string };
        if (inspected.Id) self.registerRecoveryImage(inspected.Id);
      } catch {
        // The image is not pulled yet; the startup pull or provisioning registers it after the pull.
      }
    }
  }

  /**
   * An active repository means the operator turned recovery on, and each Sencho
   * image pins its own helper digest, so a new image finds its helper missing
   * and every point would read as unavailable until provisioning ran again. The
   * pinned helper is pulled once here instead. A status read still never pulls,
   * and a node that cannot reach the registry keeps its truthful
   * `helper_unavailable` answer: nothing here, a failed or a slow pull included,
   * stops boot. When the pull outlasts the wait, the helper-dependent steps
   * below run without the image, so a repository lock left by an interrupted
   * capture, check or restore stays held until an administrator releases it.
   */
  private async pullMissingHelperAtBoot(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const configured = resolveHelperImageRef();
      if (configured.kind !== 'pinned' || !helperImageCanBePulled(configured.ref)) return;
      if (!this.repositories.getActive()) return;
      const { ref } = configured;
      const pulled = async (): Promise<boolean> => {
        const image = await inspectHelperImage(this.docker(), configured);
        if (image.state !== 'missing') return false;
        console.log('[Recovery] Pulling the pinned helper image for the active repository');
        await pullHelperImage(this.docker(), ref);
        // The registration at the top of boot found no image to protect from a prune; it does now.
        await this.registerOwnInfrastructure();
        return true;
      };
      const work = pulled();
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), BOOT_HELPER_PULL_TIMEOUT_MS);
      });
      if (await Promise.race([work, timeout]) !== 'timeout') return;
      console.warn('[Recovery] Helper image pull is still running; boot continues without waiting for it');
      work.then(
        (didPull) => {
          if (!didPull) return;
          console.log('[Recovery] Helper image pull finished after boot moved on');
          void this.refreshHealth();
        },
        (err: unknown) => {
          console.warn('[Recovery] Helper image pull failed after boot moved on:', errorMessageForLog(err));
        },
      );
    } catch (err) {
      console.warn('[Recovery] Helper image could not be pulled at startup:', errorMessageForLog(err));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Clear restic's own locks left by a dead process, under no Sencho operation.
   * Answers whether they are known to be cleared.
   */
  private async unlockAfterRestart(): Promise<boolean> {
    const repository = this.repositories.getActive();
    if (!repository) return false;
    try {
      const secret = this.repositories.readSecret(repository.id);
      return await unlockRepository({
        runner: this.helperRunner(),
        repositoryVolume: repository.locator,
        secret,
        operationId: randomUUID(),
      });
    } catch (err) {
      // A repository whose key is unavailable cannot be unlocked, and that is
      // already reported as `repository_key_unavailable`.
      console.warn('[Recovery] Could not clear restic locks at boot:', errorMessageForLog(err));
      return false;
    }
  }

  // --- Admission ------------------------------------------------------------

  /**
   * Create a root point. Everything before the first byte happens here so the
   * errors are synchronous.
   */
  async admitCreatePoint(input: {
    nodeId: number;
    volumeName: string;
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    authorize: (context: StorageAuthorizationContext) => boolean;
  }): Promise<AdmissionResult> {
    this.requireReady();
    // A retry after a lost answer returns the work already admitted, before the
    // live volume is described again: the first attempt may have captured it and
    // the caller may have removed or recreated it since. Re-describing would
    // answer invalid_request for a request that already succeeded.
    const replay = this.operations.findReplay({
      idempotencyKey: input.idempotencyKey,
      kind: 'create_point',
      actor: input.actor,
      transport: input.transport,
      requestDigest: input.requestDigest,
    });
    if (replay) return { operation: replay, replayed: true };
    const repository = this.requireActiveRepository();
    const docker = this.docker();
    const ownerNodeKey = await ownerNodeKeyFor(this.nodeId, docker);
    const knownStackNames = await knownStacksFor(this.nodeId);

    // A volume that does not exist has no dependents to check, so the caller is
    // held to the node-wide access before being told so. One that exists but cannot
    // be protected is authorized against its dependents like any other, so a caller
    // who may protect its stack still gets the specific refusal.
    const described = await describeVolumeLocator({
      docker,
      ownerNodeKey,
      volumeName: input.volumeName,
    }).catch((err: unknown) => {
      if (classifyRecoveryError(err) === 'invalid_request') this.requireNodeWideAccess(input.authorize);
      throw err;
    });
    const resolution = await resolveVolumeDependents({
      nodeId: this.nodeId,
      ownerNodeKey,
      knownStackNames,
      volumeName: input.volumeName,
      volumeLabels: described.labels,
      render: true,
      docker,
    });
    if (!input.authorize(this.captureAccessContext(described.storageKey, resolution, knownStackNames))) {
      throw new RecoveryError('permission_denied');
    }
    if (!described.eligible) throw new RecoveryError('invalid_request');

    const generationToken = await probeGenerationToken({
      runner: this.helperRunner(),
      operationId: randomUUID(),
      volumeName: input.volumeName,
      createdAt: described.createdAt,
    });

    const observed = StorageIdentityStore.getInstance().observe({
      ownerNodeKey,
      kind: 'named_volume',
      locator: input.volumeName,
      generationToken,
      dependents: resolution.dependents,
    });

    // The repository was read before the awaits above. A replace that finished
    // meanwhile moved the active pointer, and a point taken now would land in the
    // repository it replaced, where it can never be restored.
    this.requireRepositoryStillActive(repository.id);

    // One step: the operation, both locks and the pending point exist together or
    // not at all, so a `409` leaves nothing behind and the same key can be retried.
    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'create_point',
        storageId: observed.id,
        actor: input.actor,
        transport: input.transport,
        requestDigest: input.requestDigest,
      },
      [
        { scope: 'storage', resourceKey: observed.storageKey },
        { scope: 'repository', resourceKey: repository.id },
      ],
      (operation) => {
        // An overwrite that has not settled, or whose fence is still held, owns the
        // volume: its workloads are stopped and the volume may be between states, with
        // its hidden work directory (a full copy of the replaced data, and the journal)
        // in it. A capture skips that directory but would record a half-swapped volume.
        // Its storage lock is not enough: a restore that ended `partial` has released
        // it. This runs inside the admission, so a replay of an earlier request is
        // answered before it and the check cannot race a restore being admitted.
        if (RestoreFenceStore.getInstance().liveIntentForVolume(input.volumeName)) {
          throw new RecoveryError('lock_held', {
            detail: 'A restore of this volume has not finished or still holds its fence, and its working copy may still be in the volume. Resolve the restore, then capture again.',
          });
        }
        return this.points.begin({
          kind: 'root',
          storageId: observed.id,
          expectedGenerationToken: generationToken,
          repositoryId: repository.id,
          trigger: 'manual',
          actor: input.actor,
          sourceOperationId: operation.id,
          sourceNodeKey: ownerNodeKey,
          engineId: RESTIC_ENGINE_ID,
        });
      },
    );
    if (started.replayed || !started.setup) return { operation: started.operation, replayed: true };

    const operationId = started.operation.id;
    const point = started.setup;
    this.schedule(operationId, () => this.runCreatePoint(operationId, point.id, observed.id, repository));
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  /**
   * Create a root point of a host directory a stack declares: one of its bind
   * sources, or its own source directory.
   *
   * The caller names a stack and the root id `StackFileRootsService` minted, never
   * a path. The roots are derived again here with a fresh render and the id is
   * matched against them, so a forged or stale id widens nothing. Order: access
   * against every dependent, then eligibility, then the identity proof, and only
   * then a row.
   */
  async admitCreateFsPoint(input: {
    stackName: string;
    rootId: string;
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    authorize: (context: StorageAuthorizationContext) => boolean;
    /** Whether the caller may protect the named stack, so it may be told the id names nothing. */
    authorizeStack: (stackName: string) => boolean;
  }): Promise<AdmissionResult> {
    this.requireReady();
    // A retry after a lost answer returns the work already admitted, before the
    // derivation below runs again against a root that work may be reading.
    const replay = this.operations.findReplay({
      idempotencyKey: input.idempotencyKey,
      kind: 'create_point',
      actor: input.actor,
      transport: input.transport,
      requestDigest: input.requestDigest,
    });
    if (replay) return { operation: replay, replayed: true };
    const repository = this.requireActiveRepository();
    const docker = this.docker();
    const ownerNodeKey = await ownerNodeKeyFor(this.nodeId, docker);
    const knownStackNames = await knownStacksFor(this.nodeId);
    if (!knownStackNames.includes(input.stackName)) {
      this.requireNodeWideAccess(input.authorize);
      throw new RecoveryError('invalid_request', { detail: 'No stack on this node has that name.' });
    }

    const environment = await readFsRootEnvironment(this.nodeId, docker);
    const listed = await listStackFsRootCandidates({
      nodeId: this.nodeId,
      stackName: input.stackName,
      fresh: true,
      environment,
    });
    const candidate = listed.candidates.find((root) => root.rootId === input.rootId);
    if (!candidate) {
      if (!input.authorizeStack(input.stackName)) throw new RecoveryError('permission_denied');
      throw new RecoveryError('invalid_request', {
        detail: 'This stack declares no directory with that root id. List its storage again.',
      });
    }

    const hostPath = candidate.hostPath;
    const naturalKey = hostPath
      ? deriveStorageKey(getRecoveryAuthorityId(), ownerNodeKey, 'bind_root', canonicalizeLocator('bind_root', hostPath))
      : null;
    const resolution = await resolveFsRootDependents({
      nodeId: this.nodeId,
      storageKey: naturalKey,
      knownStackNames,
      root: { senchoPath: candidate.senchoPath, hostPath: hostPath ?? candidate.senchoPath, aliases: candidate.aliases },
      render: true,
      docker,
      environment,
    });
    // A directory whose host path is unknown has no record yet; it is checked
    // against the stacks that declare it now, under a key no row can carry.
    const keyForCheck = naturalKey ?? `unmapped:${candidate.senchoPath}`;
    if (!input.authorize(this.captureAccessContext(keyForCheck, resolution, knownStackNames))) {
      throw new RecoveryError('permission_denied');
    }
    if (candidate.status === 'mapping_unreadable') {
      throw new RecoveryError('identity_unknown', {
        reason: 'path_mapping_unproven',
        detail: 'Sencho could not read its own container mounts, so it cannot tell which host path holds this directory. Try again shortly.',
      });
    }
    // Docker not saying where its data root is is a question to ask again, so it
    // answers as an unproven mapping rather than as a directory never offered.
    if (candidate.status === 'ineligible' && candidate.ineligibleReason === 'docker_root_unknown') {
      throw new RecoveryError('identity_unknown', {
        reason: 'path_mapping_unproven',
        detail: describeFsIneligible(candidate.ineligibleReason) ?? undefined,
      });
    }
    if (candidate.status === 'ineligible') {
      throw new RecoveryError('invalid_request', { detail: describeFsIneligible(candidate.ineligibleReason) ?? undefined });
    }
    if (hostPath === null) throw new RecoveryError('identity_unknown');

    const proven = await proveHostRoot({
      runner: this.helperRunner(),
      operationId: randomUUID(),
      senchoPath: candidate.senchoPath,
      hostPath,
      aliases: candidate.aliases,
    });

    // Two host spellings of one directory are one identity: a current identity
    // with this token under another locator is the one this point belongs to,
    // and its recorded dependents join the access check.
    const store = StorageIdentityStore.getInstance();
    const tokenMatches = store.listCurrentByGenerationToken(ownerNodeKey, 'bind_root', proven.generationToken, MAX_ALIAS_IDENTITIES);
    // An equal token is a candidate, not proof: a moved directory keeps its
    // token, and a clone can share inode and birth time with its origin. Each
    // recorded spelling is proven now, oldest first, and must be this very
    // directory; one that cannot be proven (a mount since removed) is passed
    // over, so a directory recorded under it can still join a later spelling.
    // This spelling's own current identity with the same token is the directory
    // already; it is looked up by its key, so the cap on the list never hides it.
    const own = naturalKey ? store.getCurrent(naturalKey) : null;
    let alias: StorageIdentity | null = null;
    if (own?.generationToken !== proven.generationToken) {
      for (const match of tokenMatches) {
        if (await this.isSameDirectory(match.locator, proven.root.identity())) {
          alias = match;
          break;
        }
      }
    }
    const locator = alias ? alias.locator : hostPath;
    if (alias && alias.locator !== hostPath) {
      if (!input.authorize(this.captureAccessContext(alias.storageKey, resolution, knownStackNames))) {
        throw new RecoveryError('permission_denied');
      }
    }

    const observed = store.observe({
      ownerNodeKey,
      kind: 'bind_root',
      locator,
      generationToken: proven.generationToken,
      dependents: resolution.dependents,
    });
    this.requireRepositoryStillActive(repository.id);

    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'create_point',
        storageId: observed.id,
        actor: input.actor,
        transport: input.transport,
        requestDigest: input.requestDigest,
      },
      [
        { scope: 'storage', resourceKey: observed.storageKey },
        { scope: 'repository', resourceKey: repository.id },
      ],
      (operation) => {
        // The same rule a volume has: an overwrite that has not settled owns the
        // directory. A directory inside or around one being captured or
        // overwritten is refused too, because its storage lock is another key.
        if (RestoreFenceStore.getInstance().liveIntentForVolume(fsTargetKey(observed.storageKey))) {
          throw new RecoveryError('lock_held', {
            detail: 'A restore of this directory has not finished or still holds its fence. Resolve the restore, then capture again.',
          });
        }
        assertNoOverlappingFsWork(observed.locator, observed.storageKey);
        if (hostPath !== observed.locator) assertNoOverlappingFsWork(hostPath, observed.storageKey);
        return this.points.begin({
          kind: 'root',
          storageId: observed.id,
          expectedGenerationToken: proven.generationToken,
          repositoryId: repository.id,
          trigger: 'manual',
          actor: input.actor,
          sourceOperationId: operation.id,
          sourceNodeKey: ownerNodeKey,
          engineId: RESTIC_ENGINE_ID,
        });
      },
    );
    if (started.replayed || !started.setup) return { operation: started.operation, replayed: true };

    const operationId = started.operation.id;
    const point = started.setup;
    this.schedule(operationId, () => this.runCreatePoint(operationId, point.id, observed.id, repository));
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  /** Whether a recorded host path is, proven now, the directory with this identity. */
  private async isSameDirectory(locator: string, identity: string): Promise<boolean> {
    try {
      const location = await locateStoredFsRoot(locator);
      const proven = await proveHostRoot({
        runner: this.helperRunner(),
        operationId: randomUUID(),
        senchoPath: location.senchoPath,
        hostPath: location.hostPath,
        followSenchoPath: true,
      });
      return proven.root.identity() === identity;
    } catch (err) {
      // A recorded spelling that cannot be proven is not this directory; the
      // capture records its own identity under its own path instead.
      console.warn('[Recovery] A recorded spelling of this directory could not be proven:', errorMessageForLog(err));
      return false;
    }
  }

  /** Verify a point. The check itself is repository-wide evidence. */
  async admitVerify(input: {
    nodeId: number;
    pointId: string;
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    method: IntegrityMethod;
    /** A null `storageKey` means the dependent set is unknown: check globally. */
    authorize: (context: StorageAuthorizationContext) => boolean;
  }): Promise<AdmissionResult> {
    this.requireReady();
    // A retry returns the already admitted check before the point is read again:
    // the first attempt may have settled the point or the caller may have changed
    // its state, and re-validating would refuse a request that already ran.
    const replay = this.operations.findReplay({
      idempotencyKey: input.idempotencyKey,
      kind: 'verify_point',
      actor: input.actor,
      transport: input.transport,
      requestDigest: input.requestDigest,
      pointId: input.pointId,
    });
    if (replay) return { operation: replay, replayed: true };
    const point = this.points.get(input.pointId);
    const storage = point ? StorageIdentityStore.getInstance().getById(point.storageId) : null;
    // Access first: an unknown point, one in a state this cannot act on, and one
    // with no storage record are only reported to a caller the storage admits (the
    // node-wide access when there is no storage to ask).
    await this.requireStorageAccess(storage, input.authorize);
    if (!point) throw new RecoveryError('invalid_request');
    if (point.status !== 'succeeded' && point.status !== 'partial') throw new RecoveryError('invalid_request');
    if (this.points.isRetired(point.id)) {
      // The snapshot a retention run removed cannot be verified: a check would
      // record evidence for bytes that no longer exist.
      throw new RecoveryError('invalid_request', { reason: 'point_not_readable' });
    }
    if (!storage) throw new RecoveryError('identity_unknown');
    const repository = this.repositories.get(point.repositoryId);
    if (!repository) throw new RecoveryError('repository_unavailable');

    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'verify_point',
        storageId: storage.id,
        pointId: point.id,
        actor: input.actor,
        transport: input.transport,
        requestDigest: input.requestDigest,
      },
      [{ scope: 'repository', resourceKey: repository.id }],
    );
    if (started.replayed) return { operation: started.operation, replayed: true };

    const operationId = started.operation.id;
    this.schedule(operationId, () => this.runVerify(operationId, point.id, repository, input.method));
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  /**
   * Admit one on-demand repository-wide check, with no point to name.
   *
   * The check covers the whole active repository, so it is admitted exactly like
   * a verification: the same repository lock, the same evidence write for every
   * point, and the same ending. It works on a repository with no points because a
   * new repository still needs to be proven before anything is captured.
   */
  async admitRepositoryCheck(input: {
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    method: IntegrityMethod;
  }): Promise<AdmissionResult> {
    this.requireReady();
    const replay = this.operations.findReplay({
      idempotencyKey: input.idempotencyKey,
      kind: 'repository_check',
      actor: input.actor,
      transport: input.transport,
      requestDigest: input.requestDigest,
    });
    if (replay) return { operation: replay, replayed: true };
    const repository = this.repositories.getActive();
    if (!repository) throw new RecoveryError('repository_unavailable', { reason: 'repository_not_initialized' });

    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'repository_check',
        storageId: null,
        pointId: null,
        actor: input.actor,
        transport: input.transport,
        requestDigest: input.requestDigest,
      },
      [{ scope: 'repository', resourceKey: repository.id }],
    );
    if (started.replayed) return { operation: started.operation, replayed: true };

    const operationId = started.operation.id;
    this.schedule(operationId, () => this.runRepositoryCheck(operationId, repository, input.method));
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  /**
   * Admit one guarded repository-wide retention run.
   *
   * The plan is re-evaluated here, under admission, and again in the worker once
   * the repository and every touched storage are locked. The digest the caller
   * reviewed must match, so a plan that changed between the preview and the run
   * is refused rather than forgetting a different set.
   */
  async admitRetentionExecute(input: {
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    planDigest: string;
  }): Promise<RetentionAdmissionResult> {
    this.requireReady();
    // A retry returns the operation it already created, before re-evaluating a
    // plan that work may have changed.
    const replay = this.operations.findReplay({
      idempotencyKey: input.idempotencyKey,
      kind: 'retention_prune',
      actor: input.actor,
      transport: input.transport,
      requestDigest: input.requestDigest,
    });
    if (replay) {
      return { operation: replay, replayed: true, maintenance: this.retentionMaintenanceSummary(replay.id) };
    }

    const plan = buildRetentionPlan();
    const repositoryId = plan.activeRepositoryId;
    if (repositoryId === null) throw new RecoveryError('repository_unavailable');
    if (!/^[0-9a-f]{64}$/.test(input.planDigest) || input.planDigest !== plan.digest) {
      throw new RecoveryError('precondition_failed', {
        reason: 'plan_changed',
        detail: 'The retention plan changed since it was previewed. Request a new plan and confirm it again.',
      });
    }
    // A read that is already open would be cut off by the prune. Refusing the run
    // is honest: the administrator retries when the node is idle.
    if (activeReadCount(repositoryId) > 0) {
      throw new RecoveryError('lock_held', { reason: 'read_capacity' });
    }

    const expected = this.expectedSnapshots(plan);
    const storageKeys = [...new Set(expected.map((snapshot) => snapshot.storageKey))].sort();
    const locks: Array<{ scope: 'storage' | 'repository'; resourceKey: string }> = [
      { scope: 'repository', resourceKey: repositoryId },
      ...storageKeys.map((storageKey) => ({ scope: 'storage' as const, resourceKey: storageKey })),
    ];
    const repository = this.repositories.get(repositoryId);
    if (!repository) throw new RecoveryError('repository_unavailable');

    // Establish the read fence only after a synchronous successful admission.
    // A rejected contender must never begin one: ending it in an error path
    // would delete the running owner's fence and let a reader in just before the
    // prune. There is no await between the plan read and this admission.
    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'retention_prune',
        storageId: null,
        pointId: null,
        actor: input.actor,
        transport: input.transport,
        requestDigest: input.requestDigest,
      },
      locks,
      (operation) => MaintenanceRunStore.getInstance().create({
        operationId: operation.id,
        repositoryId,
        planDigest: plan.digest,
        planGeneratedAt: plan.generatedAt,
        policy: plan.policy,
        expectedSnapshots: expected,
      }),
    );

    if (started.replayed || !started.setup) {
      // A concurrent identical request admitted the run between the lookup and
      // here. Its admission owns the fence; this caller must not touch it.
      return {
        operation: started.operation,
        replayed: true,
        maintenance: this.retentionMaintenanceSummary(started.operation.id),
      };
    }

    beginRepositoryMaintenance(repositoryId);
    const operationId = started.operation.id;
    this.schedule(operationId, () => this.runRetentionExecute(operationId, {
      repository,
      reviewedDigest: plan.digest,
      reviewedDecisions: retentionDecisionMap(plan),
      expected,
    }));
    return {
      operation: this.operations.get(operationId) ?? started.operation,
      replayed: false,
      maintenance: this.retentionMaintenanceSummary(operationId),
    };
  }

  /**
   * The snapshots a plan would forget: every removal candidate of the active
   * repository, in a deterministic storage-then-point order.
   */
  private expectedSnapshots(plan: RetentionPlan): ExpectedSnapshot[] {
    const expected: ExpectedSnapshot[] = [];
    for (const storage of plan.storages) {
      for (const point of storage.points) {
        if (point.decision !== 'remove') continue;
        const stored = this.points.get(point.pointId);
        // The plan only removes a finished capture, which always has a snapshot.
        // If a row disagrees, the plan changed under the reviewer.
        if (!stored || !stored.snapshotId) {
          throw new RecoveryError('precondition_failed', {
            reason: 'plan_changed',
            detail: 'The retention plan changed since it was previewed. Request a new plan and confirm it again.',
          });
        }
        expected.push({
          pointId: point.pointId,
          snapshotId: stored.snapshotId,
          storageKey: storage.storageKey,
          kind: point.kind,
          repositoryId: point.repositoryId,
        });
      }
    }
    return expected.sort((a, b) => a.storageKey.localeCompare(b.storageKey) || a.pointId.localeCompare(b.pointId));
  }

  /** The run row's evidence, as the route answers it on admission and replay. */
  private retentionMaintenanceSummary(operationId: string): RetentionMaintenanceSummary {
    const run = MaintenanceRunStore.getInstance().getByOperation(operationId);
    if (!run) {
      return { planDigest: '', storageKeys: [], expectedSnapshots: [] };
    }
    return {
      planDigest: run.planDigest,
      storageKeys: [...new Set(run.expectedSnapshots.map((snapshot) => snapshot.storageKey))].sort(),
      expectedSnapshots: run.expectedSnapshots,
    };
  }

  /** Restore one point into a volume Sencho creates for it. */
  async admitRestore(input: {
    nodeId: number;
    pointId: string;
    targetVolumeName: string;
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    /** A null `storageKey` means the dependent set is unknown: check globally. */
    authorize: (context: StorageAuthorizationContext) => boolean;
    authorizeCrossStack: (stackName: string) => boolean;
    /**
     * Throws when the target volume cannot be restored into. It runs once the
     * caller is authorized, because whether a volume exists is not reported to a
     * caller who may not restore this point.
     */
    assertTargetAvailable?: () => Promise<void>;
    /**
     * One path of the point, absolute within it (`/data/db.sqlite`), to restore
     * alone at its own place in the new volume. Omitted restores the whole point.
     */
    path?: string;
  }): Promise<AdmissionResult> {
    this.requireReady();
    const point = this.points.get(input.pointId);
    const storage = point ? StorageIdentityStore.getInstance().getById(point.storageId) : null;
    await this.requireStorageAccess(storage, input.authorize);
    if (!point) throw new RecoveryError('invalid_request');
    const repository = this.repositories.get(point.repositoryId);
    const eligibility = pointRestoreEligibility({
      point,
      storage,
      repository: repository
        ? { ...repository, active: this.repositories.getActive()?.id === repository.id }
        : null,
      retired: this.points.isRetired(point.id),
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
    const source = eligibility.point;
    const targetStorage = eligibility.storage;
    const targetRepository = eligibility.repository;

    const knownStackNames = await knownStacksFor(this.nodeId);

    // A target named after a known stack's Compose project would plant data
    // under a name that stack's own volumes use, so it needs the same access
    // that changing that stack does. Each stack's effective model proves its
    // project name and declared volume names; shared names keep every owner,
    // and exact volume names never widen into project prefixes.
    const targetOwners = await collectRestoreTargetOwners(this.nodeId, knownStackNames);
    for (const owner of targetOwners.volumes.get(input.targetVolumeName) ?? []) {
      if (!input.authorizeCrossStack(owner)) throw new RecoveryError('permission_denied');
    }
    for (const [project, owners] of targetOwners.projects) {
      if (!input.targetVolumeName.startsWith(`${project}_`)) continue;
      for (const owner of owners) {
        if (!input.authorizeCrossStack(owner)) throw new RecoveryError('permission_denied');
      }
    }
    // A stack whose model cannot be rendered might declare this target. The
    // caller must hold the node-wide rule, exactly as an unrenderable source
    // dependent is handled, rather than letting the target check fail open.
    if (targetOwners.unknown) this.requireNodeWideAccess(input.authorize);
    // Sencho's own volumes (the recovery repository, a volume mounted into this
    // container) are not restore targets even when the volume is currently gone
    // and the existence check below would see nothing to refuse.
    const self = SelfIdentityService.getInstance();
    if (self.isOwnVolume(input.targetVolumeName) || self.isRecoveryVolume(input.targetVolumeName)) {
      throw new RecoveryError('invalid_request');
    }
    await input.assertTargetAvailable?.();
    // A path restore names a path that must be in the point: the read half
    // answers from the snapshot itself, before any row or volume exists, so a
    // missing path is refused instead of restoring an empty volume.
    const pathScope = input.path === undefined ? undefined : await this.requirePathInPoint(source, targetRepository, input.path);

    // The check at the top ran before the awaits; a replace may have finished since.
    this.requireRepositoryNotReplaced(targetRepository.id);

    // The operation, the repository lock and the intent exist together or not at
    // all: a refused restore (a held lock, a second restore into the same target)
    // leaves no row, so the same key can be sent again.
    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'restore',
        storageId: targetStorage.id,
        pointId: source.id,
        actor: input.actor,
        transport: input.transport,
        requestDigest: input.requestDigest,
      },
      [{ scope: 'repository', resourceKey: targetRepository.id }],
      (operation) => this.intents.record({
        operationId: operation.id,
        pointId: source.id,
        targetVolume: input.targetVolumeName,
        actor: input.actor,
        processEpoch: this.processEpoch,
        pathScope,
      }),
    );
    if (started.replayed || !started.setup) return { operation: started.operation, replayed: true };

    const operationId = started.operation.id;
    const intent = started.setup;
    this.schedule(operationId, () => this.runRestore(operationId, intent.id, source.id, targetRepository));
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  /**
   * The point-relative form of `pointPath` when the point holds it, after one
   * record-only read of the snapshot. The root itself is not a path restore.
   */
  private async requirePathInPoint(
    point: ReadablePoint | RecoveryPoint,
    repository: RepositoryDescriptor,
    pointPath: string,
  ): Promise<string> {
    if (pointPath === '/' || !point.snapshotId) {
      throw new RecoveryError('invalid_request', {
        detail: pointPath === '/' ? 'Restore the whole point on the restore route.' : undefined,
      });
    }
    // A restore work directory a point carries is never restored on its own: it
    // holds the data an earlier overwrite replaced, not the root's own content.
    if (isRecoveryWorkDirName(pointPath.split('/')[1] ?? '')) {
      throw new RecoveryError('invalid_request', { reason: 'unsupported_entry_type' });
    }
    const release = acquirePointReadSlot(repository.id);
    if (!release) {
      throw new RecoveryError('capability_unavailable', {
        reason: 'read_capacity',
        detail: 'This node is already reading as many saved points as it allows. Try again shortly.',
      });
    }
    try {
      const operationId = `read-${randomUUID()}`;
      const controller = new AbortController();
      const engine = this.buildEngine(repository, operationId, controller.signal) as BackupEngine & Partial<PointContentReader>;
      if (typeof engine.readDirectory !== 'function') {
        throw new RecoveryError('capability_unavailable', {
          detail: 'The recovery engine on this node cannot read saved point contents.',
        });
      }
      const read = await engine.readDirectory(
        { snapshotId: point.snapshotId, repositoryId: repository.id, path: pointPath },
        { offset: 0, pageSize: 0 },
        { operationId, signal: controller.signal },
      );
      if (!read.ok) throw new RecoveryError(read.errorClass);
      if (!read.evidence.found) throw new RecoveryError('invalid_request', { reason: 'path_not_found' });
    } finally {
      release();
    }
    return pointPath.replace(/^\/+/, '');
  }

  /**
   * Every fact the overwrite confirmation screen needs, from one observation.
   * Writes nothing, starts nothing, and is authorized like the overwrite itself
   * so a caller who may not run it is not shown which stacks it would stop.
   */
  async previewOverwrite(input: {
    pointId: string;
    actor: string;
    transport: RecoveryOperation['transport'];
    hubNode?: { id: number; name: string };
    authorizeStack: (stackName: string) => boolean;
    authorizeGlobal: () => boolean;
    /** Global `system:settings`, for a detached storage identity. */
    authorizeDetached?: () => boolean;
  }): Promise<OverwritePreview> {
    // Access first: a caller who may not restore this volume is told so even
    // while the engine is still starting.
    await this.requireStorageAccessForIntent(input.pointId, input);
    this.requireReady();
    return buildOverwritePreview({ ...(await this.overwriteDeps(input)), hubNode: input.hubNode }, input.pointId);
  }

  /**
   * Admit a restore over the point's own volume.
   *
   * The confirmation token recomputed here is the whole point: it is bound to the
   * point, the storage generation, the repository and the exact container set, so
   * a state that moved since the preview writes no row and the operator is told
   * to preview again. The operation, both locks and the intent exist together.
   */
  async admitOverwrite(input: {
    pointId: string;
    confirmationToken: string;
    /** The volume name typed back; a host directory takes `confirmHostPath` instead. */
    confirmVolumeName?: string;
    confirmHostPath?: string;
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: RecoveryOperation['transport'];
    authorizeStack: (stackName: string) => boolean;
    authorizeGlobal: () => boolean;
    /** Global `system:settings`, for a detached storage identity. */
    authorizeDetached?: () => boolean;
  }): Promise<AdmissionResult> {
    this.requireReady();
    const repository = this.requireActiveRepository();

    // A replay is answered before the observation: by then the first attempt has
    // fenced the workloads and recorded an intent, and re-observing would refuse
    // its own work as a changed precondition.
    const replay = this.operations.findReplay({
      idempotencyKey: input.idempotencyKey,
      kind: 'restore',
      actor: input.actor,
      transport: input.transport,
      requestDigest: input.requestDigest,
      pointId: input.pointId,
    });
    if (replay) return { operation: replay, replayed: true, intentId: this.intents.getByOperation(replay.id)?.id };

    // The preview and the start share one set of admission checks.
    await this.requireStorageAccessForIntent(input.pointId, input);
    // Built after the check, whose render takes time: the stacks it lists are the
    // ones this restore locks and checks again before the swap.
    const deps = await this.overwriteDeps(input);
    const admitted = await prepareOverwriteAdmission(deps, {
      pointId: input.pointId,
      confirmationToken: input.confirmationToken,
      confirmVolumeName: input.confirmVolumeName,
      confirmHostPath: input.confirmHostPath,
    });
    this.requireRepositoryStillActive(repository.id);

    // The stacks whose containers the fence will own. A lifecycle request on one
    // of them must lose to this restore, and this restore must lose to a
    // lifecycle that is already running, which is what the lock vocabulary says
    // without a second rule.
    // Every stack whose model declares the volume, including one that has no
    // container right now: a deploy of it would start one on half-swapped data.
    const stacks = admitted.stacks;
    const stackLocks = StackOpLockService.getInstance();
    const heldStacks: string[] = [];
    const releaseStacks = (): void => {
      for (const name of heldStacks) stackLocks.release(this.nodeId, name);
    };

    const intentId = randomUUID();
    let started;
    try {
      for (const stackName of stacks) {
        const acquired = stackLocks.tryAcquire(this.nodeId, stackName, 'data_restore', input.actor);
        if (!acquired.acquired) {
          throw new RecoveryError('lock_held', {
            detail: 'A stack that uses this volume is already changing. Wait for it to finish, then preview again.',
          });
        }
        heldStacks.push(stackName);
      }
      started = this.operations.admit(
        {
          idempotencyKey: input.idempotencyKey,
          kind: 'restore',
          storageId: admitted.storage.id,
          pointId: admitted.point.id,
          actor: input.actor,
          transport: input.transport,
          requestDigest: input.requestDigest,
        },
        [
          { scope: 'storage', resourceKey: admitted.storageKey },
          { scope: 'repository', resourceKey: repository.id },
        ],
        // One implementation of the admission rows: the intent, the source hold
        // and the exact fence set, written inside the operation's transaction.
        (operation) => {
          // A host directory inside or around one another operation holds is
          // refused here, inside the admission, where no other admission can race it.
          if (admitted.targetPaths) assertNoOverlappingFsWork(admitted.targetPaths.hostPath, admitted.storageKey);
          return recordOverwriteIntent(deps, {
            intentId,
            operationId: operation.id,
            pointId: admitted.point.id,
            targetVolume: admitted.targetVolume,
            targetPaths: admitted.targetPaths,
            actor: input.actor,
            processEpoch: this.processEpoch,
            expectedGenerationToken: admitted.liveGenerationToken,
            fenceMembers: admitted.fenceMembers,
            dependentStacks: admitted.stacks,
            lockOnlyStacks: admitted.lockOnlyStacks,
          });
        },
      );
    } catch (err) {
      releaseStacks();
      throw err;
    }
    const intent = started.setup;
    if (started.replayed || !intent) {
      releaseStacks();
      return { operation: started.operation, replayed: true };
    }

    const operationId = started.operation.id;
    this.schedule(operationId, async () => {
      try {
        await this.runOverwrite(operationId, intent.id, repository, deps);
      } finally {
        releaseStacks();
      }
    });
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  /** The operator's answer to an overwrite that did not settle. */
  async resolveOverwrite(input: {
    intentId: string;
    action: ResolveAction;
    actor: string;
    authorizeStack: (stackName: string) => boolean;
    authorizeGlobal: () => boolean;
    /** Global `system:settings`, for a detached storage identity. */
    authorizeDetached?: () => boolean;
  }): Promise<{ outcome: string }> {
    const intent = this.intents.get(input.intentId);
    // An id that names nothing is answered the same way a record the caller may
    // not touch is, unless the caller holds the action node-wide.
    if (!intent || intent.targetMode !== 'staged_overwrite') {
      await this.requireStorageAccessForIntent('', input);
      throw new RecoveryError('invalid_request');
    }
    // The stacks the fence stopped, not only the stacks that use the volume now.
    await this.requireStorageAccessForIntent(
      intent.pointId,
      input,
      overwriteIntentScope(intent, RestoreFenceStore.getInstance()),
    );
    this.requireReady();
    const operation = intent.operationId ? this.operations.get(intent.operationId) : null;
    // A decision taken while this process is still working on the intent would
    // race the pipeline. The answer is a wait, not a second writer.
    if (operation && this.work.has(operation.id)) throw new RecoveryError('lock_held');
    if (operation && (operation.state === 'queued' || operation.state === 'running')) {
      throw new RecoveryError('lock_held');
    }
    // A settle moves data and then lets the containers go, so each restore is settled
    // by one call at a time. Nothing is awaited between this check and the claim.
    const { settling } = RecoveryEngineService;
    if (settling.has(intent.id)) {
      throw new RecoveryError('lock_held', {
        detail: 'This restore is already being settled. Wait for that to end, then read the restore again.',
      });
    }
    settling.add(intent.id);
    try {
      return await resolveOverwriteIntent(await this.overwriteDeps(input), {
        intentId: input.intentId,
        action: input.action,
      });
    } finally {
      // The restore may have settled even when the answer is a refusal (a retry
      // that proved the data and then could not release the fence): its
      // operation follows what is proven. This never replaces the answer; an
      // operation left behind is settled by the next retry or start.
      try {
        settleInterruptedOverwriteOperations(this.intents, this.operations, input.intentId);
      } catch (err) {
        console.warn('[Recovery] Could not settle the operation of restore %s:', sanitizeForLog(input.intentId), errorMessageForLog(err));
      }
      settling.delete(intent.id);
    }
  }

  // --- Point contents (read-only) -------------------------------------------

  /**
   * One page of one directory of a saved point, with the evidence that says
   * what the point is.
   *
   * A read writes no operation row and takes no lock: a snapshot is immutable,
   * so two reads cannot disagree, and a read never holds up a capture. It does
   * take one of the node's read slots, counted per repository.
   */
  async browsePoint(input: PointReadInput & { offset: number }): Promise<PointListing> {
    const opened = await this.openPointRead(input);
    try {
      const read = await opened.reader.readDirectory(
        opened.request,
        { offset: input.offset, pageSize: POINT_BROWSE_PAGE_SIZE },
        opened.ctx,
      );
      if (!read.ok) throw new RecoveryError(read.errorClass);
      if (!read.evidence.found) throw new RecoveryError('invalid_request', { reason: 'path_not_found' });
      if (read.evidence.self.type !== 'directory') {
        throw new RecoveryError('invalid_request', { reason: 'not_a_directory' });
      }
      const verifications = this.points.latestVerificationsForPoints([opened.point.id]).get(opened.point.id) ?? [];
      return {
        point: describePointReadEvidence(opened.point, opened.storage, verifications),
        path: input.path,
        entries: read.evidence.entries,
        skipped: skippedInDirectory(opened.point.exclusions, input.path),
        offset: input.offset,
        nextOffset: read.evidence.nextOffset,
        limits: { pageSize: POINT_BROWSE_PAGE_SIZE, concurrentReads: POINT_READ_CONCURRENCY },
      };
    } finally {
      opened.release();
    }
  }

  /**
   * Prepare one file's download. A record-only read proves the path is a regular
   * file with a size, so the caller can send `Content-Length` before a byte
   * moves; `stream` then runs the dump. A symlink is never followed: its target
   * is not in the point. A directory and a special file have no body.
   */
  async prepareDownload(input: PointReadInput): Promise<PointContentDownload> {
    const opened = await this.openPointRead(input);
    try {
      const read = await opened.reader.readDirectory(opened.request, { offset: 0, pageSize: 0 }, opened.ctx);
      if (!read.ok) throw new RecoveryError(read.errorClass);
      if (!read.evidence.found) throw new RecoveryError('invalid_request', { reason: 'path_not_found' });
      const self = read.evidence.self;
      if (self.type !== 'file' || self.size === null) {
        throw new RecoveryError('invalid_request', { reason: 'unsupported_entry_type' });
      }
      const entry: PointFileEntry = { ...self, type: 'file', size: self.size };
      return {
        entry,
        stream: (sink) => opened.reader.dumpFile(opened.request, entry.size, sink, opened.ctx),
        release: opened.release,
      };
    } catch (err) {
      opened.release();
      throw err;
    }
  }

  /**
   * Authorize, check and open one content read. Access is decided first, on the
   * dependents resolved for this request with a Compose render, so a caller who
   * may not read the storage is refused even while the engine is starting, and
   * an unknown id is answered as a denial unless the caller may know ids.
   */
  private async openPointRead(input: PointReadInput): Promise<OpenedPointRead> {
    const point = this.points.get(input.pointId);
    if (!point) {
      if (!input.mayLearnIdIsUnknown()) throw new RecoveryError('permission_denied');
      throw new RecoveryError('invalid_request', { detail: 'No recovery point on this node has that id.' });
    }
    const storage = StorageIdentityStore.getInstance().getById(point.storageId);
    if (!input.authorize(await this.pointContentReadTarget(storage))) {
      throw new RecoveryError('permission_denied');
    }
    this.requireReady();
    if (!storage) throw new RecoveryError('identity_unknown');

    const eligibility = pointReadEligibility(point, storage, {
      id: point.repositoryId,
      active: this.repositories.getActive()?.id === point.repositoryId,
    }, this.points.isRetired(point.id));
    if (!eligibility.readable) {
      if (eligibility.reason === 'repository_replaced') {
        throw new RecoveryError('repository_unavailable', {
          reason: 'repository_replaced',
          detail: 'This point is in a recovery repository that has been replaced, and it can no longer be read here.',
        });
      }
      throw new RecoveryError('invalid_request', { reason: eligibility.reason });
    }
    const readable = eligibility.point;
    const repository = this.repositories.get(point.repositoryId);
    if (!repository) throw new RecoveryError('repository_unavailable');

    const release = acquirePointReadSlot(repository.id);
    if (!release) {
      // The node is busy, not lacking the feature: the shared capability sentence
      // would say volume protection is unavailable, so this refusal says to retry.
      throw new RecoveryError('capability_unavailable', {
        reason: 'read_capacity',
        detail: 'This node is already reading as many saved points as it allows. Try again shortly.',
      });
    }
    try {
      const operationId = `read-${randomUUID()}`;
      const engine = this.buildEngine(repository, operationId, input.signal) as BackupEngine & Partial<PointContentReader>;
      if (typeof engine.readDirectory !== 'function' || typeof engine.dumpFile !== 'function') {
        // The node protects volumes but its engine predates this read path. The
        // shared sentence would say volume protection is unavailable, which is not
        // what happened, so this refusal says what it means.
        throw new RecoveryError('capability_unavailable', {
          detail: 'The recovery engine on this node cannot read saved point contents.',
        });
      }
      return {
        point: readable,
        storage,
        reader: engine as BackupEngine & PointContentReader,
        request: { snapshotId: readable.snapshotId, repositoryId: repository.id, path: input.path },
        ctx: { operationId, signal: input.signal },
        release,
      };
    } catch (err) {
      release();
      throw err;
    }
  }

  /** What a content read is decided on, from the dependents resolved now with a render. */
  private async pointContentReadTarget(storage: StorageIdentity | null): Promise<PointContentReadTarget> {
    if (!storage) return { kind: 'detached' };
    const resolution = await this.resolveStorageDependents(storage);
    // A container no stack owns depends on the directory: the read is held to
    // the node-wide rule an unrenderable model gets.
    return pointContentReadTargetFor(
      storage.storageKey,
      resolution.unownedContainer ? { ...resolution, kind: 'unrenderable', stackName: '' } : resolution,
    );
  }

  /** The deps every overwrite entry point needs, so the three cannot drift. */
  private async overwriteDeps(input: {
    actor: string;
    transport?: RecoveryOperation['transport'];
    authorizeStack: (stackName: string) => boolean;
    authorizeGlobal: () => boolean;
  }): Promise<OverwriteDeps> {
    return {
      nodeId: this.nodeId,
      nodeName: DatabaseService.getInstance().getNode(this.nodeId)?.name ?? 'this node',
      transport: input.transport ?? 'local',
      docker: this.docker(),
      runner: () => this.helperRunner(),
      points: this.points,
      repositories: this.repositories,
      intents: this.intents,
      fence: RestoreFenceStore.getInstance(),
      ownerNodeKey: await ownerNodeKeyFor(this.nodeId, this.docker()),
      knownStackNames: await knownStacksFor(this.nodeId),
      actor: input.actor,
      authorizeStack: input.authorizeStack,
      authorizeGlobal: input.authorizeGlobal,
    };
  }

  private async requireStorageAccessForIntent(
    pointId: string,
    authorize: {
      authorizeStack: (stackName: string) => boolean;
      authorizeGlobal: () => boolean;
      /** Global `system:settings`, the rule a detached storage identity gets. */
      authorizeDetached?: () => boolean;
    },
    recorded?: OverwriteIntentScope,
  ): Promise<void> {
    const point = this.points.get(pointId);
    const storage = point ? StorageIdentityStore.getInstance().getById(point.storageId) : null;
    await this.requireStorageAccess(storage, (context) => {
      if (context.detached) return authorize.authorizeDetached?.() ?? false;
      if (context.storageKey === null) return authorize.authorizeGlobal();
      // A storage identity that once held points and has no current dependent is
      // detached: every access needs global `system:settings`, exactly as its
      // point contents do. A live volume that never held a point keeps the
      // node-wide stack rule.
      if (context.dependents.length === 0 && context.hasHistoricalPoints) {
        return authorize.authorizeDetached?.() ?? false;
      }
      for (const dependent of context.dependents) {
        if (!authorize.authorizeStack(dependent.stackName)) return false;
      }
      // An intent adds the stacks its fence owns to the live and stored ones, so
      // a dependency dropped since cannot narrow the check.
      if (recorded?.unowned && !authorize.authorizeGlobal()) return false;
      for (const stackName of recorded?.stacks ?? []) {
        if (!authorize.authorizeStack(stackName)) return false;
      }
      return true;
    });
  }

  /** Run one staged overwrite and settle its operation exactly once. */
  private async runOverwrite(
    operationId: string,
    intentId: string,
    repository: RepositoryDescriptor,
    deps: OverwriteDeps,
  ): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal ?? new AbortController().signal;
    const engine = this.buildEngine(repository, operationId, signal);
    const intent = this.intents.get(intentId);
    await runOverwritePipeline({
      deps: { ...deps, docker: this.docker(), runner: () => this.helperRunner() },
      operationId,
      intentId,
      repository,
      engine,
      context: this.engineContext(operationId, intent?.pointId ?? null, signal, repository),
      finish: (outcome) => this.operations.finish(operationId, outcome),
      onProgress: (progress) => this.onProgress(operationId, progress),
    });
  }

  /** Whether this storage key has any point, in any generation. */
  private hasHistoricalPoints(storageKey: string): boolean {
    return this.points.listForStorageKey(storageKey).length > 0;
  }

  /** What a capture is authorized on: the decision every other change to the storage gets. */
  private captureAccessContext(
    storageKey: string,
    resolution: DependentResolution,
    knownStackNames: readonly string[],
  ): StorageAuthorizationContext {
    const hasHistoricalPoints = this.hasHistoricalPoints(storageKey);
    const target = storageAccessTargetFor({ storageKey, resolution, knownStackNames, hasHistoricalPoints });
    return {
      storageKey: target ? storageKey : null,
      dependents: existingDependents(resolution.dependents, knownStackNames),
      hasHistoricalPoints,
      knownStackNames,
      detached: target?.detached,
    };
  }

  /**
   * The dependents an authorization must cover: the recorded rows whose stack
   * still exists, plus the live set as the resolver found it. A deleted stack's
   * leftover row cannot widen the check; an intent stack that no longer exists
   * is added by the caller and stays checked.
   */
  private currentDependents(
    storage: StorageIdentity,
    liveDependents: readonly StorageDependent[],
    knownStackNames: readonly string[],
  ): StorageDependent[] {
    const found = new Map<string, StorageDependent>();
    const record = (dependent: StorageDependent): void => {
      found.set(`${dependent.stackName}\u0000${dependent.serviceName ?? ''}`, dependent);
    };
    for (const dependent of StorageIdentityStore.getInstance().listDependents(storage.storageKey)) {
      if (knownStackNames.includes(dependent.stackName)) record(dependent);
    }
    for (const dependent of existingDependents(liveDependents, knownStackNames)) record(dependent);
    return [...found.values()];
  }

  /**
   * Hold the caller to the access `authorize` encodes for a storage, before the
   * caller is told anything about a record. A storage that is missing (an unknown
   * point, or a point whose storage record is gone) has no dependents to check, so
   * the node-wide decision applies, the same one a storage no stack declares gets.
   */
  private async requireStorageAccess(
    storage: StorageIdentity | null,
    authorize: (context: StorageAuthorizationContext) => boolean,
  ): Promise<void> {
    if (!storage) {
      this.requireNodeWideAccess(authorize);
      return;
    }
    const knownStackNames = await knownStacksFor(this.nodeId);
    const resolution = await this.resolveStorageDependents(storage, knownStackNames);
    const hasHistoricalPoints = this.hasHistoricalPoints(storage.storageKey);
    const target = storageAccessTargetFor({ storageKey: storage.storageKey, resolution, knownStackNames, hasHistoricalPoints });
    // An unrenderable model makes the full dependent set unknown, and so does a
    // container no stack owns that depends on a host directory; the check then
    // runs without a stack, which the caller does for a null storage key.
    const context: StorageAuthorizationContext = {
      storageKey: target ? storage.storageKey : null,
      dependents: this.currentDependents(storage, resolution.dependents, knownStackNames),
      hasHistoricalPoints,
      knownStackNames,
      detached: target?.detached,
    };
    if (!authorize(context)) throw new RecoveryError('permission_denied');
  }

  /** Every stack that depends on a stored storage, resolved now with a Compose render. */
  private async resolveStorageDependents(
    storage: StorageIdentity,
    knownStackNames?: readonly string[],
  ): Promise<DependentResolution> {
    const docker = this.docker();
    const adapter = storageAdapterFor(storage.kind, {
      nodeId: this.nodeId,
      docker,
      ownerNodeKey: await ownerNodeKeyFor(this.nodeId, docker),
      knownStackNames: knownStackNames ?? await knownStacksFor(this.nodeId),
    });
    return adapter.dependents(storage, { render: true });
  }

  private requireNodeWideAccess(
    authorize: (context: StorageAuthorizationContext) => boolean,
  ): void {
    if (!authorize({
      storageKey: null,
      dependents: [],
      hasHistoricalPoints: false,
      knownStackNames: [],
    })) throw new RecoveryError('permission_denied');
  }

  /** Provision, or replace, this node's repository. */
  async admitRepositoryInit(input: {
    actor: string;
    idempotencyKey: string;
    replace: boolean;
    transport: RecoveryOperation['transport'];
  }): Promise<AdmissionResult> {
    this.requireReady();
    // A provision request that is not a replacement resumes the repository this
    // node already has. Allocating a new generation here would move the active
    // pointer and strand every existing point, which is the opposite of what an
    // operator repeating a request means.
    const existing = this.repositories.listForAuthority(getRecoveryAuthorityId());
    const active = this.repositories.getActive();
    const highestGeneration = existing.reduce(
      (highest, repository) => Math.max(highest, generationOfLocator(repository.locator) ?? 1),
      0,
    );
    const activeGeneration = active ? generationOfLocator(active.locator) ?? 1 : 0;
    // A generation newer than the active one never took over: a replace failed
    // after registering it. A retry continues that half-built generation rather
    // than allocating another one and stranding work the first attempt started.
    const halfBuiltGeneration = highestGeneration > activeGeneration ? highestGeneration : null;
    const generation = input.replace
      ? halfBuiltGeneration ?? highestGeneration + 1
      : Math.max(1, highestGeneration);
    // Already provisioned and working: a repeated request confirms it and
    // changes nothing, including the password that opens the existing points.
    const confirmsOnly = !input.replace && active !== null && active.repositoryFingerprint !== null;
    // Work that builds or replaces an existing repository holds the lock of the
    // repository every capture, check and restore holds, taken with the admission,
    // so none of them runs next to it and a second replace is refused too. The new
    // repository's own lock is taken once its row exists, inside provisioning.
    const started = this.operations.admit(
      {
        idempotencyKey: input.idempotencyKey,
        kind: 'repository_init',
        actor: input.actor,
        transport: input.transport,
        requestDigest: sha256Digest(['repository_init', input.replace ? 'replace' : 'provision']),
      },
      !confirmsOnly && active ? [{ scope: 'repository', resourceKey: active.id }] : [],
    );
    if (started.replayed) return { operation: started.operation, replayed: true };
    const operationId = started.operation.id;
    if (confirmsOnly) {
      // Confirming is a read that holds no lock, so it runs beside a capture. It
      // answers `succeeded` only for a repository that opens, never for a row.
      this.schedule(operationId, () => this.runRepositoryConfirm(operationId, active));
    } else {
      this.schedule(operationId, () => this.runRepositoryInit(operationId, input.replace, generation));
    }
    return { operation: this.operations.get(operationId) ?? started.operation, replayed: false };
  }

  // --- Cancellation and progress -------------------------------------------

  /** Ask a running operation to stop. Answers false when nothing is running. */
  cancel(operationId: string): boolean {
    const running = this.work.get(operationId);
    if (!running) return false;
    running.controller.abort();
    return true;
  }

  progressFor(operationId: string): RecoveryProgress | null {
    return this.work.get(operationId)?.progress ?? null;
  }

  // --- Background work -----------------------------------------------------

  private schedule(operationId: string, work: () => Promise<void>): void {
    const controller = new AbortController();
    this.work.set(operationId, { controller, progress: null });
    const pending = work()
      .catch((err: unknown) => {
        // Every path settles its own operation; this is the last resort for a bug.
        console.error('[Recovery] Operation %s failed unexpectedly:', operationId, errorMessageForLog(err));
        this.settleFailed(operationId, classifyRecoveryError(err));
      })
      .finally(() => {
        this.work.delete(operationId);
        this.pending.delete(operationId);
      });
    this.pending.set(operationId, pending);
  }

  /** Test seam: wait for every background operation started here to settle. */
  async whenIdleForTests(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending.values()]);
    }
  }

  private settleFailed(operationId: string, errorClass: RecoveryErrorClass): void {
    try {
      const operation = this.operations.get(operationId);
      if (!operation) return;
      this.operations.finish(operationId, { state: 'failed', errorClass });
    } catch (err) {
      console.error('[Recovery] Could not settle operation %s:', operationId, errorMessageForLog(err));
    }
  }

  private onProgress(operationId: string, progress: RecoveryProgress): void {
    const running = this.work.get(operationId);
    if (running) running.progress = progress;
  }

  private engineContext(
    operationId: string,
    pointId: string | null,
    signal: AbortSignal,
    repository: RepositoryDescriptor,
  ): EngineExecutionContext {
    const lock = this.operations.getLock('repository', repository.id);
    if (!lock) throw new RecoveryError('lock_stale');
    return {
      operationId,
      pointId,
      lock,
      signal,
      onProgress: (progress) => this.onProgress(operationId, progress),
    };
  }

  private async runCreatePoint(
    operationId: string,
    pointId: string,
    storageId: string,
    repository: RepositoryDescriptor,
  ): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal ?? new AbortController().signal;
    const storage = StorageIdentityStore.getInstance().getById(storageId);
    const point = this.points.get(pointId);
    if (!storage || !point) {
      this.settleFailed(operationId, 'identity_unknown');
      return;
    }
    this.onProgress(operationId, {
      operationId, phase: 'preparing', filesDone: 0, bytesDone: 0, bytesTotal: null,
    });

    const engine = this.buildEngine(repository, operationId, signal);
    let result;
    try {
      result = await engine.createPoint(
        { storage, repository, trigger: 'manual', actor: point.actor, kind: 'root' },
        this.engineContext(operationId, pointId, signal, repository),
      );
    } catch (err) {
      await this.afterAbnormalExit(operationId, repository, pointId, classifyRecoveryError(err));
      return;
    }

    if (!result.ok) {
      if (result.errorClass === 'interrupted') {
        // Cancel: the backup kept restic's lock, so clear it while Sencho still
        // holds the repository lock, then settle the point and the operation.
        // A failed unlock is not a clean cancellation: the restic lock may still
        // be held, so the operation stays completion_unknown and its repository
        // lock is marked stale for review instead of being released.
        const cleared = await this.clearResticLocks(operationId, repository);
        this.points.finalize(pointId, { status: 'failed', errorClass: 'interrupted' });
        this.operations.finish(operationId, cleared ? { state: 'cancelled' } : { state: 'completion_unknown' });
        await this.refreshHealthDeep(operationId);
        return;
      }
      await this.afterAbnormalExit(operationId, repository, pointId, result.errorClass);
      return;
    }

    const finalized = this.points.finalize(pointId, { status: 'succeeded', evidence: result.evidence });
    const outcome: OperationFinish = finalized.status === 'partial'
      ? { state: 'partial', errorClass: 'source_unreadable' }
      : { state: 'succeeded' };

    // Repository-wide verification, before the operation ends: a missing pack must
    // stop every point in this repository from reading Protected.
    await this.verifyRepository(operationId, repository, 'engine_check_metadata');
    this.operations.finish(operationId, outcome);
    await this.refreshHealthDeep(operationId);
  }

  /**
   * A capture that did not finish normally. Clear restic's own locks while
   * Sencho still holds the repository lock, settle the point, then the operation.
   */
  private async afterAbnormalExit(
    operationId: string,
    repository: RepositoryDescriptor,
    pointId: string,
    errorClass: RecoveryErrorClass,
  ): Promise<void> {
    // A failed capture may have left restic's lock behind exactly like a
    // cancellation. An unlock that cannot be proven is completion_unknown, so
    // the repository lock turns stale for review instead of being released.
    const cleared = await this.clearResticLocks(operationId, repository);
    try {
      this.points.finalize(pointId, { status: 'failed', errorClass });
    } catch (err) {
      console.warn('[Recovery] Could not finalize point %s:', pointId, errorMessageForLog(err));
    }
    this.operations.finish(
      operationId,
      cleared ? { state: 'failed', errorClass } : { state: 'completion_unknown' },
    );
    await this.refreshHealthDeep(operationId);
  }

  private async runVerify(
    operationId: string,
    pointId: string,
    repository: RepositoryDescriptor,
    method: IntegrityMethod,
  ): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal ?? new AbortController().signal;
    const point = this.points.get(pointId);
    if (!point || (point.status !== 'succeeded' && point.status !== 'partial')) {
      this.settleFailed(operationId, 'invalid_request');
      return;
    }
    const engine = this.buildEngine(repository, operationId, signal);
    let result;
    try {
      result = await engine.verifyPoint(point, method, this.engineContext(operationId, pointId, signal, repository));
    } catch (err) {
      result = { ok: false as const, errorClass: classifyRecoveryError(err) };
    }
    if (!result.ok) {
      if (result.errorClass === 'interrupted') {
        this.operations.finish(operationId, { state: 'cancelled' });
        return;
      }
      recordRepositoryCheck(repository.id, method, 'error', operationId);
      this.operations.finish(operationId, { state: 'failed', errorClass: result.errorClass });
      await this.refreshHealthDeep(operationId);
      return;
    }
    recordRepositoryCheck(repository.id, method, result.evidence.result, operationId);
    // A check that found damage ran fine and answered "not intact": ending that
    // `succeeded` would read as a pass in every client that only looks at the
    // operation state. The repository-wide record above is what coverage reads.
    this.operations.finish(
      operationId,
      result.evidence.result === 'mismatch'
        ? { state: 'failed', errorClass: 'integrity_mismatch' }
        : { state: 'succeeded' },
    );
    await this.refreshHealthDeep(operationId);
  }

  private async runRepositoryCheck(
    operationId: string,
    repository: RepositoryDescriptor,
    method: IntegrityMethod,
  ): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal ?? new AbortController().signal;
    let outcome: Awaited<ReturnType<typeof checkRepository>>;
    try {
      const secret = this.repositories.readSecret(repository.id);
      outcome = await checkRepository({
        runner: this.helperRunner(),
        repositoryVolume: repository.locator,
        secret,
        operationId,
        signal,
      }, method);
    } catch (err) {
      const errorClass = classifyRecoveryError(err);
      console.warn('[Recovery] Repository check could not run:', errorMessageForLog(err));
      recordRepositoryCheck(repository.id, method, 'error', operationId);
      this.operations.finish(operationId, { state: 'failed', errorClass });
      await this.refreshHealthDeep(operationId);
      return;
    }
    if (outcome.result === 'error' && outcome.errorClass === 'interrupted') {
      this.operations.finish(operationId, { state: 'cancelled' });
      return;
    }
    recordRepositoryCheck(repository.id, method, outcome.result, operationId);
    // A check that ran and found damage is not a pass, as on the verify path.
    this.operations.finish(
      operationId,
      outcome.result === 'mismatch'
        ? { state: 'failed', errorClass: 'integrity_mismatch' }
        : outcome.result === 'error'
          ? { state: 'failed', errorClass: outcome.errorClass }
          : { state: 'succeeded' },
    );
    await this.refreshHealthDeep(operationId);
  }

  private async runRetentionExecute(
    operationId: string,
    work: {
      repository: RepositoryDescriptor;
      reviewedDigest: string;
      reviewedDecisions: ReadonlyMap<string, 'keep' | 'remove'>;
      expected: ExpectedSnapshot[];
    },
  ): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal ?? new AbortController().signal;
    const runs = MaintenanceRunStore.getInstance();
    const repository = work.repository;
    /**
     * A lease that could not be renewed means this node may no longer exclude
     * anyone from the repository. The run stops at the next safe point and its
     * outcome is unknown, because the repository may have been mutated without
     * exclusion.
     */
    let leaseLost = false;
    let pruneStarted = false;
    /** True once a restic helper may have taken the repository's own lock. */
    let resticRan = false;
    const finishWithRestic = async (outcome: OperationFinish): Promise<void> => {
      // restic now takes its own lock. Any non-success ending after a helper ran
      // clears it while Sencho still holds the repository lock, so the next run
      // is not blocked by a dead helper's lock. A run that lost the lock no
      // longer owns the repository: another process and its helper may own it
      // now, and `unlock --remove-all` would remove that helper's lock.
      if (resticRan) {
        const lock = this.operations.getLock('repository', repository.id);
        if (lock?.ownerOperationId === operationId) {
          const cleared = await this.clearResticLocks(operationId, repository);
          if (!cleared) {
            // The restic lock may still be held. Releasing Sencho's lock would
            // let the next run start against a repository restic still thinks is
            // locked, so the outcome is unknown and the lock stays stale for a
            // person to review, exactly as the capture path settles this.
            console.warn(
              '[Recovery] Retention run %s could not clear restic\'s lock; settling completion_unknown',
              operationId,
            );
            runs.update(operationId, { errorClass: 'interrupted' });
            this.operations.finish(operationId, { state: 'completion_unknown' });
            return;
          }
        } else {
          console.warn(
            '[Recovery] Retention run %s no longer owns the repository lock; skipping the restic unlock',
            operationId,
          );
        }
      }
      this.operations.finish(operationId, outcome);
    };
    const settleLeaseLost = async (): Promise<void> => {
      runs.update(operationId, { errorClass: 'interrupted' });
      await finishWithRestic({ state: 'completion_unknown' });
    };
    // The run is locked out from new reads for its whole life; the worker ends
    // that in `finally`, whatever way it settles.
    const heartbeat = setInterval(() => {
      if (leaseLost) return;
      for (const lock of [
        { scope: 'repository' as const, resourceKey: repository.id },
        ...[...new Set(work.expected.map((snapshot) => snapshot.storageKey))]
          .map((storageKey) => ({ scope: 'storage' as const, resourceKey: storageKey })),
      ]) {
        if (!this.operations.renewLockLease(lock.scope, lock.resourceKey, operationId)) {
          // A lock that cannot be renewed may have been released or fenced.
          // Continuing would mutate the repository without exclusion, so the
          // controller is aborted and the run settles unknown.
          leaseLost = true;
          console.warn(
            '[Recovery] Retention run %s lost its %s lock on %s; aborting because the repository is no longer exclusively held',
            operationId, lock.scope, lock.resourceKey,
          );
          this.work.get(operationId)?.controller.abort();
          return;
        }
      }
    }, LOCK_LEASE_TTL_MS / 4);
    heartbeat.unref?.();
    try {
      // Re-evaluate only now that the repository and every touched storage are
      // locked. A hold or a new point added after the preview changes the plan.
      const fresh = buildRetentionPlan();
      if (fresh.activeRepositoryId !== repository.id
        || fresh.digest !== work.reviewedDigest
        || !sameRetentionDecisions(fresh, work.reviewedDecisions)) {
        runs.update(operationId, { errorClass: 'precondition_failed' });
        this.operations.finish(operationId, { state: 'failed', errorClass: 'precondition_failed' });
        return;
      }

      const secret = this.repositories.readSecret(repository.id);
      const ctx = {
        runner: this.helperRunner(),
        repositoryVolume: repository.locator,
        secret,
        operationId,
        signal,
      };
      if (leaseLost) {
        await settleLeaseLost();
        return;
      }
      // A cancellation before the forget starts has not touched the repository,
      // so it may settle `cancelled` without a listing.
      if (signal.aborted) {
        runs.update(operationId, { errorClass: 'interrupted' });
        this.operations.finish(operationId, { state: 'cancelled' });
        return;
      }

      // A plan with nothing approved is a no-op, not a standalone prune. Make
      // no restic or helper call: a scheduled run with an empty set succeeds
      // without touching the repository.
      if (work.expected.length === 0) {
        runs.update(operationId, { forgetState: 'complete', pruneState: 'skipped', errorClass: null });
        this.operations.finish(operationId, { state: 'succeeded' });
        return;
      }

      // Forget every approved snapshot in one call. restic takes its own lock
      // (only `--dry-run` accepts `--no-lock`), and Sencho's repository lock is
      // the outer exclusion. A thrown run is a failed attempt, not a reason to
      // skip the listing that proves what was removed.
      let forget: { ok: true } | { ok: false; errorClass: RecoveryErrorClass };
      resticRan = true;
      try {
        forget = await forgetSnapshots(ctx, work.expected.map((snapshot) => snapshot.snapshotId));
      } catch (err) {
        forget = { ok: false, errorClass: classifyRecoveryError(err) };
      }

      // The listing, not the command's exit code, is the durable truth. It runs
      // even after a cancellation, on a signal of its own: the forget may have
      // removed snapshots before it stopped, and those points must be marked so
      // they are never selected again.
      let listing: Awaited<ReturnType<typeof listSnapshotIds>>;
      try {
        listing = await listSnapshotIds({ ...ctx, signal: undefined });
      } catch (err) {
        listing = { ok: false, errorClass: classifyRecoveryError(err) };
      }
      if (!listing.ok) {
        // The repository state is unproven. Never guess: the run stays unknown
        // and its repository lock is left stale for a person to review.
        runs.update(operationId, { errorClass: 'interrupted', forgetState: 'pending' });
        await finishWithRestic({ state: 'completion_unknown' });
        return;
      }
      const present = new Set(listing.snapshotIds);
      const forgotten = work.expected.filter((snapshot) => !present.has(snapshot.snapshotId));
      const remaining = work.expected.filter((snapshot) => present.has(snapshot.snapshotId));
      if (forgotten.length > 0) {
        this.points.markForgotten(
          forgotten.map((snapshot) => ({
            pointId: snapshot.pointId,
            snapshotId: snapshot.snapshotId,
            repositoryId: snapshot.repositoryId,
            storageKey: snapshot.storageKey,
          })),
          operationId,
        );
      }
      const forgetState = remaining.length === 0
        ? 'complete'
        : forgotten.length > 0 ? 'partial' : 'pending';
      runs.update(operationId, {
        forgottenPointIds: forgotten.map((snapshot) => snapshot.pointId),
        remainingPointIds: remaining.map((snapshot) => snapshot.pointId),
        forgetState,
        errorClass: forget.ok ? null : forget.errorClass,
      });

      // The repository may have changed without exclusion while the forget ran.
      // The removals are recorded above; nothing else runs.
      if (leaseLost) {
        await settleLeaseLost();
        return;
      }

      if (forgetState !== 'complete') {
        // Never prune what was not fully forgotten: the remaining packs are still
        // referenced by snapshots the administrator did not approve for removal.
        const errorClass = forget.ok ? 'node_error' : forget.errorClass;
        await finishWithRestic(
          forgetState === 'partial'
            ? { state: 'partial', errorClass }
            : { state: 'failed', errorClass },
        );
        return;
      }

      if (signal.aborted) {
        // The snapshots are already forgotten and marked; stopping before the
        // prune is a clean cancellation, not an unknown outcome.
        await finishWithRestic({ state: 'cancelled' });
        return;
      }

      pruneStarted = true;
      runs.update(operationId, { pruneState: 'pending', pruneStartedAt: Date.now() });
      const prune = await pruneRepository(ctx);
      if (!prune.ok) {
        // The forgotten points stay forgotten and already marked; only the
        // space reclaim failed.
        runs.update(operationId, { pruneState: 'failed', errorClass: prune.errorClass });
        if (leaseLost) {
          await settleLeaseLost();
          return;
        }
        // An interrupted prune is a cancellation: the approved removals are done
        // and a prune is idempotent, so it can be run again later. A real error
        // is still a failure.
        await finishWithRestic(
          prune.errorClass === 'interrupted'
            ? { state: 'cancelled' }
            : { state: 'failed', errorClass: prune.errorClass },
        );
        return;
      }
      if (leaseLost) {
        await settleLeaseLost();
        return;
      }
      runs.update(operationId, { pruneState: 'succeeded' });
      // restic released its own lock on success, so there is nothing to clear.
      this.operations.finish(operationId, { state: 'succeeded' });
    } catch (err) {
      if (leaseLost) {
        if (pruneStarted) runs.update(operationId, { pruneState: 'failed', errorClass: 'interrupted' });
        await settleLeaseLost();
        return;
      }
      if (signal.aborted) {
        if (pruneStarted) runs.update(operationId, { pruneState: 'failed', errorClass: 'interrupted' });
        runs.update(operationId, { errorClass: 'interrupted' });
        await finishWithRestic({ state: 'cancelled' });
        return;
      }
      const errorClass = classifyRecoveryError(err);
      if (errorClass === 'internal') {
        // An unexpected failure may have been mid-forget or mid-prune. The run
        // row and the operation say the outcome is unknown, and the repository
        // lock stays stale for review.
        console.error('[Recovery] Retention run %s failed unexpectedly:', operationId, errorMessageForLog(err));
        runs.update(operationId, { errorClass: 'interrupted' });
        await finishWithRestic({ state: 'completion_unknown' });
        return;
      }
      runs.update(operationId, { errorClass });
      await finishWithRestic({ state: 'failed', errorClass });
    } finally {
      clearInterval(heartbeat);
      endRepositoryMaintenance(repository.id);
    }
  }

  private async runRestore(
    operationId: string,
    intentId: string,
    pointId: string,
    repository: RepositoryDescriptor,
  ): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal ?? new AbortController().signal;
    const intentRecord = this.intents.get(intentId);
    const point = this.points.get(pointId);
    if (!intentRecord || !intentRecord.targetVolume || !point || !point.snapshotId) {
      this.settleFailed(operationId, 'invalid_request');
      return;
    }
    const targetVolume = intentRecord.targetVolume;

    // Prove the volume before a byte moves. Docker's create returns an existing
    // volume silently, so the label and the creation time are the proof that this
    // is the volume this intent made.
    let created: { labels: Record<string, string>; createdAt: string | null };
    try {
      created = await this.createRestoreTarget(targetVolume, intentId);
      const createdMs = created.createdAt ? Date.parse(created.createdAt) : NaN;
      if (created.labels[HELPER_LABEL_RESTORE_INTENT] !== intentId) throw new RecoveryError('invalid_request');
      if (Number.isFinite(createdMs) && createdMs + 1000 < intentRecord.createdAt) {
        throw new RecoveryError('invalid_request');
      }
    } catch (err) {
      this.intents.advance(intentId, 'rolled_back');
      this.operations.finish(operationId, { state: 'failed', errorClass: classifyRecoveryError(err) });
      return;
    }

    this.intents.advance(intentId, 'staging');
    this.onProgress(operationId, {
      operationId, phase: 'transferring', filesDone: 0, bytesDone: 0, bytesTotal: null,
    });

    const engine = this.buildEngine(repository, operationId, signal);
    let result;
    try {
      result = await engine.restore(
        {
          id: intentId,
          operationId,
          pointId,
          repositoryId: repository.id,
          snapshotId: point.snapshotId,
          target: { mode: 'new_volume', volumeName: targetVolume },
          pathScope: intentRecord.pathScope,
          phase: 'staging',
          actor: intentRecord.actor,
          createdAt: intentRecord.createdAt,
        },
        this.engineContext(operationId, pointId, signal, repository),
      );
    } catch (err) {
      result = { ok: false as const, errorClass: classifyRecoveryError(err) };
    }

    if (!result.ok) {
      const settled = await this.rollbackTarget(intentId, targetVolume);
      this.operations.finish(
        operationId,
        result.errorClass === 'interrupted'
          ? { state: 'cancelled' }
          : { state: 'failed', errorClass: result.errorClass },
      );
      if (!settled) {
        console.error('[Recovery] Restore target %s could not be removed after a failed restore', sanitizeForLog(targetVolume));
      }
      return;
    }

    const partial = result.evidence.verified === false;
    this.intents.advance(intentId, 'staged_verified', {
      filesRestored: result.evidence.filesRestored,
      bytesRestored: result.evidence.bytesRestored,
      verified: result.evidence.verified,
      xattrWarnings: result.evidence.xattrWarnings ?? 0,
    });
    this.intents.advance(intentId, 'committed');
    this.operations.finish(
      operationId,
      partial
        ? { state: 'partial', errorClass: 'attributes_not_restored' }
        : { state: 'succeeded' },
    );
    await this.refreshHealthDeep(operationId);
  }

  private async createRestoreTarget(
    volumeName: string,
    intentId: string,
  ): Promise<{ labels: Record<string, string>; createdAt: string | null }> {
    const docker = this.docker();
    try {
      await docker.createVolume({
        Name: volumeName,
        Driver: 'local',
        Labels: { [HELPER_LABEL_RESTORE_INTENT]: intentId },
      });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status !== 409) {
        console.error('[Recovery] Restore target could not be created:', errorMessageForLog(err));
        // Only a refusal (a socket proxy forbidding volume creation) is a missing
        // capability. A name the daemon rejects is the caller's, and anything
        // else is the node failing.
        if (status === 400) throw new RecoveryError('invalid_request');
        throw new RecoveryError(status === 403 || status === 404 ? 'capability_unavailable' : 'node_error');
      }
    }
    const inspected = await docker.getVolume(volumeName).inspect() as {
      Labels?: Record<string, string> | null;
      CreatedAt?: string;
    };
    return {
      labels: inspected.Labels ?? {},
      createdAt: typeof inspected.CreatedAt === 'string' ? inspected.CreatedAt : null,
    };
  }

  /**
   * Remove a target this intent created, and only that: it must still carry this
   * intent's label and no container may be using it.
   */
  private async rollbackTarget(intentId: string, volumeName: string): Promise<boolean> {
    const docker = this.docker();
    try {
      const inspected = await docker.getVolume(volumeName).inspect() as { Labels?: Record<string, string> | null };
      if ((inspected.Labels ?? {})[HELPER_LABEL_RESTORE_INTENT] !== intentId) {
        this.intents.advance(intentId, 'completion_unknown');
        return false;
      }
      const inUse = await observeVolumeInUse(docker, volumeName);
      if (inUse.inUse) {
        this.intents.advance(intentId, 'completion_unknown');
        return false;
      }
      await docker.getVolume(volumeName).remove({ force: false });
      this.intents.advance(intentId, 'rolled_back');
      return true;
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) {
        this.intents.advance(intentId, 'rolled_back');
        return true;
      }
      console.warn('[Recovery] Could not remove restore target %s:', sanitizeForLog(volumeName), errorMessageForLog(err));
      this.intents.advance(intentId, 'completion_unknown');
      return false;
    }
  }

  /**
   * A plain provision of a repository that already has a fingerprint: open it
   * and compare. A volume that is gone or empty, a key that no longer opens it,
   * a different repository id, or a helper image that cannot be had ends `failed`
   * instead of `succeeded`, because nothing was repaired and the next capture
   * would fail. Only `replace` makes a new repository.
   *
   * It holds no lock, so a replace can move the active pointer while it reads.
   * It then refuses with `lock_held`, as an admission does, and leaves the health
   * snapshot to the repository that is active now.
   */
  private async runRepositoryConfirm(operationId: string, repository: RepositoryDescriptor): Promise<void> {
    const signal = this.work.get(operationId)?.controller.signal;
    const stillActive = (): boolean => this.repositories.getActive()?.id === repository.id;
    const record = (health: LocalVolumeProtectionHealth, deep: boolean): void => {
      if (!stillActive()) return;
      this.healthSnapshot = {
        health,
        checkedAt: Date.now(),
        lastDeepCheckAt: deep ? Date.now() : this.healthSnapshot?.lastDeepCheckAt ?? null,
      };
    };
    const fail = (errorClass: RecoveryErrorClass): void => {
      this.operations.finish(operationId, { state: 'failed', errorClass });
    };
    try {
      // The one pull a plain provision may start, as for a first provision: a
      // status read never downloads, and this is a request to make it work.
      if (!await this.ensureHelperImage()) {
        record({ state: 'unavailable', reason: 'helper_unavailable' }, false);
        fail('capability_unavailable');
        return;
      }
      const cheap = await this.computeCheapHealth();
      // The cheap check reads the active repository, so its answer belongs to
      // this one only while this one is still active.
      if (!stillActive()) {
        fail('lock_held');
        return;
      }
      if (cheap.state === 'unavailable') {
        record(cheap, false);
        fail(errorClassForHealth(cheap.reason));
        return;
      }
      const opened = await readRepositoryConfig({
        runner: this.helperRunner(),
        repositoryVolume: repository.locator,
        secret: this.repositories.readSecret(repository.id),
        signal,
        operationId,
      });
      if (!stillActive()) {
        fail('lock_held');
        return;
      }
      // An aborted read says nothing about the repository, so it records nothing.
      if (opened.kind === 'failed' && opened.errorClass === 'interrupted') {
        fail('interrupted');
        return;
      }
      // Another repository id under the same key is as unusable as none: the
      // points recorded against this one cannot be read from it.
      if (opened.kind === 'open' && opened.fingerprint !== repository.repositoryFingerprint) {
        console.warn('[Recovery] Repository %s opened, but the volume holds a different repository than the one on record', repository.id);
        record({ state: 'unavailable', reason: 'repository_unavailable' }, true);
        fail('repository_unavailable');
        return;
      }
      record(healthForOpened(opened), true);
      if (opened.kind === 'open') {
        this.operations.finish(operationId, { state: 'succeeded' });
      } else {
        fail(opened.kind === 'failed' ? opened.errorClass : 'repository_unavailable');
      }
    } catch (err) {
      const errorClass = classifyRecoveryError(err);
      console.error('[Recovery] Repository confirmation failed:', errorMessageForLog(err));
      record({ state: 'unavailable', reason: healthReasonFor(errorClass) }, false);
      fail(errorClass);
    }
  }

  /**
   * Make the pinned helper image present, pulling it when it is missing.
   * Answers false, after logging, when no image is pinned or the pull fails.
   */
  private async ensureHelperImage(): Promise<boolean> {
    const configured = resolveHelperImageRef();
    if (configured.kind === 'unpinned') return false;
    try {
      const image = await inspectHelperImage(this.docker(), configured);
      if (image.state !== 'present') {
        await pullHelperImage(this.docker(), configured.ref);
        // A digest pull leaves the image untagged and unused by any container,
        // so a dangling-image prune would remove it. Every pull, including the
        // repository-confirm path, registers the id it just made present.
        await this.registerHelperImage(configured.ref);
      }
      return true;
    } catch (err) {
      console.error('[Recovery] Helper image pull failed:', errorMessageForLog(err));
      return false;
    }
  }

  /** Record the helper image id so no prune path can remove it. Best effort. */
  private async registerHelperImage(ref: string): Promise<void> {
    try {
      const inspected = await this.docker().getImage(ref).inspect() as { Id?: string };
      if (inspected.Id) SelfIdentityService.getInstance().registerRecoveryImage(inspected.Id);
    } catch (err) {
      console.warn('[Recovery] Could not register the pulled helper image:', errorMessageForLog(err));
    }
  }

  private async runRepositoryInit(operationId: string, replace: boolean, generation: number): Promise<void> {
    const docker = this.docker();
    const ownerNodeKey = await ownerNodeKeyFor(this.nodeId, docker);
    // A pull happens only for a provision: it is the one place a download is
    // expected, so a status read never starts one.
    if (!await this.ensureHelperImage()) {
      this.settleFailed(operationId, 'capability_unavailable');
      return;
    }

    try {
      await this.provisioner.provision(
        {
          nodeId: this.nodeId,
          docker,
          authorityId: getRecoveryAuthorityId(),
          ownerNodeKey,
          runner: this.helperRunner(),
          operationId,
          // The repository lock is taken as soon as the row exists, so no other
          // repository work can start against a half-provisioned volume.
          acquireLock: (repositoryId) => {
            this.operations.acquireLock('repository', repositoryId, operationId);
          },
          onEvent: (event) => {
            console.log('[Recovery] Repository provisioning: %s', event);
          },
        },
        { replace, generation },
      );
      await this.registerOwnInfrastructure();
      // The repository is provisioned. A health read that fails afterwards is
      // not a provisioning failure, and recording it as one would tell the
      // operator to repair a repository that already works.
      try {
        await this.refreshHealthDeep(operationId);
      } catch (err) {
        console.warn('[Recovery] Post-provision health refresh failed:', errorMessageForLog(err));
      }
      this.operations.finish(operationId, { state: 'succeeded' });
    } catch (err) {
      const errorClass = classifyRecoveryError(err);
      console.error('[Recovery] Repository provisioning failed:', errorMessageForLog(err));
      await this.refreshHealthDeep(operationId);
      this.operations.finish(operationId, { state: 'failed', errorClass });
    }
  }

  // --- Helpers --------------------------------------------------------------

  private async clearResticLocks(operationId: string, repository: RepositoryDescriptor): Promise<boolean> {
    try {
      const secret = this.repositories.readSecret(repository.id);
      return await unlockRepository({
        runner: this.helperRunner(),
        repositoryVolume: repository.locator,
        secret,
        operationId,
      });
    } catch (err) {
      console.warn('[Recovery] Could not clear restic locks after an abnormal exit:', errorMessageForLog(err));
      return false;
    }
  }

  private async verifyRepository(
    operationId: string,
    repository: RepositoryDescriptor,
    method: IntegrityMethod,
  ): Promise<void> {
    try {
      const secret = this.repositories.readSecret(repository.id);
      const outcome = await checkRepository(
        { runner: this.helperRunner(), repositoryVolume: repository.locator, secret, operationId },
        method,
      );
      recordRepositoryCheck(
        repository.id,
        method,
        outcome.result === 'verified' ? 'verified' : outcome.result === 'mismatch' ? 'mismatch' : 'error',
        operationId,
      );
    } catch (err) {
      console.warn('[Recovery] Repository check could not run:', errorMessageForLog(err));
      recordRepositoryCheck(repository.id, method, 'error', operationId);
    }
  }

  private buildEngine(repository: RepositoryDescriptor, operationId: string, signal: AbortSignal): BackupEngine {
    if (RecoveryEngineService.engineFactory) {
      return RecoveryEngineService.engineFactory({ repository, operationId, signal });
    }
    const secret = this.repositories.readSecret(repository.id);
    const docker = this.docker();
    return new ResticEngine({
      runner: this.helperRunner(),
      secret,
      helperImageRef: this.helperImageRef(),
      inspectHelperImage: async () => {
        const configured = resolveHelperImageRef();
        const state = await inspectHelperImage(docker, configured);
        return { state: state.state === 'present' ? 'present' : 'missing' };
      },
      parentSnapshot: (storage, repositoryId) => {
        const candidates = this.points
          .listForStorage(storage.id)
          .filter((p) => p.repositoryId === repositoryId
            && (p.status === 'succeeded' || p.status === 'partial')
            && typeof p.snapshotId === 'string'
            && p.snapshotId !== '');
        return candidates.length > 0 ? candidates[0].snapshotId : null;
      },
      readGenerationToken: async (volumeName) => {
        const ownerNodeKey = await ownerNodeKeyFor(this.nodeId, docker);
        const described = await describeVolumeLocator({ docker, ownerNodeKey, volumeName });
        return probeGenerationToken({
          runner: this.helperRunner(),
          operationId,
          volumeName,
          createdAt: described.createdAt,
        });
      },
      observeInUse: (volumeName) => observeVolumeInUse(docker, volumeName),
      hostRoots: hostRootEngineDeps({ docker, runner: () => this.helperRunner() }),
      repositoryFor: (repositoryId) => {
        const descriptor = this.repositories.get(repositoryId);
        return descriptor ? { id: descriptor.id, locator: descriptor.locator } : null;
      },
      runCheck: async (repositoryVolume, method, ctx) => {
        const secret = this.repositories.readSecret(repository.id);
        const outcome = await checkRepository(
          { runner: this.helperRunner(), repositoryVolume, secret, operationId: ctx.operationId, signal: ctx.signal },
          method,
        );
        return outcome;
      },
      runForget: async (repositoryVolume, snapshotIds, ctx) => {
        const secret = this.repositories.readSecret(repository.id);
        return forgetSnapshots(
          { runner: this.helperRunner(), repositoryVolume, secret, operationId: ctx.operationId, signal: ctx.signal },
          snapshotIds,
        );
      },
      runPrune: async (repositoryVolume, ctx) => {
        const secret = this.repositories.readSecret(repository.id);
        return pruneRepository(
          { runner: this.helperRunner(), repositoryVolume, secret, operationId: ctx.operationId, signal: ctx.signal },
        );
      },
      listSnapshots: async (repositoryVolume, ctx) => {
        const secret = this.repositories.readSecret(repository.id);
        return listSnapshotIds(
          { runner: this.helperRunner(), repositoryVolume, secret, operationId: ctx.operationId, signal: ctx.signal },
        );
      },
    });
  }

  private helperRunner(): RecoveryHelperRunner {
    if (this.runner) return this.runner;
    this.runner = new RecoveryHelperRunner({
      docker: this.docker(),
      authorityId: getRecoveryAuthorityId(),
      processEpoch: this.processEpoch,
      imageRef: this.helperImageRef(),
    });
    return this.runner;
  }

  private helperImageRef(): string {
    const configured = resolveHelperImageRef();
    if (configured.kind !== 'pinned') throw new RecoveryError('capability_unavailable');
    return configured.ref;
  }

  private docker(): Docker {
    return DockerController.getInstance(this.nodeId).getDocker();
  }

  private requireReady(): void {
    if (!this.boot.ready) throw new RecoveryError('capability_unavailable', { reason: 'engine_starting' });
  }

  /**
   * Refuse an admission whose repository stopped being the active one while the
   * request was being checked. It is the same refusal a held repository lock
   * gives, because a replace is what moved it; sent again, the request is
   * checked against the repository that is active now.
   */
  private requireRepositoryStillActive(repositoryId: string): void {
    if (this.repositories.getActive()?.id !== repositoryId) throw new RecoveryError('lock_held');
  }

  /** A point in a repository that is no longer the active one cannot be restored. */
  private requireRepositoryNotReplaced(repositoryId: string): void {
    if (this.repositories.getActive()?.id === repositoryId) return;
    throw new RecoveryError('repository_unavailable', {
      reason: 'repository_replaced',
      detail: 'This point is in a recovery repository that has been replaced, and it can no longer be restored here.',
    });
  }

  private requireActiveRepository(): RepositoryDescriptor {
    const repository = this.repositories.getActive();
    if (!repository) {
      throw new RecoveryError('capability_unavailable', {
        reason: 'repository_not_initialized',
        detail: 'This node has no recovery repository yet. Provision one before taking a point.',
      });
    }
    return repository;
  }
}

/** The health an opened (or unopenable) repository config means. */
function healthForOpened(opened: RepositoryOpenResult): LocalVolumeProtectionHealth {
  if (opened.kind === 'open') return { state: 'available' };
  if (opened.kind === 'absent') return { state: 'unavailable', reason: 'repository_not_initialized' };
  return { state: 'unavailable', reason: healthReasonFor(opened.errorClass) };
}

/** The error class an operation ends with for a health reason that stopped it. */
function errorClassForHealth(
  reason: Extract<LocalVolumeProtectionHealth, { state: 'unavailable' }>['reason'],
): RecoveryErrorClass {
  switch (reason) {
    case 'repository_key_unavailable':
      return 'repository_key_unavailable';
    case 'helper_unavailable':
      return 'capability_unavailable';
    default:
      return 'repository_unavailable';
  }
}

/** The capability reason a repository failure maps to. */
function healthReasonFor(errorClass: RecoveryErrorClass): Extract<LocalVolumeProtectionHealth, { state: 'unavailable' }>['reason'] {
  switch (errorClass) {
    case 'repository_key_unavailable':
      return 'repository_key_unavailable';
    case 'capability_unavailable':
    case 'node_error':
      return 'helper_unavailable';
    case 'identity_unknown':
    case 'repository_unavailable':
      return 'repository_unavailable';
    default:
      return 'repository_unavailable';
  }
}

/** The point-to-decision map a retention plan reviewed. */
function retentionDecisionMap(plan: RetentionPlan): Map<string, 'keep' | 'remove'> {
  return new Map(plan.storages.flatMap((storage) => storage.points.map((point) => [point.pointId, point.decision] as const)));
}

/** Whether a freshly evaluated plan decides exactly the same set, point for point. */
function sameRetentionDecisions(plan: RetentionPlan, reviewed: ReadonlyMap<string, 'keep' | 'remove'>): boolean {
  let count = 0;
  for (const storage of plan.storages) {
    for (const point of storage.points) {
      if (reviewed.get(point.pointId) !== point.decision) return false;
      count += 1;
    }
  }
  return count === reviewed.size;
}

/** A stable digest of a canonical request, so a replayed key cannot answer a different one. */
export function sha256Digest(parts: readonly string[]): string {
  // Kept local to this module so no caller can invent its own canonical form.
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
