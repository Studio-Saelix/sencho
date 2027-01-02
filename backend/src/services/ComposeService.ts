import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Docker from 'dockerode';
import { parse as parseYaml } from 'yaml';
import WebSocket from 'ws';
import DockerController, { type TakeDownConfirmation } from './DockerController';
import { withoutSetAside } from '../helpers/setAsideContainer';
import { isPreStartHookContainer, PRE_START_HOOK_FILTER } from '../helpers/preStartHook';
import { DatabaseService } from './DatabaseService';
import { FileSystemService } from './FileSystemService';
import type { KeptEntry } from './keptFiles';
import { MeshService } from './MeshService';
import { LogFormatter } from './LogFormatter';
import { NodeRegistry } from './NodeRegistry';
import { RegistryService } from './RegistryService';
import { RegistryDeliveryService } from './RegistryDeliveryService';
import { createDockerAuthTempDir } from '../helpers/dockerAuthTempDir';
import { getRegistryDeliveryContext } from '../helpers/registryDeliveryContext';
import { PreparedSourceStore } from '../services/preparedSourceStore';
import { recordRegistryDeliveryEvent } from '../helpers/registryDeliveryEvidence';
import { resolveRegistryAuthAtSeam } from '../helpers/registryDeliverySeam';
import { DriftLedgerService } from './DriftLedgerService';
import SelfIdentityService from './SelfIdentityService';
import { parseEffectiveModel, type EffectiveModel, type EffResource } from './preflight/effectiveModel';
import {
  RecoveryVolumeProtectedError,
  recoveryVolumeNamesIn,
  recoveryVolumeRefusalMessage,
  recoveryVolumeUnverifiedMessage,
} from '../helpers/recoveryVolumeGuard';
import { deriveStackExposure } from './preflight/exposure';
import { assertPolicyAllows, type UpdatePolicyResult } from './updatePolicy';
import { withStackComposeLock } from '../helpers/stackComposeLock';
import { normalizeComposeProjectName, readComposeProjectIdentity } from './composeIdentity';

import { isDebugEnabled } from '../utils/debug';
import { getErrorMessage } from '../utils/errors';
import { normalizeContainerName } from '../utils/log-parsing';
import { describeSpawnError } from '../utils/spawnErrors';
import { isPathWithinBase, isValidStackName, isValidRelativeStackPath } from '../utils/validation';
import { COMPOSE_OVERRIDE_FILENAMES, COMPOSE_ROOT_FILENAMES } from '../utils/composeFilenames';
import {
  authoredComposeFileArgs,
  authoredComposeEnvFileArgs,
  composeEnvFilesFromProcess,
} from '../utils/authoredComposeArgs';
import {
  assertComposeInputsWithinExpansionLimits,
  composeFileEnvWithLayer,
  composeModelInputPaths,
  composeFileVariable,
  ComposeExpansionRefusal,
} from '../helpers/composeExpansionGuard';
import type { RollbackInvocationRecord } from '../types/rollbackGeneration';
import { recordDeployedProject, removeSetAside } from './recoveryEarlierProject';
import { INCOMPLETE_ROLLBACK_CODES } from '../helpers/rollbackNote';
import { parseMissingRequiredVars } from '../helpers/envVarParse';
import {
  forgetUnread,
  gitComposeCommand,
  hidesPulls,
  isGitProject,
  LEFT_OUT_STREAM,
  LeftOutComposeError,
  leftOutMessage,
  leftOutReason,
  noteUnreadProject,
  refuseProvider,
  shownComposeFailure,
} from '../helpers/gitComposeOutput';
import { errorMessageForLog, redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import { randomUUID } from 'crypto';
import { GitOpsStore } from './gitops/store';
import { GitOpsTransitions } from './gitops/transitions';
import { pathsMatch, resolveHostBindPath } from '../utils/composePathMapping';
import { loadStackBuildServices } from './ImageUpdateService';
import { resolveMissingExternalNetworks } from './network/resolveMissingExternalNetworks';
import {
  MissingExternalNetworksError,
  type DeployInvocationContext,
} from './network/missingExternalNetworksError';
import { digestPinsOverlayYaml, type DigestPinsMap } from './gitops/digestPins';
import {
  admitComposeProcess,
  prepareComposeAdmission,
  refuseIfComposeArgvFenced,
  spawnUnderLease,
  type FsWorkLeaseLike,
} from '../helpers/composeArgvFence';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { HIDDEN_PLATFORM, hookImages, isKnownPlatform, type ProjectPlatforms, type ProjectPlatformSource } from './candidateImage';
import { sameImageRef } from './registry-api';
import { isRestoreLinkRefusedError } from '../helpers/restoreLinkRefusal';
import { RollbackCopyError, keptFilesNote } from '../helpers/keptFilesNote';
import { DIGEST_PIN_TEMP_PREFIX, PLATFORM_LAYER_TEMP_PREFIX } from '../helpers/digestPinTempDir';
import { HOOK_IMAGES_UNREADABLE, hasOwnHookImage, hookImagePinLayer, type RenderedProject } from '../helpers/hookImagePins';
import {
  CONTAINER_LOSS_UNREADABLE, DOCKER_ANONYMOUS_VOLUME_NAME, findSharedLoss, findShrinking, findUnnamedVolumeLoss,
  sharedContainerRefusal, unnamedVolumeRefusal, withoutScaleLayer, type ReplicaProject,
} from '../helpers/rollbackContainerLoss';
import { assertGitOverlaySource, SOPS_DIRECT_MUTATION_MESSAGE } from './gitops/sops/prepareOverlay';
import { classifyInputEncryption, resolveActiveRequiredRecipients } from './gitops/sops/capability';
import { GitOpsDecryptOverlay } from './gitops/sops/overlay';
import { gitSecretsAreaBase } from './gitops/managedPaths';
import { RollbackGenerationStore } from './RollbackGenerationStore';
import { partWentThrough, provenVersion, stackWentThrough } from './gitops/stackVersion';
import {
  PERSISTENT_BIND_REFUSAL,
  PERSISTENT_BIND_UNSAFE,
  planPersistentBindRemap,
} from './gitops/sops/persistentBinds';
import {
  decryptedComposeOutputWithheld,
  runWithDecryptedComposeOutput,
  WITHHELD_DECRYPTED_COMPOSE_OUTPUT,
  WITHHELD_DECRYPTED_COMPOSE_STREAM,
  WITHHELD_DECRYPTED_REQUIRED_ENV_OUTPUT,
} from '../helpers/decryptedComposeOutput';
import { invalidateNodeCaches } from '../helpers/cacheInvalidation';
import {
  DockerEndpointProtectedError,
  evaluateDockerEndpointGuard,
  listNodeContainers,
  type DockerEndpointRefusal,
  type EndpointMutation,
  type LocalImageLookup,
} from '../helpers/dockerEndpointGuard';
import {
  COMPOSE_VERSION_PROBE_TIMEOUT_MS,
  composeVersionContainerFromLabels,
  describeComposeVersionSkew,
  findComposeVersionSkew,
  type ComposeVersionContainer,
} from '../helpers/composeVersionSkew';
import { withTimeout } from '../utils/withTimeout';
import type { NotificationCategory } from './NotificationService';
import type { DeployCandidateVerification } from '../helpers/policyGate';
import {
  SECRET_VOLUME_LABEL,
  SecretVolumeProtectedError,
  isReservedSecretVolumeName,
  secretVolumeNames,
} from '../helpers/secretVolume';
import {
  evaluateSecretVolumeUse,
  isSecretVolumeExemptKind,
  modelReferencesContainers,
  secretVolumeUnverifiedMessage,
  secretVolumeUseRefusalMessage,
  type SecretConsumerContainer,
  type SecretVolumeNodeFacts,
} from './preflight/secretVolumeUse';

/** The key of the compose layer that asks Compose for the project's default platform. */
const PLATFORM_LAYER_KEY = 'x-sencho-platform';

/** True when a generation capture recorded an invocation object (prefix may be empty). */
function hasUsableCapturedInvocation(
  invocation: RollbackInvocationRecord | null | undefined,
): invocation is RollbackInvocationRecord {
  return invocation != null;
}

function recordNetworkAutoCreatedActivity(
  nodeId: number,
  stackName: string,
  createdNames: string[],
  level: 'info' | 'warning',
  ctx?: DeployInvocationContext,
): void {
  if (createdNames.length === 0) return;
  const names = [...createdNames].sort((a, b) => a.localeCompare(b)).join(', ');
  const source = ctx?.source ?? 'manual';
  try {
    DatabaseService.getInstance().addNotificationHistory(nodeId, {
      level,
      category: 'network_auto_created' as NotificationCategory,
      message: `Auto-created external network(s) for ${stackName}: ${names} (source: ${source})`,
      timestamp: Date.now(),
      stack_name: stackName,
      actor_username: ctx?.actor ?? null,
    });
  } catch (error) {
    console.error(
      '[ComposeService] Failed to record network_auto_created activity for %s:',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}

/** A teardown Compose actually ran and that did not finish cleanly. */
export class ComposeDownFailedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ComposeDownFailedError';
  }
}

export const PROJECT_CLAIM_CONFLICT_CODE = 'project_claim_conflict' as const;

/** The ids an operator needs to check or remove the containers a refusal is about. */
function containerIdsNote(ids?: readonly string[]): string {
  return ids ? ` (container ids: ${ids.join(', ')})` : '';
}

/** A stack action refused because its Compose project is claimed by another stack. */
export class ComposeProjectClaimError extends Error {
  readonly code = PROJECT_CLAIM_CONFLICT_CODE;
  /** `confirmContainers`: a take down runs once the operator confirms these. */
  constructor(message: string, readonly confirmContainers?: TakeDownConfirmation[]) {
    super(message);
    this.name = 'ComposeProjectClaimError';
  }
}

export interface DownStackOptions {
  removeVolumes?: boolean;
  /**
   * The template rollback may take a stack down from its authored invocation
   * when Compose cannot render it. Only that path sets this, for a stack the
   * same request just created and never started. Stack deletion always requires
   * a verified snapshot.
   */
  allowUnverifiedRender?: boolean;
}

export class ComposeRollbackError extends Error {
  public readonly rollbackAttempted: boolean;
  public readonly rolledBack: boolean;
  public readonly originalError: unknown;
  /**
   * Canonical GitOps deploy operation id of the failed deploy, stamped by
   * ComposeService's deploy catch before this error is rethrown. Mutable
   * because the id is only known at the failure site, after construction.
   * Absent when the deploy was untracked (no GitOps operation opened).
   */
  public gitopsDeployOperationId?: string;

  /** `rollbackNote` says why the rollback did not bring back all that ran before; it is part of the message. */
  constructor(originalError: unknown, rollbackAttempted: boolean, rolledBack: boolean, rollbackNote?: string) {
    super(
      getErrorMessage(originalError, 'Compose operation failed')
      + (rollbackNote ? ` ${rollbackNote}` : ''),
    );
    this.name = 'ComposeRollbackError';
    this.rollbackAttempted = rollbackAttempted;
    this.rolledBack = rolledBack;
    this.originalError = originalError;
    Object.setPrototypeOf(this, ComposeRollbackError.prototype);
  }
}

export function getComposeRollbackInfo(error: unknown): { attempted: boolean; rolledBack: boolean } | null {
  if (!(error instanceof ComposeRollbackError)) {
    return null;
  }
  return { attempted: error.rollbackAttempted, rolledBack: error.rolledBack };
}

function isNonFatalCompensationError(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === 'HELD_IMAGE_MISSING' || code === 'RECOVERY_PROBE_FAILED' || code === 'RECOVERY_UP_FAILED';
}

/** The rollback ran, but it did not bring back all that ran before. */
function isIncompleteRollbackError(error: unknown): error is Error {
  const code = (error as { code?: string }).code;
  return error instanceof Error && INCOMPLETE_ROLLBACK_CODES.has(code);
}

function isRollbackProhibitedError(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: string }).code === 'ROLLBACK_PROHIBITED';
}

async function compensateOrSwallow(
  compensate: () => Promise<boolean>,
  onNotRestored?: (note: string) => void,
): Promise<boolean> {
  try {
    return await compensate();
  } catch (compError) {
    // Mounted files had been kept by then, so this one did run.
    if (
      (isRestoreLinkRefusedError(compError) || compError instanceof RollbackCopyError)
      && (compError as { failureClass?: unknown }).failureClass === 'post_mutation'
    ) {
      onNotRestored?.(`The rollback did not bring the previous version back. ${compError.message}`);
      return false;
    }
    // The Docker endpoint guard, the project claim guard, or a data restore's
    // fence on a compose file the recovery up names, refused that up before
    // Compose ran, or the recovery service prohibited the rollback (policy,
    // integrity, held images, no previous version it can bring back), or a link
    // out of the stack refused the file restore: the failed operation's own
    // error is what the caller must see, with the reason the rollback did not
    // happen.
    if (
      compError instanceof DockerEndpointProtectedError
      || compError instanceof ComposeProjectClaimError
      || isDataRestoreFenceError(compError)
      || isRestoreLinkRefusedError(compError)
      || isRollbackProhibitedError(compError)
    ) {
      onNotRestored?.(`The rollback did not run: ${compError.message}`);
      return false;
    }
    if (compError instanceof RollbackCopyError) {
      onNotRestored?.(`The rollback did not run, so the version that failed is still in place. ${compError.message}`);
      return false;
    }
    if (isIncompleteRollbackError(compError)) {
      onNotRestored?.(compError.message);
      return false;
    }
    if (!isNonFatalCompensationError(compError)) throw compError;
    // The caller sees the error of the failed operation, and with it what this left running or stopped.
    const { runtimeNote } = compError as { runtimeNote?: string };
    if (runtimeNote) onNotRestored?.(`The rollback did not bring the previous version back. ${runtimeNote}`);
    return false;
  }
}

const DEFAULT_COMPOSE_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

/** Public so other services (e.g. recovery claim leases) can size their own timers off the same ceiling without depending on a private module-local. */
export function getComposeCommandTimeoutMs(): number {
  const configured = Number(process.env.SENCHO_COMPOSE_COMMAND_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_COMPOSE_COMMAND_TIMEOUT_MS;
}

// Idle backstop for long-running pull/recreate steps: if the child emits no
// output for this window while still running, the step is treated as stalled
// and terminated, so a hung `docker compose pull` surfaces a fast failure
// instead of spinning until the much longer command timeout above. Conservative
// by default because a working pull can be briefly silent while a large layer
// extracts; operators on slow links or heavy local builds can raise it.
const DEFAULT_COMPOSE_STALL_TIMEOUT_MS = 10 * 60 * 1000;

/** An empty env input: naming it replaces Compose's discovery of the default `.env`. */
const EMPTY_ENV_FILE = '/dev/null';

/** The error line of `docker compose config` stderr: Compose prints warnings (`level=warning`, `WARN`) before the failure. */
function renderErrorLine(stderr: string): string {
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
  const isWarning = (line: string) => /level=warning|^warn/i.test(line);
  return (lines.find(line => !isWarning(line)) ?? lines[0] ?? '').slice(0, 300);
}

/** What `renderConfig` answers for one render. */
export type RenderOutcome = {
  rendered: string | null;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  withheld?: boolean;
  refusal?: string;
  /** A service env file is not on disk. Told apart here, because `stderr` can hold Sencho's words. */
  missingEnvFile?: boolean;
  /** `stderr` holds no warnings: the project is from Git and names an env or label file. */
  warningsLeftOut?: boolean;
};

/**
 * One `docker compose config` render shared by the guards of one operation.
 * The first caller spawns it; every later caller reads the same outcome, so
 * adding a guard to an entry point costs no second render.
 */
export type SharedRender = () => Promise<RenderOutcome>;

/**
 * A service that only an image step has. Its volume does not exist, so an `up`
 * with this file stops where Compose looks for external volumes: after every
 * image is fetched or built, and before any container is touched. Older Compose
 * versions (5.1, not the 5.8 Sencho ships) prepare the networks before that. It
 * is a volume because on a Swarm node Compose goes on when a network is missing.
 * Nothing is pulled for the services in `keepImages`.
 */
function imageStepOverride(marker: string, keepImages: readonly string[]): string {
  return JSON.stringify({
    services: {
      ...Object.fromEntries(keepImages.map((service) => [service, { pull_policy: 'never' }])),
      [marker]: { image: `sencho.invalid/${marker}`, pull_policy: 'never', network_mode: 'none', volumes: [`${marker}:/${marker}`] },
    },
    volumes: { [marker]: { name: marker, external: true } },
  });
}

/**
 * True when the only reason a render failed is a service `env_file` that is not
 * on disk. A teardown can still enumerate the services and volumes from a
 * render that skips env-file resolution, and Compose itself runs `down` without
 * the file. Every other render failure stays a refusal.
 */
function isMissingEnvFileRender(stderr: string): boolean {
  return /env file .*not found/i.test(stderr) || /env file .*no such file or directory/i.test(stderr);
}

/** Why a render produced no model, in words safe to show (Compose diagnostics of an overlay are withheld). */
function renderFailureReason(result: RenderOutcome): string {
  return result.refusal ? result.refusal
    : result.timedOut ? 'docker compose config timed out'
      : result.withheld ? 'docker compose config failed; its diagnostics are withheld'
        : renderErrorLine(result.stderr) || `docker compose config exited with code ${result.code ?? 'unknown'}`;
}

function getComposeStallTimeoutMs(): number {
  const configured = Number(process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_COMPOSE_STALL_TIMEOUT_MS;
}

/**
 * Top-level `volumes.*.driver_opts.device` values from a rendered model.
 *
 * A named volume whose local driver binds a host directory carries its host
 * path here rather than in a service mount, so the pilot mapping check has to
 * read it from the same render. Read only to compare containment against the
 * managed trees; the values are never retained, logged, or quoted, because a
 * device can be interpolated from a decrypted env file.
 */
function volumeDeviceSources(parsed: unknown): string[] {
  const volumes = (parsed as { volumes?: unknown } | null)?.volumes;
  if (!volumes || typeof volumes !== 'object' || Array.isArray(volumes)) return [];
  const devices: string[] = [];
  for (const entry of Object.values(volumes as Record<string, unknown>)) {
    const opts = (entry as { driver_opts?: unknown } | null)?.driver_opts;
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) continue;
    const device = (opts as Record<string, unknown>).device;
    if (typeof device === 'string' && device !== '') devices.push(device);
  }
  return devices;
}

/**
 * ComposeService - local docker compose CLI execution.
 *
 * In the Distributed API model, remote node compose operations are handled
 * by the remote Sencho instance. This service only executes commands locally.
 */
/**
 * Evidence that a Compose mutation actually ran.
 *
 * Returned rather than inferred from a resolved promise because the recovery
 * path takes its Compose step as a callback: a caller that restores some other
 * way resolves identically, and binding the deployed pointer on that would
 * claim a workload nobody launched.
 */
export type ComposeMutationResult = { mutatedByCompose: true };

/**
 * The GitOps deploy tracking handle beginGitOpsDeploy opens: the generation
 * the deploy records against, the canonical operation id every write of that
 * operation shares (and that a failed deploy stamps on its error), and the
 * two terminal closures. Exported as a type only, so the mutation methods
 * and the stamping tests share one shape instead of mirroring it.
 */
export type GitOpsDeployHandle = {
  generationId: string;
  /**
   * The canonical operation id of the GitOps deploy this call opened. Every
   * write of this operation (start, binding, failure) shares it, and callers
   * that surface their own evidence of the deploy (the apply log line, the
   * GitApplyResult) carry it so the two records can be matched by id.
   */
  gitopsOperationId: string;
  bound: () => void;
  failed: (failureClass: 'pre_mutation' | 'post_mutation') => void;
};

/** The project a `down --volumes` acts on, as the guard needs it. */
interface DownProject {
  /** The project name Compose runs the down under. */
  projectName: string;
  /** The services the rendered project enables. */
  services: ReadonlySet<string>;
  /** Whether the down lists one-off `run` containers (`--remove-orphans` does). */
  removesOneOffs: boolean;
}

/** The up of a rollback: its rendered project, and the arguments that select its files. */
interface RecoveryUp {
  render: SharedRender;
  composeArgsPrefix: string[];
  overridePath: string;
  overlayDir?: string;
}

interface SecretMount {
  name: string;
  destination: string;
}

/**
 * The label Docker puts on a volume it created for a mount that named none.
 * Removing a container with its volumes deletes only such anonymous volumes;
 * a volume created by name is kept.
 */
const DOCKER_ANONYMOUS_VOLUME_LABEL = 'com.docker.volume.anonymous';

/** Compose's container labels the teardown and hook checks read. */
const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';
const COMPOSE_CONFIG_HASH_LABEL = 'com.docker.compose.config-hash';
const COMPOSE_ONEOFF_LABEL = 'com.docker.compose.oneoff';

/**
 * True when a secret volume could be one Docker created anonymously, the only
 * kind removing a container with its volumes deletes.
 *
 * The automatic label proves anonymity, but its absence proves nothing: Docker
 * daemons before the label existed created anonymous volumes with no labels at
 * all, and an upgrade preserves the stored metadata. Those volumes keep the
 * 64-hex name Docker generated for them, so a volume without the label stays a
 * candidate when its name has that shape. A volume created by name is never
 * removed with a container; the mount provenance check then clears a genuine
 * named 64-hex volume.
 */
function couldBeAnonymousVolume(
  name: string,
  labelsByName: ReadonlyMap<string, Record<string, string> | null>,
): boolean {
  const labels = labelsByName.get(name);
  if (labels && Object.prototype.hasOwnProperty.call(labels, DOCKER_ANONYMOUS_VOLUME_LABEL)) return true;
  return DOCKER_ANONYMOUS_VOLUME_NAME.test(name);
}

/**
 * Whether Compose's `down --volumes` removes an ordinary container of the
 * project with its volumes. Compose lists those containers by a present
 * config-hash label and, for a plain down, by `oneoff=False`; a one-off is
 * listed only when `--remove-orphans` is in effect. Orphans are left alone, or,
 * with `--remove-orphans`, removed but with their volumes kept.
 */
function downRemovesWithVolumes(labels: Record<string, string> | undefined, project: DownProject): boolean {
  // A hook runner and any container Compose did not create lack the hash and
  // are invisible to the per-service teardown.
  if (!labels?.[COMPOSE_CONFIG_HASH_LABEL]) return false;
  const service = labels[COMPOSE_SERVICE_LABEL];
  if (!service || !project.services.has(service)) return false;
  return project.removesOneOffs || labels[COMPOSE_ONEOFF_LABEL] === 'False';
}

/**
 * Compose reads `COMPOSE_REMOVE_ORPHANS` as the default of `down
 * --remove-orphans`, with the same loose boolean parsing as its other flags.
 * A down Sencho runs must model the value its child will actually get, or the
 * guard and the command disagree about which one-offs are removed.
 */
function envEnablesRemoveOrphans(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.COMPOSE_REMOVE_ORPHANS ?? '').trim().toLowerCase();
  // strconv.ParseBool plus Compose's own "y".
  return raw === 'y' || raw === '1' || raw === 't' || raw === 'true';
}

/** Which retained `pre_start` hook containers an operation removes with their volumes. */
type HookCleanupScope =
  | { kind: 'teardown' }
  | { kind: 'project-up' }
  | { kind: 'up'; services: ReadonlySet<string> };

/** True when `container`'s own create spec names `mount`'s volume at its path (a `volume` mount or a bind entry). */
function specNamesMount(container: Docker.ContainerInspectInfo, mount: SecretMount): boolean {
  const specMounts = container.HostConfig?.Mounts ?? [];
  const binds = container.HostConfig?.Binds ?? [];
  return specMounts.some((spec) => spec.Type === 'volume' && spec.Source === mount.name && samePath(spec.Target) === mount.destination)
    || binds.some((bind) => {
      const [source, target] = bind.split(':');
      return source === mount.name && samePath(target) === mount.destination;
    });
}

