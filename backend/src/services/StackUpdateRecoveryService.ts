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
import fs from 'fs/promises';
import path from 'path';
import {
  DatabaseService,
  type StackUpdateRecoveryGenerationRow,
} from './DatabaseService';
import DockerController, { type ProjectMember } from './DockerController';
import { FileSystemService } from './FileSystemService';
import { buildEffectiveServiceModel, readServiceNamesOfAllProfiles } from './effectiveServiceModel';
import {
  classifyReferenceKind,
  resolveComposeProjectContext,
  resolveComposeProjectContextForGeneration,
} from './composeProjectContext';
import {
  collectRollbackTags,
  parseServicesJsonStrict,
  recordedNothingRunning,
  recordedServicesNotInFiles,
  scrapeRollbackTagsLenient,
  type StackRecoveryReplicaCapture,
  type StackRecoveryServiceCapture,
} from './recoveryServicesJson';
import { ComposeProjectClaimError, getComposeCommandTimeoutMs } from './ComposeService';
import type { ComposeMutationResult, ComposeService } from './ComposeService';
import { HealthGateService } from './HealthGateService';
import type { HealthRunReservation } from './gitops/transitions';
import { assessGenerationEligibility } from './rollbackEligibility';
import { checkHeldImages, resolveHeldImageTargets } from './capturedImageTarget';
import { enforcePolicyForCapturedImages, type PolicyEnforcementOptions } from './PolicyEnforcement';
import { describePolicyBlock } from '../helpers/policyGate';
import type { GitSourceAppliedSpec } from './DatabaseService';
import {
    captureGitOpsRecoveryBinding,
    EMPTY_GITOPS_RECOVERY_CAPTURE,
    type GitOpsRecoveryCapture,
} from './gitops/recoveryCapture';
import { GitOpsStore } from './gitops/store';
import { GitOpsTransitions } from './gitops/transitions';
import type { OverlayBinding } from './gitops/sops/types';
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
import { normalizeComposeProjectName } from './composeIdentity';
import { ReplacedProject } from './recoveryReplacedProject';
import {
  earlierProjectOf,
  earlierVersionLeft,
  earlierVersionLeftRunning,
  earlierVersionRefusal,
  findEarlierVersion,
  isSetAside,
  recordDeployedProject,
  removeRenamedVersion,
  projectsAtCapture,
  runningUnderAnotherName,
  showsHiddenProject,
  usesOtherVolume,
  VOLUMES_OF_EARLIER_NAME,
  type EarlierVersionLeft,
} from './recoveryEarlierProject';
import { PREVIOUS_VERSION_RUNS } from '../helpers/rollbackNote';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { isValidStackName } from '../utils/validation';
import { isDockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { isRestoreLinkRefusedError } from '../helpers/restoreLinkRefusal';
import { isGitProject, leftOutComposeError, runAsGitProject } from '../helpers/gitComposeOutput';
import { isGitGeneration } from './gitops/generationSource';
import { namesMissingImage } from './updateGuard/failureClassifier';
import { isSecretVolumeProtectedError } from '../helpers/secretVolume';

export type { StackRecoveryReplicaCapture, StackRecoveryServiceCapture } from './recoveryServicesJson';
export { parseServicesJsonStrict } from './recoveryServicesJson';

const GENERATION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const STAGING_MAX_AGE_MS = 60 * 60 * 1000;

function looksLikeGenerationUuid(value: string): boolean {
  return GENERATION_UUID_RE.test(value);
}

// A stored note repeats these refusals only in the shapes `helpers/rollbackNote` lists.
export const NOTHING_TO_ROLL_BACK_TO =
  'There is nothing to roll back to: this recovery point recorded no running containers. '
  + 'Nothing was changed; the next deploy or update of the running stack records a new recovery point.';

const NO_PREVIOUS_VERSION =
  'There was no previous version to bring back: the stack had no running containers before this run. '
  + 'Its containers were removed.';

/** For a stack that has containers under another project name. `removed` when none of them is this run's. */
function noneUnderThisName(others: readonly ProjectMember[], removed: boolean): string {
  return [
    'There was no previous version to bring back: the stack had no running containers under this project name before this run.',
    removed ? 'The containers of this run were removed.' : '',
    'Containers from this stack\'s folder still run under another project name, and Sencho left them alone '
      + `(container ids: ${others.map((member) => member.id.slice(0, 12)).join(', ')}).`,
  ].filter(Boolean).join(' ');
}

export const PROJECT_NOT_RECORDED =
  'This recovery point does not say which Compose project it was taken from, and its files select a project name that differs from the stack name, so Sencho cannot tell whether it holds the previous version. '
  + 'Nothing was changed; the next deploy or update records a new recovery point.';

function namedServices(services: readonly string[]): string {
  return `${services.length === 1 ? 'the service' : 'the services'} ${services.map((name) => `"${name}"`).join(', ')}`;
}

/** `services` is empty when their names must not be shown. */
export function servicesNotInFilesRefusal(services: readonly string[]): string {
  return 'This recovery point cannot bring back the previous version: its files do not define '
    + (services.length === 0
      ? 'a service that was running when it was taken. '
      : `${namedServices(services)}, which ran when it was taken. `)
    // A tag that an update moved names the version that failed, and deploying
    // that again removes the containers that still run.
    + 'The rollback changed nothing. To go back, put the earlier Compose files back with an image version that worked '
    + '(the same tag may name a newer image now), and deploy.';
}

/** After a restore that left services out. `services` is empty when their names must not be shown. */
export function servicesNotRestored(services: readonly string[]): string {
  const it = services.length === 1 ? 'it' : 'them';
  return `The previous version is back without ${services.length === 0 ? 'one or more services' : namedServices(services)}`
    + `${services.length === 0 ? ' that' : ', which'} ran before: its files do not define ${it}. `
    + `To run ${it} again, add ${it} to the Compose files and deploy.`;
}

/** A failure's message, followed by what happened to the containers it had set aside. */
function withRuntimeNote(message: string, note: string | null): string {
  if (!note) return message;
  return message ? `${message.replace(/\.$/, '')}. ${note}` : note;
}

function isComposeOneOff(labels: Record<string, string> | undefined): boolean {
  const value = labels?.['com.docker.compose.oneoff'];
  return typeof value === 'string' && value.toLowerCase() === 'true';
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
   * GitOps binding to record on the recovery row, when the caller knows it.
   *
   * A remote node has no GitOps application rows (they are hub-owned), so it
   * cannot resolve this binding itself. The hub supplies the generation the
   * target was running before the deploy it is asking for, and only that hub
   * reaches this field.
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
  /** `notRestored` says what the previous version had and lacks now (services its files do not define, or its volumes), and what still runs beside it. */
  | { rolledBack: true; notRestored?: string }
  /** `runtimeNote` is the part of `reason` about the containers: what the undo did or could not do, and what still runs. */
  | { rolledBack: false; failureClass: 'pre_mutation' | 'post_mutation'; reason?: string; runtimeNote?: string };

/**
 * What asks for a restore, which decides what it may leave undone.
 *
 * - `manual`: an operator's rollback. The running version is not known to be
 *   broken, so it is refused when a service looks renamed, or when nothing ran.
 * - `rollout`: a rollout's rollback to the version before it. Refused when it
 *   would start nothing.
 * - `failed_run`: a deploy or update that failed. As a rollout, but a stack that
 *   ran nothing before is settled back to that.
 *
 * When the previous version still runs under an earlier project name, a manual
 * rollback is refused, and the other two only remove the new version.
 */
export type RestoreCause = 'manual' | 'rollout' | 'failed_run';

/**
 * The compose-up a compensation drives, passed through by the caller so the
 * service never reaches for a node's runtime itself.
 *
 * `confirmHeldImages` must be awaited as the last step before Compose is
 * spawned: a held tag can move while the gate scans, and it rejects then.
 */
export type CompensationComposeUp = (
  overridePath: string,
  invocation: RollbackInvocationRecord | null,
  overlay: { overlayDir: string; overlayBinding: OverlayBinding } | undefined,
  /** Hand this to `composeUpWithRecoveryOverride`: it runs once every guard has passed, and can still refuse. */
  beforeUp: (project: string) => Promise<void>,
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
   * Settle the candidates whose operation had replaced the stack's files (no
   * operation of an earlier process is still running), then revert any
   * crash-interrupted generation restores (files + Git side state) before
   * background mutators or HTTP accept traffic. In that order a restore that
   * was open on such a candidate, or a start that fails on it, leaves a point
   * that is already the current one.
   */
  public async reconcileInterruptedRestoresAtStartup(): Promise<void> {
    const db = DatabaseService.getInstance();
    for (const row of db.listStaleStackUpdateRecoveryCandidates(Number.MAX_SAFE_INTEGER)) {
      await this.settleLeftoverCandidate(row, { onlyReplaced: true });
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
   * Settle a candidate no operation settled. One whose operation had replaced
   * the stack's files may hold the only copy of them, so it becomes the current
   * point and a rollback offers them; the live files are neither read nor
   * written. It is dropped only when the stack has a newer point, which it must
   * not supersede. Returns whether it was dropped. A candidate whose stack is
   * busy, or that could not be settled, is left for the next sweep.
   */
  private async settleLeftoverCandidate(
    row: StackUpdateRecoveryGenerationRow,
    opts: { onlyReplaced?: boolean } = {},
  ): Promise<boolean> {
    try {
      const contentPath = row.content_path;
      if (!contentPath || !await RollbackGenerationStore.hasFilesReplaced(row.node_id, row.stack_name, contentPath)) {
        return opts.onlyReplaced ? false : await this.abandon(row.id);
      }
      const { StackOpLockService } = await import('./StackOpLockService');
      const settled = await StackOpLockService.getInstance().runExclusive(
        row.node_id, row.stack_name, 'rollback', 'system',
        async () => {
          if (this.get(row.id)?.status !== 'candidate') return false;
          if (this.hasNewerPoint(row)) {
            // An open restore still needs what this generation holds.
            if (await RollbackGenerationStore.hasPendingRestoreIntent(row.node_id, row.stack_name, contentPath)) return false;
            return this.abandon(row.id);
          }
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
   * The current point, when an apply took it, replaced the files and ended
   * before Compose started. The stack still runs what the point describes, so
   * an apply that would record the same application generation keeps it: a new
   * capture would hold files that never ran, and would supersede it. Refuses
   * while a restore of the stack is still open, as a capture does.
   */
  public async getUnstartedCurrent(
    nodeId: number,
    stackName: string,
    gitopsGenerationId: string | null,
  ): Promise<StackUpdateRecoveryGenerationRow | null> {
    const current = this.getCurrent(nodeId, stackName);
    if (!current?.content_path || current.phase !== 'handoff_committed') return null;
    if ((current.gitops_generation_id ?? null) !== gitopsGenerationId) return null;
    if (!await RollbackGenerationStore.hasFilesReplaced(nodeId, stackName, current.content_path)) return null;
    await this.assertNoBlockingRestoreIntent(nodeId, stackName);
    return current;
  }

  /** Take up a point `getUnstartedCurrent` returned, for the apply that now starts Compose. */
  public resumeUnstarted(id: string): boolean {
    DatabaseService.getInstance().updateStackUpdateRecoveryGeneration(id, {
      status: 'active',
      operation_lease_expires_at: Date.now() + getComposeCommandTimeoutMs() + RECOVERY_TTL_BUFFER_MS,
    });
    return this.markReconciling(id);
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
          if (reverted && row.status !== 'candidate') {
            db.updateStackUpdateRecoveryGeneration(row.id, { status: 'recovery_required' });
          }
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
    const gitopsBinding = input.gitopsBinding ?? this.captureGitOpsBindingOrEmpty(stackName, nodeId);
    const project = await this.capturedProject(nodeId, stackName, gitopsBinding.gitops_generation_id, model.projectName);
    const docker = DockerController.getInstance(nodeId).getDocker();
    const services: StackRecoveryServiceCapture[] = [];
    const createdTags: string[] = [];
    const platformByImageId = new Map<string, string | null>();
    let overridePath: string | null = null;

    try {
      const inProject = (await docker.listContainers({
        all: true,
        filters: { label: [`com.docker.compose.project=${project}`] },
      })).filter((info) => !isSetAside({ name: info.Names?.[0] ?? '', live: info.State !== 'exited' && info.State !== 'created' }));
      // Nothing runs under the name the files select: a stack whose name was
      // just changed still runs the previous one. A capture that cannot look for
      // it fails, because it would record that nothing was running.
      const own = inProject.length > 0
        ? await this.ownContainers(nodeId, stackName)
        : await this.listOwnContainers(nodeId, stackName);
      const earlier = inProject.length > 0 || own === null ? null : await findEarlierVersion(nodeId, stackName, own);
      const recorded = earlier
        ? (await docker.listContainers({ all: true })).filter((info) => earlier.ids.has(info.Id))
        : inProject;
      const volumeNames = earlier
        ? await this.withCurrentFiles(
          nodeId, stackName, gitopsBinding.gitops_generation_id ?? null,
          (compose, overlayDir) => compose.readVolumeNames(stackName, overlayDir),
        )
        : null;
      let ownVolumes = false;
      // A stack from Git can take its project name from an encrypted value.
      const shownProjects = await isGitProject(stackName, nodeId)
        ? new Set([stackName, model.projectName ?? stackName].map(normalizeComposeProjectName))
        : null;

      for (const spec of model.services) {
        const declaredImageRef = spec.declaredImage;
        const referenceKind = classifyReferenceKind(declaredImageRef);
        const listed = recorded.filter((info) => info.Labels?.['com.docker.compose.service'] === spec.name);

        const replicas: StackRecoveryReplicaCapture[] = [];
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
            if (earlier && state === 'running') {
              ownVolumes ||= usesOtherVolume(inspect.Mounts, volumeNames);
            }
            const storable = (name: string | null): string | null => (
              shownProjects && showsHiddenProject(name, labels['com.docker.compose.project'], shownProjects) ? null : name
            );
            // Builds of the same content share one image, which keeps the name it had under an earlier project.
            const madeByCompose = shownProjects && spec.hasBuild && !repoDigest?.includes('/');
            replicas.push({
              containerId: info.Id,
              imageId,
              repoDigest: madeByCompose ? null : storable(repoDigest),
              imageRef: storable(inspect.Config?.Image || null),
              state,
              rollbackTag: null,
            });
          } catch (error) {
            if ((error as { statusCode?: number })?.statusCode === 404) continue;
            throw error;
          }
        }

        const runningCount = replicas.filter((r) => r.state === 'running').length;
        services.push({
          serviceName: spec.name,
          scale: runningCount,
          hasBuild: spec.hasBuild,
          declaredImageRef,
          referenceKind,
          replicas,
          ...(spec.expectedReplicas === 0 ? { zeroReplicas: true as const } : {}),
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

      const notInFiles = await this.runningServicesNotInFiles(
        nodeId, stackName, recorded, new Set(model.services.map((spec) => spec.name)),
      );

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
        services_json: JSON.stringify([...services, ...notInFiles]),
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
        ...gitopsBinding,
        earlier_project: earlier
          ? JSON.stringify({
            fingerprint: earlier.fingerprint,
            running: recorded.filter((info) => info.State === 'running').length,
            ownVolumes,
          })
          : null,
        projects_at_capture: own && projectsAtCapture(stackName, own),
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
   * The Compose project the current files select, read through a decrypt
   * overlay when the stack has encrypted inputs. Null when it cannot be read.
   * Can be a decrypted value: only for matching containers.
   */
  private async currentProject(
    nodeId: number,
    stackName: string,
    gitopsGenerationId: string | null,
  ): Promise<string | null> {
    return this.withCurrentFiles(
      nodeId, stackName, gitopsGenerationId,
      (compose, overlayDir) => compose.readSelectedProject(stackName, overlayDir),
    );
  }

  /** Read something from the current files, decrypted when the stack has encrypted inputs. Null when that fails. */
  private async withCurrentFiles<T>(
    nodeId: number,
    stackName: string,
    gitopsGenerationId: string | null,
    read: (compose: ComposeService, overlayDir?: string) => Promise<T | null>,
  ): Promise<T | null> {
    let binding: OverlayBinding | null = null;
    try {
      const { ComposeService } = await import('./ComposeService');
      const compose = ComposeService.getInstance(nodeId);
      const overlay = await this.prepareOverlay(nodeId, stackName, gitopsGenerationId);
      if (!overlay) return await read(compose);
      binding = overlay.binding;
      return await read(compose, overlay.overlayDir);
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not read the current Compose files of %s: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return null;
    } finally {
      if (binding) await this.destroyOverlay(binding);
    }
  }

  /** The stack's own containers under every project name, without those a rollback kept. */
  private async listOwnContainers(nodeId: number, stackName: string): Promise<ProjectMember[]> {
    return (await DockerController.getInstance(nodeId).listProjectMembers(stackName))
      .filter((member) => member.own && !isSetAside(member));
  }

  /** `listOwnContainers`, or null when they could not be listed. */
  private async ownContainers(nodeId: number, stackName: string): Promise<ProjectMember[] | null> {
    try {
      return await this.listOwnContainers(nodeId, stackName);
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not list the containers of %s under other project names: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return null;
    }
  }

  /** The project whose containers a capture records; `modelProject` is the live files' own render. */
  private async capturedProject(
    nodeId: number,
    stackName: string,
    gitopsGenerationId: string | null | undefined,
    modelProject: string | null | undefined,
  ): Promise<string> {
    // Only encrypted inputs can make the live files render another name.
    const current = gitopsGenerationId
      ? await this.currentProject(nodeId, stackName, gitopsGenerationId)
      : null;
    return current
      ?? (normalizeComposeProjectName(modelProject ?? '') || normalizeComposeProjectName(stackName));
  }

  /**
   * The running services that the captured files do not declare, such as the old
   * name of a renamed service. The operation this capture protects removes their
   * containers, and a rollback to these files cannot start them again.
   */
  private async runningServicesNotInFiles(
    nodeId: number,
    stackName: string,
    containers: ReadonlyArray<{ State?: string; Labels?: Record<string, string> }>,
    declared: ReadonlySet<string>,
  ): Promise<StackRecoveryServiceCapture[]> {
    const running = new Map<string, number>();
    for (const { State, Labels: labels = {} } of containers) {
      const service = labels['com.docker.compose.service'];
      if (State !== 'running' || !service || declared.has(service) || isComposeOneOff(labels)) continue;
      running.set(service, (running.get(service) ?? 0) + 1);
    }
    if (running.size === 0) return [];
    // A service behind a profile that is off is declared too, and Compose leaves
    // its containers alone.
    for (const name of await readServiceNamesOfAllProfiles(nodeId, stackName)) running.delete(name);
    return [...running].map(([serviceName, scale]) => ({
      serviceName,
      scale,
      hasBuild: false,
      declaredImageRef: null,
      referenceKind: 'none',
      replicas: [],
      notInFiles: true,
    }));
  }

  /** A decrypt overlay of the files on disk, or null when they have no encrypted input. */
  private async prepareOverlay(
    nodeId: number,
    stackName: string,
    gitopsGenerationId: string | null,
  ): Promise<{ overlayDir: string; binding: OverlayBinding } | null> {
    if (!gitopsGenerationId) return null;
    const { prepareRecoveryComposeOverlay } = await import('./gitops/sops/prepareOverlay');
    const prepared = await prepareRecoveryComposeOverlay({ stackName, nodeId, gitopsGenerationId });
    if (prepared && 'error' in prepared) {
      throw Object.assign(new Error(prepared.error), { code: prepared.failureClass });
    }
    return prepared;
  }

  private async destroyOverlay(binding: OverlayBinding): Promise<void> {
    const { destroyGitOpsOverlay } = await import('./gitops/sops/prepareOverlay');
    await destroyGitOpsOverlay(binding);
  }

  /**
   * Read the GitOps binding for this recovery point, degrading to no binding
   * if that lookup fails.
   *
   * These three columns are advisory: they let a later restore rebind the
   * generation, artifact, and acceptance pointers instead of guessing. Rollback
   * protection itself does not depend on them, so a failure here must not abort
   * the capture and block the update it protects. The failure is logged rather
   * than swallowed, and the degraded shape is the same one legacy rows carry.
   */
  private captureGitOpsBindingOrEmpty(stackName: string, nodeId: number): GitOpsRecoveryCapture {
    let resolved: GitOpsRecoveryCapture | null = null;
    try {
      resolved = captureGitOpsRecoveryBinding(stackName, nodeId);
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not capture the GitOps binding for %s; recovery point stored without it: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
    if (resolved?.gitops_generation_id) return resolved;
    // A node without the GitOps rows (a leaf keeping a Blueprint-managed
    // stack) cannot resolve the owning application. The row being replaced
    // still describes the generation this node is running, and a re-capture
    // (backup, atomic deploy) does not change what is running, so the binding
    // carries forward rather than dropping to null and stranding a later
    // rollback.
    const previous = this.getCurrent(nodeId, stackName);
    if (previous?.gitops_generation_id) {
      return {
        gitops_generation_id: previous.gitops_generation_id,
        gitops_artifact_set_id: previous.gitops_artifact_set_id ?? null,
        gitops_source_acceptance_ref: previous.gitops_source_acceptance_ref ?? null,
      };
    }
    return resolved ?? { ...EMPTY_GITOPS_RECOVERY_CAPTURE };
  }

  /**
   * Capture the live authored project as the current recovery generation.
   * Shares captureCandidate with deploy/update (files, holds, override), then
   * hands off immediately without compose or a runtime probe.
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

    const row = await this.captureCandidate({
      ...input,
      operationKind: 'manual_backup',
    });
    try {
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
    cause: Exclude<RestoreCause, 'failed_run'> = 'manual',
  ): Promise<CompensationOutcome> {
    return this.compensate(generationId, composeUp, policyOptions, cause);
  }

  private async compensate(
    generationId: string,
    composeUp: CompensationComposeUp,
    policyOptions: PolicyEnforcementOptions | undefined,
    cause: RestoreCause,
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
      const fromGit = isGitGeneration(DatabaseService.getInstance().getDb(), row.gitops_generation_id);
      return await runAsGitProject(fromGit, row.stack_name, () => (
        this.compensateUnderFileLease(generationId, row, composeUp, policyOptions, cause)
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
    policyOptions: PolicyEnforcementOptions | undefined,
    cause: RestoreCause,
  ): Promise<CompensationOutcome> {
    // Finish any leftover restore transaction for this generation before a new
    // restore can overwrite pre-restore/ with an already-restored tree.
    if (row.content_path) {
      try {
        const reverted = await RollbackGenerationStore.reconcileInterruptedRestore(
          row.node_id,
          row.stack_name,
          row.content_path,
        );
        if (reverted) {
          DatabaseService.getInstance().updateStackUpdateRecoveryGeneration(generationId, {
            status: 'recovery_required',
          });
        }
      } catch (e) {
        console.warn(
          '[StackUpdateRecovery] Pre-compensate reconcile failed for %s: %s',
          sanitizeForLog(generationId),
          sanitizeForLog(getErrorMessage(e, 'unknown')),
        );
      }
    }
    await this.assertNoBlockingRestoreIntent(row.node_id, row.stack_name);

    const db = DatabaseService.getInstance();
    const transactionMeta = await captureGitSidePreimage(row.stack_name);
    const generationContentPath =
      expectsGenerationContent(row) && row.content_path ? row.content_path : null;

    // Open the recovery in the model before any file moves, so a crash mid
    // restore leaves a target that says what it was doing rather than one that
    // merely looks broken.
    const gitopsRecovery = this.beginGitOpsRecovery(row);

    let filesRestored = false;
    let currentVersion: ReplacedProject | null = null;
    try {
      const earlier = await earlierVersionLeft(row);
      if (earlier) throw await this.leaveEarlierVersion(row, earlier, cause);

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
      const notInFiles = recordedServicesNotInFiles(row.services_json);
      let notRestored: string | undefined;
      if (notInFiles.names.length > 0) {
        // A stack from Git can take a service name from a file outside its repository.
        const shown = await isGitProject(row.stack_name, row.node_id) ? [] : notInFiles.names;
        if (notInFiles.noneLeft || (cause === 'manual' && notInFiles.looksRenamed)) {
          throw Object.assign(new Error(servicesNotInFilesRefusal(shown)), { code: 'ROLLBACK_PROHIBITED' });
        }
        notRestored = servicesNotRestored(shown);
      }
      if (earlierProjectOf(row)?.ownVolumes) {
        notRestored = [notRestored, VOLUMES_OF_EARLIER_NAME].filter(Boolean).join(' ');
      }
      if (cause !== 'failed_run' && recordedNothingRunning(row.services_json)) {
        throw Object.assign(new Error(NOTHING_TO_ROLL_BACK_TO), { code: 'ROLLBACK_PROHIBITED' });
      }
      const held = await resolveHeldImageTargets(row, servicesParsed.services);
      if (!held.ok) {
        throw Object.assign(new Error(held.error), { code: 'ROLLBACK_PROHIBITED' });
      }

      // Evaluate current policy against the exact captured images rollback will
      // launch, not the opaque held tags or the restored authored moving tags. This
      // runs before any file moves, so a refusal changes nothing.
      const gate = await enforcePolicyForCapturedImages(row.stack_name, row.node_id, held.images, {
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

      // Read while the current files are still in place.
      const replaced = new ReplacedProject(
        row.node_id,
        row.stack_name,
        await this.currentProject(
          row.node_id,
          row.stack_name,
          this.captureGitOpsBindingOrEmpty(row.stack_name, row.node_id).gitops_generation_id ?? null,
        ),
        shortGenerationId(row.id),
        row.projects_at_capture,
      );
      currentVersion = replaced;

      const context = await resolveRestoreContext(row);
      const restoredManifest = await context.restoreFromContext(transactionMeta);
      filesRestored = true;
      const restoredInvocation = restoredManifest?.invocation ?? null;

      if (!row.override_path) {
        throw new Error('Recovery generation has no override path');
      }

      const recoveryOverlay = await this.prepareOverlay(row.node_id, row.stack_name, row.gitops_generation_id ?? null);

      let restoredProject = normalizeComposeProjectName(row.stack_name);
      const beforeUp = async (project: string): Promise<void> => {
        // An older capture looked for containers under the stack name only.
        if (!restoredManifest?.capturedSelectedProject && project !== normalizeComposeProjectName(row.stack_name)) {
          throw Object.assign(new Error(PROJECT_NOT_RECORDED), { code: 'ROLLBACK_PROHIBITED' });
        }
        const now = await checkHeldImages(row.node_id, servicesParsed.services, held.state);
        if (!now.ok) throw Object.assign(new Error(now.error), { code: 'ROLLBACK_PROHIBITED' });
        restoredProject = project;
        await replaced.stepAside(project);
        recordDeployedProject(row.node_id, row.stack_name, project);
      };

      // Only a callback that reports a Compose mutation licenses the deployed
      // pointer. A restore driven some other way resolves the same, and binding
      // on that would claim a workload nobody launched.
      let composeResult: ComposeMutationResult | void;
      try {
        composeResult = await composeUp(
          row.override_path,
          restoredInvocation,
          recoveryOverlay ? { overlayDir: recoveryOverlay.overlayDir, overlayBinding: recoveryOverlay.binding } : undefined,
          beforeUp,
        );
      } finally {
        if (recoveryOverlay) await this.destroyOverlay(recoveryOverlay.binding);
      }
      const probeOk = await this.probeRecoveredStack(
        row.node_id,
        row.stack_name,
        row.services_json,
        restoredProject,
      );
      if (!probeOk) {
        // Revert files via the existing catch path. Do not apply Git or commit
        // the restore transaction; a leftover crash-intent would later undo
        // files while recovered containers stay running.
        throw Object.assign(new Error('Recovery health probe failed'), { code: 'RECOVERY_PROBE_FAILED' });
      }
      await replaced.notePassedCheck();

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
      db.updateStackUpdateRecoveryGeneration(generationId, {
        status: 'restored_current',
        phase: 'immediate_verified',
        is_current: 1,
        artifact_expires_at: null,
      });
      // A failed run's own version is not one to keep.
      const kept = cause === 'failed_run' ? await replaced.remove() : await replaced.removeUnlessRestarting();
      const reservation = gitopsRecovery?.succeeded(
        restoredManifest ?? null,
        composeResult?.mutatedByCompose ? 'bound' : 'unbound',
      ) ?? null;
      this.armReservedRecoveryRun(reservation, row);
      notRestored = [notRestored, kept, await replaced.leftRunningNote(cause === 'manual')].filter(Boolean).join(' ');
      return { rolledBack: true, ...(notRestored ? { notRestored } : {}) };
    } catch (error) {
      const code = (error as { code?: string }).code;
      const runtimeNote = await currentVersion?.putBack(code !== 'RECOVERY_PROBE_FAILED') ?? null;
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
      // guard, a data restore's fence on a compose file the recovery up names,
      // or a held tag that moved while the images were judged, refused that up
      // before Compose ran, or a link out of the stack refused the file restore
      // itself, and the files are back where they were: no container changed,
      // and the recovery point is still intact for a later restore, so it is
      // neither marked recovery_required nor flattened into a failed restore.
      // The same holds when the previous version still runs under an earlier
      // project name, but a rollout then lost the containers of the version it
      // had deployed, so its target may not go on reporting that one.
      const refusedBeforeAnyMovement = (isDockerEndpointProtectedError(error)
        || isSecretVolumeProtectedError(error)
        || error instanceof ComposeProjectClaimError
        || isDataRestoreFenceError(error)
        || isRestoreLinkRefusedError(error)
        || code === 'ROLLBACK_PROHIBITED'
        || code === PREVIOUS_VERSION_RUNS)
        && !currentVersion?.changedContainers && !revertFailed && filesRevertedClean;
      if (refusedBeforeAnyMovement) {
        const removedDeployed = (error as { removedDeployedVersion?: unknown }).removedDeployedVersion === true;
        failureClass = removedDeployed ? 'post_mutation' : 'pre_mutation';
      }
      gitopsRecovery?.failed(failureClass);
      if (typeof error === 'object' && error !== null) {
        Object.assign(error, { failureClass, ...(runtimeNote ? { runtimeNote } : {}) });
      }
      if (error instanceof Error) error.message = withRuntimeNote(error.message, runtimeNote);
      if (refusedBeforeAnyMovement) {
        throw error;
      }
      console.error(
        '[StackUpdateRecovery] Compensation failed for %s: %s',
        sanitizeForLog(generationId),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      db.updateStackUpdateRecoveryGeneration(generationId, {
        status: 'recovery_required',
      });
      if (
        code === 'ROLLBACK_PROHIBITED'
        || code === 'GENERATION_CONTENT_MISSING'
        || code === 'HELD_IMAGE_MISSING'
        || code === 'RECOVERY_PROBE_FAILED'
        || code === PREVIOUS_VERSION_RUNS
      ) {
        throw error;
      }
      if (isHeldRecoveryImageMissing(error)) {
        throw Object.assign(
          new Error(withRuntimeNote('Held recovery image is missing', runtimeNote)),
          { code: 'HELD_IMAGE_MISSING', failureClass, ...(runtimeNote ? { runtimeNote } : {}) },
        );
      }
      const reason = getErrorMessage(error, '');
      return { rolledBack: false, failureClass, ...(reason ? { reason } : {}), ...(runtimeNote ? { runtimeNote } : {}) };
    }
  }

  /**
   * The previous version still runs under the name the project had before, with
   * its data, so a restore under the changed name would replace it with an empty
   * copy. Only the new version is taken away, and only when it failed. Answers
   * the error the restore ends with.
   */
  private async leaveEarlierVersion(
    row: StackUpdateRecoveryGenerationRow,
    earlier: EarlierVersionLeft,
    cause: RestoreCause,
  ): Promise<Error> {
    if (cause === 'manual') {
      return Object.assign(new Error(earlierVersionRefusal(earlier)), { code: 'ROLLBACK_PROHIBITED' });
    }
    const filesBack = await this.revertToGenerationContentUnderLease(row.id, row);
    const kept = await removeRenamedVersion(row);
    return Object.assign(new Error(earlierVersionLeftRunning(earlier, kept)), {
      code: PREVIOUS_VERSION_RUNS,
      ...(filesBack ? {} : { restoreRevertFailed: true }),
      // A rollout's version had been deployed; a failed run's never was.
      ...(cause === 'rollout' && kept !== null ? { removedDeployedVersion: true } : {}),
    });
  }

  /**
   * The boolean shape, for callers that only decide what to do next.
   *
   * A caller that has to classify the failure uses
   * `compensateWithCandidateOutcome` instead, so it never guesses from an
   * error code what only this service could prove.
   *
   * A restore of a generation that recorded nothing running removes what the
   * failed run started, and then throws `NO_PREVIOUS_VERSION`: no version runs
   * again, so no caller may report one as restored. A restore that left out a
   * service that ran before, or its volumes, or that left other containers of the
   * stack running beside it, throws `SERVICES_NOT_RESTORED` for the same reason,
   * with the rest of the previous version running. One that left
   * the previous version running under its earlier project name throws
   * `PREVIOUS_VERSION_RUNS`. One whose start failed throws `RECOVERY_UP_FAILED` when
   * there is something to say about the containers, as `runtimeNote`.
   */
  public async compensateWithCandidate(
    generationId: string,
    composeUp: CompensationComposeUp,
    policyOptions?: PolicyEnforcementOptions,
  ): Promise<boolean> {
    const row = this.get(generationId);
    const nothingRan = recordedNothingRunning(row?.services_json ?? '');
    const outcome = await this.compensate(generationId, composeUp, policyOptions, 'failed_run');
    if (outcome.rolledBack && row && nothingRan) {
      const own = await this.ownContainers(row.node_id, row.stack_name);
      const others = runningUnderAnotherName(row.node_id, row.stack_name, own ?? []);
      throw Object.assign(
        // `notRestored` then names containers under the name this run used.
        new Error(others.length > 0 ? noneUnderThisName(others, !outcome.notRestored) : NO_PREVIOUS_VERSION),
        { code: 'NO_PREVIOUS_VERSION' },
      );
    }
    if (!outcome.rolledBack && outcome.runtimeNote) {
      const { runtimeNote, failureClass } = outcome;
      throw Object.assign(new Error('The previous version could not be started'), { code: 'RECOVERY_UP_FAILED', runtimeNote, failureClass });
    }
    if (outcome.rolledBack && outcome.notRestored) {
      throw Object.assign(new Error(outcome.notRestored), { code: 'SERVICES_NOT_RESTORED' });
    }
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
    project: string = normalizeComposeProjectName(stackName),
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
        // The restored files do not define it, so it cannot run.
        if (svc.notInFiles) continue;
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
        filters: { label: [`com.docker.compose.project=${project}`] },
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
      const unexpected = [...runningByService.keys()].filter((name) => !expectedRunning.has(name));
      if (unexpected.length === 0) return true;
      // Compose leaves the containers of a service behind a profile that is off
      // alone, and the capture records no such service.
      const declared = new Set(await readServiceNamesOfAllProfiles(nodeId, stackName));
      return unexpected.every((name) => declared.has(name));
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
