/**
 * Full-stack update recovery generations: capture, opaque rollback tags,
 * stack-local recovery override, handoff, compensation, and prune holds.
 *
 * Separate from ServiceUpdateRecoveryService (service-scoped snapshots).
 * Does not run Compose; ComposeService / orchestrator own Docker mutations.
 *
 * Recovery fidelity contract (supported):
 * - Prior images are restored via opaque hold tags (`--pull never --no-build`).
 * - Observed running replica count is restored via compose `scale`, with the
 *   same `deploy.replicas`: Compose refuses a service where the two differ.
 * - Services that were fully stopped at capture are kept at 0.
 * - Authored replica counts are not used when they diverge from observed state.
 */
import { createHash, randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import fs from 'fs/promises';
import path from 'path';
import {
  DatabaseService,
  type StackUpdateRecoveryGenerationRow,
} from './DatabaseService';
import DockerController, { type ProjectMember } from './DockerController';
import { FileSystemService } from './FileSystemService';
import { logMissingKept, type KeptEntry } from './keptFiles';
import { buildEffectiveServiceModel, readServiceNamesOfAllProfiles } from './effectiveServiceModel';
import {
  classifyReferenceKind,
  resolveComposeProjectContext,
  resolveComposeProjectContextForGeneration,
} from './composeProjectContext';
import {
  collectRollbackTags,
  parseServicesJson,
  parseServicesJsonStrict,
  recordedNoContainers,
  recordedNothingRunning,
  recordedServicesNotInFiles,
  scrapeRollbackTagsLenient,
  stopThenRollBack,
  UNSETTLED_STATES,
  unsettledServicesOf,
  type StackRecoveryReplicaCapture,
  type StackRecoveryServiceCapture,
} from './recoveryServicesJson';
import { ComposeProjectClaimError, getComposeCommandTimeoutMs } from './ComposeService';
import type { ComposeMutationResult, ComposeService } from './ComposeService';
import { HealthGateService } from './HealthGateService';
import type { HealthRunReservation } from './gitops/transitions';
import { assessGenerationEligibility } from './rollbackEligibility';
import { checkHeldImages, resolveHeldImageTargets } from './capturedImageTarget';
import {
  enforcePolicyForCapturedImages,
  enforcePolicyForUncapturedServices,
  type PolicyEnforcementOptions,
  type PolicyEnforcementResult,
} from './PolicyEnforcement';
import { allowedPolicyEvidence, mergeAllowedPolicyEvidence } from './allowedPolicyEvidence';
import type { ProjectPlatforms } from './candidateImage';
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
import { ReplacedProject, STOP_ANYWHERE } from './recoveryReplacedProject';
import {
  earlierProjectOf,
  earlierVersionLeft,
  earlierVersionLeftRunning,
  earlierVersionRefusal,
  findEarlierVersion,
  projectFingerprint,
  recordDeployedProject,
  removeRenamedVersion,
  removeSetAside,
  restoredProjectOf,
  projectsAtCapture,
  runningUnderAnotherName,
  showsHiddenProject,
  usesOtherVolume,
  VOLUMES_OF_EARLIER_NAME,
  type EarlierVersionLeft,
} from './recoveryEarlierProject';
import { PREVIOUS_VERSION_RUNS } from '../helpers/rollbackNote';
import { isSetAside } from '../helpers/setAsideContainer';
import { isPreStartHookContainer } from '../helpers/preStartHook';
import {
  containersOrNone, hasOnlyContainers, heldBy, isComposeOneOff, listStackContainers, provenVersion, readStackVersion,
  writeStackVersion, type HeldPoint, type StackContainer, type StackVersion, type VersionFile,
} from './gitops/stackVersion';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { isValidStackName } from '../utils/validation';
import { isDockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { isRestoreLinkRefusedError, type RestoreLinkRefusedError } from '../helpers/restoreLinkRefusal';
import { RollbackCopyError, UNDO_PENDING_NOTE, keptFilesNote } from '../helpers/keptFilesNote';
import { isGitProject, leftOutComposeError, runAsGitProject } from '../helpers/gitComposeOutput';
import { isGitGeneration } from './gitops/generationSource';
import { namesMissingImage } from './updateGuard/failureClassifier';
import { isSecretVolumeProtectedError } from '../helpers/secretVolume';
import { unfinishedStackError, unsettledServicesError } from '../helpers/uncertainBackupError';
import { BLUEPRINT_MARKER_FILENAME, isMarkerFromGit, parseBlueprintMarker, type BlueprintMarker } from '../helpers/blueprintMarker';
import { COMPOSE_ROOT_FILENAMES } from '../utils/composeFilenames';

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

/** Refuses a rollback that would only stop what runs. `outOfReach` are the ids of the containers Stop does not find. */
const nothingRanRefusal = (outOfReach: readonly string[]): Error => Object.assign(new Error(
  'No service was running when this recovery point was taken, so a rollback would stop what runs now and start nothing. '
  + `Nothing was changed. ${stopThenRollBack(outOfReach)}`,
), { code: 'ROLLBACK_PROHIBITED' });

/** For a refusal after the files were restored, when they could not be put back: a point from before the content store cannot. */
const FILES_LEFT_IN_PLACE = 'No container was changed, but the files of the recovery point are in place now';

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

/**
 * Which of its service's replicas a container is. Compose gives the container
 * that replaces another one the same number.
 */
function replicaSlot(info: { Id: string; Labels?: Record<string, string> }): string {
  return info.Labels?.['com.docker.compose.container-number'] ?? info.Id;
}

/** The Compose layer that puts the services of a point back on their held images, in the number that ran. */
function recoveryOverrideBody(services: StackRecoveryServiceCapture[]): string {
  const lines: string[] = [];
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
    // Observed running count; fully stopped services stay at 0. The files can
    // set `scale`, `deploy.replicas` or both, so the layer sets both.
    const count = stoppedOnly ? 0 : svc.scale;
    lines.push(`    scale: ${count}`, '    deploy:', `      replicas: ${count}`);
  }
  return lines.length > 0 ? `services:\n${lines.join('\n')}\n` : 'services: {}\n';
}

/**
 * The override of a point that an earlier release made sets only `scale`, which
 * Compose refuses beside another `deploy.replicas`. Write it as this release
 * does. A missing file is left for Compose to report.
 */
async function renewRecoveryOverride(overridePath: string, services: StackRecoveryServiceCapture[]): Promise<void> {
  // A container can write to the stack folder: never open what is there, which
  // can be a pipe, and never write through a link.
  try {
    await fs.lstat(overridePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const next = `${overridePath}.${randomUUID()}.new`;
  try {
    await fs.writeFile(next, recoveryOverrideBody(services), { encoding: 'utf8', flag: 'wx' });
    await fs.rename(next, overridePath);
  } catch (error) {
    await fs.rm(next, { force: true });
    throw error;
  }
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

function assertRollbackAllowed(gate: PolicyEnforcementResult): void {
  if (gate.ok) return;
  throw Object.assign(
    new Error(describePolicyBlock(gate.policy, gate.violations, 'rollback', gate.evidence)),
    { code: 'ROLLBACK_PROHIBITED', policy: gate.policy, violations: gate.violations, evidence: gate.evidence },
  );
}

/** The services the up of a rollback starts from its decrypted copy, read with the files and env selection it uses. */
async function readRollbackProject(
  row: StackUpdateRecoveryGenerationRow,
  invocation: RollbackInvocationRecord | null,
  overlayDir: string,
): Promise<ProjectPlatforms> {
  const { ComposeService } = await import('./ComposeService');
  const compose = ComposeService.getInstance(row.node_id);
  const args = await compose.buildComposeArgsWithRecoveryOverride(
    row.stack_name,
    [],
    row.override_path,
    // The Mesh layer adds no service, and regenerating it writes live state.
    invocation ? { ...invocation, meshEnabled: false } : null,
    overlayDir,
  );
  return compose.projectPlatforms(row.stack_name, { cwd: overlayDir, args: args.slice(1) });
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

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The containers a point captured, and whether each one ran. */
function capturedContainers(row: StackUpdateRecoveryGenerationRow): Record<string, boolean> {
  return Object.fromEntries(parseServicesJson(row.services_json)
    .flatMap((service) => service.replicas.map(({ containerId, state }) => [containerId, state === 'running'] as const))
    .filter(([id]) => id !== null));
}

/** The image of every container that ran when a point was captured, with its service. */
function capturedRunningImages(row: StackUpdateRecoveryGenerationRow): string[] {
  return parseServicesJson(row.services_json).flatMap((service) => service.replicas
    .filter(({ state }) => state === 'running').map(({ imageId }) => `${service.serviceName} ${imageId}`));
}

function runningImages(containers: StackContainer[]): string[] {
  return containers.filter(({ isRunning }) => isRunning).map(({ service, imageId }) => `${service} ${imageId}`);
}

/** Whether the services that run now, and their images, are the ones that ran at the capture. */
function hasSameImages(point: StackUpdateRecoveryGenerationRow, now: StackContainer[]): boolean {
  return isDeepStrictEqual(runningImages(now).sort(), capturedRunningImages(point).sort());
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

/**
 * The binding of a point that holds this version. The id of an Inline one means
 * nothing on a node that does not store its generation.
 */
function bindingTo(version: VersionFile, known: GitOpsRecoveryCapture): GitOpsRecoveryCapture {
  if (known.gitops_generation_id === version.generationId) return known;
  return !version.fromGit
    ? { ...EMPTY_GITOPS_RECOVERY_CAPTURE }
    : { gitops_generation_id: version.generationId, gitops_artifact_set_id: version.artifactSetId, gitops_source_acceptance_ref: null };
}

/** Whether the operation that took this point finished. */
function isFinished(row: StackUpdateRecoveryGenerationRow): boolean {
  return row.phase === 'immediate_verified';
}

/** Whether a rollout took this point and is not known to have finished, so the project on disk can be the one it brought. */
function isUnfinishedRollout(row: StackUpdateRecoveryGenerationRow): boolean {
  return row.created_by === BLUEPRINT_ROLLOUT_CAPTURE && !isFinished(row);
}

const SWEEP_INTERVAL_MS = 5 * 60_000;
const INITIAL_SWEEP_DELAY_MS = 30_000;
const MIN_RECOVERY_WINDOW_SECONDS = 90;
const RECOVERY_TTL_BUFFER_MS = 30 * 60_000;
const GATE_RETAIN_DEFAULT_MS = 2 * 60 * 60_000;
const RECOVERY_PROBE_DELAY_MS = 3_000;
/** Docker can run in a virtual machine whose clock is slightly off. */
const CLOCK_SLACK_MS = 1_000;

export interface CaptureStackUpdateInput {
  nodeId: number;
  stackName: string;
  createdBy: string | null;
  /** Capture trigger; defaults to 'update'. */
  operationKind?: RollbackOperationKind;
  /**
   * GitOps binding the hub names for the version it last saw the target run.
   * Only that hub reaches this field.
   *
   * It never decides which version the point names (`bindingOnNode`), because
   * the hub may have missed an answer. When the node has proven the same one, it
   * adds the acceptance reference, which a remote node cannot resolve itself.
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
  /** `keptFiles` are the copies of what the restore replaced in files a service mounts, relative to the stack folder. */
  | { rolledBack: true; notRestored?: string; keptFiles?: string[] }
  /** `runtimeNote` is the part of `reason` about the containers, the kept files and the undo: what it did, could not do or still has to do, and what still runs. */
  /** `stoppedBy` is the link or the copy that stopped the file restore when files had been kept by then, so it is no clean refusal. */
  | {
    rolledBack: false; failureClass: 'pre_mutation' | 'post_mutation'; reason?: string; runtimeNote?: string;
    stoppedBy?: RestoreLinkRefusedError | RollbackCopyError;
  };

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
  beforeUp: RecoveryBeforeUp,
  /**
   * The services that had no container at the capture, when a failed run is
   * rolled back: that run made the ones they have now. Empty for a rollback
   * that somebody asked for, whose containers can have run for days.
   */
  madeByRun?: ReadonlySet<string>,
) => Promise<ComposeMutationResult | void>;

/** Answers with the files the restore kept, for the up to make every container again. */
export type RecoveryBeforeUp = (project: string) => Promise<{ keptFiles: readonly KeptEntry[] } | void>;

export class StackUpdateRecoveryService {
  private static instance: StackUpdateRecoveryService;
  /** The files an alert has named for each leftover restore that could not be undone, by its id. */
  private readonly toldUnfinishedUndos = new Map<string, readonly KeptEntry[]>();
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
   * finished, for the next apply to keep: a new capture would hold what the
   * unfinished one left, and would supersede it. Null when it does not hold
   * that, or when the stack was changed since in a way only a new point has.
   *
   * Whether it holds that was noted when the first unfinished apply began
   * (`StackVersion.held`), because the apply has changed what would show it. An
   * earlier release noted nothing: there, it is the point that apply captured.
   * Refuses while a restore of the stack is still open, as a capture does.
   */
  public async getUnfinishedCurrent(
    nodeId: number,
    stackName: string,
    compose: { onDisk: string; given: string },
  ): Promise<StackUpdateRecoveryGenerationRow | null> {
    const current = this.getCurrent(nodeId, stackName);
    if (!current?.content_path) return null;
    const record = readStackVersion(nodeId, stackName);
    const held = await this.containersBeforeUnfinished(current, record);
    if (!held || await this.isChangedSinceUnfinished(current, record, held, compose)) return null;
    await this.assertNoBlockingRestoreIntent(nodeId, stackName);
    return current;
  }

  /** The containers from before the apply that has not finished, when this point holds them. */
  private async containersBeforeUnfinished(
    point: StackUpdateRecoveryGenerationRow, record: StackVersion | null,
  ): Promise<Record<string, boolean> | null> {
    if (record) return record.next && record.held?.point === point.id ? record.held.containers : null;
    return !isFinished(point) && await this.hasFilesReplaced(point) ? capturedContainers(point) : null;
  }

  /**
   * Whether a point `getUnfinishedCurrent` returned is still what undoes the
   * next apply, and not a capture taken now. That one would pair containers with
   * a compose file they were not made from, unless the file on disk is the one
   * the point holds: then every container from before has to run still, because
   * someone can have stopped one.
   */
  public async holdsWhatIsThere(point: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    const { node_id: nodeId, stack_name: stackName } = point;
    const held = await this.containersBeforeUnfinished(point, readStackVersion(nodeId, stackName));
    if (!held) return false;
    const running = (await listStackContainers(nodeId, stackName)).filter(({ isRunning }) => isRunning);
    const isFileOfPoint = await RollbackGenerationStore.composeFileSha256(nodeId, stackName)
      === await RollbackGenerationStore.capturedComposeSha256(nodeId, stackName, point.id);
    const isStillHeld = isFileOfPoint
      ? isDeepStrictEqual(running.map(({ id }) => id).sort(), Object.keys(held).filter((id) => held[id]).sort())
      : !this.wasStartedSince(point, held, running);
    return isStillHeld && !await this.hasFilesChangedSinceCapture(point.id);
  }

  /**
   * Whether a container that was started since the unfinished apply counts, when
   * the compose file on disk is not the point's. Before Compose had started it
   * does not while one from before still runs: a capture would pair that one
   * with a file it was not made from, and leave out a service the file lacks.
   */
  private wasStartedSince(
    point: StackUpdateRecoveryGenerationRow, held: Record<string, boolean>, containers: StackContainer[],
  ): boolean {
    const running = containers.filter(({ isRunning }) => isRunning);
    return running.some(({ id }) => !held[id])
      && (point.phase !== 'handoff_committed' || !running.some(({ id }) => held[id]));
  }

  /** Whether the stack has something the point does not hold, and that not the unfinished apply but someone else brought. */
  private async isChangedSinceUnfinished(
    point: StackUpdateRecoveryGenerationRow,
    record: StackVersion | null,
    held: Record<string, boolean>,
    compose: { onDisk: string; given: string },
  ): Promise<boolean> {
    const { node_id: nodeId, stack_name: stackName } = point;
    if (await this.hasUncapturedComposeFile(point)) return true;
    // An apply without a file to write undoes itself with a capture of its own,
    // so what someone changed since is not lost with the earlier point.
    if (compose.onDisk === compose.given) return false;
    const containers = await listStackContainers(nodeId, stackName);
    const onDisk = sha256(compose.onDisk);
    const isFileOfPoint = onDisk === await RollbackGenerationStore.capturedComposeSha256(nodeId, stackName, point.id);
    if (!isFileOfPoint && this.wasStartedSince(point, held, containers)) return true;
    if (isFileOfPoint && containers.some(({ id, isRunning }) => isRunning && held[id] === false)) return true;

    const added = containers.filter(({ id }) => !(id in held));
    if (isFileOfPoint && added.length > 0) {
      // The unfinished version is sent again after its automatic restore failed
      // too: what is there is what that restore left. It can be down, or have
      // recovered since. Anything else that runs is someone's.
      if (sha256(compose.given) !== record?.next?.composeSha256) return true;
      const running = runningImages(added);
      if (running.length === 0) return false;
      const captured = capturedRunningImages(point);
      return !running.every((image) => captured.includes(image)) || await this.hasFilesChangedSinceCapture(point.id);
    }
    if (point.phase === 'handoff_committed') return false;
    // Compose had started, so undoing the next apply must not depend on a point
    // that names no version or lacks an edit made since.
    return !point.gitops_generation_id || point.gitops_generation_id !== record?.version.generationId
      || (!isFileOfPoint && onDisk !== record.next?.composeSha256)
      || await this.hasFilesChangedSinceCapture(point.id);
  }

  /** Whether an apply would remove a second root compose file that the point has no copy of. */
  private async hasUncapturedComposeFile(point: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    const { node_id: nodeId, stack_name: stackName } = point;
    if (!await FileSystemService.getInstance(nodeId).hasAlternateRootComposeFiles(stackName)) return false;
    try {
      const { entries } = await RollbackGenerationStore.readVerifiedGeneration(nodeId, stackName, point.id);
      for (const name of COMPOSE_ROOT_FILENAMES) {
        if (name === 'compose.yaml') continue;
        const live = await RollbackGenerationStore.liveFileSha256(nodeId, stackName, name);
        if (live !== null && !entries.some((entry) => entry.relativePath === name
          && entry.state === 'present' && entry.contentSha256 === live)) return true;
      }
      return false;
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not compare the compose files of %s with its recovery point, so they count as changed: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return true;
    }
  }

  /** Whether a container ran when this point was captured, so that restoring it brings something back. */
  public holdsRunningContainer(id: string): boolean {
    const row = this.get(id);
    return !!row && capturedRunningImages(row).length > 0;
  }

  /**
   * Whether this version is the one the stack was last proven to run. A run that
   * was cut short since does not matter: applying the version again repairs
   * that. Without a record the marker decides: this only tells whether the
   * earlier point stays, and names nothing.
   */
  public isLastProven(nodeId: number, stackName: string, onDisk: BlueprintMarker, applied: BlueprintMarker): boolean {
    if (applied.generationId === undefined || applied.applicationId !== onDisk.applicationId) return false;
    const record = readStackVersion(nodeId, stackName);
    return (record ? record.version.generationId : onDisk.generationId) === applied.generationId;
  }

  /**
   * Record which version an apply sets out to bring, and with which compose
   * file. `onDisk` is the marker the apply found, or null for a stack it has
   * just created. `pointId` is the point it can be undone with and that stays
   * once it is through: one it took, or an earlier one it takes up. Returns
   * what to do if the apply stops before Compose, once the earlier files are
   * back.
   */
  public async recordApply(
    nodeId: number,
    stackName: string,
    onDisk: BlueprintMarker | null,
    applied: BlueprintMarker,
    composeContent: string,
    pointId: string | null,
  ): Promise<() => void> {
    const before = onDisk && readStackVersion(nodeId, stackName);
    const unknown = { generationId: null, artifactSetId: null, fromGit: onDisk !== null && isMarkerFromGit(onDisk), composeSha256: null };
    const { version, containers, next, held } = before ?? { version: unknown, containers: [] };
    const now = onDisk ? await containersOrNone(nodeId, stackName) : [];
    writeStackVersion(nodeId, stackName, {
      // Files of the unfinished apply this one replaces can be left.
      version: { ...version, fromGit: version.fromGit || next?.fromGit === true },
      containers,
      // While an earlier apply has not finished, what ran before it stays noted.
      held: next && (pointId === null || pointId === held?.point) ? held : await this.pointHoldingWhatRuns(nodeId, stackName, pointId, version, now),
      next: {
        generationId: applied.generationId ?? null,
        artifactSetId: applied.artifactSetId ?? null,
        fromGit: isMarkerFromGit(applied),
        composeSha256: sha256(composeContent),
      },
    });
    return () => writeStackVersion(nodeId, stackName, before);
  }

  /**
   * The point that holds what runs before an apply changes it. One the apply
   * takes does. So does one it takes up from an earlier release that noted
   * nothing, with the containers of that capture: some can have stopped since.
   * For an apply without one it is the current point, if that names the version
   * there is and the same images ran then. An edit made since is for the next
   * apply to judge.
   */
  private async pointHoldingWhatRuns(
    nodeId: number, stackName: string, pointId: string | null, version: VersionFile, now: StackContainer[],
  ): Promise<HeldPoint | undefined> {
    if (pointId !== null) {
      const takenUp = this.get(pointId);
      const before = takenUp && await this.containersBeforeUnfinished(takenUp, readStackVersion(nodeId, stackName));
      return before ? { point: pointId, containers: before } : heldBy(pointId, now);
    }
    const point = this.getCurrent(nodeId, stackName);
    return point?.gitops_generation_id && point.gitops_generation_id === version.generationId
      && hasSameImages(point, now)
      ? heldBy(point.id, now)
      : undefined;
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
   * files since it was captured. The root compose file is left out: an apply
   * writes it, so whoever asks judges that one. A file that cannot be compared
   * counts as changed.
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

  /** Nobody waits for an answer when a leftover restore is undone, for example after Sencho was stopped in it, so an alert names the kept files. */
  private async reportKeptBySweep(row: StackUpdateRecoveryGenerationRow, kept: readonly string[], isUndone: boolean): Promise<void> {
    // The alert is lost when the database cannot be written, for example on a full disk.
    console.warn(
      '[StackUpdateRecovery] Files kept in the folder of stack %s by the undo of a rollback: %s',
      sanitizeForLog(row.stack_name),
      sanitizeForLog(JSON.stringify(kept)),
    );
    const { NotificationService } = await import('./NotificationService');
    await NotificationService.getInstance().dispatchAlert(
      'warning',
      'deploy_failure',
      `${isUndone ? 'Sencho undid' : 'Sencho could not undo all of'} a rollback of ${row.stack_name} that had not finished. ${keptFilesNote(kept, true, !isUndone)}`,
      { stackName: row.stack_name, nodeId: row.node_id },
    );
  }

  private async sweepInterruptedRestores(db: DatabaseService): Promise<void> {
    const failures: string[] = [];
    for (const node of db.getNodes()) {
      for (const row of db.listStackUpdateRecoveryGenerationsForNode(node.id)) {
        if (!row.content_path) continue;
        // A restore this process is still driving (compose up, the probe) owns
        // its intent; reverting under it would split the files from the Git side.
        if (RollbackGenerationStore.isRestoreInFlight(row.node_id, row.stack_name, row.content_path)) continue;
        // A start that cannot undo everything ends Sencho, so an alert can also be from another process.
        const named = [
          ...this.toldUnfinishedUndos.get(row.id) ?? [],
          ...await RollbackGenerationStore.toldKeptFiles(row.node_id, row.stack_name, row.content_path),
        ];
        // When the user has deleted one, a later try can give its name to another file.
        const fsSvc = FileSystemService.getInstance(row.node_id);
        const told = (await fsSvc.keptFilesNow(row.stack_name, named)).map(({ entry }) => entry);
        const kept: KeptEntry[] = [];
        let isUndone = false;
        try {
          const reverted = await RollbackGenerationStore.reconcileInterruptedRestore(
            row.node_id,
            row.stack_name,
            row.content_path,
            { onKept: (entry) => { kept.push(entry); } },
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
          } else {
            isUndone = true;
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
        // An undo that cannot finish is tried again at every sweep. It is told when it
        // has kept a file that no alert has named, and once more when it is done.
        const all = await fsSvc.keptFilesNow(row.stack_name, [...told, ...kept]);
        const toldPlaces = new Set(told.map(({ place }) => place));
        const hasNew = all.some(({ entry }) => !toldPlaces.has(entry.place));
        if (hasNew || (isUndone && all.length > 0)) await this.reportKeptBySweep(row, all.map((file) => file.path), isUndone);
        if (isUndone) this.toldUnfinishedUndos.delete(row.id);
        else if (hasNew) {
          // In memory too, as a full disk can be what stops the undo.
          const entries = all.map(({ entry }) => entry);
          this.toldUnfinishedUndos.set(row.id, entries);
          await RollbackGenerationStore.recordToldKeptFiles(row.node_id, row.stack_name, row.content_path, entries);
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
    // Only for reading encrypted files: which version the point holds is decided below.
    const liveGenerationId = (input.gitopsBinding ?? this.bindingFromGitOpsRows(stackName, nodeId)).gitops_generation_id;
    const project = await this.capturedProject(nodeId, stackName, liveGenerationId, model.projectName);
    const docker = DockerController.getInstance(nodeId).getDocker();
    const services: StackRecoveryServiceCapture[] = [];
    // While a Compose run has not finished, a service that is down may be down
    // because of it, and Docker does not say who stopped a container.
    const runOpen = DatabaseService.getInstance().isComposeRunOpen(nodeId, stackName);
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
      // The container of a hook is no replica of its service, and can run another image.
      const recorded = (earlier
        ? (await docker.listContainers({ all: true })).filter((info) => earlier.ids.has(info.Id))
        : inProject).filter((info) => !isPreStartHookContainer(info.Labels));
      const volumeNames = earlier
        ? await this.withCurrentFiles(
          nodeId, stackName, liveGenerationId ?? null,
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
            const slot = replicaSlot(info);
            statesBySlot.set(slot, (statesBySlot.get(slot) ?? new Set()).add(status ?? ''));
          } catch (error) {
            if ((error as { statusCode?: number })?.statusCode === 404) continue;
            throw error;
          }
        }

        const unsettled = runOpen && replicas.length === 0 && spec.expectedReplicas !== 0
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
          ...(spec.expectedReplicas === 0 ? { zeroReplicas: true as const } : {}),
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

      const { binding, fromGit } = await this.bindingOnNode(stackName, nodeId, generationId, input.gitopsBinding, services);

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
        ...binding,
        from_git: fromGit ? 1 : 0,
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

  /**
   * The running containers that a rollback to `row`, at which nothing ran, would
   * stop without starting anything: those under the project the current files
   * select, or the point's own. Files that cannot be read count every running one
   * of the stack. `outOfReach` picks the ids Stop does not find, as of this call.
   */
  public async stopsForNothing(row: StackUpdateRecoveryGenerationRow): Promise<{
    running: ProjectMember[];
    outOfReach: (members: readonly ProjectMember[]) => string[];
  }> {
    const { node_id: nodeId, stack_name: stackName } = row;
    const project = await this.currentProject(
      nodeId, stackName, this.bindingFromGitOpsRows(stackName, nodeId).gitops_generation_id ?? null,
    );
    const restored = restoredProjectOf(row);
    const live = (await this.listOwnContainers(nodeId, stackName)).filter((member) => member.live);
    const found = live.length > 0 ? await this.foundByStop(nodeId, stackName) : new Set<string>();
    return {
      running: live.filter((member) => project === null || member.project === project
        || projectFingerprint(stackName, member.project) === restored),
      outOfReach: (members) => members.map(({ id }) => id).filter((id) => !found.has(id.slice(0, 12))),
    };
  }

  /** The short ids of what Stop acts on. */
  private async foundByStop(nodeId: number, stackName: string): Promise<Set<string>> {
    try {
      const found = await DockerController.getInstance(nodeId).getContainersByStack(stackName);
      return new Set(found.map(({ Id }) => String(Id).slice(0, 12)));
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not check which containers of %s Stop finds: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return new Set();
    }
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

  /** The stack's own containers under every project name, without hooks and those a rollback kept. */
  private async listOwnContainers(nodeId: number, stackName: string): Promise<ProjectMember[]> {
    return (await DockerController.getInstance(nodeId).listProjectMembers(stackName))
      .filter((member) => member.own && !member.hook && !isSetAside(member));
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

  /** Whether a running container of the stack was started at `since` or later. Also true when that cannot be told. */
  public async hasStartedSince(nodeId: number, stackName: string, since: number): Promise<boolean> {
    try {
      const live = (await this.listOwnContainers(nodeId, stackName)).filter((member) => member.live);
      const runs = await Promise.all(live.map(({ id }) => DockerController.getInstance(nodeId).getContainerRun(id)));
      return runs.some((run) => run !== null && run.startedAt >= since - CLOCK_SLACK_MS);
    } catch (error) {
      console.warn(
        '[StackUpdateRecovery] Could not read when the containers of %s were started: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return true;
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
   * Outside a Direct application, a version is named only from what this node has
   * proven (`provenVersion`), whatever the marker says or the control instance
   * has seen of it. One that is not proven is not named: a rollback to it is
   * then refused rather than answered with another version. Nor is one while a
   * service is unsettled, because the rollback would leave stopped what nobody
   * had stopped. The point still records whether its files are from Git.
   *
   * `fromGit` is a question of its own (`isProjectFromGit`): a point that names
   * no version can hold a project from Git, and one that names a version can
   * hold an Inline one.
   */
  private async bindingOnNode(
    stackName: string,
    nodeId: number,
    contentId: string,
    named: GitOpsRecoveryCapture | undefined,
    services: StackRecoveryServiceCapture[],
  ): Promise<{ binding: GitOpsRecoveryCapture; fromGit: boolean }> {
    const known = named ?? this.bindingFromGitOpsRows(stackName, nodeId);
    try {
      // The file the point holds, which can differ from the one there is by now.
      const composeSha256 = await RollbackGenerationStore.capturedComposeSha256(nodeId, stackName, contentId);
      const proven = await provenVersion(nodeId, stackName, composeSha256);
      const fromGit = await this.isProjectFromGit(nodeId, stackName, proven, known);
      if (!named && GitOpsStore.getInstance().getLiveDirectApplication(stackName)) {
        // What the last point named is still what runs when the rows do not tell.
        const previous = known.gitops_generation_id ? undefined : this.getCurrent(nodeId, stackName);
        return { binding: previous?.gitops_generation_id ? bindingOf(previous) : known, fromGit };
      }
      const isNamed = proven !== null && proven.generationId !== null && !services.some((service) => service.unsettled);
      return { binding: isNamed ? bindingTo(proven, known) : { ...EMPTY_GITOPS_RECOVERY_CAPTURE }, fromGit };
    } catch (error) {
      this.warnUnbound(stackName, error);
      return { binding: { ...EMPTY_GITOPS_RECOVERY_CAPTURE }, fromGit: true };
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
    proven: VersionFile | null,
    known: GitOpsRecoveryCapture,
  ): Promise<boolean> {
    const db = DatabaseService.getInstance();
    const point = this.getCurrent(nodeId, stackName);
    if (typeof db.getGitSource(stackName)?.last_applied_commit_sha === 'string') {
      // A Rollback to a project from before Git leaves the source as it was.
      return !(proven && !proven.fromGit && point?.status === 'restored_current');
    }
    if (proven) return proven.fromGit;
    const record = readStackVersion(nodeId, stackName);
    const marker = await this.readBlueprintMarker(nodeId, stackName);
    if (record?.version.fromGit || record?.next?.fromGit || (marker && isMarkerFromGit(marker))) return true;
    if (record && !record.next) return false;
    if (point && (isPointFromGit(point) || isUnfinishedRollout(point))) return true;
    return !marker && isGitGeneration(db.getDb(), known.gitops_generation_id);
  }

  /**
   * The Git source of a stack is about to be removed. The project it applied
   * stays, and from then on only the record can still tell where it is from.
   */
  public async recordDetachedProject(nodeId: number, stackName: string): Promise<void> {
    const record = readStackVersion(nodeId, stackName);
    if (!record) return;
    const proven = await provenVersion(nodeId, stackName).catch((error: unknown) => {
      this.warnUnbound(stackName, error);
      return null;
    });
    if (!await this.isProjectFromGit(nodeId, stackName, proven, EMPTY_GITOPS_RECOVERY_CAPTURE)) return;
    writeStackVersion(nodeId, stackName, { ...record, version: { ...record.version, fromGit: true } });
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

  /**
   * A restore of this point went through, so the stack has the version it holds.
   * One of an earlier release proves none. An apply that is undone (`isUndoOnly`)
   * leaves what was proven before it, unless that was not what ran. The earlier
   * point holds the containers made now only if it holds their images too.
   */
  private async recordRestore(row: StackUpdateRecoveryGenerationRow, isUndoOnly: boolean): Promise<void> {
    const { node_id: nodeId, stack_name: stackName } = row;
    const record = readStackVersion(nodeId, stackName);
    const containers = await containersOrNone(nodeId, stackName);
    const ids = containers.map(({ id }) => id);
    if (isUndoOnly) {
      const isSame = !!row.gitops_generation_id && row.gitops_generation_id === record?.version.generationId;
      const point = record?.held && this.get(record.held.point);
      const held = isSame && point && hasSameImages(point, containers) ? heldBy(point.id, containers) : record?.held;
      if (record) writeStackVersion(nodeId, stackName, { ...record, containers: isSame ? ids : [], held });
      return;
    }
    writeStackVersion(nodeId, stackName, typeof row.from_git !== 'number' || !row.content_path ? null : {
      version: {
        generationId: row.gitops_generation_id ?? null,
        artifactSetId: row.gitops_artifact_set_id ?? null,
        fromGit: isPointFromGit(row),
        composeSha256: await RollbackGenerationStore.capturedComposeSha256(nodeId, stackName, row.content_path),
      },
      containers: ids,
    });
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
      return marker !== null && isMarkerFromGit(marker) && marker.generationId !== undefined;
    } catch {
      return true;
    }
  }

  /** Whether another version was on its way and it is not proven that the stack still runs, or runs again, a known one. */
  private async isLeftHalfWay(point: StackUpdateRecoveryGenerationRow): Promise<boolean> {
    const { node_id: nodeId, stack_name: stackName } = point;
    const isRunOpen = DatabaseService.getInstance().isComposeRunOpen(nodeId, stackName);
    const record = readStackVersion(nodeId, stackName);
    if (record?.next) return await provenVersion(nodeId, stackName) === null;
    if (record) return isRunOpen && !await hasOnlyContainers(nodeId, stackName, record.containers);
    return point.phase === 'handoff_committed' || ((!isFinished(point) || point.status === 'recovery_required') && isRunOpen);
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

    await fs.writeFile(abs, recoveryOverrideBody(services), 'utf8');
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
      return await runAsGitProject(isPointFromGit(row), row.stack_name, () => (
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
    const db = DatabaseService.getInstance();
    // A candidate only undoes the apply that captured it: whatever comes of
    // that, it does not become the current point.
    const isUndoOnly = row.status === 'candidate';
    const wasRunOpen = db.isComposeRunOpen(row.node_id, row.stack_name);
    // An undo puts some of these back, so what is still there is looked up when it is told.
    const kept: KeptEntry[] = [];
    const onKept = (entry: KeptEntry): void => { kept.push(entry); };
    const keptNow = () => FileSystemService.getInstance(row.node_id).keptFilesNow(row.stack_name, kept);
    // Finish any leftover restore transaction for this generation before a new
    // restore can overwrite pre-restore/ with an already-restored tree.
    if (row.content_path) {
      try {
        const reverted = await RollbackGenerationStore.reconcileInterruptedRestore(
          row.node_id,
          row.stack_name,
          row.content_path,
          { onKept },
        );
        // The message of this rollback names the files, so the next sweep has nothing to add.
        if (reverted) this.toldUnfinishedUndos.delete(generationId);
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
    let restoredSince = 0;
    let isUpNext = false;
    let isCommitted = false;
    let currentVersion: ReplacedProject | null = null;
    try {
      const earlier = await earlierVersionLeft(row);
      if (earlier) throw await this.leaveEarlierVersion(row, earlier, cause, onKept);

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
      // A point that names a version is one to go back to, also when a restore or Take down had left no container of it.
      const isNamedVersion = cause === 'rollout' && !!row.gitops_generation_id;
      if (cause !== 'failed_run' && !isNamedVersion && recordedNoContainers(row.services_json)) {
        throw Object.assign(new Error(NOTHING_TO_ROLL_BACK_TO), { code: 'ROLLBACK_PROHIBITED' });
      }
      const wouldStop = cause === 'manual' && recordedNothingRunning(row.services_json) ? await this.stopsForNothing(row) : null;
      if (wouldStop && wouldStop.running.length > 0) throw nothingRanRefusal(wouldStop.outOfReach(wouldStop.running));
      const held = await resolveHeldImageTargets(row, servicesParsed.services);
      if (!held.ok) {
        throw Object.assign(new Error(held.error), { code: 'ROLLBACK_PROHIBITED' });
      }

      // Evaluate current policy against the exact captured images rollback will
      // launch, not the opaque held tags or the restored authored moving tags. This
      // runs before any file moves, so a refusal changes nothing.
      const gateOptions: PolicyEnforcementOptions = {
        bypass: policyOptions?.bypass ?? false,
        actor: policyOptions?.actor ?? 'recovery-compensate',
        ip: policyOptions?.ip,
        auditMethod: policyOptions?.auditMethod ?? 'POST',
        auditPath: policyOptions?.auditPath ?? '/api/stacks/rollback',
        onAllowed: policyOptions?.onAllowed,
      };
      const capturedGate = await enforcePolicyForCapturedImages(row.stack_name, row.node_id, held.images, gateOptions);
      assertRollbackAllowed(capturedGate);

      // Read while the current files are still in place.
      const replaced = new ReplacedProject(
        row.node_id,
        row.stack_name,
        await this.currentProject(
          row.node_id,
          row.stack_name,
          this.bindingFromGitOpsRows(row.stack_name, row.node_id).gitops_generation_id ?? null,
        ),
        row.projects_at_capture,
      );
      currentVersion = replaced;

      if (row.override_path) await renewRecoveryOverride(row.override_path, servicesParsed.services);

      const context = await resolveRestoreContext(row);
      restoredSince = Date.now();
      const restoredManifest = await context.restoreFromContext(transactionMeta, { onKept });
      filesRestored = true;
      const restoredInvocation = restoredManifest?.invocation ?? null;

      if (!row.override_path) {
        throw new Error('Recovery generation has no override path');
      }

      const recoveryOverlay = await this.prepareOverlay(row.node_id, row.stack_name, row.gitops_generation_id ?? null);

      let restoredProject = normalizeComposeProjectName(row.stack_name);
      const beforeUp: RecoveryBeforeUp = async (project) => {
        // An older capture looked for containers under the stack name only.
        if (!restoredManifest?.capturedSelectedProject && project !== normalizeComposeProjectName(row.stack_name)) {
          throw Object.assign(new Error(PROJECT_NOT_RECORDED), { code: 'ROLLBACK_PROHIBITED' });
        }
        const now = await checkHeldImages(row.node_id, servicesParsed.services, held.state);
        if (!now.ok) throw Object.assign(new Error(now.error), { code: 'ROLLBACK_PROHIBITED' });
        // The row does not always show the point's project, and a container can have started since.
        if (wouldStop) {
          const running = (await this.listOwnContainers(row.node_id, row.stack_name))
            .filter((member) => member.live && member.project === project);
          if (running.length > 0) throw nothingRanRefusal(wouldStop.outOfReach(running));
        }
        restoredProject = project;
        await replaced.stepAside(project);
        await removeSetAside(row.node_id, row.stack_name, project);
        recordDeployedProject(row.node_id, row.stack_name, project);
        isUpNext = true;
        return { keptFiles: kept };
      };

      // Only a callback that reports a Compose mutation licenses the deployed
      // pointer. A restore driven some other way resolves the same, and binding
      // on that would claim a workload nobody launched.
      let composeResult: ComposeMutationResult | void;
      try {
        if (recoveryOverlay) {
          // The decrypted copy exists only now. A refusal here puts the files back.
          const { overlayDir } = recoveryOverlay;
          assertRollbackAllowed(await enforcePolicyForUncapturedServices(
            row.stack_name,
            row.node_id,
            // A service recorded as missing from the files has no captured image, and the decrypted copy can still define it.
            new Set(servicesParsed.services.filter(({ notInFiles }) => !notInFiles).map(({ serviceName }) => serviceName)),
            () => readRollbackProject(row, restoredInvocation, overlayDir),
            {
              ...gateOptions,
              // The caller keeps one report, so it has to cover both decisions.
              onAllowed: (evidence) => policyOptions?.onAllowed?.(
                mergeAllowedPolicyEvidence(allowedPolicyEvidence(capturedGate).policyEvidence, evidence),
              ),
            },
          ));
        }
        composeResult = await composeUp(
          row.override_path,
          restoredInvocation,
          recoveryOverlay ? { overlayDir: recoveryOverlay.overlayDir, overlayBinding: recoveryOverlay.binding } : undefined,
          beforeUp,
          new Set(cause === 'failed_run'
            ? servicesParsed.services.filter(({ replicas }) => replicas.length === 0).map(({ serviceName }) => serviceName)
            : []),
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
        try {
          await RollbackGenerationStore.commitRestoreTransaction(row.node_id, row.stack_name, generationContentPath);
        } catch (error) {
          isCommitted = !await RollbackGenerationStore.hasPendingRestoreIntent(row.node_id, row.stack_name, generationContentPath);
          throw error;
        }
      }
      isCommitted = true;
      // A failed run's own version is not one to keep.
      if (cause === 'failed_run') await replaced.remove();
      else await replaced.setAside();
      await this.recordRestore(row, isUndoOnly);
      if (!isUndoOnly) {
        db.updateStackUpdateRecoveryGeneration(generationId, {
          status: 'restored_current',
          phase: 'immediate_verified',
          is_current: 1,
          artifact_expires_at: null,
        });
      }
      const keptContainers = await replaced.removeUnlessRestarting();
      // The probe saw every service run that ran at the capture, and the second
      // look saw them stay up. One that was down then is down again, which
      // settles the stack only if the point names a version, as it does not
      // while someone may miss that service, or if its files give it no container.
      if (!keptContainers && (row.gitops_generation_id
        || servicesParsed.services.every((svc) => (svc.scale > 0 || svc.zeroReplicas) && !svc.unsettled))) {
        db.closeComposeRun(row.node_id, row.stack_name);
      }
      const reservation = gitopsRecovery?.succeeded(
        restoredManifest ?? null,
        composeResult?.mutatedByCompose ? 'bound' : 'unbound',
      ) ?? null;
      this.armReservedRecoveryRun(reservation, row);
      notRestored = [notRestored, keptContainers, await replaced.leftRunningNote(cause === 'manual')].filter(Boolean).join(' ');
      const found = await keptNow();
      logMissingKept(row.stack_name, kept, found);
      const keptFiles = found.map((file) => file.path);
      return { rolledBack: true, ...(notRestored ? { notRestored } : {}), ...(keptFiles.length > 0 ? { keptFiles } : {}) };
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
      // With nothing restored there is nothing to revert, unless the restore says
      // that it stopped part way; with files restored, only a completed revert
      // counts, and a restore without a generation content path has none.
      let filesRevertedClean = !filesRestored && !revertFailed;
      if (filesRestored && generationContentPath) {
        try {
          await RollbackGenerationStore.reconcileInterruptedRestore(
            row.node_id,
            row.stack_name,
            generationContentPath,
            // Docker can also have restarted a container by itself while the images were judged.
            { mayHaveRun: isUpNext || await this.hasStartedSince(row.node_id, row.stack_name, restoredSince), onKept },
          );
          filesRevertedClean = true;
        } catch (revertErr) {
          console.error(
            '[StackUpdateRecovery] Failed to revert files after compensation error: %s',
            sanitizeForLog(getErrorMessage(revertErr, 'unknown')),
          );
        }
      }
      // The restored version stays once the restore is committed, whatever fails
      // after that, so the version it replaced must not run beside it. Before
      // that the replaced version starts again, on the files put back above.
      const containersNote = isCommitted
        ? await currentVersion?.keep('an error came up after the previous version was restored')
        : await currentVersion?.putBack(code !== 'RECOVERY_PROBE_FAILED');
      const isUndoPending = generationContentPath !== null
        && await RollbackGenerationStore.hasPendingRestoreIntent(row.node_id, row.stack_name, generationContentPath).catch(() => false);
      const keptNote = keptFilesNote((await keptNow()).map((file) => file.path), true, isUndoPending);
      const undoNote = keptNote || (isUndoPending ? UNDO_PENDING_NOTE : '');
      const runtimeNote = [containersNote, undoNote].filter(Boolean).join(' ') || null;
      // The Docker endpoint guard, the secret volume guard, the project claim
      // guard, a data restore's fence on a compose file the recovery up names,
      // or a held tag that moved while the images were judged, refused that up
      // before Compose ran, or a link out of the stack or a copy that could not
      // be made refused the file restore itself, and the files are back where they were: no container changed,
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
        || error instanceof RollbackCopyError
        || code === 'ROLLBACK_PROHIBITED'
        || code === PREVIOUS_VERSION_RUNS)
        && !currentVersion?.changedContainers && !revertFailed && filesRevertedClean;
      // Also after an error that is no refusal, such as a Docker timeout, when nothing was stopped or started.
      const isUntouched = !isUpNext && !currentVersion?.changedContainers && !revertFailed && filesRevertedClean;
      if (!wasRunOpen && (refusedBeforeAnyMovement || isUntouched)) db.closeComposeRun(row.node_id, row.stack_name);
      if (code === 'ROLLBACK_PROHIBITED' && !filesRevertedClean && error instanceof Error) {
        error.message = error.message.replace('Nothing was changed', FILES_LEFT_IN_PLACE)
          .replace(STOP_ANYWHERE, 'stop them on the host');
      }
      if (refusedBeforeAnyMovement) {
        const removedDeployed = (error as { removedDeployedVersion?: unknown }).removedDeployedVersion === true;
        failureClass = removedDeployed ? 'post_mutation' : 'pre_mutation';
      }
      gitopsRecovery?.failed(failureClass);
      if (typeof error === 'object' && error !== null) {
        Object.assign(error, {
          failureClass,
          ...(runtimeNote ? { runtimeNote } : {}),
          ...(filesRevertedClean ? {} : { areFilesNotBack: true }),
        });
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
      if (!isUndoOnly) db.updateStackUpdateRecoveryGeneration(generationId, { status: 'recovery_required' });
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
      return {
        rolledBack: false,
        failureClass,
        ...(reason ? { reason } : {}),
        ...(runtimeNote ? { runtimeNote } : {}),
        ...(isRestoreLinkRefusedError(error) || error instanceof RollbackCopyError ? { stoppedBy: error } : {}),
      };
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
    onKept: (entry: KeptEntry) => void,
  ): Promise<Error> {
    if (cause === 'manual') {
      return Object.assign(new Error(earlierVersionRefusal(earlier)), { code: 'ROLLBACK_PROHIBITED' });
    }
    const filesBack = await this.revertToGenerationContentUnderLease(row.id, row, onKept);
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
   * there is something to say about the containers, as `runtimeNote`. One that a
   * link or a failed copy stopped after files had been kept throws that error,
   * with `failureClass` `post_mutation`, as only its message says what to fix.
   * `onKept` is told the files that a complete restore kept; every error names
   * them itself.
   */
  public async compensateWithCandidate(
    generationId: string,
    composeUp: CompensationComposeUp,
    policyOptions?: PolicyEnforcementOptions,
    onKept?: (files: string[]) => void,
  ): Promise<boolean> {
    const row = this.get(generationId);
    const nothingRan = recordedNothingRunning(row?.services_json ?? '');
    const outcome = await this.compensate(generationId, composeUp, policyOptions, 'failed_run');
    const keptFiles = outcome.rolledBack ? outcome.keptFiles ?? [] : [];
    const withKept = (text: string): string => [text, keptFilesNote(keptFiles)].filter(Boolean).join(' ');
    if (outcome.rolledBack && row && nothingRan) {
      const own = await this.ownContainers(row.node_id, row.stack_name);
      const others = runningUnderAnotherName(row.node_id, row.stack_name, own ?? []);
      throw Object.assign(
        // `notRestored` then names containers under the name this run used.
        new Error(withKept(others.length > 0 ? noneUnderThisName(others, !outcome.notRestored) : NO_PREVIOUS_VERSION)),
        { code: 'NO_PREVIOUS_VERSION' },
      );
    }
    if (!outcome.rolledBack && outcome.stoppedBy) throw outcome.stoppedBy;
    if (!outcome.rolledBack && outcome.runtimeNote) {
      const { runtimeNote, failureClass } = outcome;
      throw Object.assign(new Error('The previous version could not be started'), { code: 'RECOVERY_UP_FAILED', runtimeNote, failureClass });
    }
    if (outcome.rolledBack && outcome.notRestored) {
      throw Object.assign(new Error(withKept(outcome.notRestored)), { code: 'SERVICES_NOT_RESTORED' });
    }
    if (keptFiles.length > 0) onKept?.(keptFiles);
    return outcome.rolledBack;
  }

  /**
   * Restore generation project files + Git manifesto/DB without compose-up,
   * for a Blueprint apply that stops before Compose starts and must reinstate
   * the pre-apply capture before abandoning the recovery candidate. Its file
   * set is registered with the directory fences like a rollback's.
   */
  public async revertToGenerationContent(generationId: string, onKept?: (entry: KeptEntry) => void): Promise<boolean> {
    const row = this.get(generationId);
    if (!row || !expectsGenerationContent(row) || !row.content_path) return false;
    await this.assertNoBlockingRestoreIntent(row.node_id, row.stack_name);
    // The files-only revert writes the same set a rollback does, so it is
    // registered with the directory fences the same way, through its own
    // revert of a failed write.
    const lease = await this.admitGenerationFileWork(row);
    try {
      return await this.revertToGenerationContentUnderLease(generationId, row, onKept);
    } finally {
      lease.release();
    }
  }

  private async revertToGenerationContentUnderLease(
    generationId: string,
    row: StackUpdateRecoveryGenerationRow,
    onKept?: (entry: KeptEntry) => void,
  ): Promise<boolean> {
    if (!row.content_path) return false;

    const transactionMeta = await captureGitSidePreimage(row.stack_name);

    try {
      const context = await resolveComposeProjectContextForGeneration(
        row.node_id,
        row.stack_name,
        row.content_path,
      );
      const restoredManifest = await context.restoreFromContext(transactionMeta, { filesOnly: true, onKept });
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
          { mayHaveRun: false, onKept },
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
        if (isComposeOneOff(labels) || isPreStartHookContainer(labels)) continue;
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