/** A container path as Docker reports it: `/token/` and `//token` are `/token`. */
function samePath(value: string | undefined): string {
  if (!value) return '';
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

export class ComposeService {
  private baseDir: string;
  private nodeId: number;

  constructor(nodeId?: number) {
    this.nodeId = nodeId ?? NodeRegistry.getInstance().getDefaultNodeId();
    this.baseDir = NodeRegistry.getInstance().getComposeDir(this.nodeId);
  }

  public static getInstance(nodeId?: number): ComposeService {
    return new ComposeService(nodeId);
  }

  /**
   * Build the authored `docker compose` argument list for a stack: the validated
   * multi-file deploy prefix (ordered `-f` files + `-p <stackName>` +
   * `--project-directory`) for a Git source with an applied multi-file spec, then
   * the Sencho Mesh override file last (highest `-f` precedence) when the stack is
   * opted into the mesh, then the action. Single-file / non-git stacks get no file
   * prefix, so docker compose's built-in discovery resolves the root compose.yaml,
   * byte-identical to the pre-multi-file behavior. The user's source files are
   * never mutated. Lifecycle commands (deploy, update, stop/start/restart/down)
   * route through this method, so they share one file prefix plus the mesh override.
   * Image scans (listStackImages) and the Compose Doctor (renderConfig) reuse the
   * same `authoredComposeFileArgs` prefix directly but intentionally omit the mesh
   * override, rendering the user's authored model without mesh injection.
   */
  /** Public wrapper for dual-arg assembly and recovery Compose invocations. */
  public async buildAuthoredComposeArgs(stackName: string, action: string[]): Promise<string[]> {
    return this.authoredComposeArgs(stackName, action);
  }

  /**
   * The refusal for `mutation` when it would stop or recreate the container that
   * carries this node's Docker API (Sencho itself or its socket proxy), else
   * null. Routes call this for a clean 409 before they take a lock; deploy,
   * update, stop/restart/down, and the service-scoped operations call it again
   * through `assertDockerEndpointSafe`. This includes
   * `composeUpWithRecoveryOverride`: a recovery up pins every service to its
   * rollback tag, which changes the config hash and recreates the protected
   * service even when the operation it compensates did not. Only `start` is not
   * guarded (it stops nothing).
   */
  public evaluateDockerEndpoint(
    stackName: string,
    mutation: EndpointMutation,
    stackDirOverride?: string,
    render: SharedRender = this.sharedRender(stackName, stackDirOverride),
  ): Promise<DockerEndpointRefusal | null> {
    return evaluateDockerEndpointGuard({
      nodeId: this.nodeId,
      stackName,
      mutation,
      probes: {
        renderConfig: async () => {
          const result = await render();
          if (result.rendered) return result.rendered;
          // The guard refuses what it cannot see, so say why the render failed. The
          // diagnostics are withheld for an overlay render (they quote secrets);
          // Sencho's own refusal names the file and the reason, so it is safe.
          throw new Error(renderFailureReason(result));
        },
        configHash: (service) => this.composeConfigHash(stackName, service, stackDirOverride),
        localImage: (imageRef) => this.localImageLookup(imageRef),
        composeVersion: () => this.composeVersion(),
      },
    });
  }

  private async assertDockerEndpointSafe(
    stackName: string,
    mutation: EndpointMutation,
    stackDirOverride?: string,
    render?: SharedRender,
  ): Promise<void> {
    let refusal: DockerEndpointRefusal | null;
    try {
      refusal = await this.evaluateDockerEndpoint(stackName, mutation, stackDirOverride, render);
    } catch (error) {
      // The guard's `config --hash` was refused by a data restore's fence
      // before Compose ran: the fence answers, not the guard.
      if (isDataRestoreFenceError(error)) throw error;
      // A guard that cannot run is not a pass. Raised as a refusal so callers
      // that tolerate other teardown failures (delete, template rollback) keep
      // the stack's files and records.
      console.error('[ComposeService] Docker endpoint check failed for %s:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      throw new DockerEndpointProtectedError({
        reason: 'unresolved',
        service: null,
        message: `Sencho could not verify that this operation keeps its Docker connection safe (${getErrorMessage(error, 'check failed')}), so it was not run.`,
      });
    }
    if (refusal) throw new DockerEndpointProtectedError(refusal);
  }

  /** A memoized render of the stack's authored model, for a caller that runs several checks on one operation. */
  public createSharedRender(stackName: string): SharedRender {
    return this.sharedRender(stackName);
  }

  /**
   * A memoized render for one operation: the stack's authored model, its
   * overlay, or the exact global flags of a rebuilt invocation (`composePrefix`).
   */
  private sharedRender(
    stackName: string,
    stackDirOverride?: string,
    composePrefix?: string[],
    noEnvResolution = false,
  ): SharedRender {
    let pending: Promise<RenderOutcome> | null = null;
    const opts: {
      stackDirOverride?: string;
      composePrefix?: string[];
      noEnvResolution?: boolean;
    } = {};
    if (stackDirOverride) opts.stackDirOverride = stackDirOverride;
    if (composePrefix) opts.composePrefix = composePrefix;
    if (noEnvResolution) opts.noEnvResolution = true;
    const configured = Object.keys(opts).length > 0 ? opts : undefined;
    return () => (pending ??= this.renderConfig(stackName, configured));
  }

  /**
   * The refusal when the model this operation will run reaches a volume that
   * holds a secret Sencho keeps on this node, else null. See
   * `preflight/secretVolumeUse.ts` for what counts. The stack Sencho recorded
   * as the secret's consumer is exempt. A render or Docker read that fails is
   * a refusal, because what cannot be seen cannot be promised. The labels
   * dry-run preview calls this too, so the preview answers what the run will.
   */
  public async evaluateSecretVolumeUse(
    stackName: string,
    render: SharedRender = this.sharedRender(stackName),
  ): Promise<string | null> {
    try {
      // Same scope as the Docker endpoint guard: a remote node's operation runs
      // on that node, which applies this check itself.
      if (NodeRegistry.getInstance().getNode(this.nodeId)?.type === 'remote') return null;
      if (isSecretVolumeExemptKind(DatabaseService.getInstance().getManagedStackKind(stackName))) return null;
      const result = await render();
      if (result.rendered === null) return secretVolumeUnverifiedMessage(stackName, renderFailureReason(result));
      const parsed: unknown = JSON.parse(result.rendered);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return secretVolumeUnverifiedMessage(stackName, 'the rendered configuration is not a model');
      }
      const model = parseEffectiveModel(parsed, stackName);
      const findings = evaluateSecretVolumeUse(model, await this.secretVolumeNodeFacts(model));
      return findings.length > 0 ? secretVolumeUseRefusalMessage(stackName, findings) : null;
    } catch (error) {
      console.error('[ComposeService] Secret volume check failed for %s:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      return secretVolumeUnverifiedMessage(stackName, getErrorMessage(error, 'check failed'));
    }
  }

  private async assertNoSecretVolumeUse(stackName: string, render?: SharedRender): Promise<void> {
    const refusal = await this.evaluateSecretVolumeUse(stackName, render);
    if (refusal) throw new SecretVolumeProtectedError(refusal);
  }

  /**
   * The refusal when the operation would remove a retained `pre_start` hook
   * container together with a secret volume it mounts anonymously, else null.
   *
   * The bundled Compose keeps a failed hook container for inspection and
   * removes it later with `RemoveVolumes: true`: `down` sweeps every hook of
   * the project whatever `--volumes` says, and `up` purges the hooks of a
   * service that has no running replica to survive the plan, then removes each
   * runner after a successful hook. A hook inherits its service container's
   * mounts, so a secret volume the service mounts anonymously reaches the hook
   * too, and the hook's volume removal deletes it.
   *
   * A teardown sweeps every hook in the project, including one whose service
   * retired or was disabled. An up only checks the enabled services it visits:
   * a hook of a service outside the model is an orphan, removed without its
   * volumes. The check is deliberately conservative for up: a retained hook
   * is refused even when a running replica might survive, because Compose can
   * still recreate that replica and purge the hook.
   */
  public async evaluateHookVolumeCleanup(
    stackName: string,
    cleanup: HookCleanupScope,
    render: SharedRender = this.sharedRender(stackName),
  ): Promise<string | null> {
    try {
      // Same scope as the other node-side guards: a remote node's operation
      // runs on that node, which applies this check itself.
      if (NodeRegistry.getInstance().getNode(this.nodeId)?.type === 'remote') return null;
      let result: Awaited<ReturnType<SharedRender>>;
      let projectNames: ReadonlySet<string> | null = null;
      let services: ReadonlySet<string> | null = null;
      try {
        result = await render();
      } catch (error) {
        if (cleanup.kind !== 'teardown') throw error;
        if (error instanceof ComposeExpansionRefusal || error instanceof SecretVolumeProtectedError) throw error;
        // The Compose CLI could not be spawned, so the project the teardown
        // would act on cannot be resolved. A retained hook of any project on
        // the node could be one this stack owns, so allow the teardown only
        // when the node has no hook container at all.
        let hooks: Docker.ContainerInfo[];
        try {
          hooks = await DockerController.getInstance(this.nodeId).getDocker().listContainers({
            all: true,
            filters: { label: [PRE_START_HOOK_FILTER] },
          });
        } catch (listError) {
          return this.hookCleanupUnreadable(stackName, listError);
        }
        if ((hooks ?? []).length === 0) return null;
        return 'Sencho could not spawn Compose to resolve the project of this stack, and a retained pre_start hook container exists on the node, so taking the stack down could delete a secret volume it holds. '
          + 'Fix the Compose configuration, or remove the retained hook container without deleting its volumes.';
      }
      // Sencho's own refusal of the Compose inputs is a refusal of the
      // operation itself, not a missing model: keep its type and wording so
      // the route maps it like every other lifecycle caller.
      if (result.refusal) throw new ComposeExpansionRefusal(result.refusal);
      if (result.rendered !== null) {
        const parsed: unknown = JSON.parse(result.rendered);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const model = parseEffectiveModel(parsed, stackName);
          projectNames = new Set([model.projectName]);
          services = new Set(model.services.map((service) => service.name));
        } else if (cleanup.kind !== 'teardown') {
          return secretVolumeUnverifiedMessage(stackName, 'the rendered configuration is not a model');
        }
      }
      if (projectNames === null) {
        if (cleanup.kind !== 'teardown') {
          // Up already refused an unreadable render in the deploy guard, which
          // runs first.
          return null;
        }
        // A teardown loads the project with fewer checks than `config` (it
        // discards service env files and skips environment resolution), so it
        // can still run under a project name the full render cannot report.
        // Resolve that name with the same loading rules, or refuse: the hook
        // sweep cannot be checked against an unknown project.
        const resolved = await this.downProjectName(stackName);
        if (resolved === null) {
          return 'Sencho could not resolve the Compose project of this stack, so it could not check that taking it down does not delete a secret volume, and the operation was not run. '
            + 'Fix the Compose configuration, then try again.';
        }
        projectNames = new Set([resolved]);
      }
      if (projectNames.size === 0) return null;

      const docker = DockerController.getInstance(this.nodeId).getDocker();
      const listed: Docker.ContainerInfo[] = [];
      try {
        for (const name of projectNames) {
          const projectContainers = await docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${name}`] } });
          listed.push(...projectContainers);
        }
      } catch (error) {
        return this.hookCleanupUnreadable(stackName, error);
      }
      const inScope = (container: Docker.ContainerInfo): boolean => {
        if (!isPreStartHookContainer(container.Labels)) return false;
        if (cleanup.kind === 'teardown') return true;
        const service = container.Labels?.[COMPOSE_SERVICE_LABEL];
        if (!service || !services?.has(service)) return false;
        return cleanup.kind === 'project-up' || cleanup.services.has(service);
      };
      const hooks = (listed ?? []).filter(
        (container) => inScope(container) && (container.Mounts ?? []).some((mount) => mount.Type === 'volume'),
      );
      // No hook has a volume to delete: the common case costs one container list.
      if (hooks.length === 0) return null;

      let labelledVolumeNames: Set<string>;
      const secretVolumeLabels = new Map<string, Record<string, string> | null>();
      try {
        const volumes = await docker.listVolumes({ filters: { label: [SECRET_VOLUME_LABEL] } });
        labelledVolumeNames = new Set();
        for (const volume of volumes?.Volumes ?? []) {
          labelledVolumeNames.add(volume.Name);
          secretVolumeLabels.set(volume.Name, volume.Labels ?? null);
        }
      } catch (error) {
        return this.hookCleanupUnreadable(stackName, error);
      }
      const isSecretName = (name: string): boolean => isReservedSecretVolumeName(name) || labelledVolumeNames.has(name);
      const couldBeAnonymous = (name: string): boolean => couldBeAnonymousVolume(name, secretVolumeLabels);
      const unreadable = (error: unknown): SecretVolumeProtectedError => (
        new SecretVolumeProtectedError(this.hookCleanupUnreadable(stackName, error))
      );
      for (const hook of hooks) {
        const mounts: SecretMount[] = (hook.Mounts ?? [])
          .filter((mount) => mount.Type === 'volume' && typeof mount.Name === 'string'
            && isSecretName(mount.Name) && couldBeAnonymous(mount.Name))
          .map((mount) => ({ name: mount.Name as string, destination: samePath(mount.Destination) }));
        if (mounts.length === 0) continue;
        let info: Docker.ContainerInspectInfo;
        try {
          info = await docker.getContainer(hook.Id).inspect();
        } catch (error) {
          // Gone since the listing: Docker has nothing of it left to remove.
          if ((error as { statusCode?: number })?.statusCode === 404) continue;
          return this.hookCleanupUnreadable(stackName, error);
        }
        for (const mount of mounts) {
          if (!(await this.mountIsNamed(docker, info, mount, new Set([hook.Id]), unreadable))) {
            return 'A retained pre_start hook container of this stack holds a secret Sencho keeps on this node in a volume it mounts without naming it, '
              + 'which Compose deletes when it cleans up hook containers, so the operation was not run. '
              + 'Remove the retained hook container without deleting its volumes, or mount the secret volume by name.';
          }
        }
      }
      return null;
    } catch (error) {
      if (error instanceof ComposeExpansionRefusal) throw error;
      if (error instanceof SecretVolumeProtectedError) return error.message;
      console.error('[ComposeService] Secret hook cleanup check failed for %s:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      return this.hookCleanupUnreadable(stackName, error);
    }
  }

  private hookCleanupUnreadable(stackName: string, error: unknown): string {
    console.warn('[ComposeService] Could not check hook containers of %s for secret volumes:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    return 'Sencho could not read the hook containers of this stack to check that cleaning them up does not delete a secret volume, so the operation was not run. '
      + 'Check the Docker connection and try again, or remove the retained hook container without deleting its volumes.';
  }

  /**
   * The Compose project name a teardown will run under when the full render
   * cannot produce a model. Compose's down loads the project with service env
   * files discarded and environment resolution off, so a service `env_file`
   * the full render rejects does not stop it. `config --no-env-resolution`
   * applies the same loading rules and still reports the top-level name and the
   * `-p` pin. Null when even that load fails; the caller then refuses, because
   * the hook sweep cannot be checked against an unknown project.
   */
  private async downProjectName(stackName: string): Promise<string | null> {
    try {
      const args = await this.authoredComposeArgs(stackName, ['config', '--format', 'json', '--no-env-resolution']);
      const stdout = await this.captureCompose(args.slice(1), path.join(this.baseDir, stackName));
      const parsed: unknown = JSON.parse(stdout);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parseEffectiveModel(parsed, stackName).projectName;
    } catch (error) {
      if (error instanceof ComposeExpansionRefusal) throw error;
      console.warn(
        '[ComposeService] Could not resolve the Compose project of %s for the teardown check:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return null;
    }
  }

  private async assertNoHookVolumeCleanup(
    stackName: string,
    cleanup: HookCleanupScope,
    render: SharedRender,
  ): Promise<void> {
    const refusal = await this.evaluateHookVolumeCleanup(stackName, cleanup, render);
    if (refusal) throw new SecretVolumeProtectedError(refusal);
  }

  /**
   * Refuse an `up` that would replace another stack's container. The
   * project is the one Compose resolves from the authored invocation, and the
   * containers it belongs to are identified by the project plus working-dir and
   * config-file labels, never by the authored name alone. A name Sencho cannot
   * work out from the files is read from the render, and an `up` with neither is
   * refused: Compose would still choose a project. Answers the project it
   * checked, spelled as the container label is.
   */
  public async assertUpProjectClaimSafe(
    stackName: string,
    render: SharedRender = this.sharedRender(stackName),
  ): Promise<string> {
    const project = await this.claimedProjectName(stackName, render);
    if (!project) throw this.unreadableProjectRefusal(stackName);
    await this.assertProjectClaimForUp(stackName, project);
    return normalizeComposeProjectName(project);
  }

  /** The project the stack's live files select, or null when Sencho cannot work it out. */
  private async authoredProjectName(stackName: string): Promise<string | null> {
    try {
      const identity = await readComposeProjectIdentity(stackName, this.nodeId);
      return identity.unknown ? null : identity.project;
    } catch {
      return null;
    }
  }

  /** The project the stack's live files select, or else the one Compose renders. */
  private async claimedProjectName(stackName: string, render: SharedRender): Promise<string | null> {
    return await this.authoredProjectName(stackName) ?? this.renderedProjectName(stackName, render);
  }

  private unreadableProjectRefusal(stackName: string): ComposeProjectClaimError {
    return new ComposeProjectClaimError(
      `Sencho cannot run this operation on "${stackName}" because it could not read which Compose project these files select. `
      + 'Nothing was started or replaced; check that the files render, then try again.',
    );
  }

  /**
   * The same refusal for the project an exact invocation renders: a recovery up
   * runs a captured one, and a deploy from a decrypt overlay reads decrypted
   * values, so an encrypted name counts. `overlayDir` marks a render of
   * decrypted files: when that one cannot be read the up is refused, because
   * the live files cannot stand in for decrypted ones. Without an overlay the
   * live files decide then. Answers the project it checked. `rollback` words the
   * refusal for a recovery up, see `upProjectClaim`.
   */
  private async assertRenderedUpProjectClaimSafe(
    stackName: string,
    render: SharedRender,
    overlayDir?: string,
    rollback = false,
  ): Promise<string> {
    const project = await this.renderedProjectName(stackName, render)
      ?? (overlayDir === undefined ? normalizeComposeProjectName(await this.authoredProjectName(stackName) ?? '') : '');
    if (!project) throw this.unreadableProjectRefusal(stackName);
    const hideDetails = overlayDir !== undefined && !(await this.isPublicProjectName(stackName, project));
    await this.assertProjectClaimForUp(stackName, project, { hideDetails, rollback });
    return project;
  }

  /**
   * The check an overlay deploy adds to the live-file one. It renders the argv
   * the `up` will run (every layer that can set the project name, and the same
   * `-p` pin), because a render of a different file set can name a different
   * project.
   */
  private async assertOverlayUpProjectClaimSafe(
    stackName: string,
    overlayDir: string,
    pinsComposeFiles: boolean,
  ): Promise<string> {
    const prefix = await this.authoredComposeArgs(stackName, [], overlayDir, true);
    // A digest-pinned up also names the root file and override.
    if (pinsComposeFiles) await this.ensureExplicitComposeFiles(stackName, prefix, true);
    const render = this.sharedRender(stackName, overlayDir, prefix);
    return this.assertRenderedUpProjectClaimSafe(stackName, render, overlayDir);
  }

  /**
   * The Compose project an `up` of this stack's files selects, spelled as the
   * container label is, or null when it cannot be read. With `overlayDir` the
   * files are the decrypted ones, so the name may be a secret: it is for
   * matching containers only, never for a message, a log or a record.
   */
  public async readSelectedProject(stackName: string, overlayDir?: string): Promise<string | null> {
    const prefix = overlayDir ? await this.authoredComposeArgs(stackName, [], overlayDir, true) : undefined;
    const rendered = await this.renderedProjectName(stackName, this.sharedRender(stackName, overlayDir, prefix));
    // The live files cannot stand in for decrypted ones.
    if (rendered || overlayDir) return rendered;
    const identity = await readComposeProjectIdentity(stackName, this.nodeId);
    return identity.unknown ? null : identity.project;
  }

  /**
   * The names of the volumes the stack's current files use, or null when they do
   * not render. With `overlayDir` they can hold a secret, as the project name can.
   */
  public async readVolumeNames(stackName: string, overlayDir?: string): Promise<ReadonlySet<string> | null> {
    const prefix = overlayDir ? await this.authoredComposeArgs(stackName, [], overlayDir, true) : undefined;
    try {
      const { rendered } = await this.sharedRender(stackName, overlayDir, prefix)();
      if (rendered === null) return null;
      const { volumes } = JSON.parse(rendered) as { volumes?: Record<string, { name?: string } | null> };
      return new Set(Object.values(volumes ?? {}).flatMap((volume) => volume?.name ?? []));
    } catch {
      // The error can quote a decrypted value, so its text is not logged.
      console.warn('[ComposeService] Could not read the volumes of "%s"', sanitizeForLog(stackName));
      return null;
    }
  }

  /**
   * The claim check of a deploy. The live files of an overlay deploy hold
   * ciphertext, so a name they do not give is not looked for in their render:
   * the check of what its own up would run decides. Answers the project the up
   * acts on.
   */
  private async assertDeployProjectClaimSafe(
    stackName: string,
    ctx: DeployInvocationContext | undefined,
    render?: SharedRender,
  ): Promise<string> {
    if (!ctx?.overlayDir) return this.assertUpProjectClaimSafe(stackName, render);
    const authored = await this.authoredProjectName(stackName);
    if (authored) await this.assertProjectClaimForUp(stackName, authored);
    return this.assertOverlayUpProjectClaimSafe(
      stackName,
      ctx.overlayDir,
      Object.keys(ctx.digestPins ?? {}).length > 0,
    );
  }

  /**
   * Fetch and build what an `up` would, as a step of its own, so the claim check
   * that follows runs after the slow part. Compose decides what that is: the step
   * is the same `up` with `imageStepOverride` as one more file. Returns the flags
   * that keep the real `up` from fetching or building anything itself.
   */
  private async acquireImagesForUp(
    stackName: string,
    upArgs: readonly string[],
    stackDir: string,
    ws: WebSocket | undefined,
    env: Record<string, string | undefined>,
    keepImages: readonly string[] = [],
  ): Promise<string[]> {
    const upAt = upArgs.lastIndexOf('up');
    const prefix = upArgs.slice(0, upAt);
    const pullFlags = upArgs.includes('--pull', upAt) ? ['--pull', 'never'] : [];
    const marker = `sencho-image-step-${randomUUID()}`;
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), DIGEST_PIN_TEMP_PREFIX));
    try {
      const file = path.join(dir, 'image-step.json');
      await fs.promises.writeFile(file, imageStepOverride(marker, keepImages), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      // A `-f` list cannot stand in for COMPOSE_FILE: Compose then leaves out the
      // `.env` of the stack when the first file is elsewhere.
      const selected = prefix.includes('-f') ? null
        : await composeFileVariable({ cwd: stackDir, invocation: prefix, env: (name) => env[name] });
      if (!selected) {
        await this.ensureExplicitComposeFiles(stackName, prefix, true);
        prefix.push('-f', file);
      }
      await this.execute(
        'docker', [...prefix, 'up', '--no-start', '--no-recreate', ...pullFlags], stackDir, ws, true,
        selected ? { ...env, COMPOSE_FILE: `${selected.files}${selected.separator}${file}`, COMPOSE_PATH_SEPARATOR: selected.separator } : env,
        getComposeStallTimeoutMs(), undefined, undefined,
        // With `COMPOSE_PROGRESS=json` the message is in a JSON string, with its quotes escaped.
        new RegExp(`external volume \\\\?"${marker}\\\\?" not found`),
      );
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    return [...(pullFlags.length > 0 ? [] : ['--pull', 'never']), '--no-build'];
  }

  /** Whether a project name can be repeated: the stack's own name or the one the live files give. */
  private async isPublicProjectName(stackName: string, project: string): Promise<boolean> {
    if (project === normalizeComposeProjectName(stackName)) return true;
    const authored = await this.authoredProjectName(stackName);
    return !!authored && normalizeComposeProjectName(authored) === project;
  }

  /** The normalized project name a render of the invocation pins, or null when it cannot be read. */
  private async renderedProjectName(stackName: string, render: SharedRender): Promise<string | null> {
    let result: RenderOutcome;
    try {
      result = await render();
    } catch {
      // The render may run against a decrypt overlay, so its error text is not
      // logged.
      console.warn('[ComposeService] Could not render "%s" to read its Compose project', sanitizeForLog(stackName));
      return null;
    }
    if (result.rendered === null) {
      console.warn('[ComposeService] Could not render "%s" to read its Compose project: %s', sanitizeForLog(stackName), sanitizeForLog(renderFailureReason(result)));
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.rendered);
    } catch {
      // Fixed phrases only here and below: the output may hold decrypted values.
      console.warn('[ComposeService] Could not read the Compose project of "%s": the render output is not JSON', sanitizeForLog(stackName));
      return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn('[ComposeService] Could not read the Compose project of "%s": the render output is not a Compose model', sanitizeForLog(stackName));
      return null;
    }
    return normalizeComposeProjectName(parseEffectiveModel(parsed, stackName).projectName) || null;
  }

  /**
   * `hideDetails` is for a name that may come from decrypted values. The claim's
   * reason and remedy quote the name, or folders and containers named after it,
   * and this message is logged and stored, so neither is repeated.
   */
  private async assertProjectClaimForUp(
    stackName: string,
    project: string,
    { hideDetails = false, rollback = false }: { hideDetails?: boolean; rollback?: boolean } = {},
  ): Promise<void> {
    const docker = DockerController.getInstance(this.nodeId);
    const claim = await (rollback ? docker.upProjectClaim(stackName, project, { rollback }) : docker.upProjectClaim(stackName, project));
    if (!claim.safe) {
      // A decrypt folder refusal names no project or folder path, so its cause
      // can be told even when the name has to stay hidden. Only a missing
      // record is cleared by removing containers.
      if (hideDetails && claim.decryptFolder === 'unrecorded') {
        throw new ComposeProjectClaimError(
          `Sencho cannot run this operation on "${stackName}" because ${claim.reason}${containerIdsNote(claim.containerIds)}. `
          + `Nothing was started or replaced; check that they do not belong to a second Sencho installation on this Docker host with a stack named "${stackName}", `
          + 'and if they are this stack\'s own, remove them on the host with `docker rm -f <container id>` (named volumes are kept; data inside the containers and in anonymous volumes is lost), '
          + 'because Stop and Take down cannot reach a project name that comes from an encrypted value, then try again. '
          + 'The name is not shown for that reason.',
        );
      }
      if (hideDetails && claim.decryptFolder === 'unverified') {
        throw new ComposeProjectClaimError(
          `Sencho cannot run this operation on "${stackName}" because ${claim.reason}. `
          + `Nothing was started or replaced; ${claim.remedy}, then try again. `
          + 'The project name is not shown because it can come from encrypted values.',
        );
      }
      if (hideDetails) {
        throw new ComposeProjectClaimError(
          `Sencho cannot run this operation on "${stackName}" because it could not confirm that the Compose project these files select belongs to this stack alone. `
          + 'Nothing was started or replaced; check the project name the Git inputs set (name: or COMPOSE_PROJECT_NAME) and the other containers and stacks on this node, then try again. '
          + 'The name and the other folder are not shown because they can come from encrypted values.',
        );
      }
      throw new ComposeProjectClaimError(
        `Sencho cannot run this operation on "${stackName}" because ${claim.reason ?? 'its Compose project is not established'}${containerIdsNote(claim.containerIds)}. `
        + `Nothing was started or replaced; ${claim.remedy ?? 'fix that'}, then try again.`,
      );
    }
    await DockerController.getInstance(this.nodeId).recordStackComposeFile(stackName);
  }

  /**
   * Refuse a stack-scoped container action whose Compose project is claimed by
   * another stack. Take down, restart and stop address a whole Compose project,
   * so a project two folders both declare would act on the other folder's
   * containers wherever they run. The check resolves the project from the same
   * authored invocation Compose uses and applies the teardown claim rule.
   *
   * A stack whose project neither the files nor the render give is refused: an
   * unknown project cannot be shown to exclude another stack's containers.
   * `requireVolumeAttribution` adds the volume-bearing rule for a take down
   * that removes volumes, so the refusal happens before anything is stopped.
   * `confirmed` is the operator's answer for a take down (see
   * `teardownProjectClaim`); the confirmed containers of the project are returned.
   */
  public async assertStackActionProjectClaimSafe(
    stackName: string,
    action: 'take down' | 'restart' | 'stop',
    options: { requireVolumeAttribution?: boolean; confirmed?: ReadonlySet<string> } = {},
    render: SharedRender = this.sharedRender(stackName),
  ): Promise<string[]> {
    const project = await this.claimedProjectName(stackName, render);
    if (!project) {
      throw new ComposeProjectClaimError(
        `Sencho cannot ${action} "${stackName}" because its Compose identity could not be read. `
        + 'Nothing was stopped; fix the stack\'s Compose file and .env, then try again.',
      );
    }
    const claim = await DockerController.getInstance(this.nodeId).teardownProjectClaim(
      stackName,
      project,
      options,
    );
    if (!claim.safe) {
      const nextStep = claim.remedy ?? 'fix the cause';
      throw new ComposeProjectClaimError(
        `Sencho cannot ${action} "${stackName}" because ${claim.reason ?? 'its Compose project is not established'}${containerIdsNote(claim.containerIds)}. `
        + `Nothing was stopped; ${nextStep}, then try again.`,
        claim.confirm,
      );
    }
    return claim.accepted ?? [];
  }

  /**
   * The volumes a delete with volumes may remove, read before the take down (see
   * `DockerController.stackVolumeNames`). Every profile counts, because the take
   * down reaches only the active ones. A model that cannot be read gives none:
   * the cleanup then keeps what it cannot show is the stack's.
   */
  public async stackVolumeNames(stackName: string): Promise<ReadonlySet<string>> {
    for (const opts of [{ allProfiles: true }, undefined]) {
      try {
        const { rendered } = await this.renderConfig(stackName, opts);
        if (rendered === null) continue;
        const model = parseEffectiveModel(JSON.parse(rendered), stackName);
        return await DockerController.getInstance(this.nodeId).stackVolumeNames(stackName, Object.values(model.volumes));
      } catch (error) {
        console.warn('[ComposeService] Could not read the volumes of %s before its delete:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      }
    }
    return new Set();
  }

  /**
   * The node facts the secret volume evaluator needs: one label-filtered
   * volume list, plus the container list only when the model names a
   * container with `volumes_from` or `pid`.
   */
  private async secretVolumeNodeFacts(model: EffectiveModel): Promise<SecretVolumeNodeFacts> {
    const docker = DockerController.getInstance(this.nodeId).getDocker();
    const listed = await docker.listVolumes({ filters: { label: [SECRET_VOLUME_LABEL] } });
    const labelledVolumeNames = new Set(
      (listed?.Volumes ?? []).map((volume) => volume.Name).filter((name): name is string => typeof name === 'string' && name !== ''),
    );
    if (!modelReferencesContainers(model)) return { labelledVolumeNames, consumers: null };
    const secretNames = new Set([...labelledVolumeNames, ...secretVolumeNames()]);
    const containers = await docker.listContainers({ all: true });
    const consumers: SecretConsumerContainer[] = containers
      .filter((container) => (container.Mounts ?? []).some(
        (mount) => mount.Type === 'volume' && typeof mount.Name === 'string' && secretNames.has(mount.Name),
      ))
      .map((container) => ({ id: container.Id, names: (container.Names ?? []).map((name) => name.replace(/^\//, '')) }));
    return { labelledVolumeNames, consumers };
  }

  /**
   * Refuse a `down --volumes` of a stack that declares a recovery repository
   * volume. Compose removes every non-external volume a stack declares, so the
   * repository would go with it; see `RecoveryVolumeProtectedError`. An external
   * declaration is refused too, which is stricter than Compose needs and fails
   * safe. Runs on the node that owns the volume, so a hub request relayed over the
   * node proxy or a Pilot tunnel reaches the same check.
   *
   * Any render that does not produce a model refuses, a non-zero exit included:
   * `down` loads the project with fewer checks than `config` (it does not resolve
   * service `env_file:` entries or enforce required interpolation), so a project
   * `config` rejects can still be one `down --volumes` removes volumes from. Removing what cannot be seen is not a pass.
   * Callers that must still tear such a stack down do it without removing volumes.
   * The exception is an input Sencho refused to hand to Compose: that throws
   * `ComposeExpansionRefusal` instead, because the same guard refuses the down
   * without volumes too.
   *
   * A secret volume is refused too (`SecretVolumeProtectedError`), whether the
   * stack's declaration shows it (reserved name, authored label) or only the
   * Docker volume of that name carries the label, and whether it is declared or
   * a container the down removes with its volumes mounts it anonymously,
   * directly or through `volumes_from`; a label or container read that fails
   * refuses. The stack Sencho recorded as the secret's consumer may declare it,
   * but only as `external` and mounted by name, which Compose never removes.
   * See `assertNoSecretVolumeRemoval`.
   *
   * `down.removesOneOffs` says whether the down lists one-off `run` containers
   * with its volumes (`--remove-orphans` does).
   */
  private async assertNoRecoveryVolumeRemoval(
    stackName: string,
    down: { removesOneOffs: boolean },
    render: SharedRender = this.sharedRender(stackName),
  ): Promise<void> {
    let declaredVolumes: EffResource[] | null = null;
    let projectName = stackName;
    let services = new Set<string>();
    try {
      const result = await render();
      // Sencho's own refusal says why the volumes cannot be read, which is a
      // different answer from "they could not be checked": name the refused
      // input instead of the generic unverified-volumes wording.
      if (result.refusal) throw new ComposeExpansionRefusal(result.refusal);
      if (result.rendered !== null) {
        const parsed: unknown = JSON.parse(result.rendered);
        // The model parser tolerates anything and returns an empty model, which
        // would read as "declares nothing"; only an object is a model.
        const volumesField = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).volumes
          : null;
        const volumesReadable = volumesField === undefined
          || (volumesField !== null && typeof volumesField === 'object' && !Array.isArray(volumesField));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && volumesReadable) {
          const model = parseEffectiveModel(parsed, stackName);
          declaredVolumes = Object.values(model.volumes);
          projectName = model.projectName;
          services = new Set(model.services.map((service) => service.name));
        } else {
          console.warn('[ComposeService] The render of %s was not a model, or its volume set was unreadable, so its volumes cannot be checked for the recovery repository.', sanitizeForLog(stackName));
        }
      } else {
        console.warn(
          '[ComposeService] The render of %s gave no model for the recovery repository check (timed out: %s, exit: %s): %s',
          sanitizeForLog(stackName), result.timedOut, String(result.code), sanitizeForLog(renderErrorLine(result.stderr)),
        );
      }
    } catch (error) {
      if (error instanceof ComposeExpansionRefusal) throw error;
      // A data restore's fence refused the render: the fence answers for the
      // down, not "its volumes could not be verified".
      if (isDataRestoreFenceError(error)) throw error;
      console.warn('[ComposeService] Could not read the volumes of %s for the recovery repository check:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    }
    if (declaredVolumes === null) throw new RecoveryVolumeProtectedError(recoveryVolumeUnverifiedMessage());
    const self = SelfIdentityService.getInstance();
    if (recoveryVolumeNamesIn(declaredVolumes.map((volume) => volume.name), (name) => self.isRecoveryVolume(name)).length > 0) {
      throw new RecoveryVolumeProtectedError(recoveryVolumeRefusalMessage());
    }
    await this.assertNoSecretVolumeRemoval(stackName, { projectName, services, removesOneOffs: down.removesOneOffs }, declaredVolumes);
  }

  /**
   * The secret half of the `down --volumes` guard, over both kinds of volume
   * `down --volumes` removes.
   *
   * Declared volumes: a stack that is not the secret's recorded consumer is
   * refused when it declares a secret volume at all, external or not, exactly
   * as its deploy is refused. The consumer is refused only when it declares
   * one that is not `external`, because that is the declaration Compose
   * removes.
   *
   * Anonymous volumes: removing a container with its volumes also removes
   * every volume it mounted without naming it, whatever the stack's file now
   * says, so each container the down removes with its volumes is checked for a
   * secret volume mounted that way. The consumer gets no exemption here: an
   * anonymous mount is exactly what the removal deletes.
   *
   * A volume or container read that fails refuses.
   */
  private async assertNoSecretVolumeRemoval(stackName: string, project: DownProject, declaredVolumes: readonly EffResource[]): Promise<void> {
    let docker: Docker;
    let labelledVolumeNames: Set<string>;
    const secretVolumeLabels = new Map<string, Record<string, string> | null>();
    try {
      docker = DockerController.getInstance(this.nodeId).getDocker();
      const listed = await docker.listVolumes({ filters: { label: [SECRET_VOLUME_LABEL] } });
      labelledVolumeNames = new Set();
      for (const volume of listed?.Volumes ?? []) {
        labelledVolumeNames.add(volume.Name);
        // null when the daemon reports none; the name fallback then applies.
        secretVolumeLabels.set(volume.Name, volume.Labels ?? null);
      }
    } catch (error) {
      console.warn('[ComposeService] Could not read the volume labels of this node for the secret volume check of %s:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      throw new SecretVolumeProtectedError(
        'Sencho could not read the volumes on this node to check that this stack does not reach a secret volume, so its volumes were not removed. '
        + 'Check the Docker connection and try again, or run the operation without removing volumes.',
      );
    }
    const isSecretName = (name: string): boolean => isReservedSecretVolumeName(name) || labelledVolumeNames.has(name);
    const secret = declaredVolumes.filter((volume) => isSecretName(volume.name) || volume.hasSecretLabel === true);
    if (secret.length > 0) {
      const isConsumer = isSecretVolumeExemptKind(DatabaseService.getInstance().getManagedStackKind(stackName));
      if (!isConsumer || !secret.every((volume) => volume.external)) {
        throw new SecretVolumeProtectedError(
          'This stack declares a volume that holds, or is reserved for, a secret Sencho keeps on this node, so its volumes were not removed. '
          + 'Run the operation without removing volumes, or rename that volume or remove its io.sencho.secret label first. '
          + 'The stack that consumes the secret must declare the volume as external.',
        );
      }
    }
    const couldBeAnonymous = (name: string): boolean => couldBeAnonymousVolume(name, secretVolumeLabels);
    if (await this.mountsSecretVolumeAnonymously(docker, stackName, project, isSecretName, couldBeAnonymous)) {
      throw new SecretVolumeProtectedError(
        'A container of this stack holds a secret Sencho keeps on this node in a volume it mounts without naming it, which removing volumes would delete, so its volumes were not removed. '
        + 'Run the operation without removing volumes.',
      );
    }
  }

  /**
   * True when a container the down removes with its volumes mounts a secret
   * volume anonymously, the mount Docker deletes with the container.
   *
   * Which containers: see `downRemovesWithVolumes`. They are looked up under
   * the project name the render gives, which is the one Compose runs the down
   * under and can differ from the stack name.
   *
   * Which mounts: only a secret volume Docker could have created anonymously
   * (`couldBeAnonymousVolume`) is checked. A volume created by name is kept
   * when its container is removed, so its mount cannot lose the secret and its
   * provenance does not matter. For a possibly-anonymous volume, Docker keeps
   * a mount whose spec names its volume. A mount counts as named when the
   * container's own create spec names the volume at that path, or when it came
   * through `volumes_from` from a container whose same mount is named, since
   * Docker copies the donor's spec. Anything else is taken as anonymous.
   *
   * Throws `SecretVolumeProtectedError` when a container that is still present
   * cannot be read, or a donor it inherits a possibly-anonymous secret mount
   * from cannot be read; a holder gone since the listing is skipped.
   */
  private async mountsSecretVolumeAnonymously(
    docker: Docker,
    stackName: string,
    project: DownProject,
    isSecretName: (name: string) => boolean,
    couldBeAnonymous: (name: string) => boolean,
  ): Promise<boolean> {
    const unreadable = (error: unknown): SecretVolumeProtectedError => {
      console.warn('[ComposeService] Could not read the containers of %s for the secret volume check:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      return new SecretVolumeProtectedError(
        'Sencho could not read the containers of this stack to check that removing its volumes does not delete a secret volume, so its volumes were not removed. '
        + 'Check the Docker connection and try again, or run the operation without removing volumes.',
      );
    };
    let listed: Docker.ContainerInfo[];
    try {
      listed = await docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${project.projectName}`] } });
    } catch (error) {
      throw unreadable(error);
    }
    const holders: Array<{ id: string; mounts: SecretMount[] }> = [];
    for (const container of listed ?? []) {
      if (!downRemovesWithVolumes(container.Labels, project)) continue;
      const mounts = (container.Mounts ?? [])
        .filter((mount) => mount.Type === 'volume' && typeof mount.Name === 'string'
          && isSecretName(mount.Name) && couldBeAnonymous(mount.Name))
        .map((mount) => ({ name: mount.Name as string, destination: samePath(mount.Destination) }));
      if (mounts.length > 0) holders.push({ id: container.Id, mounts });
    }
    for (const holder of holders) {
      let info: Docker.ContainerInspectInfo;
      try {
        info = await docker.getContainer(holder.id).inspect();
      } catch (error) {
        // Gone since the listing: Docker has nothing of it left to remove.
        if ((error as { statusCode?: number })?.statusCode === 404) continue;
        throw unreadable(error);
      }
      for (const mount of holder.mounts) {
        if (!(await this.mountIsNamed(docker, info, mount, new Set([holder.id]), unreadable))) return true;
      }
    }
    return false;
  }

  /**
   * True when `container`'s mount of a possibly-anonymous `mount.name` at
   * `mount.destination` is named in its own spec, or was inherited through
   * `volumes_from` from a container whose same mount is named, followed through
   * chains of donors. A donor that cannot be read, or is gone, throws: the spec
   * the mount was copied from is then unknown, and unknown is not a pass.
   */
  private async mountIsNamed(
    docker: Docker,
    container: Docker.ContainerInspectInfo,
    mount: SecretMount,
    seen: Set<string>,
    unreadable: (error: unknown) => SecretVolumeProtectedError,
  ): Promise<boolean> {
    if (specNamesMount(container, mount)) return true;
    for (const entry of container.HostConfig?.VolumesFrom ?? []) {
      // `container[:mode]`; a container name or id never holds a colon.
      const ref = entry.split(':')[0];
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      let donor: Docker.ContainerInspectInfo;
      try {
        donor = await docker.getContainer(ref).inspect();
      } catch (error) {
        throw unreadable(error);
      }
      // The same donor reached again under its id rather than its name.
      if (donor.Id && donor.Id !== ref) {
        if (seen.has(donor.Id)) continue;
        seen.add(donor.Id);
      }
      const provides = (donor.Mounts ?? []).some((own) => own.Type === 'volume' && own.Name === mount.name && samePath(own.Destination) === mount.destination);
      if (provides && await this.mountIsNamed(docker, donor, mount, seen, unreadable)) return true;
    }
    return false;
  }

  /** The local image id behind `imageRef`, unknown when it cannot be inspected (Compose would then pull). */
  private async localImageLookup(imageRef: string): Promise<LocalImageLookup> {
    try {
      const info = await DockerController.getInstance(this.nodeId).getDocker().getImage(imageRef).inspect();
      return info.Id ? { state: 'id', id: info.Id } : { state: 'unknown' };
    } catch (error) {
      console.warn('[ComposeService] image %s not inspectable for the Docker endpoint guard:', sanitizeForLog(imageRef), sanitizeForLog(getErrorMessage(error, 'unknown')));
      return { state: 'unknown' };
    }
  }

  /** The hash Compose would assign `service` now; null when it cannot be computed. */
  private async composeConfigHash(stackName: string, service: string, stackDirOverride?: string): Promise<string | null> {
    try {
      const args = await this.authoredComposeArgs(stackName, ['config', `--hash=${service}`], stackDirOverride);
      const cwd = stackDirOverride ?? path.join(this.baseDir, stackName);
      const stdout = await this.captureCompose(args.slice(1), cwd);
      for (const line of stdout.split('\n')) {
        const [name, hash] = line.trim().split(/\s+/);
        if (name === service && hash) return hash;
      }
      return null;
    } catch (error) {
      // A file the render names is under a data restore's fence: that is the
      // answer, not a hash the guard could not compute.
      if (isDataRestoreFenceError(error)) throw error;
      // A decrypt overlay holds plaintext secrets, which Compose can quote.
      const reason = stackDirOverride ? WITHHELD_DECRYPTED_COMPOSE_OUTPUT : getErrorMessage(error, 'unknown');
      console.warn('[ComposeService] config hash for %s/%s unavailable:', sanitizeForLog(stackName), sanitizeForLog(service), sanitizeForLog(reason));
      return null;
    }
  }

  /**
   * The `docker compose` version that runs deploys on this node, which the
   * endpoint guard compares with the version label of a container it would
   * otherwise call unchanged; null when it cannot be read. The same binary is
   * spawned as for a deploy, so a bundle, wrapper, or PATH difference is seen.
   */
  public async composeVersion(): Promise<string | null> {
    try {
      const stdout = await this.captureCompose(['version', '--short'], this.baseDir, COMPOSE_VERSION_PROBE_TIMEOUT_MS);
      return stdout.trim() || null;
    } catch (error) {
      console.warn('[ComposeService] compose version unavailable:', sanitizeForLog(getErrorMessage(error, 'unknown')));
      return null;
    }
  }

  /**
   * Explain, in the live deploy output, that containers another `docker compose`
   * version created can be recreated even though nothing changed. Written just
   * before Compose runs `up`, after the endpoint guard has allowed the
   * operation. Best-effort and bounded: a failure or timeout writes nothing and
   * never delays the operation past the caps.
   */
  private async noteComposeVersionSkew(
    stackName: string,
    operation: 'deploy' | 'update',
    sendOutput: (data: string) => void,
  ): Promise<void> {
    try {
      const listed = await withTimeout(
        listNodeContainers(this.nodeId, stackName),
        COMPOSE_VERSION_PROBE_TIMEOUT_MS,
        'compose version notice container list',
      );
      // Nothing to explain for a first deploy, and no reason to probe the
      // version when no container exists to be recreated.
      if (listed.stack.length === 0) return;
      const running = await withTimeout(
        this.composeVersion(),
        COMPOSE_VERSION_PROBE_TIMEOUT_MS,
        'compose version notice probe',
      );
      const containers: ComposeVersionContainer[] = listed.stack
        .map(container => composeVersionContainerFromLabels(container.Labels));
      const skew = findComposeVersionSkew(containers, running);
      if (!skew || skew.services.length === 0) return;
      const possessive = skew.services.length === 1 ? 'its' : 'their';
      sendOutput(
        `=== Docker Compose ${skew.runningVersion} runs this ${operation}; ${describeComposeVersionSkew(skew)}, `
        + `and can be recreated even if ${possessive} configuration is unchanged ===\n`,
      );
    } catch (error) {
      // A notice must never fail or delay the deploy it explains.
      console.warn(
        '[ComposeService] Compose version notice unavailable for %s; the %s continues:',
        sanitizeForLog(stackName), operation, sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
  }

  /**
   * Ask a data restore's fence for the compose files a deploy, an update, or
   * an image pull opens, before the operation starts any Compose process (the
   * required-env render, the endpoint guard's `config --hash`, the capture's
   * `config --quiet`, a pull) and before it opens a GitOps deploy operation, so
   * a fence already held is refused before this method starts any Compose
   * process or records anything. (The deploy and image-pull routes ask before
   * their own connection check and policy render, too.)
   * On the live stack this is the fence's own file list for the command
   * (`FileSystemService.refuseIfComposeFenced`: an applied spec's files, the
   * root and overrides a Mesh or Pilot layer pins, or a COMPOSE_FILE
   * selection); `pinsComposeFiles` is set when the command names the root and
   * override itself (a digest-pinned up). A decrypt overlay's copies are asked
   * by the argv prefix that names them. A fence recorded after this ask is
   * answered at each command's own argv (`authoredComposeArgs`) and, whatever
   * the argv names or leaves to discovery, when each Compose process is
   * admitted at its spawn (`prepareComposeAdmission`).
   */
  private async refuseIfMutationFilesFenced(
    stackName: string,
    overlayDir: string | undefined,
    pinsComposeFiles: boolean,
  ): Promise<void> {
    if (overlayDir) {
      await refuseIfComposeArgvFenced(overlayDir, await this.authoredComposePrefix(stackName, overlayDir));
      return;
    }
    await FileSystemService.getInstance(this.nodeId).refuseIfComposeFenced(stackName, { pinsComposeFiles });
  }

  public async validateStackForMutation(stackName: string): Promise<void> {
    await this.assertRequiredEnvPresent(stackName);
    await this.assertSafePilotBindMapping(stackName);
  }

  /**
   * Render/validate the exact Compose invocation used by mutating operations
   * (authored files, env pins, and generated Mesh override) before capture.
   */
  public async validateExactComposeInvocation(stackName: string): Promise<void> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    const baseResolved = path.resolve(this.baseDir);
    const stackDir = path.resolve(baseResolved, stackName);
    if (!stackDir.startsWith(baseResolved + path.sep)) {
      throw new Error('Invalid stack path');
    }
    const args = await this.authoredComposeArgs(stackName, ['config', '--quiet']);
    await this.execute('docker', args, stackDir, undefined, true);
    // Each caller goes on to replace the files or the containers.
    await noteUnreadProject(stackName, { args, cwd: stackDir, nodeId: this.nodeId });
  }

  private resolveStackDir(stackName: string, ctx?: DeployInvocationContext): string {
    if (ctx?.overlayDir) {
      assertGitOverlaySource(ctx.source);
      if (ctx.overlayBinding) {
        GitOpsDecryptOverlay.getInstance().assertBinding(ctx.overlayDir, ctx.overlayBinding);
      }
      return ctx.overlayDir;
    }
    return path.join(this.baseDir, stackName);
  }

  private async assertSopsOverlayOrRefuse(stackName: string, overlayDir?: string): Promise<void> {
    if (overlayDir) return;
    const required = resolveActiveRequiredRecipients({
      stackName,
      nodeId: this.nodeId,
      basis: 'applied',
    });
    if (required.length > 0) throw new Error(SOPS_DIRECT_MUTATION_MESSAGE);
    await this.assertLiveEnvNotEncrypted(stackName);
  }

  /**
   * Why an operation that runs the stack folder is refused for this stack, or
   * null when it is not: its encrypted files run only from a decrypted copy.
   */
  public async directRunRefusal(stackName: string): Promise<string | null> {
    try {
      await this.assertSopsOverlayOrRefuse(stackName);
      return null;
    } catch (error) {
      return getErrorMessage(error, 'unknown');
    }
  }

  /**
   * Refuse a direct mutation on a git-linked stack when the live `.env`
   * or a configured project env file is still age-encrypted. The caller
   * uses this when the applied generation recorded no required recipients.
   */
  private async assertLiveEnvNotEncrypted(stackName: string): Promise<void> {
    if (!DatabaseService.getInstance().getGitSource(stackName)) return;
    const names = new Set<string>(['.env']);
    for (const file of DatabaseService.getInstance().getStackProjectEnvFiles(this.nodeId, stackName)) {
      if (file && !file.includes('/') && !file.includes('\\') && !file.includes('..')) names.add(file);
    }
    const stackDir = path.resolve(this.baseDir, stackName);
    for (const name of names) {
      const target = path.resolve(stackDir, name);
      if (!target.startsWith(stackDir + path.sep)) continue;
      let content: string;
      try {
        content = await fs.promises.readFile(target, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        console.error(
          '[ComposeService] could not read %s while checking encrypted env:',
          sanitizeForLog(name),
          err instanceof Error ? err.message : String(err),
        );
        throw new Error(`Could not read project env file "${name}" for stack "${stackName}".`);
      }
      if (classifyInputEncryption(content, 'env').encryption === 'sops-age') {
        throw new Error(SOPS_DIRECT_MUTATION_MESSAGE);
      }
    }
  }

  private async authoredComposeArgs(
    stackName: string,
    action: string[],
    stackDirOverride?: string,
    refuseIfUnreadable = false,
  ): Promise<string[]> {
    const args = await this.authoredComposePrefix(stackName, stackDirOverride);
    await this.appendPersistentBindRemap(
      stackName,
      args,
      stackDirOverride,
      refuseIfUnreadable || action.includes('up') || action.includes('create'),
    );
    args.push(...action);
    // Every command built here opens the files its argv names, a `config`
    // render or a `pull` as much as an `up`, so each argv that names files
    // with `-f` is asked against a data restore's fence before it is spawned.
    await refuseIfComposeArgvFenced(stackDirOverride ?? path.join(this.baseDir, stackName), args);
    // Every command built here runs Compose, which expands YAML aliases with
    // no bound. The check is last, after every layer is appended, so it sees
    // the files, env selection, and project directory in the argv the CLI is
    // about to read.
    await assertComposeInputsWithinExpansionLimits({
      cwd: stackDirOverride ?? path.join(this.baseDir, stackName),
      invocation: args,
    });
    return args;
  }

  /**
   * Global-flag prefix for one command: authored `-f` files, the stack's env
   * files, the Mesh override layer, and the project-name pin. No action, and no
   * bind remap: a caller that layers a file of its own (a recovery override)
   * between the two appends both itself, so the remap stays the last layer.
   */
  private async authoredComposePrefix(
    stackName: string,
    stackDirOverride?: string,
  ): Promise<string[]> {
    const args: string[] = ['compose'];
    const filePrefix = authoredComposeFileArgs(stackName, this.nodeId, stackDirOverride);
    args.push(...filePrefix);
    args.push(...await authoredComposeEnvFileArgs(stackName, this.nodeId, stackDirOverride));

    const meshEnabled = DatabaseService.getInstance().isMeshStackEnabled(this.nodeId, stackName);
    let overridePath: string | null = null;
    try {
      overridePath = await MeshService.getInstance().ensureStackOverride(this.nodeId, stackName);
    } catch (err) {
      if (meshEnabled) {
        throw err instanceof Error
          ? err
          : new Error(`Mesh override generation failed: ${String(err)}`);
      }
      console.warn('[ComposeService] mesh override skipped:', sanitizeForLog((err as Error).message));
    }
    if (meshEnabled && !overridePath) {
      throw new Error(
        `Mesh override is required for stack "${stackName}" but could not be generated`,
      );
    }
    if (overridePath) {
      if (filePrefix.length === 0) {
        // Single-file stack: passing any -f disables compose's auto-discovery, so name
        // the base file explicitly, then re-add the user's implicit override (if any) so
        // it is not silently dropped, before layering the mesh override on top.
        const fsSvc = FileSystemService.getInstance(this.nodeId);
        const baseFilename = await fsSvc.getComposeFilename(stackName);
        args.push('-f', baseFilename);
        let userOverride: string | null = null;
        try {
          userOverride = await fsSvc.getOverrideFilename(stackName);
        } catch (err) {
          // Containment-guard rejections (bad stack name / symlink escape) are hard errors:
          // abort the deploy rather than degrade. The "no override" case returns null rather
          // than throwing, so any other throw is transient I/O: drop the override and proceed
          // (logging the consequence) instead of failing the deploy.
          const code = (err as { code?: string }).code;
          if (code === 'INVALID_STACK_NAME' || code === 'INVALID_PATH' || code === 'SYMLINK_ESCAPE') {
            throw err;
          }
          console.warn('[ComposeService] could not resolve user compose override; deploying without it:', sanitizeForLog((err as Error).message));
        }
        if (userOverride) {
          args.push('-f', userOverride);
        }
      }
      args.push('-f', overridePath);
    }
    this.pinProjectNameForOverride(stackName, args, stackDirOverride);
    return args;
  }

  /**
   * Ordinary relative data binds must keep the live stack as their host path
   * when Compose's working directory is a decrypt overlay. Secret files that
   * were decrypted into the overlay stay there. The rewrite is a compose layer
   * inside the overlay, so cleanup removes it with the decrypted copies.
   */
  private async appendPersistentBindRemap(
    stackName: string,
    args: string[],
    stackDirOverride?: string,
    refuseIfUnreadable = false,
  ): Promise<void> {
    const overlayDir = this.remapOverlayDir(stackDirOverride);
    if (!overlayDir) return;
    await this.pinComposeFilesForRemap(stackName, args);
    const plan = await planPersistentBindRemap({
      overlayDir,
      liveRoot: this.resolveValidatedStackDir(stackName),
      liveComposeRoot: path.resolve(this.baseDir),
      secretsRoot: path.resolve(gitSecretsAreaBase()),
      composeArgs: args,
      refuseIfUnreadable,
    });
    if (plan.action === 'skip') return;
    if (plan.action === 'refuse') throw new Error(plan.reason);
    if (!args.includes('-f') && !args.includes('--file')) throw new Error(PERSISTENT_BIND_UNSAFE);
    args.push('-f', plan.file);
  }

  /**
   * The GitOps decrypt overlay a command runs in, or null when it does not run
   * in one. Which layers an argv carries is not part of the question: the
   * generated remap layer is appended once per assembly, by the callers below,
   * so nothing here has to recognize it back out of a token (see
   * `planPersistentBindRemap` for the one collision this could otherwise hide).
   */
  private remapOverlayDir(stackDirOverride: string | undefined): string | null {
    if (!stackDirOverride) return null;
    const overlayDir = path.resolve(stackDirOverride);
    const secretsRoot = path.resolve(gitSecretsAreaBase());
    if (!overlayDir.startsWith(secretsRoot + path.sep) || !fs.existsSync(overlayDir)) return null;
    return overlayDir;
  }

  /** Name the base compose file before adding another `-f`, which disables discovery. */
  private async pinComposeFilesForRemap(stackName: string, args: string[]): Promise<void> {
    if (args.includes('-f') || args.includes('--file')) return;
    // Canonical js/path-injection barrier at the existsSync sink.
    const baseResolved = path.resolve(this.baseDir);
    const liveRoot = path.resolve(baseResolved, stackName);
    if (!liveRoot.startsWith(baseResolved + path.sep)) {
      throw new Error('Invalid stack path');
    }
    if (!fs.existsSync(liveRoot)) return;
    try {
      await this.ensureExplicitComposeFiles(stackName, args, true);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'INVALID_STACK_NAME' || code === 'INVALID_PATH' || code === 'SYMLINK_ESCAPE') throw err;
      if (err instanceof Error && err.message.startsWith('No compose file found')) return;
      throw err;
    }
  }

  /**
   * Layer a digest-pin overlay onto authored compose args and append `--pull never`.
   * Authored files on disk are unchanged. The overlay is written into an exclusive
   * mkdtemp directory under os.tmpdir() so the path is neither stack-tainted nor
   * a shared-temp TOCTOU race.
   */
  private async withDigestPinOverlay(
    stackName: string,
    action: string[],
    stackDirOverride: string | undefined,
    digestPins: DigestPinsMap,
  ): Promise<{ args: string[]; overlayDir: string }> {
    const overlayDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), DIGEST_PIN_TEMP_PREFIX));
    const overlayPath = path.join(overlayDir, 'overlay.yml');
    try {
      await fs.promises.writeFile(overlayPath, digestPinsOverlayYaml(digestPins), {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      const args = await this.authoredComposeArgs(stackName, [], stackDirOverride, true);
      await this.ensureExplicitComposeFiles(stackName, args, true);
      args.push('-f', overlayPath, ...action, '--pull', 'never');
      // The pin names the root file and override itself. deployStack asks the
      // fence for those up front (`pinsComposeFiles`); this asks the assembled
      // argv, overlay included, before anything else runs. The deploy then
      // admits the up's files before its first irreversible step and launches
      // it under that lease.
      await refuseIfComposeArgvFenced(stackDirOverride ?? path.join(this.baseDir, stackName), args);
      return { args, overlayDir };
    } catch (err) {
      await fs.promises.rm(overlayDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async execute(
    command: string,
    args: string[],
    cwd: string,
    ws?: WebSocket,
    throwOnError = true,
    env?: Record<string, string | undefined>,
    // When set, terminate the child if it emits no output for this long while
    // still running (idle stall backstop). Appended last so the existing
    // registry-auth call sites that pass `env` are unaffected.
    idleTimeoutMs?: number,
    abortSignal?: AbortSignal,
    /**
     * A lease the caller already holds on this command's inputs
     * (`admitComposeProcess`), taken before an irreversible step that must not
     * be followed by a refusal; the caller releases it. Without one, the
     * command is admitted here, in the same step as its spawn, and released
     * when the child exits.
     */
    admitted?: FsWorkLeaseLike,
    /**
     * The failure this command is meant to end with. A non-zero exit after it
     * counts as success, and its line is not shown.
     */
    expectedFailure?: RegExp,
  ): Promise<void> {
    const deliveryAbortSignal = getRegistryDeliveryContext()?.abortSignal;
    const effectiveAbortSignal = abortSignal ?? deliveryAbortSignal;
    // Read once, at the top of the run: a decrypted operation must not leak
    // the subprocess output that reaches the progress stream or the rejection,
    // and the decision has to be stable for the life of the child.
    const withholdOutput = decryptedComposeOutputWithheld();

    if (effectiveAbortSignal?.aborted) {
      throw new Error('OPERATION_ABORTED: client disconnected');
    }

    const inProject = { args, cwd, nodeId: this.nodeId, ...(env ? { env } : {}) };
    const rule = await gitComposeCommand(command === 'docker' ? args : [], cwd, this.nodeId, env);
    const spawnArgs = rule.fileKeys.length > 0 ? rule.spawnArgs : args;
    // The output goes to the progress stream as it comes, so whether it can be
    // shown is known before the command starts. The command runs either way: not
    // every action reads the files that Compose does not accept.
    const leaveOut = withholdOutput ? null : await leftOutReason(inProject, rule);

    // The files this command opens are matched against a data restore's
    // directory fences here, whatever its caller asked earlier, and admitted
    // in the same synchronous step as the spawn below (the Promise executor
    // runs at once, with no await between the two).
    const ready = admitted
      ? null
      : await prepareComposeAdmission({ cwd, args: command === 'docker' ? args : [], ...(env ? { env } : {}) });
    // The admission awaited file work, and an abort listener added after the
    // signal fired is never called: an abort in that window stops the command
    // here, before it starts.
    if (effectiveAbortSignal?.aborted) {
      throw new Error('OPERATION_ABORTED: client disconnected');
    }
    const lease: FsWorkLeaseLike | null = ready ? ready.admit() : null;
    const run = new Promise<void>((resolve, reject) => {
      const child = spawn(command, spawnArgs, {
        cwd,
        env: env ?? {
          ...process.env,
          PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
        }
      });

      let errorLog = '';
      let outputTail = '';
      let endedAsExpected = false;
      let settled = false;
      let exited = false;
      let pendingTerminationError: Error | null = null;
      const timeoutMs = getComposeCommandTimeoutMs();
      let timeout: ReturnType<typeof setTimeout> | null = null;
      let forceKillTimeout: ReturnType<typeof setTimeout> | null = null;
      let idleTimeout: ReturnType<typeof setTimeout> | null = null;
      let withheldNoticeSent = false;

      const sendOutput = (text: string) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(text);
        }
      };

      /** One notice in place of a withheld stream, so silence reads as policy. */
      const sendWithheldNotice = () => {
        if (withheldNoticeSent) return;
        withheldNoticeSent = true;
        sendOutput(leaveOut ? LEFT_OUT_STREAM[leaveOut] : WITHHELD_DECRYPTED_COMPOSE_STREAM);
      };

      const terminateChild = (error: Error) => {
        pendingTerminationError = pendingTerminationError ?? error;
        if (exited) return;
        try {
          child.kill('SIGTERM');
        } catch (error) {
          console.warn('[ComposeService] Failed to terminate compose command:', sanitizeForLog(getErrorMessage(error, 'unknown')));
        }
        forceKillTimeout = setTimeout(() => {
          if (exited) return;
          try {
            child.kill('SIGKILL');
          } catch (error) {
            console.warn('[ComposeService] Failed to force terminate compose command:', sanitizeForLog(getErrorMessage(error, 'unknown')));
          }
        }, 5000);
      };

      const onAbort = effectiveAbortSignal
        ? () => {
            sendOutput('=== Operation cancelled (client disconnected) ===\n');
            terminateChild(new Error('OPERATION_ABORTED: client disconnected'));
          }
        : undefined;

      const cleanup = () => {
        if (timeout) {
          clearTimeout(timeout);
          timeout = null;
        }
        if (forceKillTimeout) {
          clearTimeout(forceKillTimeout);
          forceKillTimeout = null;
        }
        if (idleTimeout) {
          clearTimeout(idleTimeout);
          idleTimeout = null;
        }
        if (effectiveAbortSignal && onAbort) {
          effectiveAbortSignal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        lease?.release();
        complete();
      };

      // Idle stall backstop. Armed once below and reset on every output chunk;
      // if it ever fires, the step has been silent for idleTimeoutMs while still
      // running, so terminate it. Never rearmed after a termination is pending or
      // the child has exited, so it cannot re-fire during the SIGTERM grace.
      const armIdleTimeout = () => {
        if (idleTimeoutMs === undefined) return;
        if (exited || settled || pendingTerminationError) return;
        if (idleTimeout) clearTimeout(idleTimeout);
        idleTimeout = setTimeout(() => {
          const seconds = Math.round(idleTimeoutMs / 1000);
          sendOutput(`=== No output for ${seconds}s; the operation appears stalled and was stopped ===\n`);
          terminateChild(new Error(`STACK_STALLED_OUTPUT: no output for ${seconds}s`));
        }, idleTimeoutMs);
      };

      // The progress socket is output-only: a deploy/update/down is owned by the
      // HTTP request that started it, so closing or losing the socket (the user
      // minimizes the panel, navigates away, or the connection blips) must not
      // terminate the compose process. Termination is driven solely by the
      // command timeout here and the optional idle stall backstop above.
      timeout = setTimeout(() => {
        const message = `Command timed out after ${Math.round(timeoutMs / 1000)}s`;
        sendOutput(`${message}\n`);
        terminateChild(new Error(message));
      }, timeoutMs);

      armIdleTimeout();

      if (effectiveAbortSignal && onAbort) {
        effectiveAbortSignal.addEventListener('abort', onAbort);
      }

      const onData = (data: Buffer) => {
        let text = data.toString();
        // Before anything below withholds or changes the output.
        if (expectedFailure) {
          outputTail = (outputTail + text).slice(-4096);
          endedAsExpected ||= expectedFailure.test(outputTail);
          text = text.split('\n').filter((line) => !expectedFailure.test(line)).join('\n');
        }
        if (withholdOutput || leaveOut) {
          // Compose echoes interpolated values back, so the chunk is dropped
          // rather than filtered; the stall backstop still counts it as output.
          sendWithheldNotice();
          // Read once the command has failed, for the kind of failure only.
          if (leaveOut) errorLog += text;
        } else {
          errorLog += text;
          sendOutput(text);
        }
        armIdleTimeout();
      };

      child.stdout.on('data', onData);
      child.stderr.on('data', onData);

      child.on('close', (code: number | null) => {
        exited = true;
        finish(() => {
          if (endedAsExpected && !pendingTerminationError) {
            resolve();
            return;
          }
          sendOutput(`Command exited with code ${code}\n`);
          if (pendingTerminationError) {
            if (throwOnError) reject(pendingTerminationError);
            else resolve();
            return;
          }
          if (code === 0) {
            // An image step replaces no container, however it ends.
            if (rule.replaces && !expectedFailure) this.forgetReplacedContainers(rule.replaces);
            resolve();
          } else if (throwOnError && leaveOut) {
            void leftOutMessage(inProject, rule, leaveOut).then((text) => {
              const message = redactSensitiveText(text);
              sendOutput(`${message}\n`);
              reject(new LeftOutComposeError(message, errorLog));
            });
          } else if (throwOnError) reject(new Error(
            withholdOutput
              ? WITHHELD_DECRYPTED_COMPOSE_OUTPUT
              : redactSensitiveText(errorLog.trim()) || `Command failed with code ${code}`,
          ));
          else resolve();
        });
      });

      child.on('error', (error: Error & { code?: string }) => {
        exited = true;
        finish(() => {
          const mapped = describeSpawnError(error as NodeJS.ErrnoException, { command });
          const message = redactSensitiveText(mapped.message);
          sendOutput(`Error: ${message}\n`);
          if (mapped.isLowMemory) {
            console.warn('[ComposeService] spawn failed under memory pressure:', message);
          }
          if (pendingTerminationError) {
            if (throwOnError) reject(pendingTerminationError);
            else resolve();
            return;
          }
          if (throwOnError) reject(new Error(message));
          else resolve();
        });
      });
    });
    // A spawn that throws rejects the executor before any listener exists;
    // the lease is released then too (release is idempotent).
    run.catch(() => lease?.release());
    return run;
  }

  /** The output of the next commands can be shown again. The command that ends this has worked, whatever happens here. */
  private forgetReplacedContainers(stackName: string): void {
    try {
      forgetUnread(stackName, this.nodeId);
    } catch (error) {
      console.error('[ComposeService] Could not note that the containers of %s were replaced: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    }
  }

  private async withRegistryAuth<T>(
    fn: (env: Record<string, string | undefined>) => Promise<T>,
    sendOutput?: (data: string) => void,
  ): Promise<T> {
    const deliveryContext = getRegistryDeliveryContext();

    const mergedAuths: Record<string, { auth: string }> = {};

    if (deliveryContext) {
      if (!deliveryContext.seamResult) {
        deliveryContext.seamResult = await resolveRegistryAuthAtSeam({
          envelope: deliveryContext.envelope,
          nodeId: deliveryContext.nodeId,
          stack: deliveryContext.stack,
          stage: deliveryContext.stage,
          service: deliveryContext.service,
        });
        deliveryContext.seamSettled = true;
      }
      Object.assign(mergedAuths, deliveryContext.seamResult.auths);
    } else {
      const registries = DatabaseService.getInstance().getRegistries();
      if (registries.length > 0) {
        const { config, warnings } = await RegistryService.getInstance().resolveDockerConfig();
        if (warnings.length > 0 && sendOutput) {
          for (const warning of warnings) {
            sendOutput(`[Sencho] Warning: ${warning}\n`);
          }
        }
        Object.assign(mergedAuths, config.auths);
      }
    }

    if (Object.keys(mergedAuths).length === 0) {
      return fn({
        ...process.env,
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      });
    }

    const deliverySourceId = RegistryDeliveryService.getInstance().getDeliverySourceId();
    const handle = createDockerAuthTempDir(
      deliverySourceId,
      deliveryContext ? 'delivered' : 'local',
      { auths: mergedAuths },
    );

    try {
      return await fn({
        ...process.env,
        DOCKER_CONFIG: handle.dirPath,
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      });
    } finally {
      try {
        handle.cleanup();
      } catch (cleanupErr) {
        const cleanupMessage = getErrorMessage(cleanupErr, 'unknown error');
        if (deliveryContext) {
          try {
            recordRegistryDeliveryEvent({
              deliverySourceId,
              eventType: 'cleanup_failed',
              tempDirId: path.basename(handle.dirPath),
              stack: deliveryContext.stack ?? null,
              op: deliveryContext.stage ?? null,
            });
            console.error(
              'Registry delivery temp dir cleanup failed for %s:',
              sanitizeForLog(deliverySourceId),
              cleanupMessage,
            );
          } catch (evidenceErr) {
            console.error(
              'Registry delivery cleanup and evidence both failed for %s:',
              sanitizeForLog(deliverySourceId),
              getErrorMessage(evidenceErr, 'unknown error'),
              cleanupMessage,
            );
          }
        } else {
          console.error(
            'Registry delivery temp dir cleanup failed for %s:',
            sanitizeForLog(deliverySourceId),
            cleanupMessage,
          );
        }
      }
      const prepId = deliveryContext?.seamResult?.prepId ?? deliveryContext?.envelope.prepId;
      if (prepId) {
        try {
          PreparedSourceStore.getInstance().finalize(prepId);
        } catch (finalizeErr) {
          console.error(
            'Registry delivery prepared-source finalize failed for %s:',
            sanitizeForLog(prepId),
            getErrorMessage(finalizeErr, 'unknown error'),
          );
        }
      }
    }
  }

  private async createAtomicBackup(
    stackName: string,
    operation: 'deployment' | 'update',
    sendOutput: (data: string) => void,
  ): Promise<void> {
    try {
      const fsSvc = FileSystemService.getInstance(this.nodeId);
      await fsSvc.backupStackFiles(stackName);
      sendOutput(`=== Backup created for atomic ${operation} ===\n`);
    } catch (error) {
      console.error('Atomic backup failed for %s:', sanitizeForLog(stackName), getErrorMessage(error, 'unknown error'));
      sendOutput(`=== Atomic ${operation} backup failed. Operation aborted ===\n`);
      throw new Error(`Atomic ${operation} backup failed: ${getErrorMessage(error, 'unknown error')}`);
    }
  }

  /**
   * Names the kept files in the output of a deploy. Whether every container is
   * made again does not depend on it: a kept file that is gone by now was still
   * the one that a container has open.
   */
  private async keptNoteFor(stackName: string, kept: readonly KeptEntry[]): Promise<string> {
    if (kept.length === 0) return '';
    const found = await FileSystemService.getInstance(this.nodeId).keptFilesNow(stackName, kept);
    return keptFilesNote(found.map((file) => file.path));
  }

  private async restoreAtomicBackup(
    stackName: string,
    stackDir: string,
    ws: WebSocket | undefined,
    sendOutput: (data: string) => void,
  ): Promise<boolean> {
    try {
      const fsSvc = FileSystemService.getInstance(this.nodeId);
      await fsSvc.restoreStackFiles(stackName);
      await this.withRegistryAuth(async (env) => {
        await this.execute('docker', await this.authoredComposeArgs(stackName, ['up', '-d', '--remove-orphans']), stackDir, ws, true, env);
      }, sendOutput);
      sendOutput('=== Restored previous compose and env files ===\n');
      return true;
    } catch (rollbackError) {
      console.error('Rollback failed for %s:', sanitizeForLog(stackName), getErrorMessage(rollbackError, 'unknown error'));
      sendOutput('=== Rollback failed. Manual intervention may be required ===\n');
      return false;
    }
  }

  /**
   * Run a Compose command that touches the stack's containers but does not
   * prove that the stack runs. If an earlier run had not finished, this one
   * says nothing about it, so the record is left as it was.
   */
  private async runPartialCompose(stackName: string, run: () => Promise<void>, isUp = false): Promise<void> {
    const db = DatabaseService.getInstance();
    const wasProven = isUp && await provenVersion(this.nodeId, stackName) !== null;
    const wasOpen = db.openComposeRun(this.nodeId, stackName);
    try {
      await run();
    } catch (error) {
      // Refused before Compose was started, so no container was touched.
      const refused = isDataRestoreFenceError(error) || error instanceof ComposeExpansionRefusal;
      if (refused && !wasOpen) db.closeComposeRun(this.nodeId, stackName);
      throw error;
    }
    if (!wasOpen) db.closeComposeRun(this.nodeId, stackName);
    if (wasProven) await partWentThrough(this.nodeId, stackName);
  }

  private createContainerCrashError(exitCode: number): Error {
    return new Error(
      `CONTAINER_CRASHED\nExit Code: ${exitCode}\nContainer exited after deployment. Check container logs for details.`
    );
  }

  async runCommand(stackName: string, action: 'down' | 'start' | 'stop' | 'restart', ws?: WebSocket): Promise<void> {
    const render = this.sharedRender(stackName);
    if (action !== 'start') {
      await this.assertDockerEndpointSafe(stackName, { kind: action === 'restart' ? 'restart' : 'stop' }, undefined, render);
    }
    // A scheduled down is still a Compose down: it sweeps retained hook
    // containers with their volumes even without `--volumes`.
    if (action === 'down') await this.assertNoHookVolumeCleanup(stackName, { kind: 'teardown' }, render);
    const stackDir = path.join(this.baseDir, stackName);
    // Resolve the arguments first: a stack whose compose cannot be resolved is
    // refused before anything is touched, and must not cost a live gate.
    const args = await this.authoredComposeArgs(stackName, [action]);
    if (action === 'start' || action === 'restart') await this.assertNoKeptContainers(stackName);
    // A scheduled down, stop or restart addresses the whole Compose project,
    // so a project another folder also declares would stop or restart that
    // folder's containers. `start` is excluded because it stops nothing.
    if (action !== 'start') {
      await this.assertStackActionProjectClaimSafe(
        stackName,
        action === 'down' ? 'take down' : action,
        {},
        render,
      );
    }
    // Before the command, not after: compose stops containers one at a time
    // against a 10s Docker stop timeout, and a gate poll landing in that window
    // would record the deliberate stop as a failed update. `start` is excluded
    // because it does not disturb the containers a gate is observing.
    if (action !== 'start') {
      await this.supersedeGatesForContainerOp(
        stackName,
        `the stack was ${action === 'down' ? 'taken down' : action === 'stop' ? 'stopped' : 'restarted'} during the observation`,
      );
    }
    await this.runPartialCompose(stackName, () => this.execute('docker', args, stackDir, ws));
  }

  /** Compose starts every container of the project, so also one that a rollback kept, beside the version that runs now. */
  private async assertNoKeptContainers(stackName: string): Promise<void> {
    const found = await DockerController.getInstance(this.nodeId).getContainersByStack(stackName) ?? [];
    const startable = withoutSetAside(found);
    const kept = found.filter((container) => !startable.includes(container));
    if (kept.length === 0) return;
    // By id only: a container name can hold a decrypted project name.
    throw new Error(
      'Nothing was started, because the current files select containers that a rollback stopped and kept '
      + `(container ids: ${kept.map(({ Id }) => String(Id).slice(0, 12)).join(', ')}). Deploy the stack instead. `
      // The deploy removes the containers of another project that it finds by name, and only those.
      + 'If the version that runs now is under another project name, that can remove some or all of its containers, and leaves the others running. '
      // Stop looks under the project the files select, so it does not find them.
      + 'Its volumes are kept. To be sure that none keep running, stop them on the host first.',
    );
  }

  /**
   * Interactive compose down (Take down UI / POST /down). Plain `down` by default.
   * `confirmContainers` names, by full id, the containers the operator
   * confirmed as this stack's own although nothing ties them to it.
   */
  async runDown(
    stackName: string,
    options?: { removeVolumes?: boolean; confirmContainers?: readonly string[] },
    ws?: WebSocket,
  ): Promise<void> {
    // Hold the compose-file lock from before the guard render until the child
    // exits: a Sencho compose save cannot then change the authored model the
    // guard checked and the command loads.
    await withStackComposeLock(this.nodeId, stackName, async () => {
      const render = this.sharedRender(stackName);
      await this.assertDockerEndpointSafe(stackName, { kind: 'stop' }, undefined, render);
      // Compose's down command takes `--remove-orphans` from COMPOSE_REMOVE_ORPHANS
      // when the flag is absent, and a one-off of a declared service is then
      // removed with its volumes. Resolve the policy once, use it for the guard
      // and pass the explicit flag, so the two cannot disagree.
      const removeOrphans = envEnablesRemoveOrphans();
      if (options?.removeVolumes) {
        await this.assertNoRecoveryVolumeRemoval(stackName, { removesOneOffs: removeOrphans }, render);
      }
      // Compose sweeps retained hook containers with their volumes whatever
      // `--volumes` says.
      await this.assertNoHookVolumeCleanup(stackName, { kind: 'teardown' }, render);
      const stackDir = path.join(this.baseDir, stackName);
      const args = ['down'];
      if (options?.removeVolumes) args.push('--volumes');
      if (removeOrphans) args.push('--remove-orphans');
      const composeArgs = await this.authoredComposeArgs(stackName, args);
      // A take down is a Compose `down` for the whole project. A project two
      // folders declare would stop the other folder's containers, so refuse
      // before anything is stopped. A volume-bearing take down also applies the
      // volume attribution rule here, not after the containers are gone.
      const confirmed = await this.assertStackActionProjectClaimSafe(stackName, 'take down', {
        requireVolumeAttribution: options?.removeVolumes === true,
        confirmed: new Set(options?.confirmContainers ?? []),
      }, render);
      // A `provider` in a stack from Git refuses the down. Asked here, so nothing
      // is removed first and no data restore can hide the project from the check.
      await gitComposeCommand(composeArgs, stackDir, this.nodeId);
      await this.supersedeGatesForContainerOp(stackName, 'the stack was taken down during the observation');
      // Admitted before the removal, so a data restore refuses the take down
      // with every container still there.
      const lease = await admitComposeProcess({ cwd: stackDir, args: composeArgs });
      try {
        await this.runPartialCompose(stackName, async () => {
          // By id and before the down: a plain `down` leaves one-off containers and
          // services the file no longer declares, and the next deploy would be
          // refused for them again.
          if (confirmed.length > 0) await DockerController.getInstance(this.nodeId).removeConfirmedContainers(confirmed);
          await this.execute('docker', composeArgs, stackDir, ws, undefined, undefined, undefined, undefined, lease);
        });
      } finally {
        lease.release();
      }
    });
  }

  /**
   * End the gates that a compose run is about to invalidate, immediately before
   * the compose command starts, so no gate poll can read the replaced containers
   * first and report the operation as a failed update. Covers both a deliberate
   * container action (the run commands and the take-downs below) and a
   * stack-scoped deploy or update: from a gate's point of view those are the same
   * event, the runtime it observes is about to be replaced. Awaited dynamic
   * import: HealthGateService imports this module, so a static import would be a
   * cycle.
   *
   * Every caller resolves its compose arguments, and a deploy resolves its
   * registry auth, before getting here, so a run refused at that stage costs no
   * live gate. Ending a gate that the compose run then fails to perform is the
   * honest direction: the verdict is `unknown` with the attempted operation
   * named, never a failure. Callers that open a replacement gate supersede the
   * same gates again a moment later, so this is a harmless no-op for them.
   */
  private async supersedeGatesForContainerOp(stackName: string, reason: string): Promise<void> {
    try {
      const { HealthGateService } = await import('./HealthGateService');
      HealthGateService.getInstance().supersedeForContainerOp(this.nodeId, stackName, reason);
    } catch (error) {
      console.error(
        '[ComposeService] Failed to end health gate observations for %s:',
        sanitizeForLog(stackName),
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * How the missing-variable refusal names the blocked action and the next step.
   *
   * The default is the deploy wording, kept byte-identical because it is quoted
   * verbatim in a published tutorial and its screenshots. An operation that is not
   * a deploy passes its own remedy, and omits `blocked` when the caller already
   * names the action: the editor's pull path surfaces this text behind its own
   * "Image pull failed:" prefix, and a second "Image pull blocked:" in front of it
   * reads as a stutter rather than a clearer message.
   */
  private static readonly ENV_REFUSAL_WORDING = {
    blocked: 'Deploy blocked:',
    remedy: 'then deploy again.',
  } as const;

  /**
   * Ceiling on the decrypt-overlay required-variable check, matching
   * `renderConfig`'s. It only reads an exit code, so the bound matters: without
   * one, a Compose that never returns would hold the deploy open forever with
   * no diagnostic to explain the wait.
   */
  private static readonly REQUIRED_ENV_CHECK_TIMEOUT_MS = 20_000;

  /**
   * Guard (on by default): when `env_block_deploy_on_missing_required` is enabled, refuse a
   * compose operation whose required `${VAR:?err}` variables are unset OR empty,
   * before any backup, cleanup, pull, or `up` runs. Compose's own resolution is
   * authoritative (it passes process.env). A settings-read failure falls
   * through without blocking.
   *
   * Two confidentiality regimes, split by the input. The live project is
   * readable by whoever can read the stack directory, so its diagnostic is
   * parsed and the refusal names the variables. A GitOps decrypt overlay holds
   * plaintext secrets, so its diagnostic is never read at all; see the overlay
   * branch for why a name-only parse is not a boundary there.
   */
  private async assertRequiredEnvPresent(
    stackName: string,
    stackDirOverride?: string,
    wording: { blocked?: string; remedy: string } = ComposeService.ENV_REFUSAL_WORDING,
  ): Promise<void> {
    let enabled = false;
    try {
      enabled = DatabaseService.getInstance().getGlobalSettings()['env_block_deploy_on_missing_required'] === '1';
    } catch {
      return; // safe default: a settings-read failure never blocks a deploy
    }
    if (!enabled) return;
    const lead = wording.blocked ? `${wording.blocked} ` : '';
    if (stackDirOverride) {
      // Withheld for the same reason renderConfig withholds it for this input:
      // Compose quotes whatever it resolved back into its diagnostic, and a
      // `:?` message is itself interpolated, so a decrypted value can land
      // inside it. Nothing here collects output at all, so nothing here can
      // leak it.
      let code: number | null;
      try {
        const args = await this.authoredComposeArgs(stackName, ['config', '--quiet'], stackDirOverride);
        const admission = await prepareComposeAdmission({ cwd: stackDirOverride, args });
        code = await new Promise<number | null>((resolve, reject) => {
          // Both streams to /dev/null: no pipe to fill, and no collected text
          // that could later be mistaken for something safe to publish.
          const child = spawnUnderLease(admission, () => spawn('docker', args, {
            cwd: stackDirOverride,
            stdio: 'ignore',
            env: {
              ...process.env,
              PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            },
          }));
          // The exit code is the only signal this check gets, so a wedged
          // Compose is bounded here rather than left to hang the deploy.
          const timer = setTimeout(() => child.kill('SIGKILL'), ComposeService.REQUIRED_ENV_CHECK_TIMEOUT_MS);
          child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve(code);
          });
        });
      } catch (err) {
        if (err instanceof Error && (
          err.message === PERSISTENT_BIND_REFUSAL || err.message === PERSISTENT_BIND_UNSAFE
        )) {
          throw err;
        }
        // A file the render names is under a data restore's fence: the
        // render did not start, and the fence answers for the deploy.
        if (isDataRestoreFenceError(err)) throw err;
        return; // a launch failure is not a missing variable
      }
      // A render that resolved reports no required-variable error at all, so
      // the exit code is the whole signal here. Anything else, including a
      // child killed on timeout (which closes with no code at all), is refused
      // without a name: the guard cannot tell a missing variable from any
      // other render fault without reading the diagnostic it must not read,
      // so it fails closed the way the network gate already does.
      if (code === 0) return;
      throw new Error(`${lead}${WITHHELD_DECRYPTED_REQUIRED_ENV_OUTPUT}${wording.remedy}`);
    }
    const result = await this.renderConfig(stackName);
    const missing = parseMissingRequiredVars(result.stderr);
    if (missing.length === 0) return;
    const plural = missing.length > 1;
    throw new Error(
      `${lead}required environment variable${plural ? 's' : ''} ${missing.join(', ')} ` +
      `${plural ? 'are' : 'is'} missing. Define ${plural ? 'them' : 'it'} in a .env or env_file, ${wording.remedy}`,
    );
  }

  /**
   * Pilot host-path guard. The question it answers is whether any host path
   * resolves into a directory Sencho manages for the stack, given that the host
   * path for that directory is somewhere else: the live stack directory is what
   * the Pilot Agent maps, so a relative bind, or the host directory a named
   * volume's local driver binds, lands on a host path Sencho did not choose.
   *
   * `overlayDir` is the GitOps decrypt overlay a Git deploy runs Compose in. The
   * live project cannot answer the question for such a deploy when a typed value
   * (a published port, an external network name) is held in an encrypted env
   * file, because the live render fails on the ciphertext. Reading the overlay is
   * therefore not a way around the check, it is how the check still runs; see
   * `renderPilotBinds` for why the overlay is the render that speaks for a deploy.
   *
   * `composeArgsPrefix` is for a command whose invocation was rebuilt rather than
   * derived from live state (a rollback from a captured generation). The caller
   * hands over the exact prefix it is about to execute, so the model this guard
   * reads is the one that command would run: same files, env selection, recovery
   * layer, and working directory.
   */
  private async assertSafePilotBindMapping(
    stackName: string,
    overlayDir?: string,
    composeArgsPrefix?: string[],
    render?: SharedRender,
  ): Promise<void> {
    if (process.env.SENCHO_MODE !== 'pilot') return;

    let mounts: Array<{ source: string; destination: string }> | null;
    try {
      mounts = await SelfIdentityService.getInstance().getBindMounts();
    } catch (error) {
      console.warn('[ComposeService] Could not verify pilot compose path mapping:', sanitizeForLog(getErrorMessage(error, 'unknown')));
      return;
    }
    if (mounts === null) return;

    const composeDir = path.resolve(this.baseDir);
    const hostComposeDir = resolveHostBindPath(composeDir, mounts);
    if (!hostComposeDir || pathsMatch(hostComposeDir, composeDir)) return;

    const analysis = await this.renderPilotBinds(stackName, overlayDir, composeArgsPrefix, render);
    if (!analysis) return;

    const unsafeBind = analysis.model.services
      .flatMap((service) => service.binds)
      .find((bind) => analysis.bases.some((base) => isPathWithinBase(path.resolve(bind.source), base)));
    // Only an absolute device is a host path; a remote export (`:/export`,
    // `//server/share`) is not, and must not be resolved against the process
    // working directory to decide whether it lands in a managed tree.
    const unsafeDevice = analysis.deviceSources
      .filter((device) => path.isAbsolute(device))
      .find((device) => analysis.bases.some((base) => isPathWithinBase(device, base)));
    if (!unsafeBind && !unsafeDevice) return;

    throw new Error(
      `Deploy blocked: a mount resolves into a directory Sencho manages on this node. ` +
      `The host maps ${composeDir} to ${hostComposeDir}, so the data would land at a path this stack was not configured for. ` +
      `Use a 1:1 mount with the same absolute path on the host and in the Pilot Agent, then retry.`,
    );
  }

  /**
   * The rendered binds for the pilot check, with the trees a bind must stay out
   * of.
   *
   * The render has to describe the project Compose will actually run, and for a
   * Git deploy that is the overlay, so the overlay is the only render that speaks
   * for it. Reading the live project instead inspects a model the deploy does not
   * use, and a bind can resolve differently once the values in front of it are
   * decrypted. An interpolated source is the clearest case: ciphertext that
   * Compose accepts as a relative path resolves under the live stack directory,
   * while the decrypted value beside it can name an absolute external path the
   * deploy is entitled to use.
   *
   * An overlay adds a second tree to stay out of, it does not replace the first.
   * Ordinary relative data binds are rewritten onto the live stack before this
   * render, so they show up inside the compose tree. A decrypted secret file
   * that is itself mounted stays under the overlay, and the tree to compare
   * that against sits one level above the overlay directory, the same depth
   * `this.baseDir` sits above a live stack. Comparing against the overlay
   * directory itself would let `../data` through when the rewrite did not move
   * it. The compose tree stays in the set as well, because a bind can also name
   * it outright, and that is the tree the Pilot Agent maps.
   *
   * A named volume whose local driver binds a host directory is read from the
   * same render: its path is a `driver_opts.device`, not a service mount, and a
   * relative device is rewritten onto the live stack exactly as a relative bind
   * is. Leaving that form out would let a rewritten device reach the host as
   * the container path this check exists to refuse.
   *
   * The set has the same reach the live arm has always had, no more: one level of
   * `..` from the project directory is inside it and two is not, and a service
   * bind is read from a `type: bind` mount only. Widening either is a separate
   * change.
   * The overlay tree is taken from the directory the render ran in rather than
   * rebuilt from the stack identity, so it can never fail to contain the project
   * Compose just resolved against, whatever shape the overlay layout takes.
   *
   * `null` when the render could not be read, which leaves the guard without a
   * decision, exactly as an unreadable render always has.
   */
  private async renderPilotBinds(
    stackName: string,
    overlayDir?: string,
    composeArgsPrefix?: string[],
    render?: SharedRender,
  ): Promise<{ model: EffectiveModel; bases: string[]; deviceSources: string[] } | null> {
    let rendered: Awaited<ReturnType<ComposeService['renderConfig']>>;
    if (render) {
      // The caller's render of this exact file set, shared with its other checks.
      rendered = await render();
    } else if (composeArgsPrefix) {
      // A rebuilt invocation is the project this command runs, so the render
      // reuses its exact global flags instead of deriving a second one.
      rendered = await this.renderConfig(stackName, { stackDirOverride: overlayDir, composePrefix: composeArgsPrefix });
    } else if (overlayDir) {
      rendered = await this.renderConfig(stackName, { stackDirOverride: overlayDir });
    } else {
      rendered = await this.renderConfig(stackName);
    }
    if (rendered.rendered === null) return null;

    const parsed = this.parsePilotBinds(rendered.rendered, stackName);
    if (!parsed) return null;

    const composeDir = path.resolve(this.baseDir);
    return {
      model: parsed.model,
      bases: overlayDir ? [path.dirname(path.resolve(overlayDir)), composeDir] : [composeDir],
      deviceSources: parsed.deviceSources,
    };
  }

  /**
   * Parse one rendered model for the pilot check. Only the bind sources and the
   * named-volume devices are read, and neither this nor the refusal quotes one:
   * an overlay's source can be an interpolated value, and the operator is told
   * which two paths disagree, not what a bind said.
   */
  private parsePilotBinds(
    rendered: string,
    stackName: string,
  ): { model: EffectiveModel; deviceSources: string[] } | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rendered);
    } catch {
      // A parse error quotes the text around the fault, and an overlay render can
      // carry a decrypted value, so the log names the fault without Compose's own
      // words on either arm. The render is JSON by construction, so this is only
      // reachable through corrupt output.
      console.warn('[ComposeService] Could not inspect rendered binds for pilot path safety: the render was not JSON.');
      return null;
    }
    return { model: parseEffectiveModel(parsed, stackName), deviceSources: volumeDeviceSources(parsed) };
  }

  /**
   * Missing-external gate: after env/Pilot asserts, before atomic backup.
   * Creates safe bridge networks only when the opt-in setting is on.
   *
   * A Git deploy runs Compose out of a decrypt overlay, so the gate renders
   * that same overlay. Reading the live project instead resolves a published
   * port or an external network name out of ciphertext, refuses the deploy
   * before `up`, and leaves the applied generation and the running one
   * describing different models.
   *
   * Overlay parity covers the node, project identity, authored files, and env
   * inputs. It does not cover the layers only `up` adds: the generated mesh
   * override (which `renderConfig` omits by design, so it cannot report the
   * managed `sencho_mesh` network as missing) and an ephemeral digest-pin
   * overlay (which changes image digests, not network declarations).
   */
  private async ensureExternalNetworksForDeploy(
    stackName: string,
    ctx?: DeployInvocationContext,
  ): Promise<void> {
    const renderCtx = { stackDirOverride: ctx?.overlayDir };
    const resolved = await resolveMissingExternalNetworks(this.nodeId, stackName, renderCtx);
    if (resolved.status === 'render_unavailable') {
      // The resolver already reduced the render failure to a specific,
      // redacted cause. Surface it rather than a generic sentence that names
      // none of the possible faults, so the operator learns what to fix.
      throw new MissingExternalNetworksError({
        kind: 'unavailable',
        message: resolved.renderError
          || 'Sencho could not render this stack\'s Compose model to check external networks.',
      });
    }
    if (resolved.status === 'runtime_unavailable') {
      // No declared externals: nothing to verify; proceed.
      if (resolved.declaredExternalCount === 0) return;
      throw new MissingExternalNetworksError({
        kind: 'unavailable',
        message: 'Sencho could not read Docker networking state to check external networks.',
      });
    }

    if (resolved.networks.length === 0) return;

    const unsafe = resolved.networks.filter((n) => !n.safe);
    if (unsafe.length > 0) {
      throw new MissingExternalNetworksError({
        kind: 'unsupported',
        message: 'One or more missing external networks cannot be created safely by Sencho.',
        networks: resolved.networks,
      });
    }

    if (!resolved.autoCreateEnabled) {
      throw new MissingExternalNetworksError({
        kind: 'prompt',
        message: 'One or more external networks required by this stack are missing on this node.',
        networks: resolved.networks,
      });
    }

    const docker = DockerController.getInstance(this.nodeId);
    const createdNames: string[] = [];
    const recordCreatedNetworks = (level: 'info' | 'warning') => {
      if (createdNames.length === 0) return;
      invalidateNodeCaches(this.nodeId);
      recordNetworkAutoCreatedActivity(this.nodeId, stackName, createdNames, level, ctx);
    };

    for (const network of resolved.networks) {
      try {
        await docker.createNetwork({ Name: network.name, Driver: 'bridge' });
        createdNames.push(network.name);
      } catch (createErr) {
        // Authoritative re-check: continue only if the network now exists.
        let exists = false;
        try {
          const knownStacks = await FileSystemService.getInstance(this.nodeId).getStacks();
          const snapshot = await docker.getDependencySnapshot(knownStacks);
          exists = snapshot.networks.some((n) => n.name === network.name);
        } catch (snapErr) {
          console.warn(
            '[ComposeService] Post-create snapshot failed for %s:',
            sanitizeForLog(network.name),
            sanitizeForLog(getErrorMessage(snapErr, 'unknown')),
          );
        }
        if (!exists) {
          recordCreatedNetworks('warning');
          throw new MissingExternalNetworksError({
            kind: 'create_failed',
            message: `Failed to create external network "${network.name}".`,
            networks: resolved.networks,
            createdNames,
            remainingNames: resolved.networks
              .map((missingNetwork) => missingNetwork.name)
              .filter((name) => !createdNames.includes(name)),
          });
        }
        // Race-existing: do not record in createdNames.
      }
    }

    // Re-resolve before Compose, out of the same project the first pass read.
    const recheck = await resolveMissingExternalNetworks(this.nodeId, stackName, renderCtx);
    if (recheck.status !== 'ok' || recheck.networks.length > 0) {
      recordCreatedNetworks('warning');
      throw new MissingExternalNetworksError({
        kind: recheck.status === 'ok' ? 'create_failed' : 'unavailable',
        message: 'External networks were still missing after automatic creation.',
        networks: recheck.networks,
        createdNames,
        remainingNames: recheck.networks.map((n) => n.name),
      });
    }

    recordCreatedNetworks('info');
  }

  /**
   * Open a GitOps deploy operation for this stack, or nothing when there is no
   * generation to bind.
   *
   * Returns closures rather than ids so the caller cannot terminate an
   * operation it never started. A stack with no live application, or one whose
   * target has nothing applied, has no deploy identity to record, so the whole
   * thing is a no-op. Recording never fails the deploy: the store describes
   * what happened, it does not make it happen.
   *
   * `deployOperationId` lets a caller with durable prior intent (Git
   * dispatch's `deploy_dispatched` record; a dispatch whose intent could
   * not be recorded never calls this) open this deploy's transitions under
   * an id it already knows, so recovery of an interrupted attempt can find
   * this deploy's rows by exact id rather than guessing which deploy ran
   * under it. Ordinary callers omit it and get a freshly minted id,
   * unchanged behavior.
   */
  private beginGitOpsDeploy(stackName: string, deployOperationId?: string): GitOpsDeployHandle | null {
    try {
      const app = GitOpsStore.getInstance().getLiveDirectApplication(stackName);
      if (!app || app.lifecycle_status !== 'active') return null;
      const target = GitOpsStore.getInstance().getTarget(app.id, this.nodeId);
      const generationId = target?.applied_generation_id;
      if (!target || target.target_status !== 'active' || !generationId) return null;

      const tx = GitOpsTransitions.getInstance();
      const envelope = {
        operationId: deployOperationId ?? randomUUID(),
        actor: 'system:compose',
        trigger: 'deploy',
        at: Date.now(),
      };
      const record = (what: string, write: () => void): boolean => {
        try {
          write();
          return true;
        } catch (error) {
          console.error(
            '[GitOps] Could not record deploy %s for %s (application %s, generation %s):',
            what,
            sanitizeForLog(stackName),
            app.id,
            generationId,
            error instanceof Error ? error.stack ?? error.message : String(error),
          );
          return false;
        }
      };
      if (!record('start', () => tx.deployStarted(app.id, this.nodeId, generationId, envelope))) {
        return null;
      }
      return {
        generationId,
        gitopsOperationId: envelope.operationId,
        bound: () => record('binding', () => tx.deployBound(app.id, this.nodeId, generationId, envelope)),
        failed: (failureClass) => record('failure', () => tx.deployFailed(app.id, this.nodeId, failureClass, envelope)),
      };
    } catch (error) {
      console.error(
        '[GitOps] Could not open a deploy operation for %s:',
        sanitizeForLog(stackName),
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  /**
   * Name the GitOps deploy operation a failed deploy belongs to on the
   * error that leaves the mutation method, so a caller settling its own
   * durable evidence (Git dispatch's reconcile attempt) can correlate the
   * failure to the exact deploy record instead of guessing by timestamp.
   * Guarded because `catch` holds `unknown`: a thrown primitive would
   * make the property assignment itself throw, replacing the original
   * deploy failure inside its own catch block. An untracked deploy (no
   * handle) never calls this, which the caller reads as "no id exists".
   */
  private stampGitOpsDeployId(err: unknown, gitopsOperationId: string): void {
    if (typeof err === 'object' && err !== null) {
      (err as { gitopsDeployOperationId?: string }).gitopsDeployOperationId = gitopsOperationId;
    }
  }

  /**
   * Retire the stack's per-service recovery snapshots after a successful
   * stack-scoped deploy or update replaced its runtime. Those snapshots point at
   * images the stack is no longer running, so offering one would be a rollback
   * behind the deploy the operator just ran.
   *
   * Deliberately after the compose up and only on success: a run that failed
   * before handing off left the previous workload provably intact, and its
   * snapshots still describe what is running.
   *
   * Best effort by design: the deploy already succeeded and its own evidence is
   * recorded, so failing it over an offer the operator can decline would be the
   * worse outcome. Dynamic import for the same reason as above: this module and
   * the recovery services form an import cycle.
   */
  private async retireStaleServiceRecoveries(stackName: string): Promise<void> {
    try {
      const { ServiceUpdateRecoveryService } = await import('./ServiceUpdateRecoveryService');
      ServiceUpdateRecoveryService.getInstance().invalidateActiveForStack(this.nodeId, stackName);
    } catch (error) {
      console.error(
        '[ComposeService] Failed to retire stale service recovery records for %s:',
        sanitizeForLog(stackName),
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async deployStack(
    stackName: string,
    ws?: WebSocket,
    atomic?: boolean,
    ctx?: DeployInvocationContext,
    /**
     * Confirms the images a plain `up` would fetch are the ones the gate
     * evaluated. When set, the deploy pulls the candidate services first, and
     * any candidate no service could be named for by its own reference, verifies
     * the digests, and then runs `up --pull never`, so Compose cannot fetch a
     * service image between the check and the container replacement. A boundary
     * with no candidates exists when the gate must prevent a fetch it did not
     * clear, such as a not-yet-due interval policy or a model that would not
     * render; undefined keeps a non-pulling deploy identical.
     */
    verification?: DeployCandidateVerification,
  ): Promise<{ recoveryId: string | null; deployedGenerationId: string | null; gitopsOperationId: string | null }> {
    if (ctx?.overlayDir) {
      assertGitOverlaySource(ctx.source);
      // The whole deploy reads the overlay, so every Compose run it starts,
      // including the compensation compose up in the catch below, runs inside
      // this scope and withholds its output.
      if (!decryptedComposeOutputWithheld()) {
        return runWithDecryptedComposeOutput(
          { stackName, nodeId: this.nodeId },
          () => this.deployStack(stackName, ws, atomic, ctx, verification),
        );
      }
    }
    await this.assertSopsOverlayOrRefuse(stackName, ctx?.overlayDir);
    // A digest-pinned up names the root file and override itself.
    await this.refuseIfMutationFilesFenced(
      stackName,
      ctx?.overlayDir,
      Object.keys(ctx?.digestPins ?? {}).length > 0,
    );
    // Before the guard: a render that fails on a missing required variable
    // should say so, not that the guard could not read the model.
    await this.assertRequiredEnvPresent(stackName, ctx?.overlayDir);
    const render = this.sharedRender(stackName, ctx?.overlayDir);
    await this.assertDockerEndpointSafe(
      stackName,
      { kind: 'up', pinnedServices: Object.keys(ctx?.digestPins ?? {}) },
      ctx?.overlayDir,
      render,
    );
    await this.assertNoSecretVolumeUse(stackName, render);
    // Compose's reconciliation purges retained pre_start hook containers with
    // their volumes for a service with no replica left to survive the plan.
    await this.assertNoHookVolumeCleanup(stackName, { kind: 'project-up' }, render);
    // An `up` matches containers by project label, so a project another folder
    // also claims would have its container replaced by this one. Refuse before
    // any network, image, or container is touched. The crash check after the up
    // looks for the containers under this project.
    const project = await this.assertDeployProjectClaimSafe(stackName, ctx, render);
    const stackDir = this.resolveStackDir(stackName, ctx);
    // The overlay is the project this deploy will actually run, so the guard
    // reads it rather than the live stack.
    await this.assertSafePilotBindMapping(stackName, ctx?.overlayDir);
    await this.ensureExternalNetworksForDeploy(stackName, ctx);

    const debug = isDebugEnabled();
    const t0 = Date.now();
    if (debug) console.debug('[ComposeService:debug] deployStack', { stackName, stackDir, atomic });
    const sendOutput = (data: string) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    };

    const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
    const recoverySvc = atomic ? StackUpdateRecoveryService.getInstance() : null;
    let recoveryId: string | null = null;
    let handedOff = false;

    if (atomic && recoverySvc) {
      sendOutput('=== Capturing rollback generation for atomic deploy ===\n');
      const candidate = await recoverySvc.captureCandidate({
        nodeId: this.nodeId,
        stackName,
        createdBy: 'atomic-deploy',
        operationKind: 'deployment',
      });
      recoveryId = candidate.id;
      if (!recoverySvc.markAcquired(candidate.id)) {
        await recoverySvc.abandon(candidate.id);
        throw new Error('Failed to mark recovery generation as acquired');
      }
      // The handoff comes later, after the verification pulls and the up's
      // admission, as in updateStack: a handoff supersedes the stack's previous
      // rollback point, so a refusal that comes first (a data restore's fence, a
      // policy block) abandons a candidate that is still a candidate and leaves
      // the previous point current.
    }

    // ComposeService is the only producer of deploy events: every deploy path
    // (manual, bulk, Git auto-deploy, App Store, scheduler, webhook) funnels
    // through here, so recording it anywhere else would double-count. A Git
    // dispatch deploy passes the id it durably recorded as its deploy intent
    // (a dispatch whose intent could not be recorded never reaches this call
    // at all), so recovery of an interrupted attempt finds this deploy's
    // rows by exact id; every other caller lets an id be minted here,
    // unchanged.
    // Armed once the up's argv is assembled and opened only after the up's
    // admission, just before the first irreversible step. A data restore's
    // fence refusing a command before Compose is handed the up opens no record;
    // any other failure after arming opens it in the catch, so it is recorded
    // as a failed pre_mutation deploy, and a failure before arming records
    // nothing.
    // Assigned inside the registry-auth callback, so the type is held open here.
    let gitopsDeploy = null as GitOpsDeployHandle | null;
    let gitopsArmed = false;
    let upLease = null as FsWorkLeaseLike | null;
    let composeHandedOff = false;
    let composeSha256: string | null = null;

    try {
      await this.withRegistryAuth(async (env) => {
        const digestPins = ctx?.digestPins;
        let overlayDir: string | null = null;
        try {
          const upAction = ['up', '-d', '--remove-orphans'];
          if (ctx?.keptFiles && ctx.keptFiles.length > 0) {
            const keptNote = await this.keptNoteFor(stackName, ctx.keptFiles);
            if (keptNote) sendOutput(`=== ${keptNote} ===\n`);
            upAction.push('--force-recreate');
          }
          // The verified candidates were just pulled by the boundary below;
          // letting `up` fetch again would reopen the window the verification
          // closed. Only services the gate evaluated as candidates are pulled,
          // so a service with no pull_policy is not re-fetched here.
          if (verification && verification.imagesFirst !== 'pull') upAction.push('--pull', 'never');
          let args: string[];
          if (digestPins && Object.keys(digestPins).length > 0) {
            const pinned = await this.withDigestPinOverlay(
              stackName,
              upAction,
              stackDir,
              digestPins,
            );
            args = pinned.args;
            overlayDir = pinned.overlayDir;
          } else {
            args = await this.authoredComposeArgs(stackName, upAction, stackDir);
          }
          // From here a failure other than a fence refusal is a failed deploy
          // (the record is opened in the catch when it is not open yet).
          gitopsArmed = true;
          // The notice runs before the gates are superseded: a crash inside this
          // bounded, best-effort check must not leave a running workload with its
          // gate already retired.
          await this.noteComposeVersionSkew(stackName, 'deploy', sendOutput);
          if (verification) {
            // `up` would fetch these images itself, inside the same command that
            // replaces the containers. Pulling the exact services first creates
            // the boundary the update paths already have: the verifier sees what
            // actually landed, and a block throws here, before any container is
            // touched. A verification with no services and no verifier exists to
            // keep `up` from fetching an image the gate did not clear, such as a
            // not-yet-due interval image or one behind an unrenderable model.
            // No `--ignore-buildable`: a service that declares both `image:` and
            // `build:` is only in this list when its pull policy makes Compose
            // fetch the image, and the boundary must fetch exactly that.
            if (verification.pullServices.length > 0) {
              sendOutput('=== Pulling registry images ===\n');
              await this.execute(
                'docker',
                await this.authoredComposeArgs(
                  stackName,
                  ['pull', ...verification.pullServices],
                  stackDir,
                ),
                stackDir, ws, true, env, getComposeStallTimeoutMs(),
              );
            }
            const hidesRefs = verification.pullRefs.length > 0
              && (decryptedComposeOutputWithheld() || await hidesPulls(stackName, this.nodeId));
            for (const { ref, platform } of verification.pullRefs) {
              sendOutput(hidesRefs ? '=== Pulling an image ===\n' : `=== Pulling ${ref} ===\n`);
              await this.execute(
                'docker', ['pull', ...(platform ? ['--platform', platform] : []), ref],
                stackDir, ws, true, env, getComposeStallTimeoutMs(),
              );
            }
            if (!verification.imagesFirst) await verification.verifyPulled?.();
          }
          // The images the up would still pull or build itself are fetched
          // here, so the claim check below runs after the slow part and not
          // before it.
          sendOutput('=== Preparing images ===\n');
          args.push(...await this.acquireImagesForUp(stackName, args, stackDir, ws, env, verification?.keepImages));
          // Nothing fetches or builds after this, so what the node holds now is
          // what the services and their hooks start.
          if (verification?.imagesFirst) await verification.verifyPulled?.();
          // The up's own files are admitted against a data restore's directory
          // fences here, after the pulls and the verification and before the
          // first irreversible step (orphan removal, retiring the gates), and
          // the lease is held until the up has exited. A fence recorded during
          // the pulls is refused here with nothing changed; one recorded after
          // the legacy-orphan lookup below waits for the up instead of landing
          // under it, and one recorded between the two is refused by the lookup.
          upLease = await admitComposeProcess({ cwd: stackDir, args, env });
          // Legacy orphans are looked up here, read-only, and removed only once
          // the candidate check has passed, so a refused image leaves the
          // running containers it found untouched. The lookup's `compose ps` is
          // fenced work too: a data restore's refusal of it leaves this method
          // as the refusal, before the handoff and before the GitOps record,
          // instead of being logged as a Compose error and read as no orphans.
          let legacyOrphans: Array<{ Id: string }> = [];
          try {
            legacyOrphans = await DockerController.getInstance(this.nodeId)
              .getLegacyOrphanContainersByStack(stackName);
          } catch (e) {
            if (isDataRestoreFenceError(e)) throw e;
            console.warn('Failed to look up legacy containers for %s: %s', sanitizeForLog(stackName), errorMessageForLog(e));
          }
          // A project can have started under this name while the images were
          // pulled or built, so the claim is checked again before the first
          // step that changes anything.
          await this.assertDeployProjectClaimSafe(stackName, ctx);
          await DockerController.getInstance(this.nodeId)
            .removeOwnHooks(stackName, { project, madeFor: legacyOrphans.map(({ Id }) => Id) });
          // Nothing has been refused past this point: the previous rollback point
          // is superseded here and not earlier, once the deploy is committed to
          // running.
          if (atomic && recoverySvc && recoveryId) {
            if (!recoverySvc.handoff(recoveryId, this.nodeId, stackName)) {
              throw new Error('Failed to hand off recovery generation');
            }
            handedOff = true;
            if (!recoverySvc.markReconciling(recoveryId)) {
              throw new Error('Failed to mark recovery generation as reconciling after handoff');
            }
          }
          ctx?.beforeUp?.();
          recordDeployedProject(this.nodeId, stackName, project);
          await removeSetAside(this.nodeId, stackName, project);
          gitopsDeploy = this.beginGitOpsDeploy(stackName, ctx?.gitopsDeployOperationId);
          try {
            if (legacyOrphans.length > 0) {
              sendOutput(`=== Cleaning up legacy orphan containers before deployment ===\n`);
              await DockerController.getInstance(this.nodeId)
                .removeContainers(legacyOrphans.map((c) => c.Id));
            }
          } catch (e) {
            console.warn('Failed to clean up legacy containers for %s:', sanitizeForLog(stackName), e);
          }
          // End the gates from any earlier run here, after the arguments and the
          // registry auth have resolved and immediately before the compose up
          // replaces the containers they are observing, so neither a refused
          // deploy nor a poll in the compose up's own seconds costs a live gate.
          // The snapshots are retired further down, once this has provably
          // succeeded.
          await this.supersedeGatesForContainerOp(stackName, 'the stack was redeployed during the observation');
          composeSha256 = await RollbackGenerationStore.composeFileSha256(this.nodeId, stackName);
          DatabaseService.getInstance().openComposeRun(this.nodeId, stackName);
          composeHandedOff = true;
          await this.execute('docker', args, stackDir, ws, true, env, getComposeStallTimeoutMs(), undefined, upLease);
        } finally {
          upLease?.release();
          upLease = null;
          if (overlayDir) {
            await fs.promises.rm(overlayDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }, sendOutput);

      // Post-Deploy Health Probe
      await new Promise(resolve => setTimeout(resolve, 3000));

      const dockerController = DockerController.getInstance(this.nodeId);
      const containers = await dockerController.getDocker().listContainers({
        all: true,
        filters: { label: [`com.docker.compose.project=${project}`] }
      });

      for (const containerInfo of containers) {
        if (containerInfo.State === 'exited' && !isPreStartHookContainer(containerInfo.Labels)) {
          const container = dockerController.getDocker().getContainer(containerInfo.Id);
          const inspectData = await container.inspect();
          const exitCode = inspectData.State.ExitCode;

          if (exitCode !== 0) {
            throw this.createContainerCrashError(exitCode);
          }
        }
      }

      DatabaseService.getInstance().closeComposeRun(this.nodeId, stackName);
      await stackWentThrough(this.nodeId, stackName, composeSha256);
      if (atomic && recoverySvc && recoveryId) {
        if (!recoverySvc.markImmediateVerified(recoveryId)) {
          console.warn(
            '[ComposeService] Could not CAS immediate_verified for recovery %s',
            sanitizeForLog(recoveryId),
          );
        }
      }
      // The deploy replaced every service's image, so the per-service snapshots
      // taken before it stop being rollback targets. This is the one commit every
      // deploy path (route, template, webhook, scheduler, mesh, blueprint, Git
      // apply) passes through. A stack rollback runs its own compose up, so the
      // route settles it there.
      await this.retireStaleServiceRecoveries(stackName);
      if (debug) console.debug(`[ComposeService:debug] deployStack completed in ${Date.now() - t0}ms`, { stackName });
      gitopsDeploy?.bound();
    } catch (deployError) {
      // A data restore's fence refusing a command before Compose was handed
      // the up (the verification pull, the up's own admission, or the legacy
      // orphan lookup's `compose ps`) is a
      // refusal, not a failed deploy: no GitOps deploy record is opened for it.
      // Any other failure once the up's argv was assembled opens the record if
      // the admission had not yet, so it is recorded as before.
      const fenceRefusedBeforeUp = isDataRestoreFenceError(deployError) && !composeHandedOff;
      if (gitopsArmed && !gitopsDeploy && !fenceRefusedBeforeUp) {
        gitopsDeploy = this.beginGitOpsDeploy(stackName, ctx?.gitopsDeployOperationId);
      }
      // Classified by whether Compose was handed the mutation. Only a failure
      // before that leaves the previous workload provably intact.
      gitopsDeploy?.failed(composeHandedOff ? 'post_mutation' : 'pre_mutation');
      // Name the GitOps deploy operation this failure belongs to on the
      // error that leaves this method; both rethrow arms carry it (see
      // stampGitOpsDeployId).
      if (gitopsDeploy) {
        this.stampGitOpsDeployId(deployError, gitopsDeploy.gitopsOperationId);
      }
      // A policy refusal from the pre-up verification is not a failed deploy:
      // the pull changed only the local image store and no container was
      // replaced. Abandon the captured generation instead of compensating a
      // runtime that is still the one it captured, so a block cannot recreate
      // running containers.
      if (deployError instanceof Error && deployError.name === 'PulledCandidateBlockedError') {
        if (atomic && recoverySvc && recoveryId) {
          await recoverySvc.abandon(recoveryId);
        }
        throw deployError;
      }
      // A data restore's fence refused a file the up opens, or the legacy
      // orphan lookup before it, ahead of Compose being handed the up: the
      // previous runtime is still the one the
      // generation captured, so it is abandoned, not compensated (which would
      // restore files under the fence and be refused the same way), and the
      // refusal leaves this method as itself. The handoff has not happened yet
      // on this path, so the abandon takes effect and the stack's previous
      // rollback point stays current.
      if (isDataRestoreFenceError(deployError) && !composeHandedOff) {
        if (atomic && recoverySvc && recoveryId) {
          await recoverySvc.abandon(recoveryId);
        }
        throw deployError;
      }
      if (atomic && recoverySvc && handedOff && recoveryId) {
        sendOutput('\n=== Deployment failed - restoring previous runtime from recovery generation ===\n');
        const generationId = recoveryId;
        let rollbackNote: string | undefined;
        const rolledBack = await compensateOrSwallow(() =>
          recoverySvc.compensateWithCandidate(
            generationId,
            (overridePath, invocation, overlay, beforeUp, madeByRun) => this.composeUpWithRecoveryOverride(
              stackName,
              overridePath,
              ws,
              invocation,
              overlay,
              beforeUp,
              madeByRun,
            ),
            undefined,
            // The live output has named these already.
            (keptFiles) => { rollbackNote = keptFilesNote(keptFiles); },
          ),
          (note) => {
            rollbackNote = note;
            sendOutput(`\n=== ${note} ===\n`);
          },
        );
        const wrapped = new ComposeRollbackError(deployError, true, rolledBack, rollbackNote);
        if (gitopsDeploy) {
          wrapped.gitopsDeployOperationId = gitopsDeploy.gitopsOperationId;
        }
        throw wrapped;
      }
      if (atomic && recoverySvc && recoveryId && !handedOff) {
        await recoverySvc.abandon(recoveryId);
      }
      throw deployError;
    }
    // Reached only on a successful deploy (the catch above always rethrows). Record
    // the drift baseline here so every deploy path gets one, not just the manual
    // route: bulk, Git-source, App Store, scheduler, and webhook deploys all funnel
    // through this method. Internally guarded; awaited so it cannot race later work.
    await DriftLedgerService.getInstance().recordBaseline(this.nodeId, stackName);
    // Reconcile the ledger against the just-deployed runtime: findings this deploy
    // fixed are resolved and any it left are recorded (and surfaced in the activity
    // feed) now, instead of waiting for someone to open the Drift tab. The rollback
    // route re-deploys through this method, so it is covered; a failed atomic deploy
    // instead restores the previous files and throws above, so that recovery path
    // reconciles on its next deploy or scan, not here. Best-effort internally.
    await DriftLedgerService.getInstance().reconcileStack(this.nodeId, stackName);
    // Refresh the exposure cache so posture reflects the just-deployed model.
    // Best-effort: a refresh failure logs a warning but never fails the deploy.
    try {
      await this.refreshExposureCache(stackName);
    } catch (err) {
      console.warn('[ComposeService] Exposure refresh failed after deploy for %s:',
        sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(err, 'unknown')));
    }
    return {
      recoveryId,
      deployedGenerationId: gitopsDeploy?.generationId ?? null,
      gitopsOperationId: gitopsDeploy?.gitopsOperationId ?? null,
    };
  }

  streamLogs(stackName: string, ws: WebSocket) {
    let isClosed = false;
    let isFirstRun = true;
    let isWaitingForActivity = false;

    const followers = new Set<ReturnType<typeof spawn>>();
    const isOpen = () => !isClosed && ws.readyState === WebSocket.OPEN;
    ws.once('close', () => {
      isClosed = true;
      for (const child of followers) {
        try {
          child.kill();
        } catch (err) {
          console.error('[Stacks] Failed to stop Docker log follower:', err);
        }
      }
    });

    const startStream = async () => {
      if (!isOpen()) return;

      // Canonical js/path-injection barrier at the fs.stat sink.
      const baseResolved = path.resolve(this.baseDir);
      const stackDir = path.resolve(baseResolved, stackName);
      let stackDirGone = !stackDir.startsWith(baseResolved + path.sep);
      if (!stackDirGone) {
        try {
          const st = await fs.promises.stat(stackDir);
          stackDirGone = !st.isDirectory();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            stackDirGone = true;
          }
          // Other stat failures: keep the existing compose-ps path.
        }
      }
      if (!isOpen()) return;
      if (stackDirGone) {
        ws.send(`\r\n\x1b[33m[Sencho] Stack directory is gone. Log stream idle.\x1b[0m\r\n`);
        return;
      }

      try {
        const dockerController = DockerController.getInstance(this.nodeId);
        const containers = await dockerController.getContainersByStack(stackName);
        if (!isOpen()) return;

        if (!containers || containers.length === 0) {
          if (!isWaitingForActivity) {
            ws.send(`\r\n\x1b[33m[Sencho] No containers found. Waiting for activity...\x1b[0m\r\n`);
            isWaitingForActivity = true;
          }
          setTimeout(startStream, 2000);
          return;
        }

        const runningContainers = containers.filter((c: any) => c.State === 'running');

        if (!isFirstRun && runningContainers.length === 0) {
          if (!isWaitingForActivity) {
            ws.send(`\r\n\x1b[33m[Sencho] Log stream ended. Waiting for container activity...\x1b[0m\r\n`);
            isWaitingForActivity = true;
          }
          setTimeout(startStream, 2000);
          return;
        }

        const containersToLog = isFirstRun ? containers : runningContainers;
        isFirstRun = false;
        isWaitingForActivity = false;

        for (const container of containersToLog) {
          const rawName = container.Names?.[0]?.replace(/^\//, '') || container.Id;
          const displayName = normalizeContainerName(rawName, stackName);
          let lineBuffer = '';

          const sendOutput = (data: Buffer) => {
            if (ws.readyState === WebSocket.OPEN) {
              lineBuffer += data.toString();
              const lines = lineBuffer.split(/\r?\n/);
              lineBuffer = lines.pop() || '';
              for (const line of lines) {
                ws.send(LogFormatter.process(`${displayName} | ${line}`) + '\r\n');
              }
            }
          };

          const flushBuffer = () => {
            if (lineBuffer && ws.readyState === WebSocket.OPEN) {
              ws.send(LogFormatter.process(`${displayName} | ${lineBuffer}`) + '\r\n');
              lineBuffer = '';
            }
          };

          const child = spawn('docker', ['logs', '-f', '-t', '--tail', '100', rawName], {
            env: {
              ...process.env,
              PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
            }
          });
          followers.add(child);
          // A failed spawn emits both error and close. Count it only once.
          child.on('error', err => console.error('[Stacks] Docker log follower failed:', err));
          child.once('close', () => {
            followers.delete(child);
            flushBuffer();
            if (followers.size === 0 && isOpen()) setTimeout(startStream, 1000);
          });
          child.stdout?.on('data', sendOutput);
          child.stderr?.on('data', sendOutput);
        }
      } catch (err) {
        if (isOpen()) {
          if (!isWaitingForActivity) {
            // A refusal names the file and the reason; "Retrying" alone would
            // hide why no container is ever found.
            ws.send(err instanceof ComposeExpansionRefusal
              ? `\r\n\x1b[33m[Sencho] ${err.message} Retrying...\x1b[0m\r\n`
              : `\r\n\x1b[31m[Sencho] Error tracking containers. Retrying...\x1b[0m\r\n`);
            isWaitingForActivity = true;
          }
          setTimeout(startStream, 2000);
        }
      }
    };

    startStream();
  }


  /**
   * True when the global-flag prefix carries an explicit `--env-file`.
   * Positional scan: a compose file or env file literally named `--env-file`
   * is a flag value, not the flag itself, so skip each flag's value token.
   * Sencho always emits the two-token form, and the `=` form is accepted too
   * so a future writer cannot silently defeat the check.
   */
  private hasExplicitEnvFileFlag(args: string[]): boolean {
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if (token.startsWith('--env-file=')) return true;
      if (
        token === '-f'
        || token === '--file'
        || token === '--env-file'
        || token === '--project-directory'
        || token === '-p'
        || token === '--project-name'
      ) {
        if (token === '--env-file') return true;
        i++;
      }
    }
    return false;
  }

  /**
   * Refuse a process-selected interpolation env file that is not a regular file.
   *
   * Every Compose child inherits `COMPOSE_ENV_FILES` from the Sencho process,
   * while a recovery replay only pins the files its generation recorded. A FIFO
   * named there is not in the argv at all, so Compose would open it and wait for
   * a writer instead of naming the unusable input. Entries resolve against the
   * working directory Compose gets, the way Compose resolves them. A missing or
   * unresolvable entry is left to Compose, which reports it without waiting.
   * An explicit `--env-file` replaces the variable for interpolation, so a list
   * that run never reads cannot refuse it.
   *
   * The working directory is the validated stack path, and the entry is the
   * operator's own process environment, never request data. The check is a
   * metadata stat only: the same value is already passed unchanged to the
   * Compose child, so refusing to inspect it would not narrow the child's reach.
   */
  private async assertProcessEnvFilesRegular(workingDir: string, args: string[]): Promise<void> {
    if (this.hasExplicitEnvFileFlag(args)) return;
    // The capture reads the same selection, so the guard names the file Compose
    // opens. Compose splits on commas and skips empty entries, but every
    // non-empty entry is used verbatim: spaces around a name are filename
    // characters, not separators.
    for (const entry of composeEnvFilesFromProcess()) {
      const abs = path.resolve(workingDir, entry);
      let stat: import('fs').Stats;
      try {
        stat = await fs.promises.stat(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        throw Object.assign(
          new Error(`Env file ${entry} selected by COMPOSE_ENV_FILES is not a regular file`),
          { code: 'NOT_A_FILE' },
        );
      }
    }
  }

  /**
   * Pinned compose-up with a recovery override layered last
   * (`--pull never --no-build`). Used by manual rollback and deploy/update
   * compensation. When `invocation` is set, Compose args come from the
   * generation capture instead of the live database-derived invocation.
   * `beforeUp` runs once every guard has passed and the up's files are
   * admitted, before the stack's hooks are removed and Compose is spawned; a
   * refused up never runs it, and a Compose failure after it does not undo it. It
   * is told the Compose project the up acts on (a secret when it comes from an
   * overlay) and can refuse the up by throwing. A project another folder claims refuses the up with
   * `ComposeProjectClaimError`. When it answers with files that the restore
   * kept, every container is made again: one that Compose sees no reason to
   * replace would go on using the replaced file. `madeByRun` names the services
   * whose containers were all made by the failed run that is rolled back.
   */
  async composeUpWithRecoveryOverride(
    stackName: string,
    overridePath: string,
    ws?: WebSocket,
    invocation?: RollbackInvocationRecord | null,
    overlay?: Pick<DeployInvocationContext, 'overlayDir' | 'overlayBinding'>,
    beforeUp?: (project: string) => void | { keptFiles: readonly KeptEntry[] } | Promise<void | { keptFiles: readonly KeptEntry[] }>,
    madeByRun?: ReadonlySet<string>,
  ): Promise<ComposeMutationResult> {
    // Same confidentiality boundary as a deploy against an overlay: a manual
    // rollback restores into one and streams its Compose output.
    if (overlay?.overlayDir && !decryptedComposeOutputWithheld()) {
      return runWithDecryptedComposeOutput(
        { stackName, nodeId: this.nodeId },
        () => this.composeUpWithRecoveryOverride(stackName, overridePath, ws, invocation, overlay, beforeUp, madeByRun),
      );
    }
    // A recovery up pins every service to its rollback tag, so it recreates a
    // protected service whether or not the operation it compensates did.
    await this.assertDockerEndpointSafe(stackName, { kind: 'update' }, overlay?.overlayDir);
    if (overlay?.overlayDir && overlay.overlayBinding) {
      GitOpsDecryptOverlay.getInstance().assertBinding(overlay.overlayDir, overlay.overlayBinding);
    }
    // Canonical js/path-injection barrier at the working directory shared by
    // the spawn and the inherited env-file guard: the stack name is resolved
    // against the compose root and must stay inside it. An overlay working
    // directory is prepared by Sencho for this operation and carries no
    // request path.
    const overlayDir = overlay?.overlayDir;
    const baseResolved = path.resolve(this.baseDir);
    const stackDir = overlayDir ?? this.resolveValidatedStackDir(stackName);
    if (!overlayDir && !stackDir.startsWith(baseResolved + path.sep)) {
      throw new Error('Invalid stack path');
    }
    const sendOutput = (data: string) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    };
    const upAction = ['up', '-d', '--remove-orphans', '--pull', 'never', '--no-build'];
    const recoveryArgs = await this.buildComposeArgsWithRecoveryOverride(
      stackName,
      upAction,
      overridePath,
      invocation ?? null,
      stackDir,
    );
    // The recovery is about to run this exact invocation, so both checks below
    // read the same one, from one render: the captured file set, the env
    // selection, the recovery layer, and the decrypt overlay, all as assembled.
    // `buildComposeArgsWithRecoveryOverride` appends the action last, so the
    // global-flag prefix is this argv without those tokens.
    const composeArgsPrefix = recoveryArgs.slice(0, recoveryArgs.length - upAction.length);
    const render = this.sharedRender(stackName, overlay?.overlayDir, composeArgsPrefix);
    // A captured generation that reached a secret volume is refused even when
    // the current files no longer do.
    await this.assertNoSecretVolumeUse(stackName, render);
    // A recovery up runs the same hook purge as any other up.
    await this.assertNoHookVolumeCleanup(stackName, { kind: 'project-up' }, render);
    // Ordinary deployment already refuses a mismapped overlay; a rollback
    // restoring a relative mount has the same consequence, so the Pilot
    // host-path guard refuses on the same terms.
    await this.assertSafePilotBindMapping(stackName, overlay?.overlayDir, composeArgsPrefix, render);
    await this.withRegistryAuth(async (env) => {
      // The child inherits COMPOSE_ENV_FILES from this process whether or not
      // the invocation names that file, so check it at the last moment before
      // the spawn.
      await this.assertProcessEnvFilesRegular(stackDir, recoveryArgs);
      // The up runs with --remove-orphans on the project, so a project another
      // folder also claims would lose its containers here. Refuse before the up
      // is spawned, as a deploy and an update do. Its fallback reads the live
      // files, so it comes after the env-file check above.
      const project = await this.assertRenderedUpProjectClaimSafe(stackName, render, overlay?.overlayDir, true);
      const up = { render, composeArgsPrefix, overridePath, overlayDir };
      await this.withHookImagePins(stackName, up, async (pins) => {
        await this.assertNoContainerLoss(stackName, project, up, madeByRun);
        const args = [...composeArgsPrefix, ...pins, ...upAction];
        // Every check above can refuse, and so can the admission; the caller's
        // step for a restore that is going ahead runs only once none did.
        const lease = await admitComposeProcess({ cwd: stackDir, args, env });
        try {
          // Open before the first container stops: a restore cut short there leaves services down that nobody stopped.
          DatabaseService.getInstance().openComposeRun(this.nodeId, stackName);
          const kept = (await beforeUp?.(project))?.keptFiles ?? [];
          const keptNote = await this.keptNoteFor(stackName, kept);
          if (keptNote) sendOutput(`\n=== ${keptNote} ===\n`);
          // That step can still refuse, and a refused restore leaves a hook as it is.
          await DockerController.getInstance(this.nodeId).removeOwnHooks(stackName, { project });
          const upArgs = kept.length > 0 ? [...args, '--force-recreate'] : args;
          await this.execute('docker', upArgs, stackDir, ws, true, env, getComposeStallTimeoutMs(), undefined, lease);
        } finally {
          lease.release();
        }
      });
    }, sendOutput);
    return { mutatedByCompose: true };
  }

  /** The project of a recovery up as its files say, without the layer of the recovery point and with `layer`. */
  private declaredRender(stackName: string, { composeArgsPrefix, overridePath, overlayDir }: RecoveryUp, layer?: string): SharedRender {
    const at = composeArgsPrefix.lastIndexOf(overridePath);
    const prefix = composeArgsPrefix.filter((_arg, index) => index !== at && index !== at - 1);
    return this.sharedRender(stackName, overlayDir, layer ? [...prefix, '-f', layer] : prefix);
  }

  /** Run with a generated layer on disk. For a decrypted copy it is written there, and is removed with it. */
  private async withGeneratedLayer<T>(overlayDir: string | undefined, name: string, text: string, run: (file: string) => Promise<T>): Promise<T> {
    const dir = await fs.promises.mkdtemp(path.join(overlayDir ?? os.tmpdir(), DIGEST_PIN_TEMP_PREFIX));
    try {
      const file = path.join(dir, name);
      await fs.promises.writeFile(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return await run(file);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Refuse a recovery up that would remove a container that a restored service
   * runs on, or that holds data in a volume without a name. See
   * `helpers/rollbackContainerLoss.ts`. What cannot be read refuses it too.
   */
  private async assertNoContainerLoss(stackName: string, project: string, up: RecoveryUp, madeByRun?: ReadonlySet<string>): Promise<void> {
    const read = async (render: SharedRender): Promise<ReplicaProject> => {
      const result = await render();
      if (result.rendered === null) throw new Error(renderFailureReason(result));
      try {
        return JSON.parse(result.rendered) as ReplicaProject;
      } catch {
        // The parser quotes the output, which can hold decrypted values.
        throw new Error('the render output is not JSON');
      }
    };
    let refusal: string | null = null;
    try {
      const restored = await read(up.render);
      const containers = await DockerController.getInstance(this.nodeId).getDocker().listContainers({
        all: true, filters: { label: [`com.docker.compose.project=${project}`] },
      });
      const shared = findSharedLoss(restored, project, containers);
      const shrinking = findShrinking(restored, containers, madeByRun);
      const unnamed = !shared && shrinking.size > 0
        ? findUnnamedVolumeLoss(restored, await this.withGeneratedLayer(
          up.overlayDir, 'without-scale.yml', withoutScaleLayer(Object.keys(restored.services ?? {})),
          (layer) => read(this.declaredRender(stackName, up, layer)),
        ), shrinking)
        : null;
      if (!shared && unnamed === null) return;
      const fromGit = await isGitProject(stackName, this.nodeId);
      refusal = shared ? sharedContainerRefusal(shared.user, shared.target, fromGit) : unnamedVolumeRefusal(unnamed ?? '', fromGit);
    } catch (error) {
      console.error('[ComposeService] Could not check what a rollback of %s would remove:', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    }
    throw Object.assign(new Error(refusal ?? CONTAINER_LOSS_UNREADABLE), { code: 'ROLLBACK_PROHIBITED' });
  }

  /**
   * Run a recovery up with the extra compose arguments that keep its `pre_start`
   * hooks on the restored version (`hookImagePinLayer`). They are read from the
   * project the up runs, so every rollback gets them, whenever its point was
   * captured. A project whose hooks cannot be read refuses the rollback: one of
   * them could start an image the policy was not asked about.
   *
   * The layer repeats interpolated values of the hooks.
   */
  private async withHookImagePins(
    stackName: string,
    up: RecoveryUp,
    run: (pins: string[]) => Promise<void>,
  ): Promise<void> {
    const read = async (render: SharedRender): Promise<RenderedProject> => {
      const result = await render();
      if (result.rendered !== null) return JSON.parse(result.rendered) as RenderedProject;
      console.error('[ComposeService] Could not read the pre_start hooks of %s for a rollback:', sanitizeForLog(stackName), sanitizeForLog(renderFailureReason(result)));
      throw Object.assign(new Error(HOOK_IMAGES_UNREADABLE), { code: 'ROLLBACK_PROHIBITED' });
    };
    const restored = await read(up.render);
    if (!hasOwnHookImage(restored)) return run([]);
    const layer = hookImagePinLayer(await read(this.declaredRender(stackName, up)), restored);
    if (!layer) return run([]);
    await this.withGeneratedLayer(up.overlayDir, 'hook-images.yml', layer, (file) => run(['-f', file]));
  }

  /**
   * Authored (+ mesh) compose args with an optional recovery override, and the
   * bind remap layered last. When `invocation` is provided, use its validated
   * captured prefix so recovery does not mix restored files with the live
   * deploy-spec / project-env selection.
   */
  public async buildComposeArgsWithRecoveryOverride(
    stackName: string,
    action: string[],
    recoveryOverridePath: string | null,
    invocation?: RollbackInvocationRecord | null,
    stackDirOverride?: string,
  ): Promise<string[]> {
    const useCaptured = hasUsableCapturedInvocation(invocation);
    const out = useCaptured
      ? ['compose', ...await this.composePrefixFromCapturedInvocation(stackName, invocation, stackDirOverride)]
      : await this.authoredComposePrefix(stackName, stackDirOverride);

    if (useCaptured && invocation.meshEnabled) {
      await this.appendCapturedMeshLayer(stackName, out);
    }

    if (recoveryOverridePath) {
      // A captured invocation encodes its file set once it recorded its compose
      // layers; older generations did not, so for those the implicit override
      // still has to be named or the trailing layer silently drops it.
      await this.ensureExplicitComposeFiles(
        stackName,
        out,
        !useCaptured || !invocation?.composeLayers,
      );
      out.push('-f', recoveryOverridePath);
    }
    await this.appendPersistentBindRemap(
      stackName,
      out,
      stackDirOverride,
      action.includes('up') || action.includes('create'),
    );
    out.push(...action);
    // The recovery layer pins the root file and override (or the captured
    // file set) after the caller's own ask, so the argv itself is asked,
    // whatever the action.
    await refuseIfComposeArgvFenced(stackDirOverride ?? path.join(this.baseDir, stackName), out);
    // A captured recovery invocation builds its file set without the authored
    // prefix, so the check has to run here as well: a restored generation can
    // name a compose layer that was never validated by this guard. Its captured
    // env selection and project directory travel in the same argv.
    await assertComposeInputsWithinExpansionLimits({
      cwd: stackDirOverride ?? path.join(this.baseDir, stackName),
      invocation: out,
    });
    return out;
  }

  /**
   * The image and platform of each service of a project, and the platform of an
   * image that is not a service's own: the service's `platform`, or the
   * project-wide `DOCKER_DEFAULT_PLATFORM`. `up` applies that default and
   * `config` does not show it, so a layer added to the render asks Compose for
   * the value; the environment `config` can print is not parsed, because a
   * value that spans lines can look like another variable there. Null leaves the
   * choice to the daemon. Without `source` this reads the project a deploy of
   * the stack runs, with the same files, env files and project directory. A
   * failure names missing variables at most: Compose errors can quote file
   * content, and callers record and show the message. For a captured project
   * from Git it names none, because Compose reads the copy without the rules a
   * stack from Git has, and a file outside the repository can name them. For a
   * decrypted copy or a prepared invocation it names none either. For those and
   * for every project from Git, a platform that is not a known name is replaced
   * by one that says only that.
   */
  public async projectPlatforms(stackName: string, source?: ProjectPlatformSource): Promise<ProjectPlatforms> {
    const captured = source && 'project' in source ? source.project : undefined;
    const overlayDir = source && 'overlayDir' in source ? source.overlayDir : undefined;
    const prepared = source && 'args' in source ? source : undefined;
    const dir = captured?.dir ?? overlayDir ?? prepared?.cwd ?? this.resolveValidatedStackDir(stackName);
    // The Mesh layer names no platform, and regenerating it writes live state.
    const invocation = source && 'project' in source && source.invocation
      ? { ...source.invocation, meshEnabled: false }
      : null;
    const fromGit = await isGitProject(stackName, this.nodeId);
    let model: {
      name?: string;
      services?: Record<string, {
        platform?: string; image?: string; pre_start?: unknown; scale?: number; deploy?: { replicas?: number };
      } | null>;
      jobs?: Record<string, { platform?: string; image?: string; pull_policy?: string } | null>;
      [PLATFORM_LAYER_KEY]?: unknown;
    };
    let inputs: string[] = [];
    const layerDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), PLATFORM_LAYER_TEMP_PREFIX));
    try {
      const layer = path.join(layerDir, 'platform.yml');
      await fs.promises.writeFile(layer, `${PLATFORM_LAYER_KEY}: "\${DOCKER_DEFAULT_PLATFORM:-}"\n`, { flag: 'wx', mode: 0o600 });
      const args = prepared
        ? [...prepared.args]
        : (await this.buildComposeArgsWithRecoveryOverride(stackName, [], null, invocation, captured?.dir ?? overlayDir)).slice(1);
      // A rollback always names its files. A capture that did not record them
      // gets the ones it holds under the names Compose looks for.
      if (captured && !args.includes('-f')) {
        for (const names of [COMPOSE_ROOT_FILENAMES, COMPOSE_OVERRIDE_FILENAMES]) {
          const held = names.find((name) => fs.existsSync(path.join(dir, name)));
          if (held) args.push('-f', held);
        }
      }
      let env: Record<string, string> | null = null;
      if (args.includes('-f')) {
        args.push('-f', layer);
      } else {
        env = await composeFileEnvWithLayer({ cwd: dir, invocation: args, layer });
        if (!env) throw new Error('the environment that selects the compose files could not be read');
      }
      args.push('config', '--format', 'json', '--no-env-resolution');
      if (captured) inputs = await composeModelInputPaths({ cwd: dir, invocation: args });
      if (prepared) await assertComposeInputsWithinExpansionLimits({ cwd: dir, invocation: args });
      model = JSON.parse(await this.captureCompose(args, dir, 20_000, env ?? undefined));
    } catch (error) {
      const missing = overlayDir || prepared || (captured && fromGit)
        ? []
        : parseMissingRequiredVars(getErrorMessage(error, ''));
      throw new Error(missing.length > 0
        ? `these required variables have no value: ${missing.join(', ')}`
        : 'Sencho could not render the Compose files');
    } finally {
      await fs.promises.rm(layerDir, { recursive: true, force: true });
    }
    await captured?.assertInputs(inputs);
    const fallback = model[PLATFORM_LAYER_KEY];
    if (typeof fallback !== 'string') throw new Error('the default platform of the project could not be read');
    const hides = Boolean(overlayDir || prepared || fromGit);
    const shown = (platform: string | undefined) =>
      (platform && hides && !isKnownPlatform(platform) ? HIDDEN_PLATFORM : platform || null);
    // Compose names an image it builds for a service or a job that names none.
    const imageOf = (name: string, spec: { image?: string } | null) => spec?.image || `${model.name ?? stackName}-${name}`;
    return {
      services: Object.entries(model.services ?? {}).map(([name, service]) => {
        const image = imageOf(name, service);
        return {
          name,
          image,
          platform: shown(service?.platform || fallback),
          ...(service?.image ? {} : { generated: true as const }),
          ...((service?.scale ?? service?.deploy?.replicas) === 0 ? { zeroReplicas: true as const } : {}),
          hooks: hookImages(service?.pre_start, image),
        };
      }),
      jobs: Object.entries(model.jobs ?? {}).map(([name, job]) => ({
        image: imageOf(name, job), platform: shown(job?.platform || fallback), ownPlatform: Boolean(job?.platform), pullPolicy: job?.pull_policy ?? null,
      })),
      fallback: shown(fallback),
    };
  }

  /** The platform of each service, by service name, and whether a hook of the project runs its image too, from `projectPlatforms`. */
  public async servicePlatforms(
    stackName: string,
    source?: ProjectPlatformSource,
  ): Promise<Map<string, { platform: string | null; hook: boolean }>> {
    const { services } = await this.projectPlatforms(stackName, source);
    // A rollback starts every service of a captured project, a restore from the live files only one.
    return new Map(services.map(({ name, image, platform }) => [name, {
      platform,
      hook: services.some((other) => (source || other.name === name) && other.hooks.some((hook) => sameImageRef(hook, image))),
    }]));
  }

  /**
   * `projectPlatforms` for a compose file that is not in the stack folder yet.
   * It is read as if it were there: with the override file, the `.env` and the
   * project env files the folder has now.
   */
  public async projectPlatformsForContent(stackName: string, content: string): Promise<ProjectPlatforms> {
    const stackDir = this.resolveValidatedStackDir(stackName);
    const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), PLATFORM_LAYER_TEMP_PREFIX));
    try {
      const file = path.join(workDir, 'compose.yaml');
      await fs.promises.writeFile(file, content, { flag: 'wx', mode: 0o600 });
      const exists = fs.existsSync(stackDir);
      const cwd = exists ? stackDir : workDir;
      const args = ['-f', file, '--project-directory', cwd];
      if (exists) {
        const override = await FileSystemService.getInstance(this.nodeId).getOverrideFilename(stackName);
        if (override) args.push('-f', path.join(stackDir, override));
        args.push(...await authoredComposeEnvFileArgs(stackName, this.nodeId));
      }
      return await this.projectPlatforms(stackName, { cwd, args });
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true });
    }
  }

  /**
   * Re-apply the Mesh override layer when the generation captured Mesh as enabled.
   * Uses live ensureStackOverride (same absolute override path semantics as deploy).
   */
  private async appendCapturedMeshLayer(stackName: string, args: string[]): Promise<void> {
    const overridePath = await MeshService.getInstance().ensureStackOverride(this.nodeId, stackName);
    if (!overridePath) {
      throw new Error(
        `Captured Mesh-enabled invocation cannot regenerate mesh override for stack "${stackName}"`,
      );
    }
    await this.ensureExplicitComposeFiles(stackName, args, true);
    args.push('-f', overridePath);
  }

  /**
   * When args lack `-f`, pin the stack compose file (and optionally the user
   * override) so a trailing override layer is accepted by docker compose.
   */
  private async ensureExplicitComposeFiles(
    stackName: string,
    args: string[],
    includeUserOverride: boolean,
  ): Promise<void> {
    if (args.includes('-f')) return;
    const fsSvc = FileSystemService.getInstance(this.nodeId);
    args.push('-f', await fsSvc.getComposeFilename(stackName));
    if (!includeUserOverride) return;
    try {
      const userOverride = await fsSvc.getOverrideFilename(stackName);
      if (userOverride) args.push('-f', userOverride);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'INVALID_STACK_NAME' || code === 'INVALID_PATH' || code === 'SYMLINK_ESCAPE') {
        throw err;
      }
      console.warn(
        '[ComposeService] could not resolve user compose override while pinning compose files:',
        sanitizeForLog((err as Error).message),
      );
    }
  }

  private resolveValidatedStackDir(stackName: string): string {
    const stackDir = path.resolve(this.baseDir, stackName);
    if (!isPathWithinBase(stackDir, this.baseDir) || path.resolve(this.baseDir) === stackDir) {
      throw new Error('Invalid stack path');
    }
    return stackDir;
  }

  /**
   * Pin `-p <stack>` when Compose runs from an override directory.
   *
   * The project name normally comes from the working-directory basename, so a
   * single-file stack carries no `-p` in its live or captured prefix. A SOPS
   * decrypt overlay changes that basename to the operation id; without the pin
   * Compose creates a stray project and leaves the real stack untouched.
   */
  private pinProjectNameForOverride(
    stackName: string,
    args: string[],
    stackDirOverride?: string,
  ): void {
    if (!stackDirOverride) return;
    if (path.resolve(stackDirOverride) === this.resolveValidatedStackDir(stackName)) return;
    if (this.hasProjectNameFlag(args)) return;
    if (this.composeDeclaresProjectName(args, path.resolve(stackDirOverride))) return;
    const composeIdx = args.indexOf('compose');
    args.splice(composeIdx >= 0 ? composeIdx + 1 : 0, 0, '-p', stackName);
  }

  /**
   * A compose file with a top-level `name:` already fixes the project name, so
   * an overlay's working-directory basename cannot leak into it. The pin must
   * not override the authored name, or a SOPS deploy would start a second
   * project beside the one the stack already runs.
   */
  private composeDeclaresProjectName(args: string[], stackDir: string): boolean {
    const resolvedStackDir = path.resolve(stackDir);
    const files: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '-f' || args[i] === '--file') files.push(args[i + 1]);
    }
    if (files.length === 0) {
      // No explicit -f, so Compose's own discovery decides: the two families in
      // the order Compose resolves them, roots before the implicit override.
      files.push(...COMPOSE_ROOT_FILENAMES, ...COMPOSE_OVERRIDE_FILENAMES);
    }
    for (const file of files) {
      const abs = path.resolve(resolvedStackDir, file);
      // Canonical inline js/path-injection barrier at the read sink: only the
      // stack tree is read. Generated overlay layers (digest pin, mesh,
      // recovery) live outside it and cannot declare a project name.
      if (!abs.startsWith(resolvedStackDir + path.sep)) continue;
      try {
        const content = fs.readFileSync(abs, 'utf8');
        // A compose layer is small; anything larger is not one, and the read is
        // synchronous on the deploy path.
        if (content.length > 1_048_576) continue;
        const doc: unknown = parseYaml(content);
        if (doc !== null && typeof doc === 'object' && !Array.isArray(doc)) {
          const name = (doc as Record<string, unknown>).name;
          if (typeof name === 'string' && name.trim() !== '') return true;
        }
      } catch {
        // A missing, unreadable, or non-YAML layer cannot declare a name.
      }
    }
    return false;
  }

  /**
   * Positional scan: a compose file or env file literally named `-p` is a flag
   * value, not a project-name flag, so skip each flag's value token.
   */
  private hasProjectNameFlag(args: string[]): boolean {
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if (token === '-f' || token === '--file' || token === '--env-file' || token === '--project-directory') {
        i++;
        continue;
      }
      if (token === '-p' || token === '--project-name') return true;
    }
    return false;
  }

  /** Rebase a captured absolute stack path onto the overlay root when present. */
  private remapCapturedAbsToRoot(abs: string, stackDir: string, pathRoot: string): string | null {
    const remapped = path.resolve(pathRoot, path.relative(stackDir, abs));
    return isPathWithinBase(remapped, pathRoot) ? remapped : null;
  }

  /**
   * The real form of a captured path, falling back to the lexical one when it
   * does not resolve (missing, dangling, or unreadable). Compose reports a
   * missing env file itself; an unresolvable path is not a path escape.
   */
  private async realCapturedPath(abs: string): Promise<string> {
  try {
    return await fs.promises.realpath(abs);
  } catch {
    return abs;
  }
}

  /**
   * Resolve a captured `--env-file` to the path recovery must launch with.
   *
   * Capture emits the path of a selected project env file, which is the real
   * path for a configured file and the compose-root spelling for the
   * context-directory fallback, and the helper that produced it authorizes any
   * path inside the compose root, not only inside the stack directory. A stack
   * whose selected env file links to a sibling in that root therefore captures
   * an env-file recovery has to accept, so recovery validates against the same
   * root instead of a narrower one. Containment is decided on the real path, as
   * capture does, so a name inside the root whose link target leaves it is
   * refused rather than followed. An in-stack path is mirrored under the
   * overlay root; an authorized path outside the stack directory keeps its live
   * location, because a recovery overlay mirrors the stack directory alone.
   * Both the lexical and the real compose root are matched, so a relocated
   * (symlinked) compose directory still resolves, and the mirror is derived in
   * the coordinates of the root that matched. Anything outside the compose root
   * is refused, at the entry barrier in the form static analysis credits and
   * again on the real path below.
   *
   * A target that exists has to be a regular file: the generation omitted it, so
   * a restore never replaced whatever now sits there, and a FIFO reaching Compose
   * waits for a writer instead of naming the invalid input.
   */
  private async resolveCapturedEnvFile(
    stackName: string,
    abs: string,
    stackDir: string,
    pathRoot: string,
  ): Promise<string> {
    const baseResolved = path.resolve(this.baseDir);
    // Real compose base plus the lexical stack name, the same rule the
    // generation store applies, so a stack dir that links elsewhere stays out.
    const realBase = await this.realCapturedPath(baseResolved);
    // Canonical js/path-injection barrier inline with the realpath read below:
    // the guard sits at the read and covers one constant root, because the
    // analysis does not credit a guard over two alternative roots. A linked
    // compose root lets a captured env file be spelled through the physical
    // root; that spelling is rebased onto the lexical root first, so the one
    // barrier covers both spellings and refuses everything outside the compose
    // root with the message the refusal already used.
    let absResolved = path.resolve(abs);
    if (realBase !== baseResolved && absResolved.startsWith(realBase + path.sep)) {
      absResolved = path.join(baseResolved, absResolved.slice(realBase.length + path.sep.length));
    }
    if (!absResolved.startsWith(baseResolved + path.sep)) {
      throw new Error(`Captured env-file path escapes stack directory for "${stackName}"`);
    }
    const roots = [{ stackDir, base: baseResolved }];
    if (realBase !== baseResolved) {
      roots.push({ stackDir: path.join(realBase, stackName), base: realBase });
    }
    let realAbs: string;
    try {
      realAbs = await fs.promises.realpath(absResolved);
    } catch {
      // Compose reports a missing env file itself; an unresolvable path is
      // not a path escape, so the guarded spelling stands.
      realAbs = absResolved;
    }
    const overlayResolved = path.resolve(pathRoot);
    for (const root of roots) {
      if (!isPathWithinBase(realAbs, root.stackDir)) continue;
      // The root that matched decides the coordinate system the path is rebased
      // in. A captured spelling that already lives under it is kept, so a stack
      // file that links to a sibling keeps its own name; otherwise the real path
      // is used, because a linked compose root puts the captured lexical name
      // outside the real stack directory while the file itself is inside it.
      const matched = isPathWithinBase(abs, root.stackDir) ? abs : realAbs;
      const remapped = this.remapCapturedAbsToRoot(matched, root.stackDir, pathRoot);
      if (!remapped) {
        throw new Error(`Captured env-file path escapes overlay directory for "${stackName}"`);
      }
      // Canonical js/path-injection barrier inline with the stat below, in the
      // same single-root shape as the entry barrier. The type is checked on the
      // path recovery passes to Compose, not the captured spelling: an in-stack
      // file is read through the overlay, and a captured link may only keep
      // working because the overlay holds the target.
      const overlayPath = path.resolve(remapped);
      if (!overlayPath.startsWith(overlayResolved + path.sep)) {
        throw new Error(`Captured env-file path escapes overlay directory for "${stackName}"`);
      }
      let overlayIsFile: boolean;
      try {
        overlayIsFile = (await fs.promises.stat(overlayPath)).isFile();
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        // A missing file is left for Compose, which reports it itself.
        if (code === 'ENOENT') return remapped;
        if (code !== 'ELOOP' && code !== 'ENOTDIR') throw e;
        overlayIsFile = false;
      }
      if (!overlayIsFile) {
        throw Object.assign(
          new Error(`Captured env-file for stack "${stackName}" is not a regular file`),
          { code: 'NOT_A_FILE' },
        );
      }
      return remapped;
    }
    if (roots.some(root => isPathWithinBase(realAbs, root.base))) {
      // Authorized input outside the stack directory keeps its live location.
      // The checked spelling is the one the entry barrier covered, which is how
      // a linked compose root rebases the physical spelling onto the lexical
      // one; both resolve to the same file.
      let liveIsFile: boolean;
      try {
        liveIsFile = (await fs.promises.stat(absResolved)).isFile();
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return abs;
        if (code !== 'ELOOP' && code !== 'ENOTDIR') throw e;
        liveIsFile = false;
      }
      if (!liveIsFile) {
        throw Object.assign(
          new Error(`Captured env-file for stack "${stackName}" is not a regular file`),
          { code: 'NOT_A_FILE' },
        );
      }
      return abs;
    }
    throw new Error(`Captured env-file path escapes stack directory for "${stackName}"`);
  }

  /**
   * Refuse a captured compose layer whose real target Compose would open
   * outside the compose root, and one that exists but is not a regular file. The
   * path is the one recovery passes to `-f`, resolved against the working
   * directory (the stack, or an overlay outside that root). A lexical name
   * inside the stack can still be a symlink.
   * A missing path is left for Compose: restore writes held files back, and an
   * omitted layer that is simply absent is not an escape. A dangling or
   * looping link cannot be shown to stay inside the root, so it is refused.
   * A target inside the compose root stays allowed, including a shared file
   * outside the stack directory, but only while it is a regular file: a FIFO or
   * socket there reaches Compose and waits or fails there instead of naming the
   * invalid input, and the generation omitted the file, so a restore never
   * replaced it. When the working directory itself is an overlay outside the
   * compose root, a target inside that overlay is allowed too.
   */
  private async assertCapturedComposeLayerTarget(layer: string, pathRoot: string): Promise<void> {
    // Canonical js/path-injection barrier inline with the sinks below: the
    // containment check sits at the sink because static analysis credits
    // neither the caller's check nor a helper. The layer is opened relative to
    // the working directory, so that directory is the base.
    const rootResolved = path.resolve(pathRoot);
    const lexical = path.resolve(rootResolved, layer);
    if (!lexical.startsWith(rootResolved + path.sep)) {
      throw Object.assign(
        new Error(`Captured compose layer "${layer}" escapes the recovery working directory`),
        { code: 'SYMLINK_ESCAPE' },
      );
    }
    try {
      await fs.promises.lstat(lexical);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    let real: string;
    try {
      real = await fs.promises.realpath(lexical);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
        throw Object.assign(
          new Error(`Captured compose layer "${layer}" does not resolve inside the compose directory`),
          { code: 'SYMLINK_ESCAPE' },
        );
      }
      throw e;
    }
    const baseResolved = path.resolve(this.baseDir);
    const realBase = await this.realCapturedPath(baseResolved);
    const cwdInside = isPathWithinBase(pathRoot, baseResolved) || isPathWithinBase(pathRoot, realBase);
    const allowed = isPathWithinBase(real, baseResolved)
      || isPathWithinBase(real, realBase)
      || (!cwdInside && isPathWithinBase(real, pathRoot));
    if (!allowed) {
      throw Object.assign(
        new Error(`Captured compose layer "${layer}" resolves outside the compose directory`),
        { code: 'SYMLINK_ESCAPE' },
      );
    }
    // Containment is settled; now ask what Compose would actually open. A shared
    // layer inside the compose root is a supported partial input, but only
    // while it stays a regular file: a FIFO or socket there would reach Compose
    // and wait or fail there instead of naming the input. The stat follows the
    // link to the target Compose opens, and a missing file is left for Compose.
    let targetIsFile: boolean;
    try {
      targetIsFile = (await fs.promises.stat(lexical)).isFile();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code !== 'ELOOP' && code !== 'ENOTDIR') throw e;
      targetIsFile = false;
    }
    if (!targetIsFile) {
      throw Object.assign(
        new Error(`Captured compose layer "${layer}" is not a regular file`),
        { code: 'NOT_A_FILE' },
      );
    }
  }

  /**
   * Rebuild a spawn-safe compose global-flag prefix from a generation's
   * captured invocation. Captured paths must resolve inside the stack
   * directory (a captured `--env-file` inside the compose root, which is the
   * root its capture-time validation uses); when overlayDir is set, absolute
   * --env-file and --project-directory paths are rewritten under that overlay.
   * Compose layers are also checked on the real path Compose will open.
   */
  private async composePrefixFromCapturedInvocation(
    stackName: string,
    invocation: RollbackInvocationRecord,
    overlayDir?: string,
  ): Promise<string[]> {
    const stackDir = this.resolveValidatedStackDir(stackName);
    const pathRoot = overlayDir ? path.resolve(overlayDir) : stackDir;
    // Empty prefix is valid (single-file auto-discovery at capture time).
    const raw = [...invocation.composeArgsPrefix];
    const out: string[] = [];
    // Compose picks the root compose file and the implicit override by name, so
    // an ordinary single-file stack captured no -f and left the choice to
    // discovery. Recovery pins the layers the generation captured instead:
    // otherwise a root added after capture wins discovery and the recovery runs
    // a configuration the generation never held. Only the layers Compose
    // selects at the project root belong here, never an included file.
    if (invocation.composeLayers && !raw.includes('-f') && !raw.includes('--file')) {
      for (const layer of invocation.composeLayers) {
        if (!isValidRelativeStackPath(layer)) {
          throw new Error(`Invalid captured compose layer path for stack "${stackName}"`);
        }
        if (!isPathWithinBase(path.resolve(stackDir, layer), stackDir)) {
          throw new Error(`Captured compose layer path escapes stack directory for "${stackName}"`);
        }
        await this.assertCapturedComposeLayerTarget(layer, pathRoot);
        out.push('-f', layer);
      }
    }
    // Pinning a COMPOSE_FILE selection as an -f list drops the working
    // directory's env file out of the interpolation environment. The recorded
    // files go back as ordered --env-file flags, the same order the live run
    // applied them in, so a value only the stack root .env holds survives the
    // translation and a key both files define keeps its live winner. Repeated
    // --env-file flags replace the project directory default, which is why
    // the recorded list carries that file too instead of letting the flags
    // drop it. A prefix that already named an env file selected its own and
    // is replayed below unchanged.
    // The list is also recorded outside a COMPOSE_FILE chain, but only as an
    // empty list that pins the absence of a default env file; see below.
    if (invocation.interpolationEnvFiles !== undefined && !raw.includes('--env-file')) {
      // An empty record means no default env file existed at capture. Naming
      // an empty input replaces discovery, so an `.env` that appeared since
      // stays out of the recovered project's interpolation environment.
      if (invocation.interpolationEnvFiles.length === 0) out.push('--env-file', EMPTY_ENV_FILE);
      for (const envRel of invocation.interpolationEnvFiles) {
        if (!isValidRelativeStackPath(envRel)) {
          throw new Error(`Invalid captured interpolation env file for stack "${stackName}": "${envRel}"`);
        }
        const envAbs = path.resolve(stackDir, envRel);
        if (!isPathWithinBase(envAbs, stackDir)) {
          throw new Error(`Captured interpolation env file escapes stack directory for "${stackName}"`);
        }
        out.push('--env-file', await this.resolveCapturedEnvFile(stackName, envAbs, stackDir, pathRoot));
      }
    }
    for (let i = 0; i < raw.length; i++) {
      const token = raw[i];
      if (token === '-f' || token === '--file') {
        const file = raw[++i];
        if (!file || !isValidRelativeStackPath(file)) {
          throw new Error(`Invalid captured compose file path for stack "${stackName}"`);
        }
        if (!isPathWithinBase(path.resolve(stackDir, file), stackDir)) {
          throw new Error(`Captured compose file path escapes stack directory for "${stackName}"`);
        }
        await this.assertCapturedComposeLayerTarget(file, pathRoot);
        out.push('-f', file);
        continue;
      }
      if (token === '--env-file') {
        const envPath = raw[++i];
        if (!envPath) {
          throw new Error(`Invalid captured --env-file for stack "${stackName}"`);
        }
        out.push('--env-file', await this.resolveCapturedEnvFile(
          stackName,
          path.resolve(envPath),
          stackDir,
          pathRoot,
        ));
        continue;
      }
      if (token === '--project-directory') {
        const dir = raw[++i];
        if (!dir) {
          throw new Error(`Invalid captured --project-directory for stack "${stackName}"`);
        }
        const abs = path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(stackDir, dir);
        if (!isPathWithinBase(abs, stackDir)) {
          throw new Error(`Captured project-directory escapes stack directory for "${stackName}"`);
        }
        const remapped = this.remapCapturedAbsToRoot(abs, stackDir, pathRoot);
        if (!remapped) {
          throw new Error(`Captured project-directory escapes overlay directory for "${stackName}"`);
        }
        out.push('--project-directory', remapped);
        continue;
      }
      if (token === '-p' || token === '--project-name') {
        const name = raw[++i];
        if (!name || name !== (invocation.projectName || stackName)) {
          throw new Error(`Captured project name mismatch for stack "${stackName}"`);
        }
        out.push('-p', stackName);
        continue;
      }
      throw new Error(`Unsupported captured compose flag "${token}" for stack "${stackName}"`);
    }
    this.pinProjectNameForOverride(stackName, out, overlayDir);
    return out;
  }

  async updateStack(
    stackName: string,
    ws?: WebSocket,
    atomic?: boolean,
    beforeUp?: () => Promise<void>,
  ): Promise<{ recoveryId: string | null; deployedGenerationId: string | null; gitopsOperationId: string | null }> {
    await this.assertSopsOverlayOrRefuse(stackName);
    await this.refuseIfMutationFilesFenced(stackName, undefined, false);
    await this.assertRequiredEnvPresent(stackName);
    const render = this.sharedRender(stackName);
    await this.assertDockerEndpointSafe(stackName, { kind: 'update' }, undefined, render);
    await this.assertNoSecretVolumeUse(stackName, render);
    // Compose's reconciliation purges retained pre_start hook containers with
    // their volumes for a service with no replica left to survive the plan.
    await this.assertNoHookVolumeCleanup(stackName, { kind: 'project-up' }, render);
    // The update's `up --remove-orphans` acts on the whole Compose project, so
    // a same-named project running from another folder would be replaced while
    // this stack's images are pulled. Refuse before the capture and the pulls.
    // The crash check after the up looks for the containers under this project.
    const project = await this.assertUpProjectClaimSafe(stackName, render);
    await this.assertSafePilotBindMapping(stackName);
    const stackDir = path.join(this.baseDir, stackName);
    const debug = isDebugEnabled();
    const t0 = Date.now();
    if (debug) console.debug('[ComposeService:debug] updateStack', { stackName, stackDir, atomic });
    const sendOutput = (data: string) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    };

    // Opened once the update is committed to recreating containers, not at the
    // top: an update that fails during capture or classification never reached
    // Compose, so there is no deploy to record.
    let gitopsDeploy: ReturnType<ComposeService['beginGitOpsDeploy']> = null;
    let composeHandedOff = false;
    let composeSha256: string | null = null;
    let upLease: FsWorkLeaseLike | null = null;

    // Dynamic import avoids a static cycle (recovery imports getComposeCommandTimeoutMs).
    const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
    const recoverySvc = StackUpdateRecoveryService.getInstance();
    let recoveryId: string | null = null;
    let handedOff = false;

    try {
      sendOutput('=== Validating stack for update ===\n');
      sendOutput('=== Capturing rollback generation ===\n');
      const candidate = await recoverySvc.captureCandidate({
        nodeId: this.nodeId,
        stackName,
        createdBy: null,
        operationKind: 'update',
      });
      recoveryId = candidate.id;

      const buildServices = await loadStackBuildServices(this.nodeId, stackName);
      const buildAware = buildServices.length > 0;

      try {
        await this.withRegistryAuth(async (env) => {
          if (buildAware) {
            sendOutput('=== Building images ===\n');
            await this.execute(
              'docker',
              await this.authoredComposeArgs(stackName, ['build', '--pull']),
              stackDir, ws, true, env, getComposeStallTimeoutMs(),
            );
            sendOutput('=== Pulling registry images ===\n');
            // Unlike the plain-up boundary, a registry update builds every
            // build-backed service first and this pull skips them, so a
            // service with both `image:` and `build:` runs the build. The `up`
            // below uses `--pull never`, so it cannot fetch the registry image
            // over that build.
            await this.execute(
              'docker',
              await this.authoredComposeArgs(stackName, ['pull', '--ignore-buildable']),
              stackDir, ws, true, env, getComposeStallTimeoutMs(),
            );
          } else {
            sendOutput('=== Pulling latest images ===\n');
            await this.execute(
              'docker',
              await this.authoredComposeArgs(stackName, ['pull']),
              stackDir, ws, true, env, getComposeStallTimeoutMs(),
            );
          }
        }, sendOutput);
      } catch (acquireError) {
        // Acquisition failure: abandon candidate; leave runtime untouched.
        await recoverySvc.abandon(candidate.id);
        recoveryId = null;
        throw acquireError;
      }

      if (!recoverySvc.markAcquired(candidate.id)) {
        await recoverySvc.abandon(candidate.id);
        throw new Error('Failed to mark recovery generation as acquired');
      }

      // Last point before the runtime is touched. The policy was evaluated
      // before this update started, but a Compose save can land while the
      // images are pulled, so it is confirmed once more against a fresh render.
      // A refusal here leaves the previous runtime intact and the candidate
      // abandoned, never a compensating rollback of an update that never ran.
      if (beforeUp) await beforeUp();

      // The pulls this update needs already ran above, and a build-backed
      // service runs the image it just built. `up` must not fetch again:
      // `pull_policy: always` would otherwise pull a registry image over the
      // built one, after the gate proved the installed image. Built, and its
      // files admitted against a data restore's directory fences, before the
      // generation is handed off and before any legacy orphan is removed: a
      // fence refusal here leaves every container in place and the candidate
      // abandoned. A fence recorded after it either refuses the update at the
      // orphan classification's own `compose ps`, still before any container
      // is removed, or waits for this lease, which is held until the up has
      // exited. `--no-build` for the same reason as `--pull never`: an image
      // removed since the check is an error, not a new build nobody checked.
      const upArgs = await this.authoredComposeArgs(stackName, ['up', '-d', '--remove-orphans', '--pull', 'never', '--no-build']);
      upLease = await admitComposeProcess({ cwd: stackDir, args: upArgs });

      const dockerController = DockerController.getInstance(this.nodeId);
      sendOutput('=== Classifying legacy orphans ===\n');
      const classified = await dockerController.classifyLegacyOrphansForUpdate(stackName);
      if (classified.status === 'classification_failed') {
        await recoverySvc.abandon(candidate.id);
        recoveryId = null;
        throw new Error(`Legacy orphan classification failed: ${classified.error}`);
      }

      // A project can have started under this name while the images were built
      // and pulled, so the claim is checked again before the handoff. A refusal
      // abandons the candidate and keeps the previous rollback point.
      await this.assertUpProjectClaimSafe(stackName);
      await dockerController.removeOwnHooks(stackName, { project, madeFor: classified.status === 'orphans' ? classified.ids : [] });

      if (!recoverySvc.handoff(candidate.id, this.nodeId, stackName)) {
        await recoverySvc.abandon(candidate.id);
        recoveryId = null;
        throw new Error('Failed to hand off recovery generation');
      }
      handedOff = true;
      if (!recoverySvc.markReconciling(candidate.id)) {
        throw new Error('Failed to mark recovery generation as reconciling after handoff');
      }
      recordDeployedProject(this.nodeId, stackName, project);
      await removeSetAside(this.nodeId, stackName, project);

      if (classified.status === 'orphans') {
        sendOutput(`=== Removing ${classified.ids.length} legacy orphan container(s) ===\n`);
        const results = await dockerController.removeContainers(classified.ids);
        const failed = results.filter((r) => !r.success);
        if (failed.length > 0) {
          const refused = failed.find((r) => r.refused);
          throw new Error(
            `Failed to remove ${failed.length} legacy orphan container(s) after handoff`
            + (refused?.error ? `: ${refused.error}` : ''),
          );
        }
      }

      gitopsDeploy = this.beginGitOpsDeploy(stackName);
      await this.withRegistryAuth(async (env) => {
        sendOutput('=== Recreating containers ===\n');
        const args = upArgs;
        // Before the gates are superseded: a crash inside this bounded,
        // best-effort check must not leave a running workload with its gate
        // already retired.
        await this.noteComposeVersionSkew(stackName, 'update', sendOutput);
        // End the gates from any earlier run here, for the same reason as the
        // deploy path: after the arguments and the registry auth have resolved,
        // and immediately before the compose up replaces the containers they are
        // observing.
        await this.supersedeGatesForContainerOp(stackName, 'the stack was updated during the observation');
        // Set only once Compose is genuinely about to receive the mutation:
        // reading compose args or resolving registry auth can still fail with
        // the previous workload provably intact.
        composeSha256 = await RollbackGenerationStore.composeFileSha256(this.nodeId, stackName);
        DatabaseService.getInstance().openComposeRun(this.nodeId, stackName);
        composeHandedOff = true;
        await this.execute('docker', args, stackDir, ws, true, env, getComposeStallTimeoutMs(), undefined, upLease ?? undefined);
      }, sendOutput);
      upLease?.release();
      upLease = null;

      // Immediate verification probe
      await new Promise((resolve) => setTimeout(resolve, 3000));

      const containers = await dockerController.getDocker().listContainers({
        all: true,
        filters: { label: [`com.docker.compose.project=${project}`] },
      });

      for (const containerInfo of containers) {
        if (containerInfo.State === 'exited' && !isPreStartHookContainer(containerInfo.Labels)) {
          const container = dockerController.getDocker().getContainer(containerInfo.Id);
          const inspectData = await container.inspect();
          const exitCode = inspectData.State.ExitCode;
          if (exitCode !== 0) {
            throw this.createContainerCrashError(exitCode);
          }
        }
      }

      DatabaseService.getInstance().closeComposeRun(this.nodeId, stackName);
      await stackWentThrough(this.nodeId, stackName, composeSha256);
      if (!recoverySvc.markImmediateVerified(candidate.id)) {
        console.warn(
          '[ComposeService] Could not CAS immediate_verified for recovery %s',
          sanitizeForLog(candidate.id),
        );
      }

      // The update replaced every service's image, so the per-service snapshots
      // taken before it stop being rollback targets. With the same step on the
      // deploy path, this is the one place a stack runtime change retires them.
      await this.retireStaleServiceRecoveries(stackName);

      sendOutput('=== Stack updated successfully ===\n');

      // Defer prune until gate retention / gate link. The verified primitive
      // re-reads rollback holds immediately before each removal, so a hold
      // created after this check still protects its image.
      try {
        const pruneOnUpdate = DatabaseService.getInstance().getGlobalSettings()['prune_on_update'] === '1';
        if (pruneOnUpdate) {
          const result = await DockerController.getInstance(this.nodeId).pruneDanglingImages();
          if (!result.success) {
            sendOutput(`=== Image prune did not complete: ${sanitizeForLog(result.failures.join('; '))} ===\n`);
          } else {
            const reclaimed = result.reclaimedBytesUnknown
              ? ' · reclaimed unknown'
              : result.reclaimedBytes > 0
                ? ` · ${result.reclaimedBytesEstimated ? 'estimated ' : ''}reclaimed ${(result.reclaimedBytes / (1024 * 1024)).toFixed(1)} MB`
                : '';
            sendOutput(`=== Pruned dangling images${reclaimed} ===\n`);
          }
        }
      } catch (pruneError) {
        console.warn(
          'Failed to prune dangling images after update for %s:',
          sanitizeForLog(stackName),
          pruneError,
        );
      }

      if (debug) {
        console.debug(`[ComposeService:debug] updateStack completed in ${Date.now() - t0}ms`, { stackName });
      }
      gitopsDeploy?.bound();
    } catch (updateError) {
      upLease?.release();
      upLease = null;
      gitopsDeploy?.failed(composeHandedOff ? 'post_mutation' : 'pre_mutation');
      // Mirrors the deployStack stamp so any caller correlating a failed
      // deploy to its GitOps record reads the id off the thrown error,
      // whichever mutation seam it came through.
      if (gitopsDeploy) {
        this.stampGitOpsDeployId(updateError, gitopsDeploy.gitopsOperationId);
      }
      if (!handedOff && recoveryId) {
        await recoverySvc.abandon(recoveryId);
        recoveryId = null;
      }
      // As in deployStack: a fence refusal before Compose was handed the
      // update leaves the captured runtime running, so it is abandoned rather
      // than compensated, and the refusal is thrown as itself.
      if (isDataRestoreFenceError(updateError) && !composeHandedOff) {
        if (recoveryId) {
          await recoverySvc.abandon(recoveryId);
          recoveryId = null;
        }
        throw updateError;
      }
      if (handedOff && recoveryId) {
        sendOutput('\n=== Update failed - restoring previous runtime from recovery generation ===\n');
        const generationId = recoveryId;
        let rollbackNote: string | undefined;
        const rolledBack = await compensateOrSwallow(() =>
          recoverySvc.compensateWithCandidate(
            generationId,
            (overridePath, invocation, overlay, beforeUp, madeByRun) => this.composeUpWithRecoveryOverride(
              stackName,
              overridePath,
              ws,
              invocation,
              overlay,
              beforeUp,
              madeByRun,
            ),
            undefined,
            // The live output has named these already.
            (keptFiles) => { rollbackNote = keptFilesNote(keptFiles); },
          ),
          (note) => {
            rollbackNote = note;
            sendOutput(`\n=== ${note} ===\n`);
          },
        );
        const wrapped = new ComposeRollbackError(updateError, true, rolledBack, rollbackNote);
        if (gitopsDeploy) {
          wrapped.gitopsDeployOperationId = gitopsDeploy.gitopsOperationId;
        }
        throw wrapped;
      }
      // Pre-handoff failure: abandon already handled on acquire/classify; runtime untouched.
      throw updateError;
    }

    await DriftLedgerService.getInstance().recordBaseline(this.nodeId, stackName);
    await DriftLedgerService.getInstance().reconcileStack(this.nodeId, stackName);
    try {
      await this.refreshExposureCache(stackName);
    } catch (err) {
      console.warn(
        '[ComposeService] Exposure refresh failed after update for %s:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(err, 'unknown')),
      );
    }
    return {
      recoveryId,
      deployedGenerationId: gitopsDeploy?.generationId ?? null,
      gitopsOperationId: gitopsDeploy?.gitopsOperationId ?? null,
    };
  }

  /**
   * Acquire registry-backed images for a stack without touching the runtime.
   *
   * Never builds, and never pulls a build-backed service: `--ignore-buildable`
   * is passed unconditionally, so a service declaring `build:` is skipped rather
   * than pulled or built whether or not this method knows about it. The
   * unconditional flag is what makes that true; the name list is a report only.
   * A service declaring both `image:` and `build:` does have a fetchable image;
   * skipping it is the deliberate choice, not a lack of one. That list comes from
   * `loadStackBuildServices`, the same helper the update path uses: the rendered
   * effective model when a Git deploy spec is applied and renders, the root
   * compose file otherwise, which includes a Git-sourced stack whose effective
   * render failed. A `build:` that only an override file declares is therefore
   * skipped by the CLI but not named in the list. This method opens no rollback
   * generation, writes no deployment generation, and starts no health gate,
   * because it does not reconcile the runtime and therefore has nothing to roll
   * back to. The only state it changes is which images exist in the local Docker
   * image store.
   */
  async pullStackImages(
    stackName: string,
    policy: UpdatePolicyResult,
    ws?: WebSocket,
  ): Promise<{ skippedBuildBacked: string[] }> {
    // A pull is an image refresh: the caller cannot reach Compose without an
    // allowing decision for this exact stack and trigger.
    assertPolicyAllows(policy, { stack: stackName, target: { scope: 'stack' }, trigger: policy.trigger });
    const stackDir = path.join(this.baseDir, stackName);
    const sendOutput = (data: string) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    };

    // Same preflight every sibling compose operation runs. Without it, ${VAR} in
    // an image reference resolves against still-encrypted files on a SOPS stack,
    // so the pull can fetch a different image than a deploy would use.
    await this.assertSopsOverlayOrRefuse(stackName);
    // The pull opens the same files an update does; one a data restore is
    // overwriting refuses it before any Compose process starts.
    await this.refuseIfMutationFilesFenced(stackName, undefined, false);
    // No `blocked` clause: the editor surfaces this behind its own "Image pull
    // failed:" prefix, and the remedy names the action the operator actually chose.
    await this.assertRequiredEnvPresent(stackName, undefined, {
      remedy: 'then run Save & Pull Images again.',
    });

    // Best-effort, and only for the skip report. loadStackBuildServices reads the
    // root compose file for stacks without a Git source, so a build: declared
    // only in compose.override.yaml is not listed below.
    const skippedBuildBacked = await loadStackBuildServices(this.nodeId, stackName);

    await this.withRegistryAuth(async (env) => {
      if (skippedBuildBacked.length > 0) {
        sendOutput(
          `=== Skipping build-backed services: ${skippedBuildBacked.join(', ')} ===\n`,
        );
      }
      // --ignore-buildable is unconditional: it is what makes "skip, never
      // build" true at the CLI level, for a service declaring both `image:` and
      // `build:`. It does not rely on the skip list above being complete, so a
      // build: that only an override file declares is still skipped.
      sendOutput('=== Pulling registry images ===\n');
      await this.execute(
        'docker',
        await this.authoredComposeArgs(stackName, ['pull', '--ignore-buildable']),
        stackDir, ws, true, env, getComposeStallTimeoutMs(),
      );
    }, sendOutput);

    return { skippedBuildBacked };
  }

  /**
   * Service-scoped update: pull (or `build --pull` for a build-backed service)
   * and recreate a single service's replicas in place. Always
   * `--no-deps --force-recreate`, never `--remove-orphans`, so sibling services
   * keep their container ids and StartedAt. No drift re-baseline and no dangling
   * prune here; the orchestrator owns per-service post-update reconciliation.
   */
  async updateService(
    stackName: string,
    serviceName: string,
    hasBuild: boolean,
    ws?: WebSocket,
    beforeUp?: () => Promise<void>,
  ): Promise<void> {
    await this.assertSopsOverlayOrRefuse(stackName);
    await this.assertRequiredEnvPresent(stackName);
    const render = this.sharedRender(stackName);
    await this.assertDockerEndpointSafe(stackName, { kind: 'service', service: serviceName }, undefined, render);
    await this.assertNoSecretVolumeUse(stackName, render);
    // The up names one service with --no-deps --force-recreate, so Compose
    // visits only that service and purges its retained hook containers.
    await this.assertNoHookVolumeCleanup(stackName, { kind: 'up', services: new Set([serviceName]) }, render);
    // The up replaces the containers of this service under the project name,
    // whichever folder started them.
    await this.assertUpProjectClaimSafe(stackName, render);
    await this.assertSafePilotBindMapping(stackName);
    const stackDir = path.join(this.baseDir, stackName);
    const sendOutput = (data: string) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    };
    await this.withRegistryAuth(async (env) => {
      if (hasBuild) {
        sendOutput(`=== Building ${serviceName} ===\n`);
        await this.execute('docker', await this.authoredComposeArgs(stackName, ['build', '--pull', serviceName]), stackDir, ws, true, env, getComposeStallTimeoutMs());
      } else {
        sendOutput(`=== Pulling ${serviceName} ===\n`);
        await this.execute('docker', await this.authoredComposeArgs(stackName, ['pull', serviceName]), stackDir, ws, true, env, getComposeStallTimeoutMs());
      }
      sendOutput(`=== Recreating ${serviceName} ===\n`);
      // The policy was evaluated before the pull, so it is confirmed once more
      // against a fresh render immediately before the container is recreated.
      if (beforeUp) await beforeUp();
      // A project can also have started under this name in the meantime.
      const project = await this.assertUpProjectClaimSafe(stackName);
      // The pull or build this update needs already ran above, and the gate
      // checked the image it produced. This `up` therefore fetches nothing, also
      // for `pull_policy: always`, and builds nothing: an image removed since
      // that check is an error.
      const upArgs = await this.authoredComposeArgs(stackName, ['up', '-d', '--no-deps', '--force-recreate', '--pull', 'never', '--no-build', serviceName]);
      // A data restore can still refuse the up here, and then no hook is removed.
      const lease = await admitComposeProcess({ cwd: stackDir, args: upArgs, env });
      try {
        await DockerController.getInstance(this.nodeId).removeOwnHooks(stackName, { project, service: serviceName });
        await this.runPartialCompose(stackName, () => (
          this.execute('docker', upArgs, stackDir, ws, true, env, getComposeStallTimeoutMs(), undefined, lease)
        ), true);
      } finally {
        lease.release();
      }
    }, sendOutput);
  }

  /**
   * Recreate a single service from the image already present locally, without
   * pulling or building. Used by service restore after the recovery image id has
   * been retagged onto the declared ref (`--pull never --no-build` so Compose
   * uses the just-retagged local image). Always `--no-deps --force-recreate`,
   * never `--remove-orphans`.
   */
  async recreateServiceFromLocal(
    stackName: string,
    serviceName: string,
    ws?: WebSocket,
    // Runs once the up's argv is built and its files are admitted against a
    // data restore's directory fences, before the service's hooks are removed
    // and Compose is started. The restore retags the recovery image here, so a refusal that comes first
    // leaves the declared tag where it was.
    beforeUp?: () => Promise<void>,
  ): Promise<void> {
    await this.assertSopsOverlayOrRefuse(stackName);
    await this.assertRequiredEnvPresent(stackName);
    const render = this.sharedRender(stackName);
    await this.assertDockerEndpointSafe(stackName, { kind: 'service', service: serviceName }, undefined, render);
    await this.assertNoSecretVolumeUse(stackName, render);
    // The up names one service with --no-deps --force-recreate, so Compose
    // visits only that service and purges its retained hook containers.
    await this.assertNoHookVolumeCleanup(stackName, { kind: 'up', services: new Set([serviceName]) }, render);
    // The up replaces the containers of this service under the project name,
    // whichever folder started them.
    const project = await this.assertUpProjectClaimSafe(stackName, render);
    await this.assertSafePilotBindMapping(stackName);
    const stackDir = path.join(this.baseDir, stackName);
    const sendOutput = (data: string) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    };
    await this.withRegistryAuth(async (env) => {
      sendOutput(`=== Restoring ${serviceName} ===\n`);
      const args = await this.authoredComposeArgs(stackName, ['up', '-d', '--no-deps', '--force-recreate', '--pull', 'never', '--no-build', serviceName]);
      const lease = await admitComposeProcess({ cwd: stackDir, args, env });
      try {
        if (beforeUp) await beforeUp();
        await DockerController.getInstance(this.nodeId).removeOwnHooks(stackName, { project, service: serviceName });
        await this.runPartialCompose(stackName, () => (
          this.execute('docker', args, stackDir, ws, true, env, getComposeStallTimeoutMs(), undefined, lease)
        ), true);
      } finally {
        lease.release();
      }
    }, sendOutput);
  }

  /**
   * A private directory under the Sencho data directory. A teardown snapshot is
   * owner-only and never written inside the stack directory: the stack tree is
   * the mutable input the snapshot exists to replace.
   */
  private teardownSnapshotRoot(): string {
    return process.env.DATA_DIR || path.join(process.cwd(), 'data');
  }

  /**
   * Write the canonical rendered model to a private staging file. `mkdtemp`
   * publishes the directory owner-only in one step, and the file is created
   * exclusively with owner-only permissions, so no other local user can read or
   * replace it.
   */
  private async materializeTeardownSnapshot(rendered: string): Promise<{ dir: string; file: string }> {
    const dir = await fs.promises.mkdtemp(path.join(this.teardownSnapshotRoot(), 'sencho-teardown-'));
    try {
      const file = path.join(dir, 'compose.snapshot.yaml');
      await fs.promises.writeFile(file, rendered, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return { dir, file };
    } catch (error) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** The normalized project name a rendered model pins, or a refusal when it has none. */
  private verifiedTeardownProject(stackName: string, rendered: string): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rendered);
    } catch {
      throw this.teardownSnapshotRefusal(stackName, 'The rendered model is not valid JSON.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw this.teardownSnapshotRefusal(stackName, 'The rendered configuration is not a model.');
    }
    const project = normalizeComposeProjectName(parseEffectiveModel(parsed, stackName).projectName);
    if (!project) {
      throw this.teardownSnapshotRefusal(stackName, 'The rendered model names no usable project.');
    }
    return project;
  }

  private teardownSnapshotRefusal(stackName: string, detail: string): ComposeDownFailedError {
    return new ComposeDownFailedError(
      `Sencho could not verify the Compose model of "${stackName}", so nothing was stopped. ${detail}`,
    );
  }

  /**
   * The environment for the snapshot teardown. The rendered model already holds
   * every resolved value, so the process-level Compose selectors that name live
   * stack files or a project are removed: letting any of them apply would
   * reintroduce the second input the snapshot removes. `COMPOSE_PROFILES` stays,
   * because the render loaded the model with it and dropping it would remove
   * the profile-enabled services the guard verified. The explicit `--remove-orphans`
   * flag likewise owns the orphan policy.
   */
  private teardownSnapshotEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of [
      'COMPOSE_FILE',
      'COMPOSE_PATH_SEPARATOR',
      'COMPOSE_PROJECT_NAME',
      'COMPOSE_ENV_FILES',
      'COMPOSE_DISABLE_ENV_FILE',
      'COMPOSE_REMOVE_ORPHANS',
    ]) {
      delete env[name];
    }
    env.PATH = env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    return env;
  }

  /**
   * Require a rendered model a teardown can be pinned to. Returns false only for
   * the template rollback's explicit opt-out, which keeps the authored
   * invocation for a stack the same request just created and Compose rejects.
   * Every other teardown refuses before stopping anything.
   */
  private async requireTeardownModel(
    stackName: string,
    render: SharedRender,
    allowUnverifiedRender: boolean,
  ): Promise<boolean> {
    let result: Awaited<ReturnType<SharedRender>>;
    try {
      result = await render();
    } catch (error) {
      // The fence's answer and Sencho's own input refusal are not "no model".
      if (isDataRestoreFenceError(error)) throw error;
      if (error instanceof ComposeExpansionRefusal) throw error;
      if (allowUnverifiedRender) return false;
      throw this.teardownSnapshotRefusal(stackName, getErrorMessage(error, 'The model could not be rendered.'));
    }
    if (result.refusal) throw new ComposeExpansionRefusal(result.refusal);
    if (result.rendered === null) {
      if (allowUnverifiedRender) return false;
      throw this.teardownSnapshotRefusal(stackName, 'The model could not be rendered.');
    }
    try {
      this.verifiedTeardownProject(stackName, result.rendered);
      return true;
    } catch (error) {
      if (allowUnverifiedRender) return false;
      throw error;
    }
  }

  /** Refuse a stack deletion's or rollback's `down` for a project that is not this stack's alone. */
  private async assertDownStackProjectClaimSafe(stackName: string, project: string, removeVolumes: boolean): Promise<void> {
    const claim = await DockerController.getInstance(this.nodeId).teardownProjectClaim(
      stackName,
      project,
      { requireVolumeAttribution: removeVolumes, forDelete: true },
    );
    if (claim.safe) return;
    throw new ComposeProjectClaimError(
      `Sencho cannot take "${stackName}" down because ${claim.reason ?? 'its Compose project is not established'}${containerIdsNote(claim.containerIds)}. Nothing was stopped; ${claim.remedy ?? 'fix the cause'}, then try again.`,
    );
  }

  /**
   * Take a stack down. The guard, the protected-name checks, and the command all
   * read one rendered model: the canonical model is written to a private staging
   * file under Sencho data and Compose runs `-f` that file with the project name
   * pinned from the render. The stack directory is not read again between the
   * guard and the down, so an edit, an import move, or a shared input changed in
   * that window cannot change what the teardown acts on.
   */
  public async downStack(stackName: string, options?: DownStackOptions): Promise<void> {
    await withStackComposeLock(this.nodeId, stackName, async () => {
      // Outside the try: the catch below turns only an executed failure into
      // ComposeDownFailedError, and a refusal must not be one.
      const render = this.sharedRender(stackName);
      // A service env_file that is missing makes the authored render fail even
      // though Compose can run `down` without it. Retry the render without
      // env-file resolution, which still names every service and volume, so a
      // teardown remains pinned to a model. Any other failure is unchanged.
      const renderWithoutEnvFiles = this.sharedRender(stackName, undefined, undefined, true);
      const teardownRender: SharedRender = async () => {
        const first = await render();
        // A render without service env files may resolve a different project or
        // volume name when the lost file also fed interpolation. That model is
        // safe for a teardown that keeps volumes, never for one that removes
        // them, so a volume-removing teardown still refuses.
        if (options?.removeVolumes) return first;
        if (first.rendered !== null || first.refusal !== undefined || !first.missingEnvFile) {
          return first;
        }
        const retry = await renderWithoutEnvFiles();
        if (retry.rendered === null) return retry;
        try {
          const parsed: unknown = JSON.parse(retry.rendered);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ...retry, rendered: null, refusal: 'The model rendered without service env files is not a model.' };
          }
          const project = normalizeComposeProjectName(parseEffectiveModel(parsed, stackName).projectName);
          if (!project) {
            return { ...retry, rendered: null, refusal: 'The model rendered without service env files names no usable project.' };
          }
          const check = await DockerController.getInstance(this.nodeId)
            .noEnvTeardownProjectIsSafe(stackName, project);
          if (!check.safe) {
            return {
              ...retry,
              rendered: null,
              refusal: `Sencho could not verify that the model rendered without service env files belongs to this stack: ${check.reason ?? 'the project is not established'}.`,
            };
          }
        } catch {
          return {
            ...retry,
            rendered: null,
            refusal: 'Sencho could not verify the project of the model rendered without service env files.',
          };
        }
        return retry;
      };
      await this.assertDockerEndpointSafe(stackName, { kind: 'stop' }, undefined, teardownRender);
      // `--remove-orphans` lists one-off `run` containers too: a one-off of a declared
      // service is removed with its volumes, an orphan without them.
      if (options?.removeVolumes) {
        await this.assertNoRecoveryVolumeRemoval(stackName, { removesOneOffs: true }, teardownRender);
      }
      // Compose sweeps retained hook containers with their volumes whatever
      // `--volumes` says. It runs before the model requirement so a hook that
      // exists on the node keeps its own specific refusal when the model cannot
      // be read; no down follows either way.
      await this.assertNoHookVolumeCleanup(stackName, { kind: 'teardown' }, teardownRender);

      if (!options?.removeVolumes
        && !(await this.requireTeardownModel(stackName, teardownRender, options?.allowUnverifiedRender === true))) {
        // The template rollback's explicit opt-out: a stack this request just
        // created and Compose rejects has no runtime to snapshot.
        const stackPath = path.join(this.baseDir, stackName);
        // Compose loads less for a `down` than for a render, so it can still run,
        // on whatever carries the project name.
        const project = await this.authoredProjectName(stackName) ?? await this.downProjectName(stackName);
        if (!project) throw this.teardownSnapshotRefusal(stackName, 'Its Compose project could not be read.');
        await this.assertDownStackProjectClaimSafe(stackName, normalizeComposeProjectName(project), false);
        try {
          const composeArgs = await this.authoredComposeArgs(stackName, ['down', '--remove-orphans']);
          await this.supersedeGatesForContainerOp(stackName, 'the stack was torn down during the observation');
          await this.runPartialCompose(stackName, () => this.execute('docker', composeArgs, stackPath, undefined, true));
        } catch (error) {
          if (error instanceof ComposeExpansionRefusal || isDataRestoreFenceError(error)) throw error;
          const message = `Docker Compose down failed for "${stackName}". Some containers or volumes may still be in place.`;
          console.warn('[Teardown] %s', sanitizeForLog(message));
          throw new ComposeDownFailedError(message, error);
        }
        return;
      }

      const result = await teardownRender();
      if (result.refusal) throw new ComposeExpansionRefusal(result.refusal);
      if (result.rendered === null) {
        throw this.teardownSnapshotRefusal(stackName, 'The model could not be rendered.');
      }
      const project = this.verifiedTeardownProject(stackName, result.rendered);
      await refuseProvider(stackName, this.nodeId, result.rendered);
      // A project name claimed twice would make Compose stop the project's
      // containers wherever they run, including a copied stack's live original.
      // Refuse before anything is stopped.
      await this.assertDownStackProjectClaimSafe(stackName, project, options?.removeVolumes === true);
      const snapshot = await this.materializeTeardownSnapshot(result.rendered);
      try {
        const args = ['compose', '-f', snapshot.file, '-p', project, 'down'];
        if (options?.removeVolumes) args.push('--volumes');
        args.push('--remove-orphans');
        // Teardown removes the containers a gate would be observing (stack deletion,
        // and the rollback down of a failed template deploy), so it ends the gates
        // first, for the same reason runDown does.
        await this.supersedeGatesForContainerOp(stackName, 'the stack was torn down during the observation');
        try {
          await this.runPartialCompose(stackName, () => (
            this.execute('docker', args, snapshot.dir, undefined, true, this.teardownSnapshotEnv())
          ));
        } catch (error) {
          // Sencho's refusal to run Compose is not "nothing to clean up": the stack
          // may be running, and the caller decides what is left (stack deletion
          // keeps the files, a template rollback has nothing started to remove).
          if (error instanceof ComposeExpansionRefusal || isDataRestoreFenceError(error)) throw error;
          const message = `Docker Compose down failed for "${stackName}". Some containers or volumes may still be in place.`;
          console.warn('[Teardown] %s', sanitizeForLog(message));
          throw new ComposeDownFailedError(message, error);
        }
      } finally {
        // Every outcome, including a refused or failed down, removes the one
        // staging file the snapshot lives in.
        await fs.promises.rm(snapshot.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  /**
   * Enumerate image references declared in a stack's compose file.
   *
   * Used by the pre-deploy policy gate to decide which images to scan before
   * `docker compose up` runs. Path traversal is guarded against the node's
   * compose base directory; missing / unreadable compose files or `.env`
   * interpolation failures surface as a rejected Promise so the gate can
   * block the deploy rather than silently allow it. With `service`, only the
   * images of that service and of the ones it depends on.
   *
   * Compose prints only images the project names, so a `sha256:` line is an
   * image given by its ID. It is listed like any other: it runs too.
   *
   * `overlayDir` is the decrypted copy a deploy from Git runs. The images are
   * then those of that copy, listed with the arguments the deploy uses, and an
   * error of Compose can quote a decrypted value.
   */
  public async listStackImages(
    stackName: string,
    invocation?: RollbackInvocationRecord | null,
    overlayDir?: string,
    service?: string,
  ): Promise<string[]> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    let stackDir = this.resolveValidatedStackDir(stackName);
    if (overlayDir) {
      const overlayRoot = path.resolve(gitSecretsAreaBase());
      stackDir = path.resolve(overlayDir);
      if (!stackDir.startsWith(overlayRoot + path.sep)) throw new Error('Invalid stack path');
    }
    // Prefer a generation-captured invocation so restored-target policy does not
    // scan with the live deploy-spec / project-env selection.
    const useCaptured = !overlayDir && hasUsableCapturedInvocation(invocation);
    let fileAndEnvPrefix: string[];
    if (overlayDir) {
      fileAndEnvPrefix = (await this.buildComposeArgsWithRecoveryOverride(stackName, [], null, null, stackDir)).slice(1);
    } else if (useCaptured) {
      fileAndEnvPrefix = await this.composePrefixFromCapturedInvocation(stackName, invocation);
    } else {
      fileAndEnvPrefix = [
        ...authoredComposeFileArgs(stackName, this.nodeId),
        ...(await authoredComposeEnvFileArgs(stackName, this.nodeId)),
      ];
    }
    if (useCaptured && invocation.meshEnabled) {
      await this.appendCapturedMeshLayer(stackName, fileAndEnvPrefix);
    }
    await assertComposeInputsWithinExpansionLimits({
      cwd: stackDir,
      invocation: fileAndEnvPrefix,
    });
    const stdout = await this.captureCompose([...fileAndEnvPrefix, 'config', '--images', ...(service ? [service] : [])], stackDir);
    const seen = new Set<string>();
    const images: string[] = [];
    for (const raw of stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (seen.has(line)) continue;
      seen.add(line);
      images.push(line);
    }
    return images;
  }

  /** Render the effective Compose model and cache the per-stack exposure
   *  descriptor so the Security posture can join exposed images against
   *  vulnerability findings without re-rendering config on every poll.
   *  Best-effort: render or parse failure logs a warning and keeps the
   *  prior cached descriptor, never failing the deploy. */
  private async refreshExposureCache(stackName: string): Promise<void> {
    const result = await this.renderConfig(stackName);
    if (result.rendered === null) {
      console.warn('[ComposeService] Exposure cache skipped for %s: model not renderable',
        sanitizeForLog(stackName));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.rendered);
    } catch {
      console.warn('[ComposeService] Exposure cache skipped for %s: unparseable model JSON',
        sanitizeForLog(stackName));
      return;
    }
    const model = parseEffectiveModel(parsed, stackName);
    const descriptor = deriveStackExposure(model, stackName, Date.now());
    DatabaseService.getInstance().upsertStackExposure(
      this.nodeId,
      stackName,
      JSON.stringify(descriptor),
      descriptor.computedAt,
    );
  }

  private async captureCompose(
    args: string[],
    cwd: string,
    timeoutMs?: number,
    extraEnv?: Record<string, string>,
  ): Promise<string> {
    const env = extraEnv ? { ...process.env, ...extraEnv } : undefined;
    const inProject = { args: ['compose', ...args], cwd, nodeId: this.nodeId, ...(env ? { env } : {}) };
    const rule = await gitComposeCommand(inProject.args, cwd, this.nodeId, env);
    const admission = await prepareComposeAdmission({ cwd, args: inProject.args, ...(env ? { env } : {}) });
    return new Promise((resolve, reject) => {
      const child = spawnUnderLease(admission, () => spawn('docker', rule.spawnArgs, {
        cwd,
        env: {
          ...process.env,
          ...extraEnv,
          PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        },
      }));
      let stdout = '';
      let stderr = '';
      let timer: NodeJS.Timeout | null = null;
      let settled = false;
      const finish = (error: Error | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve(stdout);
      };
      if (timeoutMs) {
        timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // best effort
          }
          finish(new Error(`docker compose ${args.join(' ')} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
      child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
      child.on('error', (err: NodeJS.ErrnoException) => {
        const mapped = describeSpawnError(err, { command: 'docker compose' });
        if (mapped.isLowMemory) {
          console.warn('[ComposeService] captureCompose spawn failed under memory pressure:', mapped.message);
        }
        finish(new Error(mapped.message));
      });
      child.on('close', (code) => {
        if (code === 0) finish(null);
        else {
          void shownComposeFailure(inProject, rule, stderr.trim() || `docker compose ${args.join(' ')} failed with code ${code}`)
            .then((message) => finish(new Error(message)));
        }
      });
    });
  }

  /**
   * Render the effective compose model as YAML (the default `docker compose
   * config` output) with the exact authored invocation and NO mesh override.
   * Used by the Git source detach/export contract: the rendered model becomes
   * the stack's single compose.yaml. Throws when the render fails or times
   * out, so the detach transaction aborts before anything changes.
   */
  public async renderComposeYaml(stackName: string): Promise<string> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    const baseResolved = path.resolve(this.baseDir);
    const stackDir = path.resolve(baseResolved, stackName);
    if (!stackDir.startsWith(baseResolved + path.sep)) {
      throw new Error('Invalid stack path');
    }
    let filePrefix: string[];
    try {
      filePrefix = authoredComposeFileArgs(stackName, this.nodeId);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    const envFileArgs = await authoredComposeEnvFileArgs(stackName, this.nodeId);
    const renderArgs = ['compose', ...filePrefix, ...envFileArgs];
    await assertComposeInputsWithinExpansionLimits({
      cwd: stackDir,
      invocation: renderArgs,
    });
    const inProject = { args: [...renderArgs, 'config'], cwd: stackDir, nodeId: this.nodeId };
    const rule = await gitComposeCommand(inProject.args, stackDir, this.nodeId);
    const admission = await prepareComposeAdmission({ cwd: stackDir, args: inProject.args });
    const child = spawnUnderLease(admission, () => spawn('docker', rule.spawnArgs, {
      cwd: stackDir,
      env: {
        ...process.env,
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      },
    }));
    return new Promise((resolve, reject) => {
      const MAX_OUTPUT = 5 * 1024 * 1024; // 5 MiB cap on each stream
      const TIMEOUT_MS = 30_000;
      // Accumulate Buffer chunks and decode ONCE at the end: chunk-wise
      // toString() can split a multi-byte UTF-8 sequence across a chunk
      // boundary and mangle non-ASCII values.
      const outChunks: Buffer[] = [];
      let outBytes = 0;
      let stderr = '';
      let capped = false;
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        clearTimeout(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          // best effort
        }
        reject(new Error(`docker compose config timed out after ${TIMEOUT_MS / 1000}s`));
      }, TIMEOUT_MS);
      const finish = (error: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(Buffer.concat(outChunks).toString('utf8'));
      };
      child.stdout.on('data', (data: Buffer) => {
        if (capped) return;
        outBytes += data.length;
        if (outBytes > MAX_OUTPUT) {
          // A truncated model frequently still parses as YAML; overwriting a
          // working compose.yaml with it would be silent corruption. The cap is
          // an error, not a truncation.
          capped = true;
          settled = true;
          clearTimeout(timer);
          try {
            child.kill('SIGKILL');
          } catch {
            // best effort
          }
          reject(new Error(`docker compose config output exceeded ${MAX_OUTPUT} bytes`));
          return;
        }
        outChunks.push(data);
      });
      child.stderr.on('data', (data: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += data.toString();
      });
      child.on('close', (code) => {
        if (capped) return;
        if (code === 0) finish(null);
        else {
          void shownComposeFailure(inProject, rule, stderr.trim() || `docker compose config exited with code ${code}`)
            .then((message) => finish(new Error(message)));
        }
      });
      child.on('error', (err) => finish(err));
    });
  }

  /**
   * What Compose warns about in the compose files alone, for a render that left
   * its warnings out: those of a render that leaves the service env files
   * unread. Null when there is none, because the project reads a label file.
   */
  public async composeFileWarnings(stackName: string): Promise<string | null> {
    const withoutEnvFiles = await this.renderConfig(stackName, { noEnvResolution: true });
    return withoutEnvFiles.rendered === null || withoutEnvFiles.warningsLeftOut ? null : withoutEnvFiles.stderr;
  }

  /**
   * Render the fully-resolved effective Compose model via `docker compose
   * config --format json`. This is the AUTHORED model: it does NOT splice in
   * the Sencho Mesh override, so it stays read-only (the override is
   * write-generated) and reflects what the user actually edits. The override
   * would also add the managed `sencho_mesh` external network and per-service
   * mesh attachments, which would make preflight emit a false "external network
   * not found" finding, so rendering the authored model is both safer and more
   * accurate here.
   * Captures stderr (where Compose reports unset variables) and never rejects
   * on a non-zero exit, so the Compose Doctor can turn a failed render into a
   * finding rather than an exception. Bounded by a timeout and an output cap.
   * Rejects when the docker binary cannot be spawned, and with the fence's
   * `DataRestoreFenceError` when a file the render opens is under a data
   * restore (the render is then never started).
   *
   * `opts.stackDirOverride` renders the model the deployment it gates will
   * actually use: a GitOps decrypt overlay, whose env files are plaintext while
   * the live stack's stay ciphertext. The working directory, the authored
   * files, the env-file arguments, and the project-name pin are all selected
   * for that overlay, so the preflight and the Compose run that follows resolve
   * the same project, the same variables, and the same typed values (a
   * published port, an external network name).
   *
   * Such a render withholds its own diagnostics: `stderr` comes back empty and
   * `withheld` is set, because Compose quotes interpolated values back and those
   * are plaintext secrets. The rendered model is still returned, since the
   * caller reads it structurally (which external networks are declared) and
   * never hands it to the operator; a caller that has to explain a failed
   * render reports the withheld text instead of Compose's own words.
   *
   * `opts.composePrefix` renders a caller-assembled invocation (a rollback
   * rebuilt from a captured generation) instead of one derived from live
   * state. The prefix already carries the files, the env selection, the
   * project-name pin, and any generated layer, so it is used verbatim; only
   * the action is replaced with the render.
   */
  public async renderConfig(
    stackName: string,
    opts?: {
      stackDirOverride?: string;
      composePrefix?: string[];
      allProfiles?: boolean;
      /** Render the model without reading service env files. Used only when a
       * missing env_file makes the authored render impossible and the caller
       * only needs the teardown model. */
      noEnvResolution?: boolean;
      /** One more Compose file, by its absolute path, merged after the files of the stack. */
      overrideFile?: string;
    },
  ): Promise<RenderOutcome> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    // Canonical inline js/path-injection barrier, kept in the same scope as the
    // spawn cwd sink below. CodeQL credits neither the wrapped isPathWithinBase
    // helper nor a barrier separated from the sink by the Promise-executor
    // closure, so the spawn is hoisted out of the executor. startsWith already
    // rejects the base dir itself, since base does not start with base + sep.
    const baseResolved = path.resolve(this.baseDir);
    const overlayDir = opts?.stackDirOverride ? path.resolve(opts.stackDirOverride) : null;
    let stackDir: string;
    let allowedRoot: string;
    if (overlayDir) {
      // The git-secrets root is the only tree a decrypt overlay lives in, so it
      // is the one base an overridden working directory may be contained by.
      // Checked here, at the sink, rather than trusted from the caller.
      allowedRoot = path.resolve(gitSecretsAreaBase());
      if (!overlayDir.startsWith(allowedRoot + path.sep)) {
        throw new Error('Invalid stack path');
      }
      stackDir = overlayDir;
    } else {
      allowedRoot = baseResolved;
      stackDir = path.resolve(baseResolved, stackName);
      if (!stackDir.startsWith(allowedRoot + path.sep)) {
        throw new Error('Invalid stack path');
      }
    }
    const stackDirOverride = overlayDir ?? undefined;
    let composeArgs: string[];
    if (opts?.composePrefix) {
      composeArgs = [...opts.composePrefix];
    } else {
      // Render the authored multi-file model (no mesh override) so the Compose Doctor
      // sees every override file; single-file stacks get an empty prefix. The env-file
      // flag keeps render resolving the same root .env the validator and deploy use.
      let filePrefix: string[];
      try {
        filePrefix = authoredComposeFileArgs(stackName, this.nodeId, stackDirOverride);
      } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      const envFileArgs = await authoredComposeEnvFileArgs(stackName, this.nodeId, stackDirOverride);
      composeArgs = ['compose', ...filePrefix, ...envFileArgs];
      // The overlay renames the working directory to the operation id, so the
      // render gets the same project-name pin the ensuing `up` gets. A no-op for
      // the live path, where the stack directory already names the project.
      // The bind remap is the same layer `up` loads, so the bind sources in this
      // model are the ones the deploy will mount.
      this.pinProjectNameForOverride(stackName, composeArgs, stackDirOverride);
      if (overlayDir) await this.appendPersistentBindRemap(stackName, composeArgs, overlayDir);
    }
    if (opts?.allProfiles) {
      // The default render drops services and volumes that sit behind a
      // disabled profile. A declaration-complete observation needs them.
      const composeIndex = composeArgs.indexOf('compose');
      composeArgs.splice(composeIndex >= 0 ? composeIndex + 1 : 0, 0, '--profile', '*');
    }
    if (opts?.overrideFile) {
      await this.ensureExplicitComposeFiles(stackName, composeArgs, true);
      composeArgs.push('-f', opts.overrideFile);
    }
    composeArgs.push('config');
    if (opts?.noEnvResolution) composeArgs.push('--no-env-resolution');
    composeArgs.push('--format', 'json');
    const withholdDiagnostics = overlayDir !== null;
    // Canonical inline js/path-injection barrier immediately above the spawn
    // sink: the checks above are scoped to the branch that assigned stackDir,
    // and only a check that dominates the sink line is credited. `allowedRoot`
    // is the root of whichever branch assigned it.
    const cwdResolved = path.resolve(stackDir);
    if (!cwdResolved.startsWith(allowedRoot + path.sep)) {
      throw new Error('Invalid stack path');
    }
    try {
      await assertComposeInputsWithinExpansionLimits({
        cwd: cwdResolved,
        invocation: composeArgs,
      });
    } catch (err) {
      if (err instanceof ComposeExpansionRefusal) {
        // The refusal is Sencho's own text, so it is safe to hand back where a
        // Compose diagnostic would have gone. It is kept apart from `stderr`
        // because everything reading that field treats it as Compose's words,
        // which can quote interpolated secrets.
        return {
          rendered: null,
          stderr: '',
          code: null,
          timedOut: false,
          refusal: err.message,
          ...(withholdDiagnostics ? { withheld: true } : {}),
        };
      }
      throw err;
    }
    // The render opens the same files a mutation would, so a data restore's
    // directory fence refuses it (a typed rejection every mutating caller
    // passes on) or waits for it, as for any Compose process.
    const inProject = { args: composeArgs, cwd: cwdResolved, nodeId: this.nodeId };
    const rule = await gitComposeCommand(composeArgs, cwdResolved, this.nodeId);
    const leftOut = rule.fileKeys.length > 0;
    const admission = await prepareComposeAdmission({ cwd: cwdResolved, args: composeArgs });
    const child = spawnUnderLease(admission, () => spawn('docker', rule.spawnArgs, {
      cwd: cwdResolved,
      env: {
        ...process.env,
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      },
    }));
    return new Promise((resolve, reject) => {
      const MAX_OUTPUT = 5 * 1024 * 1024; // 5 MiB cap on each stream
      const TIMEOUT_MS = 20_000;
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let capped = false;
      let settled = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TIMEOUT_MS);
      const finish = (result: RenderOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      child.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
        if (stdout.length > MAX_OUTPUT && !capped) { capped = true; child.kill('SIGKILL'); }
      });
      child.stderr.on('data', (data: Buffer) => {
        if (withholdDiagnostics) return;
        if (stderr.length < MAX_OUTPUT) stderr += data.toString();
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(describeSpawnError(err, { command: 'docker compose' }).message));
      });
      child.on('close', (code) => {
        if (withholdDiagnostics) {
          // A decrypted render keeps the model, which the caller reads
          // structurally, and drops the diagnostic, which is where Compose
          // quotes interpolated values back. Every failure reason collapses
          // into that one withheld result.
          const rendered = code === 0 && !timedOut && !capped ? stdout : null;
          finish({ rendered, stderr: '', code, timedOut, withheld: true });
        } else if (timedOut) finish({ rendered: null, stderr: (!leftOut && stderr.trim()) || 'docker compose config timed out', code, timedOut: true });
        else if (capped) finish({ rendered: null, stderr: 'Rendered model exceeded the size limit', code, timedOut: false });
        else if (code === 0) finish({ rendered: stdout, stderr, code, timedOut: false, ...(leftOut ? { warningsLeftOut: true } : {}) });
        else {
          const missingEnvFile = isMissingEnvFileRender(stderr);
          void shownComposeFailure(inProject, rule, stderr.trim() || `docker compose config failed with code ${code}`)
            .then((message) => finish({ rendered: null, stderr: message, code, timedOut: false, ...(missingEnvFile ? { missingEnvFile } : {}) }));
        }
      });
    });
  }
}
