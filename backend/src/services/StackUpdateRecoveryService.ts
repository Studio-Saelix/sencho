/**
 * Full-stack update recovery generations: capture, opaque rollback tags,
 * stack-local recovery override, handoff, compensation, and prune holds.
 *
 * Separate from ServiceUpdateRecoveryService (service-scoped snapshots).
 * Does not run Compose; ComposeService / orchestrator own Docker mutations.
 *
 * Recovery fidelity contract (supported):
 * - Prior images are restored via opaque hold tags (`--pull never --no-build`).
 * - Observed running replica count is restored via compose `scale`.
 * - Services that were fully stopped at capture are kept at `scale: 0`.
 * - Authored replica counts are not used when they diverge from observed state.
 */
import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import {
  DatabaseService,
  type StackUpdateRecoveryGenerationRow,
} from './DatabaseService';
import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { buildEffectiveServiceModel } from './effectiveServiceModel';
import {
  classifyReferenceKind,
  resolveComposeProjectContext,
  resolveComposeProjectContextForGeneration,
} from './composeProjectContext';
import {
  collectImageIds,
  collectRollbackTags,
  parseServicesJson,
  parseServicesJsonStrict,
  scrapeRollbackTagsLenient,
  UNSETTLED_STATES,
  unsettledServicesOf,
  type StackRecoveryReplicaCapture,
  type StackRecoveryServiceCapture,
} from './recoveryServicesJson';
import { ComposeProjectClaimError, getComposeCommandTimeoutMs } from './ComposeService';
import type { ComposeMutationResult } from './ComposeService';
import { HealthGateService } from './HealthGateService';
import type { HealthRunReservation } from './gitops/transitions';
import { assessGenerationEligibility } from './rollbackEligibility';
import { enforcePolicyForImageRefs, type PolicyEnforcementOptions } from './PolicyEnforcement';
import { describePolicyBlock } from '../helpers/policyGate';
import type { GitSourceAppliedSpec } from './DatabaseService';
import {
    captureGitOpsRecoveryBinding,
    EMPTY_GITOPS_RECOVERY_CAPTURE,
    isPointFromGit,
    type GitOpsRecoveryCapture,
} from './gitops/recoveryCapture';
import { GitOpsStore } from './gitops/store';
import { GitOpsTransitions } from './gitops/transitions';
import type { GitSourceManifestState } from '../types/gitProjectManifest';
import type {
  RollbackGenerationManifest,
  RollbackGitDbSnapshot,
  RollbackImageIdentity,
  RollbackInvocationRecord,
  RollbackOperationKind,
  RollbackRestoreTransactionMeta,
} from '../types/rollbackGeneration';
import { getBackupBaseDir, RollbackGenerationStore } from './RollbackGenerationStore';
import { stackVersionOf, type StackVersion, type VersionFile } from './gitops/stackVersion';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { isValidStackName } from '../utils/validation';
import { isDockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { leftOutComposeError, runAsGitProject } from '../helpers/gitComposeOutput';
import { isGitGeneration } from './gitops/generationSource';
import { namesMissingImage } from './updateGuard/failureClassifier';
import { isSecretVolumeProtectedError } from '../helpers/secretVolume';
import { unfinishedStackError, unsettledServicesError } from '../helpers/uncertainBackupError';
import { BLUEPRINT_MARKER_FILENAME, isMarkerFromGit, parseBlueprintMarker, type BlueprintMarker } from '../helpers/blueprintMarker';
import { PRIMARY_COMPOSE_FILENAME } from '../utils/gitComposeFiles';
import { COMPOSE_ROOT_FILENAMES } from '../utils/composeFilenames';

export type { StackRecoveryReplicaCapture, StackRecoveryServiceCapture } from './recoveryServicesJson';
export { parseServicesJsonStrict } from './recoveryServicesJson';

const GENERATION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const STAGING_MAX_AGE_MS = 60 * 60 * 1000;

function looksLikeGenerationUuid(value: string): boolean {
  return GENERATION_UUID_RE.test(value);
}

function isComposeOneOff(labels: Record<string, string> | undefined): boolean {
  const value = labels?.['com.docker.compose.oneoff'];
  return typeof value === 'string' && value.toLowerCase() === 'true';
}

/**
 * Which of its service's replicas a container is. Compose gives the container
 * that replaces another one the same number.
 */
function replicaSlot(info: { Id: string; Labels?: Record<string, string> }): string {
  return info.Labels?.['com.docker.compose.container-number'] ?? info.Id;
}

function isHeldRecoveryImageMissing(error: unknown): boolean {
  return leftOutComposeError(error)?.missingImage ?? namesMissingImage(getErrorMessage(error, ''));
}

function formatImagePlatform(inspect: {
  Os?: string;
  Architecture?: string;
  Variant?: string;
}): string | null {
  const os = typeof inspect.Os === 'string' ? inspect.Os.trim() : '';
  const arch = typeof inspect.Architecture === 'string' ? inspect.Architecture.trim() : '';
  if (!os || !arch) return null;
  const variant = typeof inspect.Variant === 'string' ? inspect.Variant.trim() : '';
  return variant ? `${os}/${arch}/${variant}` : `${os}/${arch}`;
}

/** New content-store generations always set content_path. Never infer from UUID shape. */
function expectsGenerationContent(row: StackUpdateRecoveryGenerationRow): boolean {
  return typeof row.content_path === 'string' && row.content_path.length > 0;
}

async function generationContentPresent(
  nodeId: number,
  stackName: string,
  generationId: string,
): Promise<boolean> {
  try {
    const genDir = RollbackGenerationStore.getGenerationDir(nodeId, stackName, generationId);
    await fs.access(path.join(genDir, 'generation.json'));
    return true;
  } catch {
    return false;
  }
}

async function resolveRestoreContext(row: StackUpdateRecoveryGenerationRow) {
  if (expectsGenerationContent(row)) {
    const contentKey = row.content_path!;
    if (!looksLikeGenerationUuid(contentKey)) {
      throw Object.assign(
        new Error('Recovery generation content key is missing or invalid'),
        { code: 'GENERATION_CONTENT_MISSING' },
      );
    }
    const present = await generationContentPresent(row.node_id, row.stack_name, contentKey);
    if (!present) {
      throw Object.assign(
        new Error('Recovery generation content is missing or incomplete'),
        { code: 'GENERATION_CONTENT_MISSING' },
      );
    }
    return resolveComposeProjectContextForGeneration(
      row.node_id,
      row.stack_name,
      contentKey,
    );
  }
  // Pre-migration rows: content_path null (even when backup_slot_id is a UUID).
  return resolveComposeProjectContext(row.node_id, row.stack_name);
}

async function restoreCapturedGitDatabaseState(
  stackName: string,
  manifest: RollbackGenerationManifest,
): Promise<void> {
  const db = DatabaseService.getInstance();
  const src = db.getGitSource(stackName);
  if (!src) return;

  const rawSpec = manifest.priorRecords?.appliedDeploySpec;
  if (rawSpec === null) {
    db.setGitSourceAppliedSpec(stackName, null);
  } else if (typeof rawSpec === 'string' && rawSpec.length > 0) {
    try {
      const parsed = JSON.parse(rawSpec) as GitSourceAppliedSpec;
      if (parsed && Array.isArray(parsed.files)) {
        db.setGitSourceAppliedSpec(stackName, parsed);
      }
    } catch (e) {
      throw new Error(
        `Stored applied deploy specification is corrupt: ${(e as Error).message}`,
        { cause: e },
      );
    }
  }

  if (!manifest.git) return;

  const commitSha = manifest.git.commitSha?.trim() || null;
  const contentHash =
    typeof manifest.priorRecords?.lastAppliedContentHash === 'string'
      ? manifest.priorRecords.lastAppliedContentHash
      : null;

  if (commitSha) {
    db.markGitSourceApplied(stackName, commitSha, contentHash ?? '');
  } else {
    // First-apply preimage: clear any SHA written after capture.
    db.clearGitSourceAppliedRevision(stackName);
  }

  const capturedGeneration =
    typeof manifest.priorRecords?.manifestGeneration === 'string'
      ? manifest.priorRecords.manifestGeneration
      : null;
  const manifestStateRaw = manifest.priorRecords?.manifestState;
  db.setGitSourceManifestState(
    stackName,
    manifest.git.manifestVersion ?? null,
    (typeof manifestStateRaw === 'string'
      ? manifestStateRaw
      : null) as GitSourceManifestState | null,
    capturedGeneration,
  );
}

function snapshotGitDb(src: NonNullable<ReturnType<DatabaseService['getGitSource']>>): RollbackGitDbSnapshot {
  return {
    appliedDeploySpec: src.applied_deploy_spec
      ? {
          files: [...src.applied_deploy_spec.files],
          contextDir: src.applied_deploy_spec.contextDir,
        }
      : null,
    lastAppliedCommitSha: src.last_applied_commit_sha,
    lastAppliedContentHash: src.last_applied_content_hash,
    manifestVersion: src.manifest_version,
    manifestState: src.manifest_state,
    manifestGeneration: src.manifest_generation,
  };
}

async function captureGitSidePreimage(stackName: string): Promise<RollbackRestoreTransactionMeta> {
  const priorGit = DatabaseService.getInstance().getGitSource(stackName);
  if (!priorGit) {
    return { gitDbBefore: null, managedManifestBefore: null };
  }
  const { GitProjectManifestService } = await import('./GitProjectManifestService');
  return {
    gitDbBefore: snapshotGitDb(priorGit),
    managedManifestBefore: await GitProjectManifestService.getInstance().readRawManifestText(stackName),
  };
}

async function applyRestoredGenerationGitSide(
  stackName: string,
  nodeId: number,
  contentPath: string,
  restoredManifest: RollbackGenerationManifest,
): Promise<void> {
  const genDir = RollbackGenerationStore.getGenerationDir(nodeId, stackName, contentPath);
  await RollbackGenerationStore.restoreCapturedGitManifest(stackName, genDir, restoredManifest);
  await restoreCapturedGitDatabaseState(stackName, restoredManifest);
}

const isSameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((id) => b.includes(id));

/** The containers a point captured. */
function capturedContainerIds(row: StackUpdateRecoveryGenerationRow): string[] {
  return parseServicesJson(row.services_json).flatMap((service) => service.replicas.map((replica) => replica.containerId))
    .filter((id) => id !== null);
}

/** `created_by` of the points Blueprint rollouts take. */
export const BLUEPRINT_ROLLOUT_CAPTURE = 'blueprint-rollout';

function bindingOf(row: StackUpdateRecoveryGenerationRow): GitOpsRecoveryCapture {
  return {
    gitops_generation_id: row.gitops_generation_id ?? null,
    gitops_artifact_set_id: row.gitops_artifact_set_id ?? null,
    gitops_source_acceptance_ref: row.gitops_source_acceptance_ref ?? null,
  };
}

/** The version a rollout can be rolled back to by name that this marker says the node has. */
function versionOf(marker: BlueprintMarker): string | null {
  return isMarkerFromGit(marker) ? marker.generationId ?? null : null;
}

/** Whether the operation that took this point finished. */
function isFinished(row: StackUpdateRecoveryGenerationRow): boolean {
  return row.phase === 'immediate_verified';
}

/** Whether a rollout took this point and is not known to have finished, so the project on disk can be the one it brought. */
function isUnfinishedRollout(row: StackUpdateRecoveryGenerationRow): boolean {
  return row.created_by === BLUEPRINT_ROLLOUT_CAPTURE && !isFinished(row);
}

type KnownVersion = Pick<StackVersion, 'generationId' | 'artifactSetId' | 'fromGit'>;

const UNKNOWN_VERSION: KnownVersion = { generationId: null, artifactSetId: null, fromGit: true };

const knownVersion = ({ generationId, artifactSetId, fromGit }: StackVersion): KnownVersion => ({ generationId, artifactSetId, fromGit });

const markerKey = (marker: BlueprintMarker | null): string => `${marker?.generationId ?? ''}@${marker?.lastApplied ?? ''}`;

/**
 * The version recorded on this point, unless an earlier release has worked on
 * the stack since. Its applies write a marker of their own, and its restores
 * leave a point restored that is not recorded as holding what runs.
 */
function recordedVersion(row: StackUpdateRecoveryGenerationRow | undefined, marker: BlueprintMarker | null): StackVersion | null {
  const version = stackVersionOf(row);
  if (!version) return null;
  if (row?.status === 'restored_current' && !version.isHeld && !version.isReplaced) return null;
  return !marker || version.markers.includes(markerKey(marker)) ? version : null;
}

/** The binding of a point that holds this version. Only on a stack of a rollout does the node decide it. */
function nameOf(
  version: KnownVersion,
  marker: BlueprintMarker,
  known: GitOpsRecoveryCapture,
  last: StackUpdateRecoveryGenerationRow | undefined,
): GitOpsRecoveryCapture {
  if (!isMarkerFromGit(marker) || known.gitops_generation_id === version.generationId) return known;
  if (last?.gitops_generation_id && last.gitops_generation_id === version.generationId) return bindingOf(last);
  if (!version.fromGit) return { ...EMPTY_GITOPS_RECOVERY_CAPTURE };
  // A marker of an older release names no version, and the control instance's word is all there is.
  if (!version.generationId) return marker.generationId ? { ...EMPTY_GITOPS_RECOVERY_CAPTURE } : known;
  return { gitops_generation_id: version.generationId, gitops_artifact_set_id: version.artifactSetId, gitops_source_acceptance_ref: null };
}

const SWEEP_INTERVAL_MS = 5 * 60_000;
const INITIAL_SWEEP_DELAY_MS = 30_000;
const MIN_RECOVERY_WINDOW_SECONDS = 90;
const RECOVERY_TTL_BUFFER_MS = 30 * 60_000;
const GATE_RETAIN_DEFAULT_MS = 2 * 60 * 60_000;
const RECOVERY_PROBE_DELAY_MS = 3_000;

export interface CaptureStackUpdateInput {
  nodeId: number;
  stackName: string;
  createdBy: string | null;
  /** Capture trigger; defaults to 'update'. */
  operationKind?: RollbackOperationKind;
  /**
   * GitOps binding the hub names for the version the target runs before the
   * deploy it is asking for. Only that hub reaches this field.
   *
   * A remote node has no GitOps application rows (they are hub-owned), so it
   * cannot resolve this binding itself. What the node knows about its own
   * version comes first (`bindingOnNode`): the hub may have missed an answer.
   */
  gitopsBinding?: GitOpsRecoveryCapture;
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function sanitizeServiceSlug(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase() || 'svc';
}

/** Same short form used in the opaque rollback tag, so the UI's "Generation" label matches the Docker tag. */
export function shortGenerationId(generationId: string): string {
  return generationId.replace(/-/g, '').slice(0, 12);
}

function opaqueRollbackTag(generationId: string, serviceName: string): string {
  return `sencho-rb/${shortGenerationId(generationId)}/${sanitizeServiceSlug(serviceName)}:hold`;
}

/**
 * What a compensation attempt proves, for callers that must classify the
 * failure. The boolean `compensateWithCandidate` stays for callers that only
 * branch on completion.
 */
export type CompensationOutcome =
  | { rolledBack: true }
  | { rolledBack: false; failureClass: 'pre_mutation' | 'post_mutation' };

/**
 * The compose-up a compensation drives, passed through by the caller so the
 * service never reaches for a node's runtime itself.
 */
export type CompensationComposeUp = (
  overridePath: string,
  invocation: RollbackInvocationRecord | null,
  overlay?: { overlayDir: string; overlayBinding: import('./gitops/sops/types').OverlayBinding },
) => Promise<ComposeMutationResult | void>;

export class StackUpdateRecoveryService {
  private static instance: StackUpdateRecoveryService;
  private started = false;
  private intervalId: NodeJS.Timeout | null = null;
  private initialTimer: NodeJS.Timeout | null = null;

  private constructor() {}

  public static getInstance(): StackUpdateRecoveryService {
    if (!StackUpdateRecoveryService.instance) {
      StackUpdateRecoveryService.instance = new StackUpdateRecoveryService();
    }
    return StackUpdateRecoveryService.instance;
  }

  public static resetForTests(): void {
    if (StackUpdateRecoveryService.instance) {
      StackUpdateRecoveryService.instance.stop();
    }
    StackUpdateRecoveryService.instance = new StackUpdateRecoveryService();
  }

  public start(): void {
    this.started = true;
    if (this.initialTimer || this.intervalId) return;
    // Startup already awaits reconcileInterruptedRestoresAtStartup before
    // HTTP/mutators. Periodic full reconcile (abandon/TTL) starts after delay.
    this.initialTimer = setTimeout(() => {
      void this.reconcileIncomplete();
      this.intervalId = setInterval(() => {
        void this.reconcileIncomplete();
      }, SWEEP_INTERVAL_MS);
    }, INITIAL_SWEEP_DELAY_MS);
  }

  /**
   * Settle the candidates whose operation had gone past the capture (no
   * operation of an earlier process is still running), then revert any
   * crash-interrupted generation restores (files + Git side state) before
   * background mutators or HTTP accept traffic. In that order a restore that
   * was open on such a candidate, or a start that fails on it, leaves a point
   * that is already the current one.
   */
  public async reconcileInterruptedRestoresAtStartup(): Promise<void> {
    const db = DatabaseService.getInstance();
    for (const row of db.listStaleStackUpdateRecoveryCandidates(Number.MAX_SAFE_INTEGER)) {
      await this.settleLeftoverCandidate(row, { onlyMarked: true });
    }
    await this.sweepInterruptedRestores(db);
  }

  /**
   * Record that the operation owning this candidate is about to replace the
   * stack's files, so a candidate it leaves behind is kept as the point to roll
   * back to.
   */
  public async markFilesReplaced(id: string): Promise<void> {
    const row = this.get(id);
    if (!row?.content_path) throw new Error('The recovery generation holds no captured files');
    await RollbackGenerationStore.markFilesReplaced(row.node_id, row.stack_name, row.content_path);
  }

  /**
   * Drop the capture of an operation that needs it no more. One whose restore is
   * still open holds what puts the files back, so it is left: the start of
   * Sencho puts them back, and a later sweep drops it.
   */
  public async dropCandidate(id: string): Promise<boolean> {
    const row = this.get(id);
    if (row?.content_path
      && await RollbackGenerationStore.hasPendingRestoreIntent(row.node_id, row.stack_name, row.content_path)) return false;
    return this.abandon(id);
  }

  /**
   * Settle a candidate no operation settled. One whose operation had replaced
   * the stack's files may hold the only copy of them, so it becomes the current
   * point and a rollback offers them; the live files are neither read nor
   * written. It is dropped only when the stack has a newer point, which it must
   * not supersede. Any other candidate is dropped. Returns whether it was
   * dropped. A candidate whose stack is busy, or that could not be settled, is
   * left for the next sweep.
   */
  private async settleLeftoverCandidate(
    row: StackUpdateRecoveryGenerationRow,
    opts: { onlyMarked?: boolean } = {},
  ): Promise<boolean> {
    try {
      if (!await this.hasFilesReplaced(row)) {
        return opts.onlyMarked ? false : await this.dropCandidate(row.id);
      }
      const { StackOpLockService } = await import('./StackOpLockService');
      const settled = await StackOpLockService.getInstance().runExclusive(
        row.node_id, row.stack_name, 'rollback', 'system',
        async () => {
          if (this.get(row.id)?.status !== 'candidate') return false;
          // An open restore still needs what this generation holds.
          if (this.hasNewerPoint(row)) return this.dropCandidate(row.id);
          if (!this.handoff(row.id, row.node_id, row.stack_name)) {
            throw new Error('The recovery generation could not be handed off');
          }
          console.warn(
            '[StackUpdateRecovery] Kept recovery point %s of %s as the current one: its operation stopped before Compose started',
            sanitizeForLog(row.id),
            sanitizeForLog(row.stack_name),
          );
          return false;
        },
      );
      return settled.ran && settled.result;
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not settle the leftover candidate %s: %s',
        sanitizeForLog(row.id),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return false;
    }
  }

  /** Whether the stack handed off another point after this candidate was captured. */
  private hasNewerPoint(candidate: StackUpdateRecoveryGenerationRow): boolean {
    return DatabaseService.getInstance()
      .listStackUpdateRecoveryGenerationsForNode(candidate.node_id)
      .some((row) => row.stack_name === candidate.stack_name
        && row.created_at > candidate.created_at
        && row.status !== 'candidate'
        && row.status !== 'abandoned');
  }

  /**
   * The current point, when it holds what ran before an apply that never
   * finished. The next apply keeps it where a new capture would hold what the
   * unfinished one left and would supersede it. That is so when this apply
   * brings the version of the unfinished one, with its compose file still on
   * disk, and also while no container was created since, because what the point
   * holds is then still what runs. Refuses while a restore of the stack is still
   * open, as a capture does.
   */
  public async getUnfinishedCurrent(
    nodeId: number,
    stackName: string,
    apply: { onDisk: BlueprintMarker | null; brings: BlueprintMarker; sameComposeFile: boolean },
  ): Promise<StackUpdateRecoveryGenerationRow | null> {
    const current = this.getCurrent(nodeId, stackName);
    if (!current?.content_path) return null;
    const version = recordedVersion(current, apply.onDisk);
    const isUnfinished = version
      ? version.isHeld && version.next !== undefined
      // On a point of an earlier release, only an apply that marked it is known to have stopped this way.
      : !isFinished(current) && await this.hasFilesReplaced(current);
    if (!isUnfinished) return null;
    const isSentAgain = apply.sameComposeFile && (!version || version.next?.generationId === (apply.brings.generationId ?? null));
    if (!isSentAgain) {
      const before = new Set(version?.next?.containers ?? capturedContainerIds(current));
      if ((await this.listContainerIds(nodeId, stackName)).some((id) => !before.has(id))) return null;
      // Undoing this apply must not depend on a point that lacks an edit made since.
      const isStarted = version ? version.isReplaced : current.phase !== 'handoff_committed';
      if (isStarted && await this.hasFilesChangedSinceCapture(current.id)) return null;
    }
    await this.assertNoBlockingRestoreIntent(nodeId, stackName);
    return current;
  }

  /**
   * Whether the stack runs the version recorded on this point: its compose file
   * is on disk, Compose was given no other one since, and no container was
   * replaced since an apply set out to bring another version.
   */
  private async isProven(row: StackUpdateRecoveryGenerationRow, version: StackVersion): Promise<boolean> {
    if (version.isReplaced || version.composeSha256 === null) return false;
    if (await RollbackGenerationStore.composeFileSha256(row.node_id, row.stack_name) !== version.composeSha256) return false;
    return !version.next || isSameSet(version.next.containers, await this.listContainerIds(row.node_id, row.stack_name));
  }

  private async listContainerIds(nodeId: number, stackName: string): Promise<string[]> {
    const containers = await DockerController.getInstance(nodeId).getDocker().listContainers({
      all: true, filters: { label: [`com.docker.compose.project=${stackName}`] },
    });
    return containers.filter((info) => !isComposeOneOff(info.Labels)).map((info) => info.Id);
  }

  /**
   * Whether this version is the one the stack was last proven to run and its
   * compose file is on disk, so that applying it again has no file to write. A
   * run that was cut short since does not matter: this apply repairs that. The
   * Blueprint marker alone does not tell: no restore writes it.
   */
  public async isLastProven(nodeId: number, stackName: string, onDisk: BlueprintMarker, applied: BlueprintMarker): Promise<boolean> {
    if (applied.generationId === undefined || applied.applicationId !== onDisk.applicationId) return false;
    const last = this.lastPoint(nodeId, stackName);
    const recorded = recordedVersion(last, onDisk);
    if (recorded) {
      return recorded.generationId === applied.generationId
        && await RollbackGenerationStore.composeFileSha256(nodeId, stackName) === recorded.composeSha256;
    }
    return (await this.versionOnNode(onDisk, { ...EMPTY_GITOPS_RECOVERY_CAPTURE }, last))?.generationId === applied.generationId;
  }

  /**
   * Record which version an apply sets out to bring, and with which compose
   * file: on the point it took, or else on the last one. Returns what to do once
   * the earlier files are back, given whether Compose was started meanwhile.
   */
  public async recordApply(
    nodeId: number,
    stackName: string,
    ownPointId: string | null,
    onDisk: BlueprintMarker,
    applied: BlueprintMarker,
    composeContent: string,
  ): Promise<(started: boolean) => Promise<void>> {
    const row = ownPointId !== null ? this.get(ownPointId) : this.lastPoint(nodeId, stackName);
    if (!row) return async () => undefined;
    const db = DatabaseService.getInstance();
    const before = recordedVersion(row, onDisk) ?? await this.versionFromEarlierRelease(row, onDisk);
    const containers = await this.listContainerIds(nodeId, stackName);
    const brought: VersionFile = {
      generationId: applied.generationId ?? null,
      artifactSetId: applied.artifactSetId ?? null,
      fromGit: isMarkerFromGit(applied),
      composeSha256: createHash('sha256').update(composeContent).digest('hex'),
    };
    const markers = [markerKey(onDisk), markerKey(applied)];
    if (brought.generationId !== null && brought.generationId === before.generationId
      && await RollbackGenerationStore.composeFileSha256(nodeId, stackName) === before.composeSha256) {
      // The version proven last, over itself: nothing else is on its way any more.
      const { next: _unfinished, ...running } = before;
      db.updateStackUpdateRecoveryGeneration(row.id, { running_version: JSON.stringify({ ...running, markers }) });
      return async () => undefined;
    }
    const version: StackVersion = {
      ...before,
      // While an earlier apply is unfinished, what was proven before it still stands.
      isReplaced: before.next ? before.isReplaced : !await this.isProven(row, before),
      // An earlier point no longer holds what runs once other files were edited.
      isHeld: before.isHeld && (before.next !== undefined || ownPointId !== null || !await this.hasFilesChangedSinceCapture(row.id)),
      // Files of the unfinished apply this one replaces can be left.
      fromGit: before.fromGit || before.next?.fromGit === true,
      next: { ...brought, containers: before.next?.containers ?? containers },
      markers,
    };
    db.updateStackUpdateRecoveryGeneration(row.id, {
      running_version: JSON.stringify(version),
      ...(row.status === 'restored_current' ? { status: 'active' } : {}),
    });
    return async (started) => {
      if (started && !isSameSet(containers, await this.listContainerIds(nodeId, stackName))) return;
      db.updateStackUpdateRecoveryGeneration(row.id, {
        running_version: row.running_version ?? null,
        ...(row.status === 'restored_current' ? { status: row.status } : {}),
      });
    };
  }

  /** What a point of an earlier release says of the version the stack has. */
  private async versionFromEarlierRelease(row: StackUpdateRecoveryGenerationRow, onDisk: BlueprintMarker): Promise<StackVersion> {
    const found = await this.versionOnNode(onDisk, { ...EMPTY_GITOPS_RECOVERY_CAPTURE }, row);
    const isUnfinished = !found && row.created_by === BLUEPRINT_ROLLOUT_CAPTURE;
    const version: StackVersion = {
      ...(found ?? UNKNOWN_VERSION),
      composeSha256: await RollbackGenerationStore.composeFileSha256(row.node_id, row.stack_name),
      isReplaced: !found,
      isHeld: isUnfinished || row.status === 'restored_current',
      markers: [markerKey(onDisk)],
    };
    return isUnfinished ? { ...version, next: { ...UNKNOWN_VERSION, composeSha256: null, containers: capturedContainerIds(row) } } : version;
  }

  /**
   * An apply has gone through, so the current point no longer holds what was
   * restored last, and what did not finish before is over. It stays the current
   * one.
   */
  public settleAfterApply(nodeId: number, stackName: string): void {
    const current = this.getCurrent(nodeId, stackName);
    if (!current) return;
    if (current.phase === 'handoff_committed') this.markReconciling(current.id);
    if (current.phase !== 'immediate_verified') this.markImmediateVerified(current.id);
    if (current.status !== 'active') DatabaseService.getInstance().updateStackUpdateRecoveryGeneration(current.id, { status: 'active' });
  }

  /**
   * Whether a restore of this generation would undo a change made to the stack's
   * files since it was captured. The root compose file is left out: the apply
   * that asks has written it. A file that cannot be compared counts as changed.
   */
  public async hasFilesChangedSinceCapture(id: string): Promise<boolean> {
    try {
      const row = this.get(id);
      if (!row?.content_path) return true;
      const { node_id: nodeId, stack_name: stackName } = row;
      const manifest = await RollbackGenerationStore.readVerifiedGeneration(nodeId, stackName, row.content_path);
      const captured = new Map(manifest.entries.map((entry) => [
        entry.relativePath, entry.state === 'present' ? entry.contentSha256 : null,
      ]));
      // A restore also removes the files the project has gained.
      const { resolveRollbackInventory } = await import('./rollbackInventory');
      const live = await resolveRollbackInventory(nodeId, stackName);
      const paths = new Set([
        ...captured.keys(), ...live.entries.map((entry) => entry.relativePath), ...live.ownedUncapturedRelativePaths,
      ]);
      for (const name of COMPOSE_ROOT_FILENAMES) paths.delete(name);
      // A restore leaves alone what the capture left out, such as a link to a
      // file several stacks share.
      for (const rel of manifest.uncapturedRelativePaths ?? []) paths.delete(rel);
      for (const rel of paths) {
        if (await RollbackGenerationStore.liveFileSha256(nodeId, stackName, rel) !== (captured.get(rel) ?? null)) return true;
      }
      return false;
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not compare the files of recovery point %s, so they count as changed: %s',
        sanitizeForLog(id),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return true;
    }
  }

  /** Take up a point `getUnfinishedCurrent` returned, for the apply that now starts Compose. */
  public resumeUnfinished(id: string): void {
    DatabaseService.getInstance().updateStackUpdateRecoveryGeneration(id, {
      status: 'active',
      phase: 'reconciling',
      operation_lease_expires_at: Date.now() + getComposeCommandTimeoutMs() + RECOVERY_TTL_BUFFER_MS,
    });
  }

  private async sweepInterruptedRestores(db: DatabaseService): Promise<void> {
    const failures: string[] = [];
    for (const node of db.getNodes()) {
      for (const row of db.listStackUpdateRecoveryGenerationsForNode(node.id)) {
        if (!row.content_path) continue;
        // A restore this process is still driving (compose up, the probe) owns
        // its intent; reverting under it would split the files from the Git side.
        if (RollbackGenerationStore.isRestoreInFlight(row.node_id, row.stack_name, row.content_path)) continue;
        try {
          const reverted = await RollbackGenerationStore.reconcileInterruptedRestore(
            row.node_id,
            row.stack_name,
            row.content_path,
          );
          // A candidate is not the current point yet, and only a candidate can
          // become it, so it stays one for the leftovers to settle.
          if (reverted && row.status !== 'candidate') db.updateStackUpdateRecoveryGeneration(row.id, { status: 'recovery_required' });
          if (await RollbackGenerationStore.hasPendingRestoreIntent(
            row.node_id,
            row.stack_name,
            row.content_path,
          )) {
            failures.push(row.id);
          }
        } catch (e) {
          console.warn(
            '[StackUpdateRecovery] Interrupted restore reconcile failed for %s: %s',
            sanitizeForLog(row.id),
            sanitizeForLog(getErrorMessage(e, 'unknown')),
          );
          if (row.status !== 'candidate') this.markGenerationRecoveryRequiredBestEffort(db, row.id);
          failures.push(row.id);
        }
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `Unresolved interrupted restore intent(s) remain for generation(s): ${failures.join(', ')}`,
      );
    }
  }

  private markGenerationRecoveryRequiredBestEffort(
    db: DatabaseService,
    generationId: string,
  ): void {
    try {
      db.updateStackUpdateRecoveryGeneration(generationId, { status: 'recovery_required' });
    } catch (updateErr) {
      console.warn(
        '[StackUpdateRecovery] Failed to mark recovery_required after reconcile error: %s',
        sanitizeForLog(getErrorMessage(updateErr, 'unknown')),
      );
    }
  }

  /**
   * Block mutations while a restore intent is still on disk for any generation
   * of this stack (mirrors deletion-intent gating).
   */
  public async assertNoBlockingRestoreIntent(nodeId: number, stackName: string): Promise<void> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack name');
    }
    const db = DatabaseService.getInstance();
    for (const row of db.listStackUpdateRecoveryGenerationsForNode(nodeId)) {
      if (row.stack_name !== stackName || !row.content_path) continue;
      const pending = await RollbackGenerationStore.hasPendingRestoreIntent(
        nodeId,
        stackName,
        row.content_path,
      );
      if (!pending) continue;
      throw Object.assign(
        new Error(
          `Stack "${stackName}" has an interrupted restore in progress; resolve recovery before mutating`,
        ),
        { code: 'RESTORE_INTENT_BLOCKING' },
      );
    }
  }

  public stop(): void {
    this.started = false;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  /**
   * Validate exact Compose invocation, backup files, snapshot runtime, create
   * opaque tags + recovery override, insert candidate generation.
   */
  public async captureCandidate(input: CaptureStackUpdateInput): Promise<StackUpdateRecoveryGenerationRow> {
    const { nodeId, stackName, createdBy } = input;
    const operationKind: RollbackOperationKind = input.operationKind ?? 'update';
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack name');
    }
    await this.assertNoBlockingRestoreIntent(nodeId, stackName);

    const context = await resolveComposeProjectContext(nodeId, stackName);
    await context.validateForMutation();
    // Exact mutating invocation (authored files + env + generated Mesh override)
    // must validate before any backup, tag, or override write.
    const { ComposeService } = await import('./ComposeService');
    await ComposeService.getInstance(nodeId).validateExactComposeInvocation(stackName);

    // Content-store generation id becomes the row id, backup_slot_id, and content_path.
    const generationId = await context.backupFromContext(operationKind);

    const model = await buildEffectiveServiceModel(nodeId, stackName);
    if (!model.renderable) {
      throw new Error(model.error || 'Effective Compose model failed to render');
    }
    const docker = DockerController.getInstance(nodeId).getDocker();
    const services: StackRecoveryServiceCapture[] = [];
    // While a Compose run has not finished, a service that is down may be down
    // because of it, and Docker does not say who stopped a container.
    const runOpen = DatabaseService.getInstance().isComposeRunOpen(nodeId, stackName);
    const createdTags: string[] = [];
    const platformByImageId = new Map<string, string | null>();
    let overridePath: string | null = null;

    try {
      for (const spec of model.services) {
        const declaredImageRef = spec.declaredImage;
        const referenceKind = classifyReferenceKind(declaredImageRef);
        const listed = await docker.listContainers({
          all: true,
          filters: {
            label: [
              `com.docker.compose.project=${stackName}`,
              `com.docker.compose.service=${spec.name}`,
            ],
          },
        });

        const replicas: StackRecoveryReplicaCapture[] = [];
        const statesBySlot = new Map<string, Set<string>>();
        for (const info of listed) {
          const labels = (info.Labels ?? {}) as Record<string, string>;
          if (isComposeOneOff(labels)) continue;
          try {
            const inspect = await docker.getContainer(info.Id).inspect();
            const status = inspect.State?.Status;
            const state: StackRecoveryReplicaCapture['state'] =
              status === 'running' ? 'running' : status ? 'stopped' : 'none';
            const imageId = typeof inspect.Image === 'string' && inspect.Image.length > 0
              ? inspect.Image
              : null;
            if ((state === 'running' || state === 'stopped') && !imageId) {
              throw new Error(
                `Service "${spec.name}" replica ${info.Id.slice(0, 12)} has no protectable image id`,
              );
            }
            let repoDigest: string | null = null;
            if (imageId) {
              try {
                const image = await docker.getImage(imageId).inspect();
                const digests = (image.RepoDigests ?? []) as string[];
                repoDigest = digests.length > 0 ? digests[0] : null;
                if (!platformByImageId.has(imageId)) {
                  platformByImageId.set(imageId, formatImagePlatform(image));
                }
              } catch {
                repoDigest = null;
              }
            }
            replicas.push({
              containerId: info.Id,
              imageId,
              repoDigest,
              state,
              rollbackTag: null,
            });
            const slot = replicaSlot(info);
            statesBySlot.set(slot, (statesBySlot.get(slot) ?? new Set()).add(status ?? ''));
          } catch (error) {
            if ((error as { statusCode?: number })?.statusCode === 404) continue;
            throw error;
          }
        }

        const unsettled = runOpen && replicas.length === 0
          || [...statesBySlot.values()].some((states) => !states.has('running')
            && (runOpen || [...states].some((state) => UNSETTLED_STATES.has(state))));

        const runningCount = replicas.filter((r) => r.state === 'running').length;
        services.push({
          serviceName: spec.name,
          scale: runningCount,
          hasBuild: spec.hasBuild,
          declaredImageRef,
          referenceKind,
          replicas,
          ...(unsettled ? { unsettled: true as const } : {}),
        });
      }

      for (const svc of services) {
        const imageIds = new Set<string>();
        for (const replica of svc.replicas) {
          if ((replica.state === 'running' || replica.state === 'stopped') && replica.imageId?.trim()) {
            imageIds.add(replica.imageId);
          }
        }
        if (imageIds.size > 1) {
          throw Object.assign(
            new Error(
              `Service "${svc.serviceName}" has mixed replica images; refusing recovery capture that cannot restore exact prior identity`,
            ),
            { code: 'MIXED_REPLICA_IMAGES' },
          );
        }
      }

      const images: RollbackImageIdentity[] = services.map((svc) => {
        const primary = svc.replicas.find((r) => r.imageId) ?? null;
        const imageId = primary?.imageId ?? null;
        return {
          serviceName: svc.serviceName,
          imageId,
          repoDigest: primary?.repoDigest ?? null,
          platform: imageId ? (platformByImageId.get(imageId) ?? null) : null,
          declaredImageRef: svc.declaredImageRef,
        };
      });
      await RollbackGenerationStore.attachImages(nodeId, stackName, generationId, images);

      const taggedIds = new Set<string>();
      for (const svc of services) {
        const primary = svc.replicas.find((r) => r.imageId) ?? null;
        if (!primary?.imageId) continue;

        const tag = opaqueRollbackTag(generationId, svc.serviceName);
        const tagKey = `${primary.imageId}|${tag}`;
        if (!taggedIds.has(tagKey)) {
          const { repo, tagName } = splitOpaqueTag(tag);
          await docker.getImage(primary.imageId).tag({ repo, tag: tagName });
          taggedIds.add(tagKey);
          createdTags.push(tag);
        }
        for (const replica of svc.replicas) {
          if (replica.imageId === primary.imageId) {
            replica.rollbackTag = tag;
          }
        }
      }

      overridePath = await this.writeRecoveryOverride(nodeId, stackName, generationId, services);

      const { binding, version, fromGit } = await this.bindingOnNode(stackName, nodeId, input.gitopsBinding, services);

      const now = Date.now();
      const row: StackUpdateRecoveryGenerationRow = {
        id: generationId,
        node_id: nodeId,
        stack_name: stackName,
        status: 'candidate',
        phase: 'captured',
        is_current: 0,
        backup_slot_id: generationId,
        content_path: generationId,
        operation_kind: operationKind,
        override_path: overridePath,
        services_json: JSON.stringify(services),
        health_gate_id: null,
        gate_retain_until: null,
        artifact_expires_at: null,
        operation_lease_expires_at: now + getComposeCommandTimeoutMs() + RECOVERY_TTL_BUFFER_MS,
        created_at: now,
        updated_at: now,
        created_by: createdBy,
        artifacts_retired: 0,
        released_at: null,
        released_by: null,
        ...binding,
        from_git: fromGit ? 1 : 0,
        running_version: JSON.stringify(version),
      };
      DatabaseService.getInstance().insertStackUpdateRecoveryGeneration(row);
      return row;
    } catch (error) {
      await this.bestEffortRemoveTags(nodeId, createdTags);
      if (overridePath) {
        try {
          await fs.unlink(overridePath);
        } catch {
          // Best-effort mid-capture cleanup.
        }
      }
      try {
        await RollbackGenerationStore.retireGenerationContent(nodeId, stackName, generationId);
      } catch (retireError) {
        console.warn(
          '[StackUpdateRecovery] Failed to retire staged generation content after capture error: %s',
          sanitizeForLog(getErrorMessage(retireError, 'unknown')),
        );
      }
      throw error;
    }
  }

  /**
   * The GitOps binding of the version this node has, for the point that is about
   * to hold it, degrading to no binding if a lookup fails.
   *
   * These three columns are advisory: they let a later restore rebind the
   * generation, artifact, and acceptance pointers instead of guessing, and let a
   * rollback that names a version be refused when the point holds another one.
   * Rollback protection itself does not depend on them, so a failure here must
   * not abort the capture and block the update it protects. The failure is
   * logged rather than swallowed, and the degraded shape is the same one legacy
   * rows carry.
   *
   * On a Blueprint stack the last recovery point says which version the stack has
   * (`StackVersion`), whatever the control instance has seen of it. A version
   * nothing on the node proves is not named: a rollback to it is then refused
   * rather than answered with another version. Nor is one while a service is
   * unsettled, because the rollback would leave stopped what nobody had
   * stopped. The point still records which version its files are.
   *
   * `fromGit` is a question of its own (`isProjectFromGit`): a point that names
   * no version can hold a project from Git, and one that names a version can
   * hold an Inline one.
   */
  private async bindingOnNode(
    stackName: string,
    nodeId: number,
    named: GitOpsRecoveryCapture | undefined,
    services: StackRecoveryServiceCapture[],
  ): Promise<{ binding: GitOpsRecoveryCapture; version: StackVersion; fromGit: boolean }> {
    const known = named ?? this.bindingFromGitOpsRows(stackName, nodeId);
    try {
      const last = this.lastPoint(nodeId, stackName);
      const marker = await this.readBlueprintMarker(nodeId, stackName);
      const fromGit = await this.isProjectFromGit(nodeId, stackName, marker, known);
      const composeSha256 = await RollbackGenerationStore.composeFileSha256(nodeId, stackName);
      const base = { composeSha256, isReplaced: false, isHeld: true, markers: [markerKey(marker)] };
      if (!marker || (!named && GitOpsStore.getInstance().getLiveDirectApplication(stackName))) {
        // No apply of a Blueprint to go by. What the last point named is still
        // what a stack without GitOps rows runs.
        const binding = named || known.gitops_generation_id || !last ? known : bindingOf(last);
        return {
          binding, fromGit,
          version: { ...base, generationId: binding.gitops_generation_id, artifactSetId: binding.gitops_artifact_set_id, fromGit },
        };
      }
      const found = await this.versionOnNode(marker, known, last);
      // An up that is given one of the recorded files still proves its version.
      const recorded = recordedVersion(last, marker);
      const next = recorded?.next && { ...recorded.next, containers: await this.listContainerIds(nodeId, stackName) };
      if (!found) {
        return {
          binding: { ...EMPTY_GITOPS_RECOVERY_CAPTURE }, fromGit,
          version: recorded ? { ...recorded, isReplaced: true, isHeld: true, next } : { ...base, ...UNKNOWN_VERSION, fromGit },
        };
      }
      const binding = nameOf(found, marker, known, last);
      return {
        binding: services.some((service) => service.unsettled) ? { ...EMPTY_GITOPS_RECOVERY_CAPTURE } : binding,
        version: { ...base, ...found, next },
        fromGit,
      };
    } catch (error) {
      this.warnUnbound(stackName, error);
      return {
        binding: { ...EMPTY_GITOPS_RECOVERY_CAPTURE },
        version: { ...UNKNOWN_VERSION, composeSha256: null, isReplaced: true, isHeld: true, markers: [] },
        fromGit: true,
      };
    }
  }

  /**
   * Whether the project on disk is one from Git, for the point about to hold it.
   *
   * What says so is only ever written for content from Git: the marker of a
   * rollout or its repair, a Git source that was applied, and a generation that
   * is not of an Inline Blueprint. An apply that was cut short while it wrote
   * its files can have left those of the project before it, so either counts.
   */
  private async isProjectFromGit(
    nodeId: number,
    stackName: string,
    marker: BlueprintMarker | null,
    known: GitOpsRecoveryCapture,
  ): Promise<boolean> {
    const db = DatabaseService.getInstance();
    const point = this.getCurrent(nodeId, stackName);
    const version = recordedVersion(point ?? this.lastPoint(nodeId, stackName), marker);
    if (typeof db.getGitSource(stackName)?.last_applied_commit_sha === 'string') {
      // A Rollback to a project from before Git leaves the source as it was.
      // Only a recorded no outweighs it: a point of an earlier release proves
      // nothing.
      const isBeforeGit = version?.isHeld && !version.fromGit && point?.status === 'restored_current'
        && await this.hasCapturedComposeFile(point);
      return !isBeforeGit;
    }
    if (version && marker && !version.next) return version.fromGit;
    if (version?.fromGit || version?.next?.fromGit || (point && (isPointFromGit(point) || isUnfinishedRollout(point)))) return true;
    return marker ? isMarkerFromGit(marker) : isGitGeneration(db.getDb(), known.gitops_generation_id);
  }

  private bindingFromGitOpsRows(stackName: string, nodeId: number): GitOpsRecoveryCapture {
    try {
      return captureGitOpsRecoveryBinding(stackName, nodeId);
    } catch (error) {
      this.warnUnbound(stackName, error);
      return { ...EMPTY_GITOPS_RECOVERY_CAPTURE };
    }
  }

  private warnUnbound(stackName: string, error: unknown): void {
    console.warn(
      '[StackUpdateRecovery] Could not read which version of %s the recovery point holds: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }

  /** The version the stack runs, or null when nothing on the node proves one. */
  private async versionOnNode(
    marker: BlueprintMarker,
    known: GitOpsRecoveryCapture,
    last: StackUpdateRecoveryGenerationRow | undefined,
  ): Promise<KnownVersion | null> {
    const recorded = recordedVersion(last, marker);
    if (last && recorded) return await this.isProven(last, recorded) ? knownVersion(recorded) : null;

    // No point, or one of an earlier release, which recorded no version.
    const fromMarker = {
      generationId: marker.generationId ?? null, artifactSetId: marker.artifactSetId ?? null, fromGit: isMarkerFromGit(marker),
    };
    if (!last) return fromMarker;
    if (!isFinished(last) || last.status === 'recovery_required') return null;
    if (!versionOf(marker) || last.gitops_generation_id === fromMarker.generationId) return fromMarker;
    if (last.status === 'restored_current') {
      // It still stands if the control instance says so too, or while its
      // compose file is the one on disk: an apply that takes no point may have
      // replaced it since.
      if (!last.gitops_generation_id) return null;
      const isKnown = !last.running_version && known.gitops_generation_id === last.gitops_generation_id;
      const stands = isKnown || await this.hasCapturedComposeFile(last);
      return stands ? { generationId: last.gitops_generation_id, artifactSetId: last.gitops_artifact_set_id ?? null, fromGit: true } : null;
    }
    // The rollout that took this point finished, and wrote the marker.
    if (last.created_by === BLUEPRINT_ROLLOUT_CAPTURE) return fromMarker;
    // The backup of a restored version can have been released since.
    if (last.released_at !== null) return null;
    // A backup or an update brings no version, so it cannot disagree with a
    // marker that was right. Earlier releases named such a point after the one
    // before it.
    return !last.gitops_generation_id || known.gitops_generation_id === fromMarker.generationId ? fromMarker : null;
  }

  /** The record of a restore that went through. A point of an earlier release proves no version, so it gets none. */
  private async versionRestoredFrom(row: StackUpdateRecoveryGenerationRow): Promise<StackVersion | null> {
    if (typeof row.from_git !== 'number') return null;
    const marker = await this.readBlueprintMarker(row.node_id, row.stack_name).catch(() => null);
    return {
      generationId: row.gitops_generation_id ?? null,
      artifactSetId: row.gitops_artifact_set_id ?? null,
      fromGit: isPointFromGit(row),
      composeSha256: await RollbackGenerationStore.composeFileSha256(row.node_id, row.stack_name),
      isReplaced: false,
      isHeld: true,
      markers: [markerKey(marker)],
    };
  }

  private lastPoint(nodeId: number, stackName: string): StackUpdateRecoveryGenerationRow | undefined {
    return DatabaseService.getInstance().getLastStackUpdateRecovery(nodeId, stackName);
  }

  private async hasFilesReplaced(row: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    return !!row.content_path
      && await RollbackGenerationStore.hasFilesReplaced(row.node_id, row.stack_name, row.content_path);
  }

  /** The Blueprint marker of the stack, or null when it has none. Throws when it cannot be read. */
  private async readBlueprintMarker(nodeId: number, stackName: string): Promise<BlueprintMarker | null> {
    try {
      const file = await FileSystemService.getInstance(nodeId).readStackFile(stackName, BLUEPRINT_MARKER_FILENAME);
      const marker = parseBlueprintMarker(file.content ?? '');
      if (!marker) throw new Error('The Blueprint marker is not readable');
      return marker;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Whether the stack was last brought by a rollout, which can be rolled back by
   * version. A marker that cannot be read counts as one of a rollout.
   */
  private async isRolloutStack(nodeId: number, stackName: string): Promise<boolean> {
    try {
      const marker = await this.readBlueprintMarker(nodeId, stackName);
      return marker !== null && versionOf(marker) !== null;
    } catch {
      return true;
    }
  }

  /** Whether another version was on its way and it is not proven that the stack still runs, or runs again, a known one. */
  private async isLeftHalfWay(point: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    const isRunOpen = DatabaseService.getInstance().isComposeRunOpen(point.node_id, point.stack_name);
    const version = stackVersionOf(point);
    if (version) return (version.next !== undefined || (version.isReplaced && isRunOpen)) && !await this.isProven(point, version);
    return point.phase === 'handoff_committed' || ((!isFinished(point) || point.status === 'recovery_required') && isRunOpen);
  }

  /** Whether the stack's compose file is still the one this point captured. */
  private async hasCapturedComposeFile(row: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    if (!row.content_path) return false;
    const captured = await RollbackGenerationStore.readVerifiedGeneration(row.node_id, row.stack_name, row.content_path);
    const entry = captured.entries.find((e) => e.relativePath === PRIMARY_COMPOSE_FILENAME && e.state === 'present');
    if (!entry) return false;
    const { content } = await FileSystemService.getInstance(row.node_id)
      .readStackFile(row.stack_name, PRIMARY_COMPOSE_FILENAME);
    return content !== undefined && createHash('sha256').update(content).digest('hex') === entry.contentSha256;
  }

  /**
   * Capture the live authored project as the current recovery generation.
   * Shares captureCandidate with deploy/update (files, holds, override), then
   * hands off immediately without compose or a runtime probe.
   *
   * Refused where it would replace a point a rollout can be rolled back to by
   * one of an uncertain state: the stack is between two versions, or a service
   * is down that nobody is known to have stopped. What decides is how the stack
   * is now, not that something went wrong before. A stack can be between two
   * versions although all of it runs.
   */
  public async captureCurrentBackup(input: Omit<CaptureStackUpdateInput, 'operationKind'>): Promise<StackUpdateRecoveryGenerationRow> {
    const current = this.getCurrent(input.nodeId, input.stackName);
    if (current?.health_gate_id) {
      const gate = DatabaseService.getInstance().getHealthGateRun(
        current.node_id,
        current.stack_name,
        current.health_gate_id,
      );
      if (gate?.status === 'observing') {
        throw Object.assign(
          new Error('Cannot replace the current recovery generation while a health gate is observing'),
          { code: 'HEALTH_GATE_OBSERVING' },
        );
      }
    }

    const isProtected = !!current?.gitops_generation_id && await this.isRolloutStack(input.nodeId, input.stackName);
    if (isProtected && await this.isLeftHalfWay(current)) throw unfinishedStackError(input.stackName);

    const row = await this.captureCandidate({
      ...input,
      operationKind: 'manual_backup',
    });
    try {
      const unsettled = unsettledServicesOf(row.services_json);
      if (isProtected && unsettled.length > 0) throw unsettledServicesError(input.stackName, unsettled);
      if (!this.markAcquired(row.id)) {
        throw new Error('Could not acquire the backup generation');
      }
      if (!this.handoff(row.id, row.node_id, row.stack_name)) {
        throw new Error('Could not hand off the backup generation');
      }
    } catch (error) {
      try {
        await this.abandon(row.id);
      } catch (abandonErr) {
        console.warn(
          '[StackUpdateRecovery] Failed to abandon backup generation after handoff error: %s',
          sanitizeForLog(getErrorMessage(abandonErr, 'unknown')),
        );
      }
      throw error;
    }

    if (!this.markReconciling(row.id)) {
      console.warn(
        '[StackUpdateRecovery] Backup generation handed off but reconciling CAS failed for %s',
        sanitizeForLog(row.id),
      );
    } else if (!this.markImmediateVerified(row.id)) {
      console.warn(
        '[StackUpdateRecovery] Backup generation handed off but immediate_verified CAS failed for %s',
        sanitizeForLog(row.id),
      );
    }
    const verified = this.get(row.id);
    if (!verified) {
      throw new Error('Backup generation missing after handoff');
    }
    return verified;
  }

  private async writeRecoveryOverride(
    nodeId: number,
    stackName: string,
    generationId: string,
    services: StackRecoveryServiceCapture[],
  ): Promise<string> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack name');
    }
    // Canonical inline path barrier (same pattern as ComposeService.renderConfig).
    const baseResolved = path.resolve(FileSystemService.getInstance(nodeId).getBaseDir());
    const stackDir = path.resolve(baseResolved, stackName);
    if (!stackDir.startsWith(baseResolved + path.sep)) {
      throw new Error('Invalid stack path');
    }
    let stackDirReal: string;
    let baseReal: string;
    try {
      [stackDirReal, baseReal] = await Promise.all([
        fs.realpath(stackDir),
        fs.realpath(baseResolved),
      ]);
    } catch {
      throw new Error('Stack directory not found');
    }
    if (stackDirReal !== baseReal && !stackDirReal.startsWith(baseReal + path.sep)) {
      throw new Error('Stack directory escapes compose base');
    }

    const short = shortGenerationId(generationId);
    if (!/^[a-f0-9]{12}$/i.test(short)) {
      throw new Error('Invalid recovery generation id');
    }
    const filename = `.sencho-recovery-${short}.yml`;
    const abs = path.resolve(stackDirReal, filename);
    if (!abs.startsWith(stackDirReal + path.sep)) {
      throw new Error('Recovery override path escapes stack directory');
    }

    const lines: string[] = ['services:'];
    let wroteAny = false;
    for (const svc of services) {
      const tag = svc.replicas.find((r) => r.rollbackTag)?.rollbackTag ?? null;
      const stoppedOnly =
        svc.replicas.length > 0
        && svc.replicas.every((r) => r.state === 'stopped' || r.state === 'none');
      if (!tag && svc.scale !== 0 && !stoppedOnly) continue;
      const key = /^[a-zA-Z0-9._-]+$/.test(svc.serviceName) ? svc.serviceName : yamlQuote(svc.serviceName);
      lines.push(`  ${key}:`);
      if (tag) {
        lines.push(`    image: ${yamlQuote(tag)}`);
      }
      // Observed running count; fully stopped services stay at scale 0.
      if (svc.scale === 0 || stoppedOnly) {
        lines.push('    scale: 0');
      } else if (svc.scale > 0) {
        lines.push(`    scale: ${svc.scale}`);
      }
      wroteAny = true;
    }
    const body = wroteAny ? `${lines.join('\n')}\n` : 'services: {}\n';
    await fs.writeFile(abs, body, 'utf8');
    return abs;
  }

  public markAcquired(id: string): boolean {
    return DatabaseService.getInstance().casStackUpdateRecoveryPhase(id, 'captured', 'acquired');
  }

  public handoff(candidateId: string, nodeId: number, stackName: string): boolean {
    return DatabaseService.getInstance().casHandoffGeneration(candidateId, nodeId, stackName);
  }

  public markReconciling(id: string): boolean {
    return DatabaseService.getInstance().casStackUpdateRecoveryPhase(id, 'handoff_committed', 'reconciling');
  }

  public markImmediateVerified(id: string): boolean {
    const ok = DatabaseService.getInstance().casStackUpdateRecoveryPhase(id, 'reconciling', 'immediate_verified');
    if (ok) {
      DatabaseService.getInstance().updateStackUpdateRecoveryGeneration(id, {
        artifact_expires_at: Date.now() + this.activeRecoveryTtlMs() + RECOVERY_TTL_BUFFER_MS,
        operation_lease_expires_at: null,
      });
    }
    return ok;
  }

  /** Mark candidate abandoned in DB and retire Docker/FS artifacts. */
  public async abandon(id: string): Promise<boolean> {
    const row = this.get(id);
    const ok = DatabaseService.getInstance().abandonStackUpdateRecoveryGeneration(id);
    if (ok && row) {
      await this.retireGenerationArtifacts({ ...row, status: 'abandoned', artifacts_retired: 0 });
    }
    return ok;
  }

  /**
   * Informational mirror of releaseStackUpdateRecoveryGeneration's WHERE
   * clause, plus a strict services_json parse. Malformed recovery image
   * state is refused here (and in releaseGeneration as malformed_services)
   * before the DB update; the SQL WHERE clause does not encode that check.
   * Not authoritative: releaseGeneration revalidates for real.
   */
  public isReleaseEligible(row: StackUpdateRecoveryGenerationRow): boolean {
    if (row.released_at !== null || row.artifacts_retired !== 0) return false;
    if (row.phase !== 'immediate_verified') return false;
    if (!['active', 'restored_current', 'superseded'].includes(row.status)) return false;
    if (row.health_gate_id) {
      const gate = DatabaseService.getInstance().getHealthGateRun(row.node_id, row.stack_name, row.health_gate_id);
      if (gate?.status === 'observing') return false;
    }
    if (!parseServicesJsonStrict(row.services_json).ok) return false;
    return true;
  }

  /**
   * Operator-initiated release of rollback protection, current generation
   * included. The DB transition (releaseStackUpdateRecoveryGeneration)
   * atomically revalidates eligibility and clears is_current, which is what
   * stops getCurrent()/isRestoredCurrentPinActive() from reporting a released
   * row as the live rollback point. Docker tag + override cleanup reuses the
   * same idempotent retireGenerationArtifacts() that abandon() already relies
   * on, so a mid-cleanup Docker failure leaves artifacts_retired at 0 and is
   * retried by the next reconcileIncomplete() sweep rather than silently
   * "succeeding" in the UI.
   */
  public async releaseGeneration(
    id: string,
    releasedBy: string | null,
  ): Promise<
    | { ok: true; row: StackUpdateRecoveryGenerationRow; artifactsCleaned: boolean }
    | { ok: false; reason: 'not_found' | 'already_released' | 'not_eligible' | 'malformed_services' }
  > {
    const before = this.get(id);
    if (!before) return { ok: false, reason: 'not_found' };
    if (before.released_at !== null) return { ok: false, reason: 'already_released' };
    if (!parseServicesJsonStrict(before.services_json).ok) {
      return { ok: false, reason: 'malformed_services' };
    }

    const released = DatabaseService.getInstance().releaseStackUpdateRecoveryGeneration(id, releasedBy);
    if (!released) return { ok: false, reason: 'not_eligible' };

    const row = this.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    const artifactsCleaned = await this.retireGenerationArtifacts(row);

    const wasCurrent = before.is_current === 1;
    try {
      DatabaseService.getInstance().addNotificationHistory(row.node_id, {
        level: wasCurrent ? 'warning' : 'info',
        category: 'rollback_generation_released',
        message: wasCurrent
          ? `${row.stack_name}: current rollback protection released. Automatic rollback is unavailable until the next successful full-stack update.`
          : `${row.stack_name}: rollback protection released for generation ${shortGenerationId(row.id)}.`,
        timestamp: Date.now(),
        stack_name: row.stack_name,
        actor_username: releasedBy,
      });
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Failed to record release activity for %s:',
        sanitizeForLog(id),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }

    return { ok: true, row, artifactsCleaned };
  }

  public linkHealthGate(id: string, healthGateId: string): void {
    DatabaseService.getInstance().linkStackUpdateRecoveryHealthGate(id, healthGateId);
  }

  public setGateRetainUntil(id: string, until: number = Date.now() + GATE_RETAIN_DEFAULT_MS): void {
    DatabaseService.getInstance().setStackUpdateRecoveryGateRetainUntil(id, until);
  }

  /** Link a health gate when present; otherwise set bounded gate_retain_until. */
  public linkGateOrRetain(id: string, healthGateId: string | null): void {
    try {
      if (healthGateId) {
        this.linkHealthGate(id, healthGateId);
      } else {
        this.setGateRetainUntil(id);
      }
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] linkGateOrRetain failed for %s; setting retain window:',
        sanitizeForLog(id),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      try {
        this.setGateRetainUntil(id);
      } catch (retainError) {
        console.warn(
          '[StackUpdateRecovery] setGateRetainUntil failed for %s:',
          sanitizeForLog(id),
          sanitizeForLog(getErrorMessage(retainError, 'unknown')),
        );
      }
    }
  }

  public get(id: string): StackUpdateRecoveryGenerationRow | undefined {
    return DatabaseService.getInstance().getStackUpdateRecoveryGeneration(id);
  }

  public getCurrent(nodeId: number, stackName: string): StackUpdateRecoveryGenerationRow | undefined {
    return DatabaseService.getInstance().getCurrentStackUpdateRecovery(nodeId, stackName);
  }

  public isRestoredCurrentPinActive(nodeId: number, stackName: string): boolean {
    const current = this.getCurrent(nodeId, stackName);
    return !!current && current.status === 'restored_current';
  }

  public getHeldImageIds(nodeId: number): Set<string> | null {
    try {
      const now = Date.now();
      const fromStack = DatabaseService.getInstance().listHeldStackUpdateRecoveryImageIds(nodeId, now);
      return new Set(fromStack);
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Failed to compute held image ids for node %d:',
        nodeId,
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return null;
    }
  }

  /**
   * Post-handoff compensation: restore files + pinned up, then probe before
   * reporting restored_current / immediate_verified.
   */
  /**
   * Open a GitOps recovery for this restore, or nothing when the stack is not
   * modelled.
   *
   * Returns closures rather than ids so a terminal event cannot be recorded for
   * an operation that was never opened. Recording never fails the restore: the
   * files and containers are the real work, and the store describes it.
   *
   * The proof rule is deliberately strict. Pointers move only when the recovery
   * point named a generation, that generation still exists, and the manifest
   * that was actually restored carries the same commit and manifest version. A
   * restore we cannot tie to a generation is still a real recovery, it just has
   * nothing to bind, and the transition records it as unproven rather than
   * guessing.
   */
  /**
   * Start observing a run the recovery transaction reserved.
   *
   * Runs after that transaction commits, because arming is in-memory work that
   * a rollback could not undo. Anything that stops the timer starting writes
   * the run off immediately: an observing row with nothing behind it would
   * otherwise report a restore as still being watched for ever.
   */
  private armReservedRecoveryRun(
    reservation: HealthRunReservation | null,
    row: StackUpdateRecoveryGenerationRow,
  ): void {
    if (!reservation?.runId || reservation.outcome === 'disabled') return;
    const gate = HealthGateService.getInstance();
    try {
      gate.armReservedRun(reservation.runId, row.node_id, row.stack_name);
    } catch (error) {
      const reason = getErrorMessage(error, 'unknown');
      console.warn(
        '[HealthGate] Could not arm the reserved recovery run %s for %s: %s',
        reservation.runId, sanitizeForLog(row.stack_name), sanitizeForLog(reason),
      );
      gate.abandonReservedRun(reservation.runId, row.node_id, row.stack_name, `could not arm: ${reason}`);
    }
  }

  private beginGitOpsRecovery(row: StackUpdateRecoveryGenerationRow): {
    succeeded: (
      restored: RollbackGenerationManifest | null,
      binding: 'bound' | 'unbound',
    ) => HealthRunReservation | null;
    failed: (failureClass: 'pre_mutation' | 'post_mutation') => void;
  } | null {
    // Returns what the write produced, or null when it could not be recorded.
    // Recording never fails the restore: the store describes what happened, it
    // does not make it happen.
    const record = <T>(what: string, write: () => T): T | null => {
      try {
        return write();
      } catch (error) {
        console.error(
          '[GitOps] Could not record recovery %s for %s (recovery %s):',
          what, sanitizeForLog(row.stack_name), row.id,
          error instanceof Error ? error.stack ?? error.message : String(error),
        );
        return null;
      }
    };
    try {
      const store = GitOpsStore.getInstance();
      const app = store.getLiveDirectApplication(row.stack_name);
      if (!app || app.lifecycle_status !== 'active') return null;
      const target = store.getTarget(app.id, row.node_id);
      if (!target || target.target_status !== 'active') return null;

      const tx = GitOpsTransitions.getInstance();
      const envelope = {
        operationId: row.id,
        actor: 'system:recovery',
        trigger: 'recovery',
        at: Date.now(),
      };
      const capturedGenerationId = row.gitops_generation_id ?? null;
      record('start', () => tx.recoveryStarted({
        applicationId: app.id,
        nodeId: row.node_id,
        recoveryRef: row.id,
        recoveryGenerationId: capturedGenerationId,
        envelope,
      }));

      return {
        succeeded: (restored, binding) => record('success', () => {
          const generation = capturedGenerationId
            ? store.getGeneration(capturedGenerationId)
            : undefined;
          const proven = !!generation
            && !!restored
            && restored.git?.commitSha === generation.commit_sha
            && restored.git?.manifestVersion === generation.manifest_version;
          const result = tx.recoverySucceeded({
            applicationId: app.id,
            nodeId: row.node_id,
            recoveryRef: row.id,
            recoveryGenerationId: capturedGenerationId,
            proven,
            gitopsBinding: binding,
            capturedArtifactSetId: row.gitops_artifact_set_id ?? null,
            capturedSourceAcceptanceRef: row.gitops_source_acceptance_ref ?? null,
            envelope: { ...envelope, at: Date.now() },
            // Claimed inside the recovery transaction so the run and the
            // pointers it describes commit together. Arming it is a separate
            // step once that transaction has landed.
            reserveHealthRun: (deployedGenerationId) => HealthGateService.getInstance().reserveRecoveryRun({
              recoveryRef: row.id,
              nodeId: row.node_id,
              stackName: row.stack_name,
              deployedGenerationId,
              actor: envelope.actor,
            }),
          });
          return result.healthReservation;
        }),
        failed: (failureClass) => record('failure', () => tx.recoveryFailed({
          applicationId: app.id,
          nodeId: row.node_id,
          recoveryRef: row.id,
          failureClass,
          envelope: { ...envelope, at: Date.now() },
        })),
      };
    } catch (error) {
      console.error(
        '[GitOps] Could not open a recovery for %s:',
        sanitizeForLog(row.stack_name),
        error instanceof Error ? error.stack ?? error.message : String(error),
      );
      return null;
    }
  }

  /**
   * Whether the restore completed, with the class the caller needs when it did
   * not. `compensateWithCandidate` keeps the boolean shape for callers that
   * only decide what to do next; rollback callers that must not guess the
   * class from an error code use this one.
   */
  public async compensateWithCandidateOutcome(
    generationId: string,
    composeUp: CompensationComposeUp,
    policyOptions?: PolicyEnforcementOptions,
  ): Promise<CompensationOutcome> {
    const row = this.get(generationId);
    // No row means there is nothing to restore here, so the failure moved
    // nothing; the underlying error this used to collapse into a bare `false`
    // cannot happen before the row exists.
    if (!row) return { rolledBack: false, failureClass: 'pre_mutation' };
    // The restore's up names the root file and its override itself (or a
    // captured file set, asked at that up's own argv). One a data restore is
    // overwriting refuses here, before any file moves and before a GitOps
    // recovery is opened, so a refused restore leaves the generation and the
    // live files as they were. The transaction's whole file set is then
    // registered with the fences until this returns, so a fence recorded
    // after this ask on one of those files waits for the transaction to end
    // instead of landing between a write and its revert. The recovery up is
    // admitted on its own at its spawn, so such a fence refuses that up; the
    // restored files are then put back under the same registration, and the
    // refusal is answered as pre_mutation when they are.
    let lease: Awaited<ReturnType<FileSystemService['admitStackFileWork']>>;
    try {
      await FileSystemService.getInstance(row.node_id)
        .refuseIfComposeFenced(row.stack_name, { pinsComposeFiles: true });
      lease = await this.admitGenerationFileWork(row);
    } catch (error) {
      if (isDataRestoreFenceError(error)) Object.assign(error, { failureClass: 'pre_mutation' });
      throw error;
    }
    try {
      // A restored Blueprint rollout has no Git source on this node, so the
      // generation says that the project is from Git.
      return await runAsGitProject(isPointFromGit(row), row.stack_name, () => (
        this.compensateUnderFileLease(generationId, row, composeUp, policyOptions)
      ));
    } finally {
      lease.release();
    }
  }

  /**
   * Register a generation's file transaction with the directory fences before
   * its first write (`FileSystemService.admitStackFileWork`): the files the
   * generation holds or may delete, the ones its own captured invocation
   * opens (which can name a shared layer the live selection does not), and
   * the live ones. A generation whose content cannot be read is asked by its
   * live files only; its restore refuses on that content anyway.
   */
  private async admitGenerationFileWork(row: StackUpdateRecoveryGenerationRow) {
    const relativePaths: string[] = [];
    const prefixes: string[][] = [];
    if (expectsGenerationContent(row) && row.content_path && looksLikeGenerationUuid(row.content_path)) {
      try {
        const manifest = await RollbackGenerationStore.readVerifiedGeneration(row.node_id, row.stack_name, row.content_path);
        relativePaths.push(...manifest.managedRelativePaths, ...manifest.entries.map((entry) => entry.relativePath));
        if (manifest.invocation?.composeArgsPrefix) {
          prefixes.push(manifest.invocation.composeArgsPrefix.filter((arg) => arg !== 'compose'));
        }
        if (manifest.invocation?.composeLayers) {
          relativePaths.push(...manifest.invocation.composeLayers);
        }
      } catch {
        // Unreadable content: GENERATION_CONTENT_MISSING from the restore itself.
      }
    }
    // The restore also writes or deletes the live managed paths (a file the
    // stack gained after capture), so those are asked too.
    try {
      const { resolveRollbackInventory } = await import('./rollbackInventory');
      const inventory = await resolveRollbackInventory(row.node_id, row.stack_name);
      relativePaths.push(
        ...inventory.entries.map((entry) => entry.relativePath),
        ...inventory.ownedUncapturedRelativePaths,
      );
    } catch {
      // A live inventory that cannot be read refuses the restore itself; the
      // managed files and the live selection are still asked here.
    }
    return FileSystemService.getInstance(row.node_id).admitStackFileWork(
      row.stack_name,
      relativePaths,
      prefixes,
      // A row without generation content restores the single backup slot.
      { backupSlot: !expectsGenerationContent(row) },
    );
  }

  private async compensateUnderFileLease(
    generationId: string,
    row: StackUpdateRecoveryGenerationRow,
    composeUp: CompensationComposeUp,
    policyOptions?: PolicyEnforcementOptions,
  ): Promise<CompensationOutcome> {
    const db = DatabaseService.getInstance();
    // A candidate only undoes the apply that captured it: whatever comes of
    // that, it does not become the current point.
    const isUndoOnly = row.status === 'candidate';
    // Finish any leftover restore transaction for this generation before a new
    // restore can overwrite pre-restore/ with an already-restored tree.
    if (row.content_path) {
      try {
        const reverted = await RollbackGenerationStore.reconcileInterruptedRestore(
          row.node_id,
          row.stack_name,
          row.content_path,
        );
        if (reverted && !isUndoOnly) db.updateStackUpdateRecoveryGeneration(generationId, { status: 'recovery_required' });
      } catch (e) {
        console.warn(
          '[StackUpdateRecovery] Pre-compensate reconcile failed for %s: %s',
          sanitizeForLog(generationId),
          sanitizeForLog(getErrorMessage(e, 'unknown')),
        );
      }
    }
    await this.assertNoBlockingRestoreIntent(row.node_id, row.stack_name);

    const transactionMeta = await captureGitSidePreimage(row.stack_name);
    const generationContentPath =
      expectsGenerationContent(row) && row.content_path ? row.content_path : null;

    // Open the recovery in the model before any file moves, so a crash mid
    // restore leaves a target that says what it was doing rather than one that
    // merely looks broken.
    const gitopsRecovery = this.beginGitOpsRecovery(row);

    let filesRestored = false;
    try {
      // Eligibility (integrity + held images) before mutation. The security
      // posture is decided by the policy gate below, which carries the caller's
      // bypass and reports the decision.
      const integrityVerdict = await assessGenerationEligibility(row, { deferSecurityPosture: true });
      if (integrityVerdict === 'prohibited') {
        throw Object.assign(
          new Error('Rollback is prohibited for this generation'),
          { code: 'ROLLBACK_PROHIBITED' },
        );
      }

      // Validate recovery image state before mutating the live project.
      const servicesParsed = parseServicesJsonStrict(row.services_json);
      if (!servicesParsed.ok) {
        throw Object.assign(
          new Error('Recovery generation has malformed services state; refusing rollback'),
          { code: 'ROLLBACK_PROHIBITED' },
        );
      }
      const rollbackTags = collectRollbackTags(servicesParsed.services);
      const heldRefs = rollbackTags.length > 0
        ? rollbackTags
        : collectImageIds(servicesParsed.services);
      if (heldRefs.length === 0 && servicesParsed.services.some((s) => s.scale > 0)) {
        throw Object.assign(
          new Error('Recovery generation has no held image references for running services'),
          { code: 'ROLLBACK_PROHIBITED' },
        );
      }

      // Evaluate current policy against the exact held images rollback will launch
      // (opaque tags / image ids), not the restored authored moving tags. This runs
      // before any file moves, so a refusal changes nothing.
      const gate = await enforcePolicyForImageRefs(row.stack_name, row.node_id, heldRefs, {
        bypass: policyOptions?.bypass ?? false,
        actor: policyOptions?.actor ?? 'recovery-compensate',
        ip: policyOptions?.ip,
        auditMethod: policyOptions?.auditMethod ?? 'POST',
        auditPath: policyOptions?.auditPath ?? '/api/stacks/rollback',
        onAllowed: policyOptions?.onAllowed,
      });
      if (!gate.ok) {
        throw Object.assign(
          new Error(describePolicyBlock(gate.policy, gate.violations, 'rollback', gate.evidence)),
          { code: 'ROLLBACK_PROHIBITED', policy: gate.policy, violations: gate.violations, evidence: gate.evidence },
        );
      }

      const context = await resolveRestoreContext(row);
      const restoredManifest = await context.restoreFromContext(transactionMeta);
      filesRestored = true;
      const restoredInvocation = restoredManifest?.invocation ?? null;

      if (!row.override_path) {
        throw new Error('Recovery generation has no override path');
      }

      let recoveryOverlay: { overlayDir: string; binding: import('./gitops/sops/types').OverlayBinding } | null = null;
      if (row.gitops_generation_id) {
        const { prepareRecoveryComposeOverlay } = await import('./gitops/sops/prepareOverlay');
        const overlayPrep = await prepareRecoveryComposeOverlay({
          stackName: row.stack_name,
          nodeId: row.node_id,
          gitopsGenerationId: row.gitops_generation_id,
        });
        if (overlayPrep && 'error' in overlayPrep) {
          throw Object.assign(new Error(overlayPrep.error), { code: overlayPrep.failureClass });
        }
        if (overlayPrep && 'overlayDir' in overlayPrep) {
          recoveryOverlay = { overlayDir: overlayPrep.overlayDir, binding: overlayPrep.binding };
        }
      }

      // Only a callback that reports a Compose mutation licenses the deployed
      // pointer. A restore driven some other way resolves the same, and binding
      // on that would claim a workload nobody launched.
      let composeResult: ComposeMutationResult | void;
      try {
        composeResult = await composeUp(
          row.override_path,
          restoredInvocation,
          recoveryOverlay ? { overlayDir: recoveryOverlay.overlayDir, overlayBinding: recoveryOverlay.binding } : undefined,
        );
      } finally {
        if (recoveryOverlay) {
          const { destroyGitOpsOverlay } = await import('./gitops/sops/prepareOverlay');
          await destroyGitOpsOverlay(recoveryOverlay.binding);
        }
      }
      const probeOk = await this.probeRecoveredStack(
        row.node_id,
        row.stack_name,
        row.services_json,
      );
      if (!probeOk) {
        // Revert files via the existing catch path. Do not apply Git or commit
        // the restore transaction; a leftover crash-intent would later undo
        // files while recovered containers stay running.
        throw Object.assign(new Error('Recovery health probe failed'), { code: 'RECOVERY_PROBE_FAILED' });
      }

      if (restoredManifest) {
        if (generationContentPath) {
          await applyRestoredGenerationGitSide(
            row.stack_name,
            row.node_id,
            generationContentPath,
            restoredManifest,
          );
        } else {
          await restoreCapturedGitDatabaseState(row.stack_name, restoredManifest);
        }
      }
      if (generationContentPath) {
        await RollbackGenerationStore.commitRestoreTransaction(
          row.node_id,
          row.stack_name,
          generationContentPath,
        );
      }
      const restored = await this.versionRestoredFrom(row);
      if (isUndoOnly) {
        // The point of before stays the last one, and the stack has again what it had.
        const last = this.lastPoint(row.node_id, row.stack_name);
        const recorded = stackVersionOf(last);
        if (last && recorded && restored) {
          db.updateStackUpdateRecoveryGeneration(last.id, { running_version: JSON.stringify({ ...restored, isHeld: recorded.isHeld }) });
        }
      } else {
        db.updateStackUpdateRecoveryGeneration(generationId, {
          status: 'restored_current',
          phase: 'immediate_verified',
          is_current: 1,
          artifact_expires_at: null,
          running_version: restored && JSON.stringify(restored),
        });
      }
      // The probe saw every service run that ran at the capture. One that was
      // down then is down again, which settles the stack only if the point
      // names a version, as it does not while someone may miss that service.
      if (row.gitops_generation_id || servicesParsed.services.every((svc) => svc.scale > 0 && !svc.unsettled)) {
        db.closeComposeRun(row.node_id, row.stack_name);
      }
      const reservation = gitopsRecovery?.succeeded(
        restoredManifest ?? null,
        composeResult?.mutatedByCompose ? 'bound' : 'unbound',
      ) ?? null;
      this.armReservedRecoveryRun(reservation, row);
      return { rolledBack: true };
    } catch (error) {
      const code = (error as { code?: string }).code;
      // Classified by whether the files had already moved. Only a failure
      // before that leaves the previous workload provably intact. The same
      // classification rides the error to the rollback caller (this node's
      // stack route, or the hub restoring through it): this catch is the only
      // place that knows, and a code does not say it on its own
      // (RECOVERY_PROBE_FAILED is thrown only after the files moved).
      //
      // A failed restore's own revert counts as movement even before this
      // function saw a clean return: the live files may be a mix of the
      // generation and the pre-restore snapshot, so the failure has to hold.
      const revertFailed = (error as { restoreRevertFailed?: unknown }).restoreRevertFailed === true;
      let failureClass: 'pre_mutation' | 'post_mutation' = filesRestored || revertFailed ? 'post_mutation' : 'pre_mutation';
      // Whether the live files are back as they were before this restore began.
      // With nothing restored there is nothing to revert; with files restored,
      // only a completed revert counts, and a restore without a generation
      // content path has none.
      let filesRevertedClean = !filesRestored;
      if (filesRestored && generationContentPath) {
        try {
          await RollbackGenerationStore.reconcileInterruptedRestore(
            row.node_id,
            row.stack_name,
            generationContentPath,
          );
          filesRevertedClean = true;
        } catch (revertErr) {
          console.error(
            '[StackUpdateRecovery] Failed to revert files after compensation error: %s',
            sanitizeForLog(getErrorMessage(revertErr, 'unknown')),
          );
        }
      }
      // The Docker endpoint guard, the secret volume guard, the project claim
      // guard, or a data restore's fence on a compose file the recovery up
      // names, refused that up before Compose ran, and the files are back where
      // they were: no container changed, and the recovery point is still intact
      // for a later restore, so it is neither marked recovery_required nor
      // flattened into a failed restore.
      const refusedBeforeAnyMovement = (isDockerEndpointProtectedError(error)
        || isSecretVolumeProtectedError(error)
        || error instanceof ComposeProjectClaimError
        || isDataRestoreFenceError(error))
        && !revertFailed && filesRevertedClean;
      if (refusedBeforeAnyMovement) failureClass = 'pre_mutation';
      gitopsRecovery?.failed(failureClass);
      if (typeof error === 'object' && error !== null) {
        Object.assign(error, { failureClass });
      }
      if (code === 'ROLLBACK_PROHIBITED') {
        throw error;
      }
      if (refusedBeforeAnyMovement) {
        throw error;
      }
      console.error(
        '[StackUpdateRecovery] Compensation failed for %s: %s',
        sanitizeForLog(generationId),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      if (!isUndoOnly) db.updateStackUpdateRecoveryGeneration(generationId, { status: 'recovery_required' });
      if (
        code === 'GENERATION_CONTENT_MISSING'
        || code === 'HELD_IMAGE_MISSING'
        || code === 'RECOVERY_PROBE_FAILED'
      ) {
        throw error;
      }
      if (isHeldRecoveryImageMissing(error)) {
        throw Object.assign(
          new Error('Held recovery image is missing'),
          { code: 'HELD_IMAGE_MISSING', failureClass },
        );
      }
      return { rolledBack: false, failureClass };
    }
  }

  /**
   * The boolean shape, for callers that only decide what to do next.
   *
   * A caller that has to classify the failure uses
   * `compensateWithCandidateOutcome` instead, so it never guesses from an
   * error code what only this service could prove.
   */
  public async compensateWithCandidate(
    generationId: string,
    composeUp: CompensationComposeUp,
    policyOptions?: PolicyEnforcementOptions,
  ): Promise<boolean> {
    const outcome = await this.compensateWithCandidateOutcome(generationId, composeUp, policyOptions);
    return outcome.rolledBack;
  }

  /**
   * Restore generation project files + Git manifesto/DB without compose-up,
   * for a Blueprint apply that stops before Compose starts and must reinstate
   * the pre-apply capture before abandoning the recovery candidate. Its file
   * set is registered with the directory fences like a rollback's.
   */
  public async revertToGenerationContent(generationId: string): Promise<boolean> {
    const row = this.get(generationId);
    if (!row || !expectsGenerationContent(row) || !row.content_path) return false;
    await this.assertNoBlockingRestoreIntent(row.node_id, row.stack_name);
    // The files-only revert writes the same set a rollback does, so it is
    // registered with the directory fences the same way, through its own
    // revert of a failed write.
    const lease = await this.admitGenerationFileWork(row);
    try {
      return await this.revertToGenerationContentUnderLease(generationId, row);
    } finally {
      lease.release();
    }
  }

  private async revertToGenerationContentUnderLease(
    generationId: string,
    row: StackUpdateRecoveryGenerationRow,
  ): Promise<boolean> {
    if (!row.content_path) return false;

    const transactionMeta = await captureGitSidePreimage(row.stack_name);

    try {
      const context = await resolveComposeProjectContextForGeneration(
        row.node_id,
        row.stack_name,
        row.content_path,
      );
      const restoredManifest = await context.restoreFromContext(transactionMeta);
      if (restoredManifest) {
        await applyRestoredGenerationGitSide(
          row.stack_name,
          row.node_id,
          row.content_path,
          restoredManifest,
        );
      }
      await RollbackGenerationStore.commitRestoreTransaction(
        row.node_id,
        row.stack_name,
        row.content_path,
      );
      return true;
    } catch (error) {
      try {
        await RollbackGenerationStore.reconcileInterruptedRestore(
          row.node_id,
          row.stack_name,
          row.content_path,
        );
      } catch (revertErr) {
        console.error(
          '[StackUpdateRecovery] Failed to revert after revertToGenerationContent error: %s',
          sanitizeForLog(getErrorMessage(revertErr, 'unknown')),
        );
      }
      console.error(
        '[StackUpdateRecovery] revertToGenerationContent failed for %s: %s',
        sanitizeForLog(generationId),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return false;
    }
  }

  public async probeRecoveredStack(
    nodeId: number,
    stackName: string,
    servicesJson: string,
  ): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, RECOVERY_PROBE_DELAY_MS));
    try {
      const expectedParsed = parseServicesJsonStrict(servicesJson);
      if (!expectedParsed.ok) return false;
      const expected = expectedParsed.services;
      const expectedRunning = new Map<string, number>();
      const expectedImageIds = new Map<string, Set<string>>();
      const scaleZeroServices = new Set<string>();

      for (const svc of expected) {
        const imageIds = new Set<string>();
        for (const replica of svc.replicas) {
          if (replica.imageId?.trim()) imageIds.add(replica.imageId);
        }
        if (svc.scale > 0) {
          // Fail closed when we cannot verify image identity for expected runners.
          if (imageIds.size === 0) return false;
          expectedRunning.set(svc.serviceName, svc.scale);
          expectedImageIds.set(svc.serviceName, imageIds);
        } else {
          scaleZeroServices.add(svc.serviceName);
        }
      }

      const docker = DockerController.getInstance(nodeId).getDocker();
      const containers = await docker.listContainers({
        all: true,
        filters: { label: [`com.docker.compose.project=${stackName}`] },
      });

      if (expectedRunning.size > 0 && containers.length === 0) {
        return false;
      }

      const runningByService = new Map<string, number>();
      for (const containerInfo of containers) {
        const labels = (containerInfo.Labels ?? {}) as Record<string, string>;
        if (isComposeOneOff(labels)) continue;
        const serviceName = labels['com.docker.compose.service'];
        const state = (containerInfo.State || '').toLowerCase();

        if (state === 'restarting' || state === 'dead') {
          return false;
        }

        if (state === 'exited' || state === 'created' || state === 'removing') {
          if (serviceName && expectedRunning.has(serviceName)) {
            return false;
          }
          continue;
        }

        if (state !== 'running') {
          if (serviceName && expectedRunning.has(serviceName)) {
            return false;
          }
          continue;
        }

        // Captured at scale 0 must stay stopped; any running replica fails the probe.
        if (serviceName && scaleZeroServices.has(serviceName)) {
          return false;
        }

        const inspectData = await docker.getContainer(containerInfo.Id).inspect();
        const health = inspectData.State?.Health?.Status;
        if (health === 'unhealthy') {
          return false;
        }

        if (serviceName && expectedImageIds.has(serviceName)) {
          const allowedIds = expectedImageIds.get(serviceName)!;
          const actualImageId = typeof inspectData.Image === 'string' ? inspectData.Image : '';
          if (!actualImageId || !allowedIds.has(actualImageId)) {
            return false;
          }
        }

        if (serviceName) {
          runningByService.set(serviceName, (runningByService.get(serviceName) ?? 0) + 1);
        }
      }

      for (const [serviceName, need] of expectedRunning) {
        if ((runningByService.get(serviceName) ?? 0) !== need) {
          return false;
        }
      }
      // Scale-zero services never enter runningByService (failed above if running).
      for (const serviceName of runningByService.keys()) {
        if (!expectedRunning.has(serviceName)) return false;
      }
      return true;
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Recovery probe failed for %s: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return false;
    }
  }

  /**
   * Idempotent removal of opaque tags and override files for a generation.
   * Marks artifacts_retired only when every artifact is removed or confirmed absent,
   * so transient failures remain retryable via reconcileIncomplete.
   */
  public async retireGenerationArtifacts(row: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    if (row.artifacts_retired === 1) return true;
    const servicesParsed = parseServicesJsonStrict(row.services_json);
    const tags = servicesParsed.ok
      ? collectRollbackTags(servicesParsed.services)
      : scrapeRollbackTagsLenient(row.services_json);
    if (!servicesParsed.ok) {
      console.warn(
        '[StackUpdateRecovery] Malformed services_json for %s; using best-effort tag scrape before override/content retirement',
        sanitizeForLog(row.id),
      );
    }
    const tagsOk = await this.removeRollbackTags(row.node_id, tags);
    let overrideOk = true;
    if (row.override_path) {
      try {
        await fs.unlink(row.override_path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          overrideOk = false;
          console.warn(
            '[StackUpdateRecovery] Failed to delete override %s: %s',
            sanitizeForLog(row.override_path),
            sanitizeForLog(getErrorMessage(error, 'unknown')),
          );
        }
      }
    }
    let contentOk = true;
    const contentKey = row.content_path;
    if (contentKey) {
      try {
        await RollbackGenerationStore.retireGenerationContent(
          row.node_id,
          row.stack_name,
          contentKey,
        );
      } catch (error) {
        contentOk = false;
        console.warn(
          '[StackUpdateRecovery] Failed to retire generation content %s: %s',
          sanitizeForLog(contentKey),
          sanitizeForLog(getErrorMessage(error, 'unknown')),
        );
      }
    }
    if (!tagsOk || !overrideOk || !contentOk) return false;
    try {
      DatabaseService.getInstance().markStackUpdateRecoveryArtifactsRetired(row.id);
    } catch (error) {
      // Tags/override are already gone at this point; a DB write failure here
      // must not surface as "release/abandon failed" to the caller (the
      // mutation it asked for already happened). Leave artifacts_retired at 0
      // so the next reconcileIncomplete() sweep retries the DB write alone.
      console.warn(
        '[StackUpdateRecovery] Failed to mark artifacts retired for %s: %s',
        sanitizeForLog(row.id),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return false;
    }
    return true;
  }

  /**
   * Settle lease-expired candidates, flag stuck post-handoff generations,
   * and retire expired abandoned/superseded artifacts.
   */
  public async reconcileIncomplete(): Promise<void> {
    if (!this.started) return;
    try {
      const db = DatabaseService.getInstance();
      const now = Date.now();
      // Revert any crash-interrupted content-store restores (intent still present).
      try {
        await this.sweepInterruptedRestores(db);
      } catch (e) {
        console.warn(
          '[StackUpdateRecovery] Interrupted restore sweep failed: %s',
          sanitizeForLog(getErrorMessage(e, 'unknown')),
        );
      }
      let abandoned = 0;
      for (const row of db.listStaleStackUpdateRecoveryCandidates(now)) {
        if (await this.settleLeftoverCandidate(row)) abandoned += 1;
      }
      let flagged = 0;
      for (const row of db.listStuckStackUpdateRecoveryGenerations(now)) {
        db.updateStackUpdateRecoveryGeneration(row.id, {
          status: 'recovery_required',
          operation_lease_expires_at: null,
        });
        flagged += 1;
      }
      let capped = 0;
      const maxGenerations = db.getRecoveryMaxGenerations();
      if (maxGenerations > 0) {
        // The current generation always counts as one of the cap, so the
        // superseded budget is one less; it can never itself be evicted here.
        const supersededBudget = Math.max(0, maxGenerations - 1);
        const byStack = new Map<string, StackUpdateRecoveryGenerationRow[]>();
        for (const row of db.listActiveSupersededGenerations()) {
          const key = `${row.node_id}:${row.stack_name}`;
          const list = byStack.get(key) ?? [];
          list.push(row);
          byStack.set(key, list);
        }
        for (const rows of byStack.values()) {
          for (const row of rows.slice(supersededBudget)) {
            if (row.artifact_expires_at === null || row.artifact_expires_at > now) {
              db.updateStackUpdateRecoveryGeneration(row.id, { artifact_expires_at: now });
              capped += 1;
            }
          }
        }
      }
      let retired = 0;
      for (const row of db.listStackUpdateRecoveryGenerationsForArtifactRetirement(now)) {
        // Never retire an active/current or recovery_required hold target.
        if (row.is_current === 1 || row.status === 'recovery_required') continue;
        if (await this.retireGenerationArtifacts(row)) retired += 1;
      }

      let orphansRetired = 0;
      let incompleteFlagged = 0;
      try {
        ({ orphansRetired, incompleteFlagged } = await this.reconcileGenerationContentDirs(db));
      } catch (contentError) {
        console.warn(
          '[StackUpdateRecovery] Generation content reconcile failed: %s',
          sanitizeForLog(getErrorMessage(contentError, 'unknown')),
        );
      }

      if (
        abandoned > 0
        || flagged > 0
        || capped > 0
        || retired > 0
        || orphansRetired > 0
        || incompleteFlagged > 0
      ) {
        console.log(
          `[StackUpdateRecovery] Reconciled ${abandoned} stale candidate(s), `
          + `${flagged} stuck generation(s), ${capped} generation(s) over cap, retired ${retired} artifact set(s), `
          + `${orphansRetired} orphan dir(s), ${incompleteFlagged} incomplete generation(s)`,
        );
      }
    } catch (error) {
      console.error(
        '[StackUpdateRecovery] Reconcile failed: %s',
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
  }

  /**
   * Retire orphan generation content dirs with no live row, and flag active rows
   * whose content dir is missing or incomplete as recovery_required.
   */
  private async reconcileGenerationContentDirs(
    db: DatabaseService,
  ): Promise<{ orphansRetired: number; incompleteFlagged: number }> {
    let orphansRetired = 0;
    let incompleteFlagged = 0;
    const backupsRoot = getBackupBaseDir();
    let nodeEntries: string[] = [];
    try {
      nodeEntries = await fs.readdir(backupsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { orphansRetired, incompleteFlagged };
      }
      throw error;
    }

    const incompleteStatuses = new Set(['active', 'restored_current', 'candidate']);

    for (const nodeEntry of nodeEntries) {
      const nodeId = Number(nodeEntry);
      if (!Number.isFinite(nodeId)) continue;
      const nodeDir = path.join(backupsRoot, nodeEntry);
      let stackEntries: string[] = [];
      try {
        stackEntries = await fs.readdir(nodeDir);
      } catch {
        continue;
      }
      for (const stackName of stackEntries) {
        if (!isValidStackName(stackName)) continue;
        const gensRoot = path.join(nodeDir, stackName, 'generations');
        let genIds: string[] = [];
        try {
          genIds = await fs.readdir(gensRoot);
        } catch {
          continue;
        }
        const rows = db.listStackUpdateRecoveryForStack(nodeId, stackName);
        const liveKeys = new Set<string>();
        for (const row of rows) {
          if (row.artifacts_retired !== 0) continue;
          if (row.content_path) liveKeys.add(row.content_path);
          if (row.backup_slot_id) liveKeys.add(row.backup_slot_id);
          liveKeys.add(row.id);
        }
        const nowMs = Date.now();
        for (const genId of genIds) {
          if (genId.startsWith('staging-')) {
            const stagingDir = path.join(gensRoot, genId);
            try {
              const st = await fs.stat(stagingDir);
              if (nowMs - st.mtimeMs > STAGING_MAX_AGE_MS) {
                await fs.rm(stagingDir, { recursive: true, force: true });
                orphansRetired += 1;
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
              console.warn(
                '[StackUpdateRecovery] Failed to retire stale staging dir %s/%s: %s',
                sanitizeForLog(stackName),
                sanitizeForLog(genId),
                sanitizeForLog(getErrorMessage(error, 'unknown')),
              );
            }
            continue;
          }
          if (!looksLikeGenerationUuid(genId) || liveKeys.has(genId)) continue;
          try {
            await RollbackGenerationStore.retireGenerationContent(nodeId, stackName, genId);
            orphansRetired += 1;
          } catch (error) {
            console.warn(
              '[StackUpdateRecovery] Failed to retire orphan generation %s/%s: %s',
              sanitizeForLog(stackName),
              sanitizeForLog(genId),
              sanitizeForLog(getErrorMessage(error, 'unknown')),
            );
          }
        }
        for (const row of rows) {
          if (row.artifacts_retired !== 0) continue;
          if (row.status === 'abandoned' || row.status === 'superseded') continue;
          if (!incompleteStatuses.has(row.status) && row.is_current !== 1) continue;
          const contentKey = row.content_path;
          if (!contentKey || !looksLikeGenerationUuid(contentKey)) continue;
          const present = await generationContentPresent(row.node_id, row.stack_name, contentKey);
          if (!present && row.status !== 'recovery_required') {
            db.updateStackUpdateRecoveryGeneration(row.id, { status: 'recovery_required' });
            incompleteFlagged += 1;
          }
        }
      }
    }
    return { orphansRetired, incompleteFlagged };
  }

  /** Returns true when every tag is removed or already absent. */
  private async removeRollbackTags(nodeId: number, tags: string[]): Promise<boolean> {
    if (tags.length === 0) return true;
    try {
      const docker = DockerController.getInstance(nodeId).getDocker();
      let allOk = true;
      for (const tag of tags) {
        try {
          await docker.getImage(tag).remove({ force: true });
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          const message = getErrorMessage(error, 'unknown').toLowerCase();
          if (status === 404 || message.includes('no such image') || message.includes('not found')) {
            continue;
          }
          allOk = false;
          console.warn(
            '[StackUpdateRecovery] Failed to remove rollback tag %s: %s',
            sanitizeForLog(tag),
            sanitizeForLog(getErrorMessage(error, 'unknown')),
          );
        }
      }
      return allOk;
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Docker unavailable while removing tags: %s',
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return false;
    }
  }

  private async bestEffortRemoveTags(nodeId: number, tags: string[]): Promise<void> {
    await this.removeRollbackTags(nodeId, tags);
  }

  private activeRecoveryTtlMs(): number {
    return Math.max(getComposeCommandTimeoutMs(), this.readRecoveryWindowSeconds() * 1000);
  }

  private readRecoveryWindowSeconds(): number {
    try {
      const raw = parseInt(
        DatabaseService.getInstance().getGlobalSettings()['health_gate_window_seconds'] ?? '',
        10,
      );
      return Number.isFinite(raw) ? Math.max(raw, MIN_RECOVERY_WINDOW_SECONDS) : MIN_RECOVERY_WINDOW_SECONDS;
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Settings read failed; using default window: %s',
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return MIN_RECOVERY_WINDOW_SECONDS;
    }
  }
}

function splitOpaqueTag(tag: string): { repo: string; tagName: string } {
  const lastColon = tag.lastIndexOf(':');
  if (lastColon > 0) {
    return { repo: tag.slice(0, lastColon), tagName: tag.slice(lastColon + 1) };
  }
  return { repo: tag, tagName: 'hold' };
}
