import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import zlib from 'zlib';
import { promises as fsp } from 'fs';
import * as tar from 'tar-stream';
import { inspect } from 'node:util';
import multer from 'multer';
import { FileSystemService, isComposeBasename } from '../services/FileSystemService';
import { StackFileRootsService, STACK_SOURCE_ROOT_ID, stackSourceFileRoot, type StackFileRoot } from '../services/StackFileRootsService';
import { FileRootGateway } from '../services/FileRootGateway';
import { ComposeService, ComposeProjectClaimError, PROJECT_CLAIM_CONFLICT_CODE, getComposeRollbackInfo } from '../services/ComposeService';
import { StackUpdateOrchestrator, shortImageId, type OrchestratorResult } from '../services/StackUpdateOrchestrator';
import {
  resolveUpdatePolicy,
  recordUpdatePolicyDecision,
  toUpdatePolicyWire,
  describePolicySkip,
  UpdatePolicyChangedError,
  UpdatePolicyRefusedError,
  type PolicyRequest,
  type UpdateTrigger,
} from '../services/updatePolicy';
import { SENCHO_UPDATE_LABEL } from '../helpers/senchoLabels';
import { markCommunitySupportMilestone } from '../helpers/communitySupportMilestone';
import DockerController from '../services/DockerController';
import { PREVIOUS_VERSION_RUNS } from '../helpers/rollbackNote';
import { DatabaseService, type ScanPolicy, type StackDossierFields } from '../services/DatabaseService';
import { type CacheFetchOutcome } from '../services/CacheService';
import { buildStackStatusesEvidence } from '../services/stackStatusesEvidence';
import { buildStackReadinessSummary } from '../services/readiness/stackReadinessSummary';
import {
  UpdatePreviewService,
  isAuthoritativeNegativePreview,
  buildDetectionDisabledPreview,
} from '../services/UpdatePreviewService';
import { GitSourceService, GitSourceError, repoHost as gitRepoHost, type SourcePolicy } from '../services/GitSourceService';
import { repoUrlRejectionMessage } from '../services/gitops/repoIdentity';
import { observeStackRuntimeArtifact } from '../services/gitops/artifactResolve';
import {
  readStackDeclaredRestartIntent,
  readStackHealthFacts,
} from '../services/health/stackHealthFacts';
import { loadEffectiveArtifactContext, readNodePlatform } from '../services/gitops/effectiveArtifactContext';
import { encodeObservedArtifactIdentity } from '../services/gitops/json';
import { parseRestoreFailureClass } from '../services/gitops/rolloutRecovery';
import { clearRollbackNoteForStack } from '../services/gitops/blueprintDeploymentProducers';
import { REF_MAX_LEN } from '../services/git/nativeGitTransport';
import { validateCaBundlePem } from '../services/git/caBundle';
import { enforcePolicyPreDeploy, type PolicyViolation } from '../services/PolicyEnforcement';
import type { EvidenceGateDecision } from '../services/securityEvidence';
import { getRegistryDeliveryContext, getRegistryDeliveryLockContext } from '../helpers/registryDeliveryContext';
import { buildStackDriftReport, type DriftFindingKind, type StackDriftReport } from '../services/DriftDetectionService';
import { DriftLedgerService, type DriftTemporal } from '../services/DriftLedgerService';
import {
  driftDismissPolicy,
  driftFindingFacts,
  parseDriftKey,
  type DriftDismissal,
  type DriftFindingFacts,
} from '../services/driftDismissals';
import { MAX_TARGET_COUNT, readDismissalMode } from '../helpers/dismissalMode';
import { leftOutComposeError, runAsGitProject } from '../helpers/gitComposeOutput';
import { isPointFromGit, namedRollbackRefusal } from '../services/gitops/recoveryCapture';
import { ComposeDoctorService } from '../services/ComposeDoctorService';
import { RULE_IDS, isPreflightNoteFinding } from '../services/preflight/rules';
import { parseServiceImages, isPreflightAckActive } from '../utils/preflight-ack-filter';
import type { PreflightAckExpiryMode, PreflightAcknowledgement } from '../services/DatabaseService';
import { buildStackNetworkFacts } from '../services/network/composeNetworkInspector';
import { buildStorageInventory } from '../services/storage/inventory';
import { probeComposeDiscovery } from '../services/ComposeDiscoveryService';
import { buildEffectiveAnatomy } from '../services/effectiveAnatomy';
import { buildEffectiveServiceModel } from '../services/effectiveServiceModel';
import { buildEnvInventory } from '../services/EnvInventoryService';
import { buildStackLabelInventory } from '../services/LabelInventoryService';
import { labelInventoryOptionsFromRequest, requireRevealAdmin } from '../helpers/labelInventoryRequest';
import { EXPOSURE_INTENTS, type ExposureIntent } from '../services/network/types';
import { UpdateGuardService, SingleServiceUpdateReadinessError } from '../services/UpdateGuardService';
import { HealthGateService } from '../services/HealthGateService';
import { DeployedStackDeletionService } from '../services/DeployedStackDeletionService';
import { StackUpdateRecoveryService } from '../services/StackUpdateRecoveryService';
import { stoppedServicesOf } from '../services/recoveryServicesJson';
import { withoutSetAside } from '../helpers/setAsideContainer';
import { UNCERTAIN_BACKUP_CODE } from '../helpers/uncertainBackupError';
import { classifyFailure } from '../services/updateGuard/failureClassifier';
import type { FailureClassification } from '../services/updateGuard/types';
import { requirePermission, checkPermission } from '../middleware/permissions';
import { requireAdmin, requireUserSession } from '../middleware/tierGates';
import { NotificationService, type NotificationCategory } from '../services/NotificationService';
import { StackOpLockService, type StackOpAction } from '../services/StackOpLockService';
import { StackOpMetricsService, type StackOpAction as StackMetricAction } from '../services/StackOpMetricsService';
import { FileExplorerMetricsService, type FileExplorerOp } from '../services/FileExplorerMetricsService';
import { isPathWithinBase, isValidGitSourcePath, isValidStackName, isValidServiceName, isValidRelativeStackPath } from '../utils/validation';
import { normalizeBulkPaths, destWithinAnySource } from '../utils/bulkPaths';
import { getErrorMessage } from '../utils/errors';
import { isDebugEnabled } from '../utils/debug';
import { errorMessageForLog, redactImageForDisplay, redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import { logDebugTiming } from '../utils/requestTiming';
import { sendGitSourceError } from '../utils/gitSourceHttp';
import { allowedPolicyEvidence, buildPolicyGateOptions, type AllowedPolicyEvidence, evaluatedDeployCandidateVerification, policyBlockPayload, policyEvidenceFor, pulledCandidateVerifier, pulledDeployCandidateVerification, runPolicyGate, triggerPostDeployScan, describePolicyBlock, isPostDeployScanRunning, PulledCandidateBlockedError, verifyPulledCandidates } from '../helpers/policyGate';
import { parseComposePreview, type ComposePreview } from '../helpers/composePreview';
import { filterContainersByComposeService } from '../helpers/composeServiceMatch';
import { invalidateNodeCaches } from '../helpers/cacheInvalidation';
import { invalidateNodeNetworkingAggregate } from '../services/network/networkingAggregateCache';
import { auditActorUsername } from '../helpers/auditActor';
import { inArrivalOrder, ArrivalQueueFullError } from '../helpers/arrivalOrder';
import { invalidateFleetUpdateCache } from '../helpers/fleetUpdateCache';
import {
  ImageUpdateService,
  UPDATE_VERIFICATION_INCOMPLETE_WARNING,
} from '../services/ImageUpdateService';
import { parseComposeSelection, defaultEnvPath } from '../helpers/gitSourceSelection';
import {
  applyFleetSnapshotFiles,
  fleetSnapshotApplyConflictCode,
  getCodedError,
  selectFleetSnapshotApplyFiles,
} from '../helpers/applyFleetSnapshotFiles';
import { resolveStackEnvSources, discoverStackLocalEnvFiles, refuseIfFencedSource } from '../helpers/envFileResolution';
import { getTerminalWs, DEPLOY_SESSION_HEADER } from '../websocket/generic';
import {
  isSelfStack,
  refuseIfSelfStack,
  selfStackProtectedBulkResult,
} from '../helpers/selfStackGuard';
import { refuseIfDockerEndpoint, sendIfDockerEndpointProtected } from '../helpers/dockerEndpointRoute';
import { COMPOSE_INPUTS_REFUSED_CODE, sendIfComposeInputsRefused } from '../helpers/composeRefusalRoute';
import { assertComposeSourceWithinExpansionLimits, ComposeExpansionRefusal, MAX_COMPOSE_INPUT_BYTES } from '../helpers/composeExpansionGuard';
import { ComposeServiceListRefusal, listComposeServiceNames, MAX_COMPOSE_ALIAS_COUNT } from '../helpers/composeInputParse';
import { DOCKER_ENDPOINT_PROTECTED_CODE, isDockerEndpointProtectedError } from '../helpers/dockerEndpointGuard';
import { isDataRestoreFenceError, DATA_RESTORE_FENCE_CODE } from '../helpers/dataRestoreFenceError';
import { isRestoreLinkRefusedError, linkRefusalAfterKeep } from '../helpers/restoreLinkRefusal';
import { RollbackCopyError, keptFilesNote, keptFilesNoteIn, undoNoteIn } from '../helpers/keptFilesNote';
import { logMissingKept, type KeptEntry } from '../services/keptFiles';
import type { FsWorkLease } from '../services/recovery/restoreFence';
import { RECOVERY_VOLUME_PROTECTED_CODE, sendIfRecoveryVolumeProtected } from '../helpers/recoveryVolumeGuard';
import { withStackComposeLock } from '../helpers/stackComposeLock';
import { SECRET_VOLUME_PROTECTED_CODE, isSecretVolumeProtectedError, sendIfSecretVolumeProtected } from '../helpers/secretVolume';
import { isSenchoVolumeProtectedError } from '../services/VolumeBrowserService';
import { getActiveCapabilities, STACK_DOWN_REMOVE_VOLUMES_CAPABILITY, SERVICE_SCOPED_UPDATE_CAPABILITY } from '../services/CapabilityRegistry';
import { ServiceUpdateRecoveryService } from '../services/ServiceUpdateRecoveryService';
import { classifyStackApiPath } from '../helpers/stackRouteAuth';
import { projectManagedStackRevision } from '../helpers/gitopsResponse';
import { admitsHubBlueprintMarkerRead } from '../helpers/hubBlueprintMarkerRead';
import type { GitOpsRevisionProjection } from '../services/gitops/types';

/** The YAML library's alias-count refusal, distinct from its unresolved-alias ReferenceError. */
function isYamlAliasBudgetError(error: unknown): boolean {
  // The library gives no error code, so this matches its message. Any other
  // ReferenceError (an unresolved alias) is left to the generic failure path.
  return error instanceof ReferenceError && error.message.includes('Excessive alias count');
}

/**
 * Diagnostic-mode log helper. Wraps console.log so non-essential informational
 * lines (deploys completed, files saved, stacks created) stay silent in
 * production and only appear when developer_mode is on. console.warn and
 * console.error remain unconditional - they are operational signal, not noise.
 */
function dlog(...args: Parameters<typeof console.log>): void {
  if (isDebugEnabled()) console.log(...args);
}
interface NotifyTarget {
  /** The service the alert is about, when the action is service-scoped. Routing keys are read for it. */
  serviceName?: string;
  nodeId?: number;
}

function notifyActionFailure(
  action: string,
  stackName: string,
  error: unknown,
  actor: string,
  target: NotifyTarget = {},
): void {
  const message = getErrorMessage(error, `Failed to ${action} stack`);
  NotificationService.getInstance()
    .dispatchAlert('error', 'deploy_failure', message, {
      stackName, actor, ...target,
    })
    .catch(err => console.error('[Stacks] Failed to dispatch failure notification for %s:', sanitizeForLog(stackName), err));
}

function notifyActionSuccess(
  category: NotificationCategory,
  message: string,
  stackName: string,
  actor: string,
  target: NotifyTarget = {},
): void {
  NotificationService.getInstance()
    .dispatchAlert('info', category, message, { stackName, actor, ...target })
    .catch(err => console.error('[Stacks] Failed to dispatch activity for %s:', sanitizeForLog(stackName), err));
}

/**
 * The trigger an update request carries. Provenance comes from the trusted
 * machine-auth header, which the proxy overwrites to `manual` for interactive
 * requests, so a browser cannot present itself as a scheduled run.
 */
function updateTriggerForRequest(req: Request): UpdateTrigger {
  const source = req.deployContext?.source;
  if (source === 'webhook') return 'webhook';
  if (source === 'scheduler') return 'scheduled';
  return 'manual';
}

/** The reason part of a refusal, in the label's own words. */
function updatePolicyReason(policy: { reason: string | null }): string {
  // The evaluator's reason is a sentence, so it already ends with a period; the
  // callers below append one only when it does not.
  return policy.reason ?? 'the stack is not eligible for this update';
}

/**
 * Answer 409 `data_restore` (and return true) when a compose file the stack's
 * next Compose command opens is under a data restore's fence. Asked before a
 * route's own connection check or policy render, which run Docker Compose over
 * the same files. Any other failure of the check is left to the route's own
 * reads, as `refuseIfComposeFenced` leaves it.
 */
async function refuseIfComposeFilesFenced(req: Request, res: Response, stackName: string): Promise<boolean> {
  try {
    await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
    return false;
  } catch (error) {
    if (!isDataRestoreFenceError(error)) throw error;
    res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE, failureClass: 'pre_mutation' });
    return true;
  }
}

/** A refusal sentence that never ends in two periods. */
function updatePolicyRefusalText(prefix: string, policy: { reason: string | null }): string {
  const reason = updatePolicyReason(policy);
  return `${prefix}: ${reason}${reason.endsWith('.') ? '' : '.'}`;
}

/**
 * Every image-refresh caller resolves the policy the same way: inside the stack
 * lock, before the security policy gate, so a refused update never writes the
 * gate's evidence. A block or skip is recorded as an activity row exactly once.
 * A compose file a data restore is swapping does not render, so an
 * unrenderable answer asks the directory fence first and throws its refusal in
 * place of the block or skip; the caller's catch answers it with the fence.
 */
async function evaluateUpdatePolicyFor(
  nodeId: number,
  request: PolicyRequest,
  actor: string | null,
) {
  const policy = await resolveUpdatePolicy(nodeId, request);
  if (policy.evaluation === 'unrenderable') {
    await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(request.stack);
  }
  if (policy.decision !== 'allow') recordUpdatePolicyDecision(nodeId, policy, actor);
  return policy;
}

const STACK_OP_PRESENT_PARTICIPLE: Record<StackOpAction, string> = {
  deploy: 'deploying',
  down: 'taking down',
  restart: 'restarting',
  stop: 'stopping',
  start: 'starting',
  update: 'updating',
  rollback: 'rolling back',
  backup: 'backing up',
  delete: 'deleting',
  git_apply: 'applying Git changes',
  image_pull: 'pulling images',
  // Not an operation anyone starts: the conflict a lifecycle request gets while
  // a data restore owns the stack's containers.
  data_restore: 'restoring its data',
};

function linkStackUpdateRecoveryGate(recoveryId: string | null | undefined, healthGateId: string | null): void {
  if (!recoveryId) return;
  StackUpdateRecoveryService.getInstance().linkGateOrRetain(recoveryId, healthGateId);
}

function tryAcquireStackOpLock(
  req: Request,
  res: Response,
  stackName: string,
  action: StackOpAction,
): boolean {
  const user = req.user?.username ?? 'system';
  const lockContext = getRegistryDeliveryLockContext();
  const result = StackOpLockService.getInstance().tryAcquire(
    req.nodeId,
    stackName,
    action,
    user,
    lockContext,
  );
  if (!result.acquired) {
    res.status(409).json({
      error: `${stackName} is already ${STACK_OP_PRESENT_PARTICIPLE[result.existing.action]}`,
      code: 'stack_op_in_progress',
      inProgress: {
        action: result.existing.action,
        startedAt: result.existing.startedAt,
        user: result.existing.user,
      },
    });
    return false;
  }
  return true;
}

function releaseStackOpLock(req: Request, stackName: string): void {
  StackOpLockService.getInstance().release(req.nodeId, stackName);
}

/** Root compose + blueprint marker on the stack-source root must not change (content or mode) while a lifecycle op holds the stack lock. */
const STACK_OP_LOCKED_ROOT_TRUST_FILES = new Set([
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
  '.blueprint.json',
]);

function rejectIfStackOpBlocksRootTrustFileWrite(
  req: Request,
  res: Response,
  stackName: string,
  relPath: string,
  root: StackFileRoot,
): boolean {
  if (root.kind !== 'stack-source') return false;
  const normalized = relPath.endsWith('/') ? relPath.slice(0, -1) : relPath;
  if (normalized.includes('/')) return false;
  const base = normalized.toLowerCase();
  if (!STACK_OP_LOCKED_ROOT_TRUST_FILES.has(base)) return false;
  const existing = StackOpLockService.getInstance().get(req.nodeId, stackName);
  if (!existing) return false;
  res.status(409).json({
    error: `${stackName} is busy: another operation (${existing.action}) is already in progress`,
    code: 'stack_op_in_progress',
    inProgress: {
      action: existing.action,
      startedAt: existing.startedAt,
      user: existing.user,
    },
  });
  return true;
}

const COMPOSE_OUTSIDE_STACK_ERROR =
  'The compose file links outside the stack directory. Use include: to share a file between stacks.';

// A compose file that links into the shared compose directory opens and
// deploys, but the save is refused: writing through the link would overwrite the
// shared target, which this stack does not own.
const COMPOSE_LINK_SAVE_ERROR =
  'This stack\'s compose file is a link to a file outside the stack directory, so Sencho cannot save it here. Edit the linked file at its own location, or use include: to share a file between stacks.';

function stackFileEtag(mtimeMs: number): string {
  return `W/"${Math.floor(mtimeMs)}"`;
}

function parseIfMatchMtime(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /(?:W\/)?"(\d+)"/.exec(raw);
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) ? value : null;
}

/**
 * True when the stack exists on the node. Exported for the observation router,
 * which answers its own 404 code (`STACK_NOT_FOUND`) instead of duplicating the
 * same containment-shaped check.
 */
export async function requireStackExists(
  nodeId: number,
  stackName: string,
  res: Response,
  notFoundCode?: string,
): Promise<boolean> {
  if (!isValidStackName(stackName)) {
    res.status(400).json({ error: 'Invalid stack name' });
    return false;
  }
  const notFound = () => {
    res.status(404).json({ error: 'Stack not found', ...(notFoundCode ? { code: notFoundCode } : {}) });
  };
  const fsSvc = FileSystemService.getInstance(nodeId);
  const stackDir = path.join(fsSvc.getBaseDir(), stackName);
  try {
    // A compose file missing because a data restore is overwriting its
    // directory (or the one a link to it points into) may only be mid-swap:
    // hasComposeFile throws the fence's refusal then, not false.
    if (!(await fsSvc.hasComposeFile(stackDir))) {
      notFound();
      return false;
    }
  } catch (err) {
    // A pre-check, so nothing has moved: a hub restoring through this node (a
    // rollout rollback) is told so.
    if (isDataRestoreFenceError(err)) {
      res.status(409).json({ error: err.message, code: DATA_RESTORE_FENCE_CODE, failureClass: 'pre_mutation' });
      return false;
    }
    notFound();
    return false;
  }
  return true;
}

export interface StackEnvFileState {
  /** Present env files of the stack that the editor can edit: injection sources first, deduped. */
  existing: string[];
  /**
   * The interpolation source Compose reads: the first configured project env
   * file that resolves inside the stack directory, else the default `.env`.
   * Present or missing; null only when none qualifies.
   */
  createTarget: string | null;
}

// Shared state for the env routes: the present env files the editor lists, plus
// the file a first save would create. The multi-file Git case and path
// validation live in resolveStackEnvSources so every consumer agrees.
export async function resolveStackEnvFileState(nodeId: number, stackName: string): Promise<StackEnvFileState> {
  const sources = await resolveStackEnvSources(nodeId, stackName);
  const present = sources.envFiles.filter(f => f.existence === 'present' && f.resolvedPath && !f.linkedOutside);
  const injection = present.filter(f => f.isInjectionSource).map(f => f.resolvedPath as string);
  const interpolation = present.filter(f => f.isInterpolationSource && !f.isInjectionSource).map(f => f.resolvedPath as string);
  // Dedup: interpolation sources may also appear as injection sources.
  const seen = new Set(injection);
  for (const p of interpolation) {
    if (!seen.has(p)) {
      seen.add(p);
      injection.push(p);
    }
  }
  const createTarget = sources.envFiles.find(
    f =>
      f.isInterpolationSource
      && f.existence !== 'unverifiable'
      && f.resolvedPath
      && isPathWithinBase(f.resolvedPath, sources.stackDir),
  )?.resolvedPath ?? null;
  return { existing: injection, createTarget };
}

// Thin wrapper for callers that only need the present env file list (GET /envs,
// SecretsService): existing declared `env_file:` paths (injection sources) plus
// the present project interpolation source(s), deduped.
export async function resolveAllEnvFilePaths(nodeId: number, stackName: string): Promise<string[]> {
  return (await resolveStackEnvFileState(nodeId, stackName)).existing;
}

// Uploads spool to disk (not memory) so a 25 MB upload is never held in RAM.
// The temp dir lives under the OS temp root, deliberately outside COMPOSE_DIR and
// any browsable volume, so a running container never observes a half-written
// spool. SENCHO_UPLOAD_DIR relocates it (e.g. onto a larger volume).
const UPLOAD_TMP_DIR = process.env.SENCHO_UPLOAD_DIR
  ? path.resolve(process.env.SENCHO_UPLOAD_DIR)
  : path.join(os.tmpdir(), 'sencho-uploads');
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fsp.mkdir(UPLOAD_TMP_DIR, { recursive: true })
        .then(() => cb(null, UPLOAD_TMP_DIR))
        .catch((err: Error) => cb(err, UPLOAD_TMP_DIR));
    },
    filename: (_req, _file, cb) => {
      cb(null, `up-${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  preservePath: true,
});

/**
 * Best-effort cleanup of a spooled upload temp file; never throws (a failed
 * cleanup must not turn a successful upload into an error). A persistent failure
 * would silently grow the spool dir, so log it at diagnostic level rather than
 * swallowing it blind.
 */
async function cleanupUploadTemp(req: Request): Promise<void> {
  const tmp = req.file?.path;
  if (!tmp) return;
  // Canonical js/path-injection barrier inline with the unlink sink: the spool
  // path is multer-generated within UPLOAD_TMP_DIR (a random filename), but
  // static analysis taints req.file.*, so confirm containment before unlinking.
  const baseResolved = path.resolve(UPLOAD_TMP_DIR);
  const resolved = path.resolve(tmp);
  if (!resolved.startsWith(baseResolved + path.sep)) return;
  await fsp.unlink(resolved).catch((err: unknown) => {
    logFileDiag('upload temp cleanup failed', { path: resolved, errorCode: fsErrorCode(err) });
  });
}

function getRelPath(req: Request): string {
  return typeof req.query.path === 'string' ? req.query.path : '';
}

export const stacksRouter = Router();

stacksRouter.use((req: Request, res: Response, next: NextFunction): void => {
  const classified = classifyStackApiPath(req.method, `/stacks${req.path}`);
  if (classified.kind === 'static') {
    next();
    return;
  }
  if (classified.kind === 'unknown-named') {
    if (req.user?.role === 'admin') {
      next();
      return;
    }
    res.status(403).json({ error: 'Permission denied.', code: 'PERMISSION_DENIED' });
    return;
  }
  if (!requirePermission(req, res, classified.action, 'stack', classified.stackName)) return;
  next();
});

stacksRouter.param('stackName', (req, res, next, stackName) => {
  if (typeof stackName !== 'string' || !isValidStackName(stackName)) {
    res.status(400).json({ error: 'Invalid stack name' });
    return;
  }
  next();
});

stacksRouter.get('/', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  const startedAt = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  let count = 0;
  try {
    const stacks = await FileSystemService.getInstance(req.nodeId).getStacks();
    count = stacks.length;
    res.json(stacks);
  } catch (error) {
    outcome = 'error';
    res.status(500).json({ error: 'Failed to fetch stacks' });
  } finally {
    logDebugTiming('[Stacks:debug]', {
      route: 'GET /',
      nodeId: req.nodeId,
      count,
      elapsedMs: Date.now() - startedAt,
      outcome,
    });
  }
});

stacksRouter.get('/statuses', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  const startedAt = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  let cacheOutcome: CacheFetchOutcome | null = null;
  let dockerMs: number | null = null;
  let enrichmentMs: number | null = null;
  let count = 0;
  try {
    const result = await buildStackStatusesEvidence(req.nodeId);
    cacheOutcome = result.cacheOutcome;
    dockerMs = result.dockerMs;
    enrichmentMs = result.enrichmentMs;
    count = Object.keys(result.evidence.data).length;
    res.json(result.evidence.data);
  } catch (error) {
    outcome = 'error';
    console.error('Failed to fetch stack statuses:', error);
    res.status(500).json({ error: 'Failed to fetch stack statuses' });
  } finally {
    logDebugTiming('[Stacks:debug]', {
      route: 'GET /statuses',
      nodeId: req.nodeId,
      cacheOutcome,
      count,
      dockerMs,
      enrichmentMs,
      elapsedMs: Date.now() - startedAt,
      outcome,
    });
  }
});

// Per-stack update and rollback verdicts for the fleet readiness surface,
// computed by this node because the Docker socket is here: the update preview's
// remote path aborts at a hard 90s ceiling per stack, which a fleet fan-out
// cannot wait on. Registered ahead of the `/:stackName` catch-all, like
// `/statuses` above, or the request would resolve as a stack named
// `readiness-summary`.
stacksRouter.get('/readiness-summary', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    res.json(await buildStackReadinessSummary(req.nodeId));
  } catch (error) {
    console.error('Failed to build stack readiness summary:', errorMessageForLog(error));
    res.status(500).json({ error: 'Failed to build stack readiness summary' });
  }
});

// Read-only scan of the compose directory for the guided first-import flow.
// Surfaces compose files that are not yet stacks (loose at the root, or one
// directory too deep) with a dry preview so a new user can land their first
// stack without reading the docs first. Performs no writes.
stacksRouter.get('/import/scan', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    const fsSvc = FileSystemService.getInstance(req.nodeId);
    const raw = await fsSvc.findImportCandidates();
    const candidates = raw.map((c) => {
      let preview: ComposePreview;
      if (c.oversized) {
        preview = { services: [], warnings: [], parseError: 'Compose file is too large to preview.' };
      } else if (c.content !== null) {
        preview = parseComposePreview(c.content);
      } else {
        preview = { services: [], warnings: [], parseError: 'Could not read compose file.' };
      }
      return {
        name: c.name,
        composeFile: c.composeFile,
        location: c.location,
        status: c.status,
        services: preview.services,
        warnings: preview.warnings,
        parseError: preview.parseError,
      };
    });
    res.json({ composeDir: fsSvc.getBaseDir(), candidates });
  } catch (error) {
    console.error('Failed to scan compose directory:', error);
    res.status(500).json({ error: 'Failed to scan compose directory' });
  }
});

// Move a discovered import candidate into its own stack directory so Sencho
// picks it up. The single write path of the guided import flow: it relocates a
// loose or nested compose file on disk and never captures it into a store. The
// source is re-derived from a fresh scan and matched by location, so the client
// cannot point the move at an arbitrary path.
stacksRouter.post('/import/move', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:create')) return;
  const { location, name } = req.body as { location?: unknown; name?: unknown };
  if (typeof location !== 'string' || !location) {
    return res.status(400).json({ error: 'A candidate location is required' });
  }
  if (typeof name !== 'string' || !isValidStackName(name.trim())) {
    return res.status(400).json({ error: 'Name must be alphanumeric, hyphens, or underscores only' });
  }
  const destName = name.trim();
  try {
    const fsSvc = FileSystemService.getInstance(req.nodeId);
    const match = (await fsSvc.findImportCandidates()).find((c) => c.location === location);
    if (!match) {
      return res.status(404).json({ error: 'That compose file was not found. Rescan and try again.' });
    }
    await fsSvc.importCandidateIntoStack(match, destName);
    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] Imported compose file into stack: ${sanitizeForLog(destName)}`);
    res.json({ name: destName });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    // A destination that already exists (our own DEST_EXISTS) or that appeared
    // between the existence check and the rename (EEXIST/ENOTEMPTY) is a clean
    // conflict, not a server error.
    if (code === 'DEST_EXISTS' || code === 'EEXIST' || code === 'ENOTEMPTY') {
      return res.status(409).json({ error: `A stack named "${destName}" already exists` });
    }
    if (code === 'INVALID_PATH' || code === 'INVALID_STACK_NAME') {
      return res.status(400).json({ error: 'Invalid path' });
    }
    // The candidate vanished between the scan above and the move (e.g. deleted
    // on disk): treat it like a stale candidate rather than a server fault.
    if (code === 'ENOENT') {
      return res.status(404).json({ error: 'That compose file was not found. Rescan and try again.' });
    }
    console.error('Failed to import compose file into stack:', sanitizeForLog((error as Error)?.message ?? String(error)));
    res.status(500).json({ error: 'Failed to move the compose file into place' });
  }
});

type BulkLifecycleAction = 'start' | 'stop' | 'restart' | 'update';
const VALID_BULK_ACTIONS: ReadonlySet<BulkLifecycleAction> = new Set(['start', 'stop', 'restart', 'update']);
const BULK_PARALLELISM = 4;
const BULK_MAX_STACKS = 100;

interface BulkResultItem {
  stackName: string;
  ok: boolean;
  error?: string;
  code?: string;
  /** Health gate run started for a successful update, when gating is enabled. */
  healthGateId?: string | null;
  /** Set when an update proceeded on evidence that was not a clean pass. */
  policyEvidence?: AllowedPolicyEvidence;
}

async function runStackBulkOp(
  req: Request,
  stackName: string,
  action: BulkLifecycleAction,
): Promise<BulkResultItem> {
  if (!isValidStackName(stackName)) {
    return { stackName, ok: false, error: 'Invalid stack name', code: 'invalid_name' };
  }
  if (!checkPermission(req, 'stack:deploy', 'stack', stackName)) {
    return { stackName, ok: false, error: 'Permission denied', code: 'PERMISSION_DENIED' };
  }

  const fsSvc = FileSystemService.getInstance(req.nodeId);
  const stackDir = path.join(fsSvc.getBaseDir(), stackName);
  try {
    if (!(await fsSvc.hasComposeFile(stackDir))) {
      return { stackName, ok: false, error: 'Stack not found', code: 'not_found' };
    }
  } catch (err) {
    // Mid-swap under a data restore the stack is not known to be gone.
    if (isDataRestoreFenceError(err)) {
      return { stackName, ok: false, error: err.message, code: DATA_RESTORE_FENCE_CODE };
    }
    return { stackName, ok: false, error: 'Stack not found', code: 'not_found' };
  }

  if (action === 'update' || action === 'stop') {
      if (await isSelfStack(stackName, fsSvc.getBaseDir())) {
      return selfStackProtectedBulkResult(stackName);
    }
  }
  if (action !== 'start') {
    try {
      const refusal = await ComposeService.getInstance(req.nodeId).evaluateDockerEndpoint(
        stackName,
        action === 'update' ? { kind: 'update' } : { kind: action },
      );
      // A compose file a data restore is swapping does not render: the fence answers.
      if (refusal?.renderFailed) await fsSvc.refuseIfComposeFenced(stackName);
      if (refusal) return { stackName, ok: false, error: refusal.message, code: DOCKER_ENDPOINT_PROTECTED_CODE };
    } catch (error) {
      // A compose file a data restore is swapping: the row carries the fence's reason.
      if (isDataRestoreFenceError(error)) return { stackName, ok: false, error: error.message, code: DATA_RESTORE_FENCE_CODE };
      // An error here is not a pass: the stack is reported as failed and the batch carries on.
      console.error('[DockerEndpointGuard] Check failed for %s; refusing it:', sanitizeForLog(stackName), error);
      return { stackName, ok: false, error: 'Could not verify that this operation keeps the Docker connection safe.', code: 'op_failed' };
    }
  }

  const user = req.user?.username ?? 'system';
  const lockAction: StackOpAction = action;
  const lockResult = StackOpLockService.getInstance().tryAcquire(req.nodeId, stackName, lockAction, user);
  if (!lockResult.acquired) {
    return {
      stackName,
      ok: false,
      error: `${stackName} is already ${STACK_OP_PRESENT_PARTICIPLE[lockResult.existing.action]}`,
      code: 'stack_op_in_progress',
    };
  }

  try {
    if (action === 'update') {
      // Bulk counts as unattended: a run that shows no per-stack readiness or
      // confirmation cannot honor "only when I explicitly update this stack".
      // Evaluated before the security gate so a skipped stack writes no evidence.
      const policy = await evaluateUpdatePolicyFor(
        req.nodeId,
        { stack: stackName, target: { scope: 'stack' }, trigger: 'bulk' },
        user,
      );
      if (policy.decision !== 'allow') {
        return {
          stackName,
          ok: false,
          error: updatePolicyRefusalText(`Skipped by ${SENCHO_UPDATE_LABEL}`, policy),
          code: 'update_policy_skipped',
        };
      }
      // A compose file a data restore is overwriting refuses the row before the
      // gate, so it writes no gate evidence; the catch below answers it with the fence.
      await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
      const gate = await enforcePolicyPreDeploy(stackName, req.nodeId, buildPolicyGateOptions(req, {
        imageSource: 'registry',
        unattended: false,
      }));
      if (!gate.ok) {
        return {
          stackName,
          ok: false,
          error: describePolicyBlock(gate.policy, gate.violations, 'update', gate.evidence),
          code: 'policy_blocked',
        };
      }
      const atomic = true;
      const orchResult = await StackUpdateOrchestrator.getInstance().execute(
        { nodeId: req.nodeId, stackName, target: { scope: 'stack' }, trigger: 'bulk', actor: user, policy },
        {
          atomic,
          terminalWs: getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
          // A tag can move between the gate and the pull; the image that landed
          // is confirmed before any container is recreated.
          verifyPulled: () => verifyPulledCandidates(
            stackName, req.nodeId, gate.evaluatedCandidates, buildPolicyGateOptions(req),
          ),
        },
      );
      DatabaseService.getInstance().clearStackUpdateStatus(req.nodeId, stackName);
      NotificationService.getInstance().broadcastEvent({
        type: 'state-invalidate',
        scope: 'image-updates',
        nodeId: req.nodeId,
        stackName,
        action: 'stack-updated',
        ts: Date.now(),
      });
      notifyActionSuccess('image_update_applied', `${stackName} updated`, stackName, user);
      triggerPostDeployScan(stackName, req.nodeId).catch(err =>
        console.error('[Security] Post-deploy scan failed for %s:', sanitizeForLog(stackName), err),
      );
      const healthGateId = HealthGateService.getInstance().beginStack(req.nodeId, stackName, 'update', req.user?.username ?? null, { deployedGenerationId: orchResult.kind === 'stack_compose_done' ? orchResult.deployedGenerationId : null });
      const recoveryId = orchResult.kind === 'stack_compose_done' ? orchResult.recoveryId : null;
      linkStackUpdateRecoveryGate(recoveryId, healthGateId);
      return { stackName, ok: true, healthGateId, ...allowedPolicyEvidence(gate) };
    } else {
      const outcome = await containerActionForStack(req.nodeId, stackName, action);
      if (outcome.kind === 'no-containers') {
        return { stackName, ok: false, error: 'No containers found for this stack', code: 'no_containers' };
      }
      if (outcome.kind === 'endpoint-protected') {
        return { stackName, ok: false, error: outcome.message, code: DOCKER_ENDPOINT_PROTECTED_CODE };
      }
      if (outcome.kind === 'data-restore') {
        return { stackName, ok: false, error: outcome.message, code: DATA_RESTORE_FENCE_CODE };
      }
      if (outcome.kind === 'compose-refused') {
        return { stackName, ok: false, error: outcome.message, code: COMPOSE_INPUTS_REFUSED_CODE };
      }
      if (outcome.kind === 'error') {
        if (action !== 'start') notifyActionFailure(action, stackName, new Error(outcome.message), user);
        return { stackName, ok: false, error: outcome.message, code: 'op_failed' };
      }
      const meta = CONTAINER_ACTION_META[action];
      notifyActionSuccess(meta.category, `${stackName} ${meta.pastTense}`, stackName, user);
    }
    return { stackName, ok: true };
  } catch (err) {
    // Raised inside the lock after the pre-check passed: still a refusal, not a failed operation.
    if (isDockerEndpointProtectedError(err)) {
      return { stackName, ok: false, error: err.message, code: DOCKER_ENDPOINT_PROTECTED_CODE };
    }
    if (isDataRestoreFenceError(err)) {
      return { stackName, ok: false, error: err.message, code: DATA_RESTORE_FENCE_CODE };
    }
    // The policy changed between evaluation and recreation, or a caller handed
    // the orchestrator a result that does not allow this stack.
    if (err instanceof UpdatePolicyChangedError || err instanceof UpdatePolicyRefusedError) {
      return { stackName, ok: false, error: err.message, code: 'update_policy_blocked' };
    }
    // The images the update fetched were refused before any container was recreated.
    if (err instanceof PulledCandidateBlockedError) {
      return { stackName, ok: false, error: err.message, code: 'policy_blocked' };
    }
    if (action !== 'start') notifyActionFailure(action, stackName, err, user, { nodeId: req.nodeId });
    return { stackName, ok: false, error: getErrorMessage(err, `${action} failed`), code: 'op_failed' };
  } finally {
    StackOpLockService.getInstance().release(req.nodeId, stackName);
  }
}

async function runWithBoundedParallelism<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      results[idx] = await task(items[idx]);
    }
  };
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

stacksRouter.post('/bulk', async (req: Request, res: Response) => {
  const body = req.body as { action?: unknown; stackNames?: unknown } | undefined;
  const action = body?.action;
  const stackNames = body?.stackNames;

  if (typeof action !== 'string' || !VALID_BULK_ACTIONS.has(action as BulkLifecycleAction)) {
    return res.status(400).json({
      error: `Invalid action. Must be one of: ${[...VALID_BULK_ACTIONS].join(', ')}`,
    });
  }
  if (!Array.isArray(stackNames) || stackNames.length === 0) {
    return res.status(400).json({ error: 'stackNames must be a non-empty array' });
  }
  if (stackNames.length > BULK_MAX_STACKS) {
    return res.status(400).json({ error: `Bulk operations are limited to ${BULK_MAX_STACKS} stacks per request` });
  }
  if (!stackNames.every(s => typeof s === 'string')) {
    return res.status(400).json({ error: 'stackNames must be an array of strings' });
  }

  const typedAction = action as BulkLifecycleAction;
  const typedNames = Array.from(new Set(stackNames as string[]));
  const denied = typedNames.some(name =>
    isValidStackName(name) && !checkPermission(req, 'stack:deploy', 'stack', name));
  if (denied) {
    return res.status(403).json({ error: 'Permission denied.', code: 'PERMISSION_DENIED' });
  }

  const results = await runWithBoundedParallelism(
    typedNames,
    BULK_PARALLELISM,
    name => runStackBulkOp(req, name, typedAction),
  );

  invalidateNodeCaches(req.nodeId);
  const okCount = results.filter(r => r.ok).length;
  console.log(
    `[Stacks] Bulk ${sanitizeForLog(action)} completed: ${okCount}/${results.length} on node ${req.nodeId}`,
  );

  res.json({ action: typedAction, results });
});

// Read-only compose discovery for the sidebar empty state. stack:read only;
// never runs full environment diagnostics. Must register before /:stackName.
stacksRouter.get('/discovery', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    const probe = await probeComposeDiscovery(req.nodeId);
    if (probe.readable) {
      res.json({
        composeDir: probe.composeDir,
        readable: true,
        discovery: probe.discovery,
      });
    } else {
      res.json({
        composeDir: probe.composeDir,
        readable: false,
        discovery: null,
        error: probe.error,
      });
    }
  } catch (error) {
    console.error('Failed to probe compose discovery:', error);
    res.status(500).json({ error: 'Failed to probe compose discovery' });
  }
});

stacksRouter.get('/:stackName', async (req: Request, res: Response) => {
  try {
    const stackName = req.params.stackName as string;
    const { content, mtimeMs, filename } = await FileSystemService.getInstance(req.nodeId).getStackContentWithMtime(stackName);
    res.setHeader('ETag', stackFileEtag(mtimeMs));
    res.setHeader('X-Compose-File', filename);
    res.send(content);
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      return res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
    }
    // A link into a directory a data restore is overwriting that dangles
    // mid-swap is answered as the fence above, not as a link out of the stack.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'SYMLINK_ESCAPE' || code === 'INVALID_PATH') {
      return res.status(409).json({ error: COMPOSE_OUTSIDE_STACK_ERROR });
    }
    res.status(500).json({ error: 'Failed to read stack' });
  }
});

stacksRouter.put('/:stackName', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  try {
    const { content } = req.body;
    if (typeof content !== 'string') {
      console.error('Content is not a string, got:', typeof content);
      return res.status(400).json({ error: 'Content must be a string' });
    }
    if (isDebugEnabled()) console.debug(`[Stacks:debug] Save starting`, { stackName: sanitizeForLog(stackName), bytes: content.length, nodeId: req.nodeId });
    const rawFilename = req.header('x-compose-file');
    if (rawFilename !== undefined && !isComposeBasename(rawFilename)) {
      return res.status(400).json({ error: 'Unknown compose file' });
    }
    const expectedMtimeMs = parseIfMatchMtime(req.header('if-match'));
    const result = await FileSystemService.getInstance(req.nodeId)
      .saveStackContentIfUnchanged(stackName, content, expectedMtimeMs, rawFilename ?? null);
    if (!result.ok) {
      if (result.currentMtimeMs > 0) res.setHeader('ETag', stackFileEtag(result.currentMtimeMs));
      if (result.filename) res.setHeader('X-Compose-File', result.filename);
      const sourceChanged = result.reason === 'source';
      return res.status(412).json({
        error: sourceChanged
          ? `${stackName}'s compose file is no longer the file that was opened.`
          : `${stackName}'s compose file changed since you opened it.`,
        code: sourceChanged ? 'compose_source_changed' : 'stack_file_changed',
        currentMtimeMs: result.currentMtimeMs,
        currentContent: result.currentContent,
        filename: result.filename,
      });
    }
    invalidateNodeCaches(req.nodeId);
    StackFileRootsService.invalidate(req.nodeId, stackName);
    dlog(`[Stacks] Compose file saved: ${sanitizeForLog(stackName)}`);
    res.setHeader('ETag', stackFileEtag(result.mtimeMs));
    res.setHeader('X-Compose-File', result.filename);
    res.json({ message: 'Stack saved successfully', mtimeMs: result.mtimeMs, filename: result.filename });
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      return res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'SYMLINK_ESCAPE') {
      return res.status(409).json({ error: COMPOSE_LINK_SAVE_ERROR });
    }
    if (code === 'INVALID_PATH') {
      return res.status(409).json({ error: COMPOSE_OUTSIDE_STACK_ERROR });
    }
    console.error('Failed to save stack:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to save stack' });
  }
});

stacksRouter.get('/:stackName/envs', async (req: Request, res: Response) => {
  try {
    const stackName = req.params.stackName as string;
    const envPaths = await resolveAllEnvFilePaths(req.nodeId, stackName);
    res.json({ envFiles: envPaths });
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      return res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
    }
    res.status(500).json({ error: 'Failed to resolve env files' });
  }
});

stacksRouter.get('/:stackName/env', async (req: Request, res: Response) => {
  try {
    const stackName = req.params.stackName as string;
    const requestedFile = req.query.file as string | undefined;
    const envPaths = await resolveAllEnvFilePaths(req.nodeId, stackName);

    let envPath: string | undefined = envPaths[0];

    if (requestedFile) {
      if (envPaths.includes(requestedFile)) {
        envPath = requestedFile;
      } else {
        return res.status(400).json({ error: 'Requested env file not allowed' });
      }
    }

    // Default path with no env files yet: reply 200 with an empty body and a
    // header the frontend can read. This avoids surfacing a 404 for the
    // legitimate "stack has no .env yet" case, which previous flows
    // sometimes echoed back to the user as a confusing error string.
    if (!envPath) {
      res.setHeader('X-Env-Exists', 'false');
      return res.send('');
    }

    const fsService = FileSystemService.getInstance(req.nodeId);

    try {
      await fsService.access(envPath);
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        console.error('[Sencho] Unexpected error checking env file existence:', (e as Error).message);
      }
      // A file a data restore fenced after the env files were resolved may only
      // be mid-swap: refuse instead of answering that it is not there.
      await refuseIfFencedSource(envPath);
      // No env file at the resolved path. For an explicit ?file= query we
      // surface a 404 (the caller asked for something specific). Otherwise
      // treat it as the empty-stack case above.
      if (requestedFile) {
        return res.status(404).json({ error: 'Env file not found' });
      }
      res.setHeader('X-Env-Exists', 'false');
      return res.send('');
    }

    try {
      const content = await fsService.readFile(envPath, 'utf-8');
      const mtimeMs = await fsService.statMtime(envPath);
      if (mtimeMs !== null) res.setHeader('ETag', stackFileEtag(mtimeMs));
      res.setHeader('X-Env-Exists', 'true');
      return res.send(content);
    } catch (e: unknown) {
      // TOCTOU: the file existed at access() but vanished before readFile(),
      // or a link to it started dangling. When a data restore fenced its
      // directory meanwhile, answer the fence. Otherwise a vanished default
      // file gets the same friendly empty-body shape rather than a generic 500
      // that the frontend would otherwise echo as an opaque error.
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'SYMLINK_ESCAPE' || code === 'INVALID_PATH') {
        await refuseIfFencedSource(envPath);
      }
      if (code === 'ENOENT' && !requestedFile) {
        res.setHeader('X-Env-Exists', 'false');
        return res.send('');
      }
      throw e;
    }
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      return res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
    }
    if ((error as NodeJS.ErrnoException)?.code === 'NOT_A_FILE') {
      return res.status(409).json({ error: 'The env file is not a regular file' });
    }
    console.error('Failed to read env file:', error);
    res.status(500).json({ error: 'Failed to read env file' });
  }
});

stacksRouter.put('/:stackName/env', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  // The file the save writes, once known, so a failure can be checked against a fence.
  let written: string | undefined;
  try {
    const { content } = req.body;
    if (typeof content !== 'string') {
      return res.status(400).json({ error: 'Content must be a string' });
    }

    const requestedFile = req.query.file as string | undefined;
    const createRequested = req.query.create === '1';
    const forceRequested = req.query.force === '1';
    const { existing: envPaths, createTarget } = await resolveStackEnvFileState(req.nodeId, stackName);

    let envPath = envPaths[0];

    if (requestedFile) {
      if (envPaths.includes(requestedFile)) {
        envPath = requestedFile;
      } else if (createRequested && requestedFile === createTarget) {
        // The editor's confirmed create retry pins the file the conflict named.
        // That file can vanish before the retry (deleted while the dialog was
        // open); it is still the file the resolver would create, so allow the
        // retry to recreate it instead of stranding the editor on a 400. Any
        // other pinned path keeps the scoped rejection.
        envPath = requestedFile;
      } else {
        return res.status(400).json({ error: 'Requested env file not allowed' });
      }
    }

    const fsService = FileSystemService.getInstance(req.nodeId);

    // The editor's first save on a stack with no env file (?create=1).
    // Creation is exclusive: an existing target is a conflict, never an
    // overwrite, so a stale editor that still believes no file exists cannot
    // destroy one. The editor's confirmed overwrite retry adds ?force=1 and
    // pins the file it confirmed with ?file=<path>, re-validated above. Every
    // other caller keeps the handled 404 below.
    if (createRequested) {
      if (!(await requireStackExists(req.nodeId, stackName, res))) return;
      const target = envPath ?? createTarget;
      if (!target) {
        return res.status(409).json({ error: 'No env file target is available for this stack' });
      }
      written = target;
      const result = forceRequested
        ? await fsService.writeFileIfUnchanged(stackName, target, content, null)
        : await fsService.createFileExclusive(target, content);
      if (!result.ok) {
        res.setHeader('ETag', stackFileEtag(result.currentMtimeMs));
        return res.status(412).json({
          error: `${stackName}'s env file already exists.`,
          code: 'stack_file_changed',
          currentMtimeMs: result.currentMtimeMs,
          currentContent: result.currentContent,
          envPath: target,
        });
      }
      invalidateNodeCaches(req.nodeId);
      StackFileRootsService.invalidate(req.nodeId, stackName);
      dlog(`[Stacks] Env file saved: ${sanitizeForLog(stackName)}/${sanitizeForLog(path.basename(target))}${forceRequested ? '' : ' (created)'}`);
      res.setHeader('ETag', stackFileEtag(result.mtimeMs));
      return res.json({
        message: 'Env file saved successfully',
        mtimeMs: result.mtimeMs,
        // The client selects the resolved path for its next read/save.
        envPath: target,
        ...(forceRequested ? {} : { created: true }),
      });
    }

    // No env file resolved and no create intent: the stack has no env file
    // yet. Keep the handled 404 so pushing a secret bundle to a stack with no
    // env file never creates one as a side effect.
    if (!envPath) {
      return res.status(404).json({ error: 'No env file exists for this stack' });
    }

    written = envPath;
    const expectedMtimeMs = parseIfMatchMtime(req.header('if-match'));
    const result = await fsService.writeFileIfUnchanged(stackName, envPath, content, expectedMtimeMs);
    if (!result.ok) {
      res.setHeader('ETag', stackFileEtag(result.currentMtimeMs));
      return res.status(412).json({
        error: `${stackName}'s env file changed since you opened it.`,
        code: 'stack_file_changed',
        currentMtimeMs: result.currentMtimeMs,
        currentContent: result.currentContent,
      });
    }
    invalidateNodeCaches(req.nodeId);
    StackFileRootsService.invalidate(req.nodeId, stackName);
    const envFileName = path.basename(envPath);
    dlog(`[Stacks] Env file saved: ${sanitizeForLog(stackName)}/${sanitizeForLog(envFileName)}`);
    res.setHeader('ETag', stackFileEtag(result.mtimeMs));
    res.json({ message: 'Env file saved successfully', mtimeMs: result.mtimeMs });
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      return res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (written && (code === 'INVALID_PATH' || code === 'SYMLINK_ESCAPE' || code === 'ENOENT')) {
      // A link into a directory a data restore fenced since the env files were
      // resolved dangles mid-swap: answer the fence, not an unusable path or a
      // missing stack.
      try {
        await refuseIfFencedSource(written);
      } catch (fenced) {
        if (isDataRestoreFenceError(fenced)) {
          return res.status(409).json({ error: fenced.message, code: DATA_RESTORE_FENCE_CODE });
        }
        // The check itself failing keeps the save's own answer below.
      }
    }
    if (code === 'EISDIR') {
      return res.status(409).json({ error: `${stackName}'s env file path is a directory` });
    }
    if (code === 'NOT_A_FILE') {
      // A FIFO, socket or directory took the file's place after it was resolved.
      return res.status(409).json({ error: `${stackName}'s env file is not a regular file` });
    }
    if (code === 'INVALID_PATH' || code === 'SYMLINK_ESCAPE') {
      // The target became unusable between resolution and write (symlink,
      // moved path). That is a recoverable conflict, not a server fault.
      return res.status(409).json({ error: `${stackName}'s env file path is not usable` });
    }
    if (code === 'ENOENT') {
      // The stack directory vanished between the existence check and the
      // write (a concurrent delete). Report the stack as gone; never recreate
      // it, or the deleted stack would come back hidden with the env content.
      return res.status(404).json({ error: 'Stack not found' });
    }
    console.error('[Stacks] Failed to save env file:', error);
    res.status(500).json({ error: 'Failed to save env file' });
  }
});

// Project env files: per-stack ordered list of env files that serve as the Docker
// Compose project environment file(s) for ${VAR} interpolation. An empty array means
// "use the default .env behavior".
stacksRouter.get('/:stackName/project-env-files', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  try {
    const files = DatabaseService.getInstance().getStackProjectEnvFiles(req.nodeId, stackName);
    res.json({ envFiles: files });
  } catch (error) {
    console.error('[Stacks] Failed to read project env files:', error);
    res.status(500).json({ error: 'Failed to read project env files' });
  }
});

stacksRouter.put('/:stackName/project-env-files', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const { envFiles } = req.body as { envFiles?: unknown };
    if (!Array.isArray(envFiles)) {
      return res.status(400).json({ error: 'envFiles must be an array' });
    }
    const files = envFiles as string[];
    const fsService = FileSystemService.getInstance(req.nodeId);

    // Dedup while preserving order. Skip validation for duplicates: already
    // confirmed on first occurrence and the file cannot change mid-handler.
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const file of files) {
      if (typeof file !== 'string' || file.length === 0) {
        return res.status(400).json({ error: 'Each env file must be a non-empty string' });
      }
      if (seen.has(file)) continue;
      if (path.isAbsolute(file) || file.includes('..') || file.startsWith('.git')) {
        return res.status(400).json({ error: `Invalid env file path: "${file}"` });
      }
      if (file.includes('/') || file.includes('\\')) {
        return res.status(400).json({ error: `Project env files must be at the stack root: "${file}"` });
      }
      if (!isValidRelativeStackPath(file)) {
        return res.status(400).json({ error: `Invalid env file path: "${file}"` });
      }
      // Canonical js/path-injection barrier inline with the fs sink: resolve both
      // the compose root and the stack directory from a single canonical root so
      // containment is unambiguous even when the compose dir is a symlink. The
      // pattern mirrors authoredComposeArgs.ts and every FileSystemService sink.
      const baseResolved = path.resolve(fsService.getBaseDir());
      const stackDir = path.resolve(baseResolved, stackName);
      if (!stackDir.startsWith(baseResolved + path.sep)) {
        return res.status(400).json({ error: `Stack directory escapes the compose directory: "${stackName}"` });
      }
      const safePath = path.resolve(stackDir, file);
      if (!safePath.startsWith(baseResolved + path.sep)) {
        return res.status(400).json({ error: `Env file path escapes the compose directory: "${file}"` });
      }
      try {
        await fsService.access(safePath);
        const stat = await fsp.stat(safePath);
        if (!stat.isFile()) {
          return res.status(400).json({ error: `Not a regular file: "${file}"` });
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return res.status(400).json({ error: `Env file not found: "${file}"` });
        }
        return res.status(400).json({ error: `Cannot access env file "${file}"` });
      }
      seen.add(file);
      deduped.push(file);
    }

    // The selection decides which env files a guarded Compose render and the
    // command that follows it load. Take the same stack lock so a change cannot
    // land between the two reads of a down that is already running.
    await withStackComposeLock(req.nodeId, stackName, async () => {
      DatabaseService.getInstance().setStackProjectEnvFiles(req.nodeId, stackName, deduped);
    });
    res.json({ envFiles: deduped });
  } catch (error) {
    console.error('[Stacks] Failed to save project env files:', error);
    res.status(500).json({ error: 'Failed to save project env files' });
  }
});

// Candidates for project env file selection: stack-local env-like files.
stacksRouter.get('/:stackName/project-env-files/candidates', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  try {
    const files = await discoverStackLocalEnvFiles(req.nodeId, stackName);
    res.json({ envFiles: files });
  } catch (error) {
    console.error('[Stacks] Failed to discover project env file candidates:', error);
    res.status(500).json({ error: 'Failed to discover project env file candidates' });
  }
});

// Stack Dossier: operator-authored documentation persisted per (node, stack).
// All fields default to '' so a PUT is a full-document save (an omitted field
// clears it) and a GET for a stack with no dossier yet returns a clean blank.
const dossierField = (max: number) => z.string().max(max).default('');
const StackDossierUpdateSchema = z.object({
  purpose: dossierField(1000),
  owner: dossierField(1000),
  access_urls: dossierField(2000),
  static_ip: dossierField(255),
  vlan: dossierField(255),
  firewall_notes: dossierField(8000),
  reverse_proxy_notes: dossierField(8000),
  backup_notes: dossierField(8000),
  upgrade_notes: dossierField(8000),
  recovery_notes: dossierField(8000),
  custom_notes: dossierField(8000),
});
const emptyDossierFields = (): StackDossierFields => StackDossierUpdateSchema.parse({});

stacksRouter.get('/:stackName/dossier', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const row = DatabaseService.getInstance().getStackDossier(req.nodeId, stackName);
    // No dossier yet: answer 200 with a blank document so the editor loads clean
    // rather than forcing the client to special-case a 404.
    res.json(row ?? { node_id: req.nodeId, stack_name: stackName, ...emptyDossierFields(), created_at: 0, updated_at: 0 });
  } catch (error) {
    console.error('[Stacks] Failed to read dossier:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to read dossier' });
  }
});

stacksRouter.put('/:stackName/dossier', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  const parsed = StackDossierUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
    return;
  }
  try {
    const row = DatabaseService.getInstance().upsertStackDossier(req.nodeId, stackName, parsed.data);
    res.json(row);
  } catch (error) {
    console.error('[Stacks] Failed to save dossier:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to save dossier' });
  }
});

stacksRouter.post('/', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:create')) return;
  try {
    const { stackName } = req.body;
    if (!stackName || typeof stackName !== 'string') {
      return res.status(400).json({ error: "Field 'stackName' is required and must be a string" });
    }
    if (!isValidStackName(stackName)) {
      return res.status(400).json({ error: 'Stack name can only contain alphanumeric characters, hyphens, and underscores' });
    }
    try {
      DeployedStackDeletionService.getInstance().assertNoBlockingDeletionIntent(req.nodeId, stackName);
    } catch (guardError) {
      res.status(409).json({ error: getErrorMessage(guardError, 'Stack deletion in progress'), code: 'stack_deletion_in_progress' });
      return;
    }
    await FileSystemService.getInstance(req.nodeId).createStack(stackName);
    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] Stack created: ${sanitizeForLog(stackName)}`);
    res.json({ message: 'Stack created successfully', name: stackName });
  } catch (error: unknown) {
    const message = getErrorMessage(error, '');
    if (message.includes('already exists')) {
      return res.status(409).json({ error: 'Stack already exists' });
    }
    console.error('Failed to create stack:', error);
    res.status(500).json({ error: 'Failed to create stack' });
  }
});

stacksRouter.post('/from-git', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:create')) return;
  const fromGitStartedAt = Date.now();
  const fromGitDiag = isDebugEnabled();
  let fromGitStackName = '';
  let lockedStackName: string | null = null;
  try {
    const {
      stack_name,
      repo_url,
      branch,
      sync_env,
      env_path,
      auth_type,
      token,
      deploy_key,
      ssh_known_hosts_entry,
      ssh_host_key_fingerprint,
      ca_bundle,
      auto_apply_on_webhook,
      auto_deploy_on_apply,
      source_policy,
      deploy_now,
      skip_scan,
    } = req.body ?? {};
    fromGitStackName = typeof stack_name === 'string' ? stack_name : '';

    if (typeof stack_name !== 'string' || !stack_name.trim()) {
      return res.status(400).json({ error: 'stack_name is required' });
    }
    if (!isValidStackName(stack_name)) {
      return res.status(400).json({ error: 'Stack name can only contain alphanumeric characters, hyphens, and underscores' });
    }
    if (typeof repo_url !== 'string' || !repo_url.trim()) {
      return res.status(400).json({ error: 'repo_url is required' });
    }
    if (typeof branch !== 'string' || !branch.trim()) {
      return res.status(400).json({ error: 'branch is required' });
    }
    const selection = parseComposeSelection(req.body);
    if (!selection.ok) {
      return res.status(400).json({ error: selection.error });
    }
    if (auto_apply_on_webhook !== undefined && typeof auto_apply_on_webhook !== 'boolean') {
      return res.status(400).json({ error: 'auto_apply_on_webhook must be a boolean' });
    }
    if (auto_deploy_on_apply !== undefined && typeof auto_deploy_on_apply !== 'boolean') {
      return res.status(400).json({ error: 'auto_deploy_on_apply must be a boolean' });
    }
    if (
      source_policy !== undefined &&
      source_policy !== 'manual' &&
      source_policy !== 'review' &&
      source_policy !== 'automatic'
    ) {
      return res.status(400).json({ error: 'source_policy must be "manual", "review", or "automatic"' });
    }
    const resolvedAuthType = auth_type === 'token' ? 'token' : auth_type === 'deploy_key' ? 'deploy_key' : 'none';
    const repoUrlError = repoUrlRejectionMessage(repo_url);
    if (repoUrlError) {
      return res.status(400).json({ error: repoUrlError });
    }
    if (branch.length > REF_MAX_LEN) {
      return res.status(400).json({ error: 'branch is too long' });
    }
    if (typeof env_path === 'string' && env_path.length > 1024) {
      return res.status(400).json({ error: 'env_path is too long' });
    }
    if (typeof deploy_key === 'string' && deploy_key.length > 16384) {
      return res.status(400).json({ error: 'deploy_key is too long' });
    }
    if (typeof token === 'string' && token.length > 8192) {
      return res.status(400).json({ error: 'token is too long' });
    }
    if (typeof ca_bundle === 'string' && ca_bundle.length > 65536) {
      return res.status(400).json({ error: 'ca_bundle is too long' });
    }
    if (typeof ca_bundle === 'string' && ca_bundle.trim() && !validateCaBundlePem(ca_bundle)) {
      return res.status(400).json({ error: 'ca_bundle must contain one or more PEM certificates' });
    }
    if (typeof env_path === 'string' && env_path.trim() && !isValidGitSourcePath(env_path.trim())) {
      return res.status(400).json({ error: 'env_path must be a relative repository file path' });
    }
    const autoApplyOnWebhook = auto_apply_on_webhook === true;
    const autoDeployOnApply = auto_deploy_on_apply === true;
    if (autoDeployOnApply && !requirePermission(req, res, 'stack:deploy', 'stack', stack_name)) return;
    if (deploy_now === true && !requirePermission(req, res, 'stack:deploy', 'stack', stack_name)) return;

    if (deploy_now === true) {
      if (!tryAcquireStackOpLock(req, res, stack_name, 'deploy')) return;
      lockedStackName = stack_name;
    }

    const stacks = await FileSystemService.getInstance(req.nodeId).getStacks();
    if (stacks.includes(stack_name)) {
      return res.status(409).json({ error: 'Stack already exists' });
    }

    const syncEnv = Boolean(sync_env);
    const resolvedEnvPath = syncEnv
      ? defaultEnvPath(selection.value.composePaths[0], env_path)
      : null;

    if (fromGitDiag) {
      dlog(
        `[Stacks:diag] from-git start stack=${sanitizeForLog(stack_name)} nodeId=${req.nodeId ?? 'local'} host=${sanitizeForLog(gitRepoHost(repo_url))} branch=${sanitizeForLog(branch)} files=${selection.value.composePaths.length} envPath=${sanitizeForLog(resolvedEnvPath ?? 'none')} authType=${sanitizeForLog(resolvedAuthType)} autoApplyOnWebhook=${autoApplyOnWebhook} autoDeployOnApply=${autoDeployOnApply} deployNow=${deploy_now === true}`
      );
    }

    const result = await GitSourceService.getInstance().createStackFromGit({
      stackName: stack_name.trim(),
      repoUrl: repo_url.trim(),
      branch: branch.trim(),
      composePaths: selection.value.composePaths,
      contextDir: selection.value.contextDir,
      syncEnv,
      envPath: resolvedEnvPath,
      authType: resolvedAuthType,
      token: resolvedAuthType === 'token' && typeof token === 'string' && token !== '' ? token : null,
      deployKey: resolvedAuthType === 'deploy_key' && typeof deploy_key === 'string' && deploy_key !== '' ? deploy_key : null,
      sshKnownHostsEntry: resolvedAuthType === 'deploy_key' && typeof ssh_known_hosts_entry === 'string'
        ? ssh_known_hosts_entry
        : null,
      sshHostKeyFingerprint: resolvedAuthType === 'deploy_key' && typeof ssh_host_key_fingerprint === 'string'
        ? ssh_host_key_fingerprint
        : null,
      caBundle: typeof ca_bundle === 'string' ? ca_bundle : null,
      autoApplyOnWebhook,
      autoDeployOnApply,
      sourcePolicy: source_policy as SourcePolicy | undefined,
      auditContext: {
        username: auditActorUsername(req),
        method: req.method,
        path: req.originalUrl,
        ipAddress: req.ip || 'unknown',
      },
    });

    invalidateNodeCaches(req.nodeId);

    let deployed = false;
    let deployError: string | undefined;
    let allowedEvidence: { policyEvidence?: AllowedPolicyEvidence } = {};
    if (deploy_now === true) {
      try {
        await GitSourceService.getInstance().assertDeployFilesReadable(stack_name, req.nodeId);
      } catch (e) {
        deployError = getErrorMessage(e, 'Deploy failed');
        console.error(`[Stacks] Deploy after create-from-git failed for ${sanitizeForLog(stack_name)}:`, deployError);
      }
    }
    if (deploy_now === true && deployError === undefined) {
      const gate = await enforcePolicyPreDeploy(
        stack_name,
        req.nodeId,
        // A plain `up` pulls only what Compose's own pull policy makes it pull.
        buildPolicyGateOptions(req, { imageSource: 'compose' }),
      );
      if (!gate.ok) {
        deployError = describePolicyBlock(gate.policy, gate.violations, 'deploy', gate.evidence);
      } else {
        allowedEvidence = allowedPolicyEvidence(gate);
        try {
          await ComposeService.getInstance(req.nodeId).deployStack(
            stack_name,
            undefined,
            undefined,
            req.deployContext ?? { source: 'from_git', actor: req.user?.username ?? null },
            evaluatedDeployCandidateVerification(
              stack_name,
              req.nodeId,
              gate.evaluatedCandidates,
              buildPolicyGateOptions(req, { imageSource: 'compose' }),
              gate.pullServices,
              gate.noPullOnUp,
            ),
          );
          deployed = true;
          invalidateNodeCaches(req.nodeId);
        } catch (e) {
          deployError = getErrorMessage(e, 'Deploy failed');
          console.error(`[Stacks] Deploy after create-from-git failed for ${sanitizeForLog(stack_name)}:`, deployError);
        }
      }
    }

    dlog(`[Stacks] Stack created from Git: ${sanitizeForLog(stack_name)} at ${result.commitSha.slice(0, 7)}`);
    if (fromGitDiag) {
      dlog(
        `[Stacks:diag] from-git ok stack=${sanitizeForLog(stack_name)} sha=${result.commitSha.slice(0, 7)} deployed=${deployed} envWritten=${result.envWritten} warnings=${result.warnings.length} elapsedMs=${Date.now() - fromGitStartedAt}`
      );
    }
    res.json({
      name: stack_name,
      source: result.source,
      commitSha: result.commitSha,
      envWritten: result.envWritten,
      warnings: result.warnings,
      deployed,
      deployError,
      ...allowedEvidence,
    });
    if (deployed && skip_scan !== true) {
      triggerPostDeployScan(stack_name, req.nodeId).catch(err =>
        console.error(`[Security] Post-deploy scan failed for ${sanitizeForLog(stack_name)}:`, err),
      );
    }
  } catch (error) {
    if (fromGitDiag) {
      const code = error instanceof GitSourceError ? error.code : 'UNKNOWN';
      dlog(
        `[Stacks:diag] from-git fail stack=${sanitizeForLog(fromGitStackName)} code=${code} elapsedMs=${Date.now() - fromGitStartedAt}`
      );
    }
    sendGitSourceError(res, error);
  } finally {
    if (lockedStackName) releaseStackOpLock(req, lockedStackName);
  }
});

stacksRouter.delete('/:stackName', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:delete', 'stack', stackName)) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  if (await refuseIfDockerEndpoint(req, res, stackName, { kind: 'stop' })) return;
  const pruneVolumes = req.query.pruneVolumes === 'true';
  const debug = isDebugEnabled();
  const sanitizedName = sanitizeForLog(stackName);
  if (debug) console.debug(`[Stacks:debug] Delete starting`, { stackName: sanitizedName, pruneVolumes, nodeId: req.nodeId });

  const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
    nodeId: req.nodeId,
    stackName,
    pruneVolumes,
    actor: req.user?.username ?? 'system',
  });

  if (!result.ok) {
    if (result.code === 'lock_conflict') {
      res.status(409).json({
        error: result.error,
        code: 'stack_op_in_progress',
        action: result.existingAction ?? 'delete',
      });
      return;
    }
    if (result.code === 'source_claimed_by_blueprint') {
      res.status(409).json({ error: result.error, code: result.code });
      return;
    }
    if (result.code === 'docker_endpoint_protected') {
      res.status(409).json({ error: result.error, code: DOCKER_ENDPOINT_PROTECTED_CODE });
      return;
    }
    if (result.code === 'recovery_volume_protected') {
      res.status(423).json({ error: result.error, code: RECOVERY_VOLUME_PROTECTED_CODE });
      return;
    }
    if (result.code === 'secret_volume_protected') {
      res.status(423).json({ error: result.error, code: SECRET_VOLUME_PROTECTED_CODE });
      return;
    }
    if (result.code === 'project_claim_conflict') {
      res.status(409).json({ error: result.error, code: 'project_claim_conflict' });
      return;
    }
    if (result.code === 'compose_inputs_refused') {
      res.status(409).json({ error: result.error, code: COMPOSE_INPUTS_REFUSED_CODE });
      return;
    }
    if (result.code === 'data_restore') {
      res.status(409).json({ error: result.error, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    if (result.code === 'volume_cleanup_failed') {
      res.status(500).json({
        error: result.error,
        code: 'volume_cleanup_failed',
        keptVolumes: result.keptVolumes ?? [],
      });
      return;
    }
    if (result.code === 'fs_failed') {
      res.status(500).json({
        error: `${result.error}. Stack containers may have been stopped but on-disk files remain. Retry the delete or clean the files manually.`,
      });
      return;
    }
    res.status(500).json({ error: result.error });
    return;
  }

  invalidateNodeCaches(req.nodeId);
  dlog(`[Stacks] Stack deleted: ${sanitizeForLog(stackName)}`);
  res.json({ success: true, ...(result.keptVolumes ? { keptVolumes: result.keptVolumes } : {}) });
});

stacksRouter.get('/:stackName/containers', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!isValidStackName(stackName)) {
    res.status(400).json({ error: 'Invalid stack name' });
    return;
  }
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  const startedAt = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  let dockerMs: number | null = null;
  let count = 0;
  try {
    const dockerController = DockerController.getInstance(req.nodeId);
    const dockerStartedAt = Date.now();
    const containers = await dockerController.getContainersByStack(stackName);
    dockerMs = Date.now() - dockerStartedAt;
    count = containers.length;
    res.json(containers);
  } catch (error) {
    outcome = 'error';
    console.error('[Stacks] Failed to fetch containers for %s:', sanitizeForLog(stackName), error);
    // A refused stack is not an empty one: say why the list cannot be read.
    if (sendIfComposeInputsRefused(res, error)) return;
    res.status(500).json({ error: 'Failed to fetch containers' });
  } finally {
    logDebugTiming('[Stacks:debug]', {
      route: 'GET /:stack/containers',
      nodeId: req.nodeId,
      count,
      dockerMs,
      elapsedMs: Date.now() - startedAt,
      outcome,
    });
  }
});

stacksRouter.get('/:stackName/runtime-artifact-identity', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const observed = await observeStackRuntimeArtifact({
      stackName,
      nodeId: req.nodeId,
    });
    // Encode then parse so the response matches the persisted JSON contract.
    res.json(JSON.parse(encodeObservedArtifactIdentity(observed)));
  } catch (error) {
    console.error(
      '[Stacks] Failed to observe runtime artifact identity for %s:',
      sanitizeForLog(stackName),
      error,
    );
    res.status(500).json({ error: 'Failed to observe runtime artifact identity' });
  }
});

/**
 * This node's own runtime facts for a stack: the evidence a hub-driven health
 * gate reads for a rollout target on it.
 *
 * Served by the instance that hosts the containers, because a remote node's
 * Docker daemon is not reachable from the instance running the rollout. The
 * route exists so a rollout to a remote target gets a real verdict instead of
 * an observation that can only end unknown.
 *
 * `?declaredRestart=1` adds the declared Compose restart intent, which the
 * caller reads once per observation to tell a completed one-shot apart from a
 * container that died. It renders the stack, so it is opt-in rather than part
 * of every poll.
 */
stacksRouter.get('/:stackName/health-observation', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const facts = await readStackHealthFacts({ nodeId: req.nodeId, stackName });
    if (facts.kind !== 'ok') {
      // A node that cannot read its own containers is answering about itself,
      // and the answer may be different in a moment: reported as unavailable
      // rather than as a failure of the request.
      console.warn(
        '[Stacks] Health observation unavailable for %s on node %d:',
        sanitizeForLog(stackName), req.nodeId,
        facts.kind === 'unavailable' ? facts.detail : facts.kind,
      );
      res.status(503).json({ error: 'Could not read this node\'s containers for the stack' });
      return;
    }
    const declared = req.query.declaredRestart === '1'
      ? await readStackDeclaredRestartIntent({ nodeId: req.nodeId, stackName })
      : null;
    res.json({
      containers: facts.containers,
      declaredRestartByService: declared ? Object.fromEntries(declared) : null,
    });
  } catch (error) {
    console.error(
      '[Stacks] Failed to observe runtime facts for %s:',
      sanitizeForLog(stackName),
      error,
    );
    res.status(500).json({ error: 'Failed to observe stack runtime facts' });
  }
});

stacksRouter.get('/:stackName/effective-artifact-context', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const context = await loadEffectiveArtifactContext(req.nodeId, stackName);
    res.json(context);
  } catch (error) {
    console.error(
      '[Stacks] Failed to load effective artifact context for %s:',
      sanitizeForLog(stackName),
      error,
    );
    res.status(500).json({ error: 'Failed to load effective artifact context' });
  }
});

/**
 * This node's Docker platform alone.
 *
 * Separate from the effective-artifact-context route because that one renders
 * the stack, and a caller that only needs to know which manifest child this
 * machine runs must not have to read a compose file to ask. `read` rather than
 * `manage`: naming the platform exposes nothing an operator cannot already
 * learn from the node, and a background reconciler on the hub needs it.
 */
stacksRouter.get('/platform/docker-context', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    res.json({ platform: await readNodePlatform(req.nodeId) });
  } catch (error) {
    console.error('[Stacks] Failed to read node platform:', error);
    res.status(500).json({ error: 'Failed to read node platform' });
  }
});

stacksRouter.get('/:stackName/services', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!isValidStackName(stackName)) {
    res.status(400).json({ error: 'Invalid stack name' });
    return;
  }
  try {
    const { content, filename } = await FileSystemService.getInstance(req.nodeId).getStackContentWithMtime(stackName);
    // One UTF-8 byte-based bound: an ASCII and a multibyte file of the same
    // on-disk size must get the same answer. The expansion guard applies this
    // same cap, so checking it here makes the size refusal a 413 before any
    // parse work instead of the guard's size-worded 409.
    if (Buffer.byteLength(content, 'utf8') > MAX_COMPOSE_INPUT_BYTES) {
      console.warn(`[Stacks] Compose for ${sanitizeForLog(stackName)} exceeds ${MAX_COMPOSE_INPUT_BYTES} bytes; refusing to parse services`);
      res.status(413).json({ error: 'Compose file too large to parse' });
      return;
    }
    // Bound this document before parsing it. The expansion guard refuses a
    // file whose aliases expand too far, and the shared alias budget refuses a
    // file that reuses aliases more than an ordinary project does.
    assertComposeSourceWithinExpansionLimits(content, filename);
    let services: string[];
    try {
      // The same core-schema parser the Compose inventory uses, with bounded
      // merge expansion for a name projection, so literal names such as `on`
      // stay service names and merge keys contribute the names Compose lists.
      services = listComposeServiceNames(content);
    } catch (error) {
      if (error instanceof ComposeServiceListRefusal) {
        res.status(409).json({
          error: `Compose file "${filename}" ${error.message}`,
          code: COMPOSE_INPUTS_REFUSED_CODE,
        });
        return;
      }
      if (!isYamlAliasBudgetError(error)) throw error;
      res.status(409).json({
        error: `Compose file "${filename}" expands YAML aliases beyond the ${MAX_COMPOSE_ALIAS_COUNT.toLocaleString('en-US')}-reference budget, so Sencho refused to parse it. Remove some alias reuse or split the file, then try again.`,
        code: COMPOSE_INPUTS_REFUSED_CODE,
      });
      return;
    }
    res.json(services);
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    console.error('[Stacks] Failed to fetch services:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    if (sendIfComposeInputsRefused(res, error)) return;
    res.status(500).json({ error: 'Failed to fetch services' });
  }
});

/** A persisted finding as the Drift tab consumes it (no internal column names). */
interface DriftLedgerEntry {
  service: string;
  kind: DriftFindingKind;
  message: string;
  detectedAt: number;
  resolvedAt: number | null;
}

/**
 * Assemble the full Drift tab payload: the spatial report (compose vs runtime),
 * the temporal overlay (source changed since last deploy), and the persisted
 * ledger history. When `reconcile` is set, the current findings are persisted
 * into the ledger (new ones recorded, cleared ones resolved) before the ledger
 * is read back, so the returned history reflects the just-observed state.
 */
async function buildDriftPayload(
  nodeId: number,
  stackName: string,
  reconcile: boolean,
): Promise<Omit<StackDriftReport, 'findings'> & {
  findings: Array<StackDriftReport['findings'][number] & DriftFindingFacts>;
  /** Team dismissals on this stack's open findings; the client decides which still cover a finding. */
  dismissals: DriftDismissal[];
  temporal: DriftTemporal;
  ledger: DriftLedgerEntry[];
  lastCheckedAt: number | null;
  gitopsRevision: GitOpsRevisionProjection;
}> {
  const report = await buildStackDriftReport(nodeId, stackName);
  // The on-disk read is best-effort for an unreadable compose file, which the
  // temporal overlay answers as neutral. A compose file a data restore is
  // overwriting is not unreadable but fenced: that refusal is thrown, before
  // a re-check reconciles anything, and the route answers it with the fence
  // instead of a "no baseline" that would read as a fresh stack. computeTemporal
  // runs outside the try so a real ledger fault (a DB or hashing error) surfaces
  // as a 500 instead of being hidden behind a misleading "no baseline".
  let content: string | null = null;
  try {
    content = await FileSystemService.getInstance(nodeId).getStackContent(stackName);
  } catch (error) {
    if (isDataRestoreFenceError(error)) throw error;
  }
  const temporal: DriftTemporal = content !== null
    ? DriftLedgerService.getInstance().computeTemporal(nodeId, stackName, content)
    : { hasBaseline: false, sourceChanged: false, renderedChanged: false };
  if (reconcile) {
    DriftLedgerService.getInstance().reconcile(nodeId, stackName, report);
  }
  // finding_type is a free-text column, but reconcile only ever writes a DriftFindingKind.
  const ledger: DriftLedgerEntry[] = DatabaseService.getInstance()
    .getRecentDriftFindings(nodeId, stackName, 20)
    .map(r => ({
      service: r.finding_type === 'managed-path-conflict' ? '' : r.service,
      kind: r.finding_type as DriftFindingKind,
      message: r.message,
      detectedAt: r.detected_at,
      resolvedAt: r.resolved_at,
    }));
  // The ledger reflects the last reconcile (re-check, deploy, or background scan),
  // not this passive read, so surface when that was: the Drift tab labels the history
  // "checked {time ago}" and a stale finding reads as history, not current truth.
  const lastCheckedAt = DatabaseService.getInstance().getStackDossier(nodeId, stackName)?.last_drift_check_at ?? null;
  // Additive and separate on purpose. The ledger above is the compose-versus-runtime
  // record this tab has always shown; the revision carries the GitOps drift classes,
  // which are derived state and are never written into stack_drift_findings.
  //
  // Deliberately not guarded, matching computeTemporal above: on a read, the
  // revision is part of the answer rather than decoration on one, so a fault
  // reading it surfaces as a 500 instead of a projection that quietly reports
  // less state than exists. Mutation routes take the opposite side, because
  // there the write has already committed and a decoration must not be able to
  // report it as failed.
  return {
    ...report,
    // Facts only: the report's status and finding count still read every finding.
    findings: report.findings.map(f => ({ ...f, ...driftFindingFacts(f) })),
    dismissals: DriftLedgerService.getInstance().getOpenDismissals(nodeId, stackName),
    temporal,
    ledger,
    lastCheckedAt,
    gitopsRevision: projectManagedStackRevision(stackName, nodeId),
  };
}

stacksRouter.get('/:stackName/drift', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildDriftPayload(req.nodeId, stackName, false));
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    console.error('[Stacks] Failed to build drift report for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to build drift report' });
  }
});

// Re-check is the one place a passive drift view becomes a ledger write: it
// reconciles the current findings into stack_drift_findings (recording newly
// detected and newly resolved ones) before returning the fresh payload, so the
// GET above can stay a side-effect-free read.
stacksRouter.post('/:stackName/drift/recheck', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildDriftPayload(req.nodeId, stackName, true));
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    console.error('[Stacks] Failed to re-check drift for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to re-check drift' });
  }
});

/**
 * Dismiss one drift finding for the team, until it changes (or for a set time,
 * or permanently). The finding id names the kind and service; the fingerprint
 * comes from a fresh read of this stack and the policy from the kind's fixed
 * table, never from the request, which only says which state of the finding the
 * operator saw.
 * Stack-scoped deploy authority, the same as the actions drift offers next to it.
 */
stacksRouter.post('/:stackName/drift/dismissals', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  const body: unknown = req.body;
  const record: Record<string, unknown> = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
  const key = parseDriftKey(typeof record.findingId === 'string' ? record.findingId : '');
  if (key === null) {
    res.status(400).json({ error: 'findingId is not a drift finding id' });
    return;
  }
  const { fingerprint, count } = record;
  if (typeof fingerprint !== 'string' || fingerprint === '' || fingerprint.length > 64
    || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_TARGET_COUNT) {
    res.status(400).json({ error: 'fingerprint and count must say which state of the finding was seen' });
    return;
  }
  const requested = readDismissalMode(record, res);
  if (requested === null) return;
  if (driftDismissPolicy(key.kind) === 'none') {
    res.status(400).json({ error: 'This finding is resolved from its Git source and cannot be dismissed here.' });
    return;
  }
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const report = await buildStackDriftReport(req.nodeId, stackName);
    const outcome = DriftLedgerService.getInstance().dismissFinding(
      req.nodeId, stackName, report, key, { fingerprint, count },
      { ...requested, createdBy: auditActorUsername(req), now: Date.now() },
    );
    if (!outcome.ok) {
      const refusal = {
        FINDING_GONE: { status: 409, error: 'That finding is no longer present.' },
        FINDING_CHANGED: { status: 409, error: 'That finding changed. Review it again.' },
        EVIDENCE_UNAVAILABLE: { status: 503, error: 'Drift could not be assessed right now, so nothing was dismissed.' },
      }[outcome.code];
      res.status(refusal.status).json({ error: refusal.error, code: outcome.code });
      return;
    }
    res.status(outcome.kept ? 200 : 201).json({ dismissal: outcome.dismissal, kept: outcome.kept });
  } catch (error) {
    console.error('[Stacks] Failed to dismiss drift finding for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to dismiss the finding' });
  }
});

/** Restore a dismissed drift finding. The same stack-scoped deploy authority that dismissing it took. */
stacksRouter.delete('/:stackName/drift/dismissals/:id', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ error: 'Invalid dismissal id' });
    return;
  }
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    if (!DriftLedgerService.getInstance().restoreDismissal(req.nodeId, stackName, id)) {
      res.status(404).json({ error: 'Dismissal not found' });
      return;
    }
    res.status(204).end();
  } catch (error) {
    console.error('[Stacks] Failed to restore drift finding for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to restore the finding' });
  }
});

// Compose Doctor: GET returns the last stored preflight run (or a never-run
// sentinel); it is a side-effect-free read. Both routes auto-proxy to the active
// node, so a remote stack is preflighted on the node that actually owns it.
stacksRouter.get('/:stackName/preflight', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await ComposeDoctorService.getInstance().getLatest(req.nodeId, stackName));
  } catch (error) {
    console.error('[Stacks] Failed to load preflight for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to load preflight report' });
  }
});

stacksRouter.get('/:stackName/missing-external-networks', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const { resolveMissingExternalNetworks } = await import('../services/network/resolveMissingExternalNetworks');
    res.json(await resolveMissingExternalNetworks(req.nodeId, stackName));
  } catch (error) {
    console.error('[Stacks] Failed to resolve missing external networks for %s:', sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to check external networks' });
  }
});

// Running preflight renders the effective model and stores the result, replacing
// any prior run. It is advisory and never blocks a deploy; stack:read is the
// correct gate since it mutates only the preflight tables, never the stack.
stacksRouter.post('/:stackName/preflight/run', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const report = await ComposeDoctorService.getInstance().runPreflight(req.nodeId, stackName, req.user?.username ?? null);
    res.json(report);
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    console.error('[Stacks] Failed to run preflight for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to run preflight' });
  }
});

const PREFLIGHT_ACK_EXPIRY_MODES = new Set<PreflightAckExpiryMode>([
  'forever', 'until_compose_change', 'days', 'until_image_change',
]);
const PREFLIGHT_RULE_ID_SET: ReadonlySet<string> = new Set(RULE_IDS);

/** An acknowledgement as the API returns it. The reason is operator-entered free
 *  text and the image anchor is copied from the rendered model, which inlines a
 *  registry credential or another resolved secret, so both get the full display
 *  redaction in every response, the same as on the Doctor report. The stored
 *  anchor stays raw: expiry compares against it. */
function acknowledgementForWire(ack: PreflightAcknowledgement): PreflightAcknowledgement {
  return {
    ...ack,
    reason: redactSensitiveText(ack.reason),
    anchor_image_ref: ack.anchor_image_ref === null ? null : redactImageForDisplay(ack.anchor_image_ref),
  };
}

stacksRouter.get('/:stackName/preflight/acknowledgements', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const run = DatabaseService.getInstance().getLatestPreflightRun(req.nodeId, stackName);
    const ctx = {
      renderedHash: run?.rendered_hash ?? null,
      serviceImages: parseServiceImages(run?.service_images ?? null),
    };
    const now = Date.now();
    const rows = DatabaseService.getInstance().getPreflightAcknowledgements(req.nodeId, stackName).map((ack) => ({
      ...acknowledgementForWire(ack),
      active: isPreflightAckActive(ack, ctx, now),
    }));
    res.json(rows);
  } catch (error) {
    console.error('[Stacks] Failed to list preflight acknowledgements for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to load preflight acknowledgements' });
  }
});

stacksRouter.post('/:stackName/preflight/acknowledgements', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  const body = req.body ?? {};
  const ruleId = typeof body.ruleId === 'string' ? body.ruleId.trim() : '';
  if (!PREFLIGHT_RULE_ID_SET.has(ruleId)) {
    res.status(400).json({ error: 'ruleId must be a known Compose Doctor rule id' });
    return;
  }
  if (isPreflightNoteFinding(ruleId)) {
    res.status(400).json({ error: 'Informational notes cannot be acknowledged' });
    return;
  }
  const serviceRaw = body.service == null || body.service === ''
    ? null
    : String(body.service).trim();
  if (serviceRaw !== null && !isValidServiceName(serviceRaw)) {
    res.status(400).json({ error: 'service must be a valid service name' });
    return;
  }
  const expiryMode = typeof body.expiryMode === 'string' ? body.expiryMode.trim() : 'forever';
  if (!PREFLIGHT_ACK_EXPIRY_MODES.has(expiryMode as PreflightAckExpiryMode)) {
    res.status(400).json({ error: 'expiryMode must be forever, until_compose_change, days, or until_image_change' });
    return;
  }
  if (expiryMode === 'until_image_change' && !serviceRaw) {
    res.status(400).json({ error: 'until_image_change requires a specific service' });
    return;
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length > 2000) {
    res.status(400).json({ error: 'reason is too long' });
    return;
  }
  let expiresAt: number | null = null;
  if (expiryMode === 'days') {
    const days = Number(body.expiresInDays ?? 30);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) {
      res.status(400).json({ error: 'expiresInDays must be between 1 and 3650' });
      return;
    }
    expiresAt = Date.now() + Math.round(days * 86_400_000);
  }
  const run = DatabaseService.getInstance().getLatestPreflightRun(req.nodeId, stackName);
  if (!run) {
    res.status(400).json({ error: 'Run Compose Doctor before acknowledging a finding' });
    return;
  }
  const serviceImages = parseServiceImages(run.service_images);
  let anchorRenderedHash: string | null = null;
  let anchorImageRef: string | null = null;
  if (expiryMode === 'until_compose_change') {
    if (!run.rendered_hash) {
      res.status(400).json({ error: 'The latest preflight run has no compose fingerprint to anchor against' });
      return;
    }
    anchorRenderedHash = run.rendered_hash;
  }
  if (expiryMode === 'until_image_change') {
    const imageRef = serviceImages[serviceRaw!] ?? null;
    if (!imageRef) {
      res.status(400).json({ error: 'The latest preflight run has no image reference for that service' });
      return;
    }
    anchorImageRef = imageRef;
  }
  try {
    const ack = DatabaseService.getInstance().upsertPreflightAcknowledgement({
      node_id: req.nodeId,
      stack_name: stackName,
      rule_id: ruleId,
      service: serviceRaw,
      reason,
      expiry_mode: expiryMode as PreflightAckExpiryMode,
      expires_at: expiresAt,
      anchor_rendered_hash: anchorRenderedHash,
      anchor_image_ref: anchorImageRef,
      created_by: req.user?.username ?? 'unknown',
      created_at: Date.now(),
    });
    // Networking lists Doctor findings under "dismissed" once acknowledged; drop its memo so that shows now.
    invalidateNodeNetworkingAggregate(req.nodeId);
    res.status(201).json(acknowledgementForWire(ack));
  } catch (error) {
    console.error('[Stacks] Failed to create preflight acknowledgement for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to create preflight acknowledgement' });
  }
});

stacksRouter.delete('/:stackName/preflight/acknowledgements/:id', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: 'Invalid acknowledgement id' });
    return;
  }
  const existing = DatabaseService.getInstance().getPreflightAcknowledgement(id);
  if (!existing || existing.node_id !== req.nodeId || existing.stack_name !== stackName) {
    res.status(404).json({ error: 'Acknowledgement not found' });
    return;
  }
  try {
    DatabaseService.getInstance().deletePreflightAcknowledgement(id);
    invalidateNodeNetworkingAggregate(req.nodeId);
    res.status(204).end();
  } catch (error) {
    console.error('[Stacks] Failed to delete preflight acknowledgement for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to delete preflight acknowledgement' });
  }
});

// Compose Network Inspector: per-stack networking facts (network map, service
// membership, published ports/bindings, network_mode, extra_hosts, runtime
// drift) derived from the authored effective model + live snapshot. Read-only
// and advisory; auto-proxies to the active node. Never returns raw render
// stderr, env values, or label values.
stacksRouter.get('/:stackName/networking', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildStackNetworkFacts(req.nodeId, stackName));
  } catch (error) {
    console.error('[Stacks] Failed to build networking facts for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to build networking facts' });
  }
});

// Storage inventory: per-stack mount inventory (binds, named/anonymous volumes,
// tmpfs, docker socket; read-only vs read-write; host-path existence/type/owner)
// and a portability verdict derived from the effective model + within-stack
// host-path probes. Read-only and advisory; auto-proxies to the active node.
// Never returns raw render stderr or any environment value.
stacksRouter.get('/:stackName/storage', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildStorageInventory(req.nodeId, stackName));
  } catch (error) {
    console.error('[Stacks] Failed to build storage inventory for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to build storage inventory' });
  }
});

// Effective Stack Anatomy: structural facts (services, ports, volumes, networks,
// restart) from the fully-merged effective model, so a multi-file Git source's
// dossier and doc-drift reflect every override file, not just the root compose.
// Read-only and advisory; auto-proxies to the active node. The response carries
// structural fields plus the resolved `io.sencho.*` metadata (links, order,
// hidden, per-label states); only link values leave the model, as validated
// http(s) URLs. Other resolved env, label, and command values are never
// extracted. A secret interpolated INTO a structural field or a link label still
// resolves into the payload, but is already readable at the same stack:read
// scope via the stack's files (see docs/features/environment-guardrails).
stacksRouter.get('/:stackName/effective-anatomy', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildEffectiveAnatomy(req.nodeId, stackName));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'SYMLINK_ESCAPE' || code === 'INVALID_PATH') {
      return res.status(409).json({ error: COMPOSE_OUTSIDE_STACK_ERROR });
    }
    console.error('[Stacks] Failed to build effective anatomy for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to build effective anatomy' });
  }
});

// Effective Service Model: per-service facts (declared image, build presence,
// expected replica count, dependencies, healthcheck) that service-scoped
// update/restore key off of, from the fully-merged effective model. Read-only
// and advisory; auto-proxies to the active node. Never returns raw render
// stderr or any environment/label/command value.
stacksRouter.get('/:stackName/effective-services', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildEffectiveServiceModel(req.nodeId, stackName));
  } catch (error) {
    console.error('[Stacks] Failed to build effective service model for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to build effective service model' });
  }
});

// Environment inventory: per-stack env vars with their source, scope (Compose
// interpolation vs container injection), and status (present/missing/unused/
// duplicate/unpersisted), plus likely-secret classification. Read-only and
// advisory; auto-proxies to the active node. Names only: an env value is never
// read into the payload, so stack:read is the correct gate.
stacksRouter.get('/:stackName/env-inventory', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(await buildEnvInventory(req.nodeId, stackName));
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    console.error('[Stacks] Failed to build env inventory for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    res.status(500).json({ error: 'Failed to build env inventory' });
  }
});

// Docker/Compose label inventory: declared compose labels vs runtime container
// labels per service. Read-only; auto-proxies to the active node.
stacksRouter.get('/:stackName/label-inventory', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (!requireRevealAdmin(req, res)) return;
  try {
    res.json(await buildStackLabelInventory(req.nodeId, stackName, labelInventoryOptionsFromRequest(req)));
  } catch (error) {
    console.error('[Stacks] Failed to build label inventory for %s:', sanitizeForLog(stackName),
      sanitizeForLog(inspect(error, { depth: 4 })));
    if (sendIfComposeInputsRefused(res, error)) return;
    res.status(500).json({ error: 'Failed to build label inventory' });
  }
});

// Exposure intent: the user's per-stack (service '') and per-service exposure
// classification, stored separately from generated facts so mismatches stay
// detectable. Rows are stored independently; precedence (a service row taking
// priority over the stack row, an absent service row inheriting the stack
// intent) is applied by the consumers that read these rows, not enforced here.
// Clearing a row (intent null) deletes it, returning that scope to unset.
const ExposurePutSchema = z.object({
  service: z.string().max(255).optional().default(''),
  intent: z.enum(EXPOSURE_INTENTS).nullable(),
});

function exposurePayload(nodeId: number, stackName: string): {
  intents: { service: string; intent: ExposureIntent; updatedAt: number; updatedBy: string | null }[];
} {
  return {
    intents: DatabaseService.getInstance().getStackExposureIntents(nodeId, stackName).map(r => ({
      service: r.service, intent: r.intent, updatedAt: r.updated_at, updatedBy: r.updated_by,
    })),
  };
}

stacksRouter.get('/:stackName/exposure', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    res.json(exposurePayload(req.nodeId, stackName));
  } catch (error) {
    console.error('[Stacks] Failed to read exposure intent for %s:', sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to read exposure intent' });
  }
});

// Saves to one stack are applied in the order they reach this handler, per node and stack.
// Validating the stack is asynchronous, so without the queue a save that stalls there
// (and whose client has since given up on it) would be applied after a later save that
// already replied, and undo it. A client that abandoned a save cannot know the node has
// stopped working on it; the order here is what keeps the later save final. The queue
// admits a bounded number of saves that have not finished, per stack and across the node,
// so saves that never finish answer further saves with 429 instead of holding every one
// of them. Saves already admitted keep their order.
stacksRouter.put('/:stackName/exposure', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const nodeId = req.nodeId;
  try {
    await saveInArrivalOrder(req, res, nodeId, stackName);
  } catch (error) {
    if (!(error instanceof ArrivalQueueFullError)) throw error;
    console.error('[Stacks] Exposure save for %s refused, too many saves are waiting:', sanitizeForLog(stackName));
    res.status(429).json({
      error: 'Too many exposure saves are waiting on this node, so this one was not applied. Try again shortly; if it keeps happening, the node is not finishing earlier saves and may need a restart.',
      code: 'exposure_save_queue_full',
    });
  }
});

function saveInArrivalOrder(req: Request, res: Response, nodeId: number, stackName: string): Promise<void> {
  return inArrivalOrder(`${nodeId}\0${stackName}`, async () => {
    if (!(await requireStackExists(nodeId, stackName, res))) return;
    const parsed = ExposurePutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid exposure intent' });
      return;
    }
    const { service, intent } = parsed.data;
    try {
      if (intent === null) {
        DatabaseService.getInstance().deleteStackExposureIntent(nodeId, stackName, service);
      } else {
        DatabaseService.getInstance().setStackExposureIntent(nodeId, stackName, service, intent, req.user?.username ?? null);
      }
      // Networking findings depend on intent; drop its memo so the finding is re-checked at once.
      invalidateNodeNetworkingAggregate(nodeId);
      res.json(exposurePayload(nodeId, stackName));
    } catch (error) {
      console.error('[Stacks] Failed to save exposure intent for %s:', sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')));
      res.status(500).json({ error: 'Failed to save exposure intent' });
    }
  });
}

// Update guard: readiness reports computed on demand from existing stores
// (preflight runs, drift findings, backup slot, update preview, live Docker
// state). Node-scoped like preflight: a remote stack is evaluated on the node
// that owns it. Read-only, so stack:read is the correct gate.
stacksRouter.get('/:stackName/update-readiness', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  const serviceName = typeof req.query.service === 'string' && req.query.service.length > 0 ? req.query.service : undefined;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const report = await UpdateGuardService.getInstance().computeUpdateReadiness(req.nodeId, stackName, serviceName);
    res.json(report);
  } catch (error) {
    if (error instanceof SingleServiceUpdateReadinessError) {
      res.status(400).json({ error: error.message, code: 'service_update_single_service' });
      return;
    }
    console.error('[Stacks] Failed to compute update readiness for %s:', sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to compute update readiness' });
  }
});

stacksRouter.get('/:stackName/rollback-readiness', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const report = await UpdateGuardService.getInstance().computeRollbackReadiness(req.nodeId, stackName);
    res.json(report);
  } catch (error) {
    console.error('[Stacks] Failed to compute rollback readiness for %s:', sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to compute rollback readiness' });
  }
});

// Post-update health gate result. `gateId` returns that specific run so a
// superseded gate still resolves to its terminal state; without it, the
// latest run (or a never-run sentinel).
stacksRouter.get('/:stackName/health-gate', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  try {
    const gateId = typeof req.query.gateId === 'string' && req.query.gateId.trim() ? req.query.gateId : undefined;
    res.json(HealthGateService.getInstance().getReport(req.nodeId, stackName, gateId));
  } catch (error) {
    console.error('[Stacks] Failed to load health gate for %s:', sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to load health gate' });
  }
});

stacksRouter.post('/:stackName/deploy', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  // A compose file the deploy opens that a data restore is overwriting refuses
  // it before the connection check and the policy gate render the model: those
  // renders are Docker Compose reading the same files.
  if (await refuseIfComposeFilesFenced(req, res, stackName)) return;
  if (await refuseIfDockerEndpoint(req, res, stackName, { kind: 'up' })) return;
  // Lock held below. All early-returns must stay inside the try so finally fires.
  if (!tryAcquireStackOpLock(req, res, stackName, 'deploy')) return;
  const t0 = Date.now();
  let ok = false;
  try {
    if (!(await runPolicyGate(req, res, stackName, req.nodeId, { imageSource: 'compose' }))) return;
    const skipScan = req.body?.skip_scan === true;
    const debug = isDebugEnabled();
    const atomic = true;
    if (debug) console.debug('[Stacks:debug] Deploy starting', { stackName, atomic, nodeId: req.nodeId });
    const deployResult = await ComposeService.getInstance(req.nodeId).deployStack(
      stackName,
      getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
      atomic,
      req.deployContext ?? { source: 'manual', actor: req.user?.username ?? null },
      // A plain `up` may fetch for a pulling pull_policy or a missing image; the
      // deploy executor pulls those first and proves they are what the gate saw.
      pulledDeployCandidateVerification(req, res, stackName, req.nodeId),
    );
    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] Deploy completed: ${sanitizeForLog(stackName)}`);
    if (debug) console.debug(`[Stacks:debug] Deploy finished in ${Date.now() - t0}ms`);
    ok = true;
    const healthGateId = HealthGateService.getInstance().beginStack(req.nodeId, stackName, 'deploy', req.user?.username ?? null, { deployedGenerationId: deployResult.deployedGenerationId });
    linkStackUpdateRecoveryGate(deployResult.recoveryId, healthGateId);
    markCommunitySupportMilestone(res, 'deploy');
    res.json({ message: 'Deployed successfully', healthGateId, ...policyEvidenceFor(res) });
    notifyActionSuccess('deploy_success', `${stackName} deployed`, stackName, req.user?.username ?? 'system');
    if (!skipScan) {
      triggerPostDeployScan(stackName, req.nodeId).catch(err =>
        console.error('[Security] Post-deploy scan failed for %s:', sanitizeForLog(stackName), err),
      );
    }
  } catch (error: unknown) {
    // A compose file the deploy names is under a data restore's fence: the
    // Compose command that would have opened it did not start, and no
    // container was replaced. A refusal, not a failed deploy to log or notify.
    if (isDataRestoreFenceError(error)) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE, failureClass: 'pre_mutation' });
      return;
    }
    // A same-named Compose project running from another folder: the refusal
    // came before any container was replaced, so answer it like the delete
    // path's claim refusal instead of a failed deploy.
    if (error instanceof ComposeProjectClaimError) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: error.code, failureClass: 'pre_mutation' });
      return;
    }
    console.error('[Stacks] Deploy failed: %s', sanitizeForLog(stackName), errorMessageForLog(error));
    if (sendIfDockerEndpointProtected(res, error)) return;
    if (sendIfSecretVolumeProtected(res, error)) return;
    if (error instanceof PulledCandidateBlockedError) {
      // The pull landed an image the gate refused before `up` ran, so the
      // previous containers are still the running workload. Answer like every
      // other policy block so the same dialog (and bypass) opens.
      if (!res.headersSent) {
        res.status(409).json({
          error: error.message,
          code: 'policy_blocked',
          ...policyBlockPayload(error.gate.policy, error.gate.violations, error.gate.evidence),
        });
      }
      return;
    }
    const { isMissingExternalNetworksError } = await import('../services/network/missingExternalNetworksError');
    if (isMissingExternalNetworksError(error)) {
      const status = error.kind === 'unavailable' ? 503 : error.kind === 'create_failed' ? 500 : 409;
      if (!res.headersSent) {
        res.status(status).json({
          error: error.message,
          code: error.code,
          kind: error.kind,
          networks: error.networks,
          createdNames: error.createdNames,
          remainingNames: error.remainingNames,
        });
      }
      return;
    }
    const rollbackInfo = getComposeRollbackInfo(error);
    const rolledBack = rollbackInfo?.rolledBack ?? false;
    if (rolledBack) {
      console.warn('[Stacks] Deploy failed, rolled back: %s', sanitizeForLog(stackName));
    } else if (rollbackInfo?.attempted) {
      console.warn('[Stacks] Deploy failed, rollback did not complete: %s', sanitizeForLog(stackName));
    }
    const message = getErrorMessage(error, 'Failed to deploy stack');
    // ComposeRollbackError already carries the cause's message; see classifyFailure.
    const failure = classifyOperationFailure(error, message);
    notifyActionFailure('deploy', stackName, error, req.user?.username ?? 'system');
    if (!res.headersSent) {
      if (isDockerUnavailableError(error)) {
        res.status(503).json({ error: message, code: 'docker_unavailable', rolledBack, failure });
      } else {
        res.status(500).json({ error: message, rolledBack, failure });
      }
    }
  } finally {
    releaseStackOpLock(req, stackName);
    StackOpMetricsService.getInstance().record(req.nodeId, 'deploy', Date.now() - t0, ok);
  }
});

/**
 * Acquire registry-backed images for a stack and stop. This never reconciles
 * the runtime: no `up`, no restart, no recreate, no build. It therefore opens
 * no rollback generation, starts no health gate, records no lifecycle metric,
 * and dispatches no activity notification, because no deployment happened.
 * Only the local image store changes.
 *
 * Deliberately absent, each for a reason: the policy gate guards runtime
 * mutations; the post-deploy scan and drift re-baseline describe a reconciled
 * runtime; and the `deploy_success` / `image_update_applied` activity records
 * are the marker the update guard reads as "last successful apply", so emitting
 * one from a pull would corrupt rollback readiness.
 */
stacksRouter.post('/:stackName/pull-images', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  // Pulling stages images for a deploy, so it needs both the edit authority for
  // the authored state it resolves against and the deploy authority that later
  // consumes the images. Both are unconditional here, unlike Git source apply,
  // which asks for deploy authority only when that apply will itself deploy: a
  // pull always fetches, so there is no mode in which the second gate is moot.
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  // Lock held below. All early-returns must stay inside the try so finally fires.
  if (!tryAcquireStackOpLock(req, res, stackName, 'image_pull')) return;
  try {
    // A compose file the pull opens that a data restore is overwriting refuses
    // it before the update policy renders the model (the catch answers it).
    await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
    // Pull images refreshes the stack's images, so the operator's own click is
    // still a manual update: it is refused when any rendered service is disabled.
    const policy = await evaluateUpdatePolicyFor(
      req.nodeId,
      { stack: stackName, target: { scope: 'stack' }, trigger: 'manual' },
      req.user?.username ?? null,
    );
    if (policy.decision !== 'allow') {
      res.status(409).json({
        error: updatePolicyRefusalText(`Update blocked by ${SENCHO_UPDATE_LABEL}`, policy),
        code: 'update_policy_blocked',
        updatePolicy: toUpdatePolicyWire(policy),
      });
      return;
    }
    const result = await ComposeService.getInstance(req.nodeId)
      .pullStackImages(stackName, policy, getTerminalWs(req.get(DEPLOY_SESSION_HEADER)));
    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] Image pull completed: ${sanitizeForLog(stackName)}`);
    res.json({
      message: 'Pulled registry images',
      skippedBuildBacked: result.skippedBuildBacked,
    });
  } catch (error: unknown) {
    // A file the pull opens sits in, or links into, a directory a data
    // restore is overwriting: the pull never started, and the answer is the
    // fence's.
    if (isDataRestoreFenceError(error)) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    // A failed compose step reports the output it accumulated, so collapse the
    // line breaks into a visible separator before the sanitizer deletes them
    // outright: this entry is the only durable record of the failure, and
    // welded lines cannot be read. The fallback stays neutral so a throw the
    // log cannot render does not read back as the operation's name.
    const detail = getErrorMessage(error, 'unknown').replace(/\s*[\r\n]+\s*/g, ' | ');
    console.error('[Stacks] Image pull failed: %s', sanitizeForLog(stackName), sanitizeForLog(detail));
    if (!res.headersSent) {
      res.status(500).json({ error: getErrorMessage(error, 'Image pull failed') });
    }
  } finally {
    releaseStackOpLock(req, stackName);
  }
});

const MAX_CONFIRM_CONTAINERS = 500;

/** The container ids a take down confirms: [] when none are sent, null when the value is not usable. */
function parseConfirmContainers(body: unknown): string[] | null {
  const value = (body as { confirmContainers?: unknown } | undefined)?.confirmContainers;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CONFIRM_CONTAINERS) return null;
  return value.every((id): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)) ? value : null;
}

stacksRouter.post('/:stackName/down', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  if (await refuseIfDockerEndpoint(req, res, stackName, { kind: 'stop' })) return;
  // Lock held below. All early-returns must stay inside the try so finally fires.
  if (!tryAcquireStackOpLock(req, res, stackName, 'down')) return;
  const t0 = Date.now();
  let ok = false;
  const removeVolumes = req.query.removeVolumes === 'true';
  try {
    const confirmContainers = parseConfirmContainers(req.body);
    if (confirmContainers === null) {
      res.status(400).json({ error: 'confirmContainers must be a list of full container ids', code: 'invalid_confirm_containers' });
      return;
    }
    if (removeVolumes && !getActiveCapabilities().includes(STACK_DOWN_REMOVE_VOLUMES_CAPABILITY)) {
      res.status(400).json({ error: 'Volume removal is not supported on this node' });
      return;
    }
    if (isDebugEnabled()) console.debug(`[Stacks:debug] Down starting`, { stackName: sanitizeForLog(stackName), nodeId: req.nodeId, removeVolumes });
    await ComposeService.getInstance(req.nodeId).runDown(stackName, { removeVolumes, confirmContainers }, getTerminalWs(req.get(DEPLOY_SESSION_HEADER)));
    invalidateNodeCaches(req.nodeId);
    // runDown ends the gates it invalidated, so a gate on a stack the operator
    // just took down cannot report the removal as a failed update.
    dlog(`[Stacks] Down completed: ${sanitizeForLog(stackName)}`);
    notifyActionSuccess(
      'stack_taken_down',
      `${stackName} taken down${removeVolumes ? ' (volumes removed)' : ''}`,
      stackName,
      req.user?.username ?? 'system',
    );
    ok = true;
    res.json({ status: 'Command started' });
  } catch (error: unknown) {
    console.error('[Stacks] Down failed: %s', sanitizeForLog(stackName), error);
    if (sendIfDockerEndpointProtected(res, error)) return;
    if (sendIfRecoveryVolumeProtected(res, error)) return;
    if (sendIfSecretVolumeProtected(res, error)) return;
    // A refusal ran nothing, like the ones above: say why, and keep it out of
    // the failure feed.
    if (sendIfComposeInputsRefused(res, error)) return;
    // The project is claimed by another stack, so no container was stopped.
    // `confirmContainers` lists what the operator can confirm as this stack's.
    if (error instanceof ComposeProjectClaimError) {
      if (!res.headersSent) {
        res.status(409).json({
          error: error.message,
          code: error.code,
          failureClass: 'pre_mutation',
          ...(error.confirmContainers ? { confirmContainers: error.confirmContainers } : {}),
        });
      }
      return;
    }
    notifyActionFailure('down', stackName, error, req.user?.username ?? 'system');
    if (!res.headersSent) {
      if (isDockerUnavailableError(error)) {
        res.status(503).json({ error: getErrorMessage(error, 'Docker daemon is unreachable'), code: 'docker_unavailable' });
      } else {
        res.status(500).json({ error: 'Failed to start command' });
      }
    }
  } finally {
    releaseStackOpLock(req, stackName);
    StackOpMetricsService.getInstance().record(req.nodeId, 'down', Date.now() - t0, ok);
  }
});

/**
 * Retire the stack's per-service recovery snapshots after a generation rollback
 * replaced its runtime through its own compose up. The gates are ended before the
 * restore runs, not here: the restore arms its own recovery observation, and
 * ending the gates afterwards would end that one too. The backup-based rollback
 * path gets both from `deployStack`.
 */
async function retireRollbackServiceRecoveries(nodeId: number, stackName: string): Promise<void> {
  const { ServiceUpdateRecoveryService } = await import('../services/ServiceUpdateRecoveryService');
  ServiceUpdateRecoveryService.getInstance().invalidateActiveForStack(nodeId, stackName);
}

export type StackContainerAction = 'restart' | 'stop' | 'start';

const CONTAINER_ACTION_META: Record<StackContainerAction, { category: NotificationCategory; pastTense: string }> = {
  restart: { category: 'stack_restarted', pastTense: 'restarted' },
  stop:    { category: 'stack_stopped',   pastTense: 'stopped'   },
  start:   { category: 'stack_started',   pastTense: 'started'   },
};

export type ContainerActionOutcome =
  | { kind: 'ok'; count: number }
  | { kind: 'no-containers' }
  | { kind: 'docker-unavailable'; message: string }
  /** The Docker endpoint guard refused the batch before any container was touched. */
  | { kind: 'endpoint-protected'; message: string; reason: string }
  /** A data restore owns a volume one of the containers mounts, so its start was refused. */
  | { kind: 'data-restore'; message: string }
  /** Sencho refused to hand the stack's inputs to Compose, so its containers could not be listed. */
  | { kind: 'compose-refused'; message: string }
  | { kind: 'error'; message: string };

/** The kind of a failed deploy or update, also when the output of Docker Compose is left out of its message. */
function classifyOperationFailure(error: unknown, message: string): FailureClassification {
  return leftOutComposeError(error)?.failure ?? classifyFailure(message, { dockerUnavailable: isDockerUnavailableError(error) });
}

/**
 * Returns true when the error looks like a Docker-engine reachability
 * failure (socket gone, daemon down, connection refused). The string match
 * is intentionally permissive: Dockerode wraps the underlying Node error
 * differently depending on the transport (unix socket vs tcp vs ssh) and
 * the OS, so a code-only check (`err.code === 'ECONNREFUSED'`) would miss
 * some shapes.
 */
export function isDockerUnavailableError(error: unknown): boolean {
  if (!error) return false;
  if (leftOutComposeError(error)?.failure.reason === 'node_unreachable') return true;
  const err = error as NodeJS.ErrnoException & { errno?: number };
  if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT' && /docker\.sock/i.test(err.message ?? '')) {
    return true;
  }
  const message = String(err.message ?? '').toLowerCase();
  return (
    message.includes('econnrefused') ||
    message.includes('cannot connect to the docker daemon') ||
    message.includes('docker.sock') && (message.includes('connect') || message.includes('no such'))
  );
}

export async function containerActionForStack(
  nodeId: number,
  stackName: string,
  action: StackContainerAction,
): Promise<ContainerActionOutcome> {
  try {
    const dockerController = DockerController.getInstance(nodeId);
    const containers = withoutSetAside(await dockerController.getContainersByStack(stackName, { withRunningHooks: action === 'stop' }) ?? []);
    if (containers.length === 0) return { kind: 'no-containers' };
    // Before the op, and here rather than in each caller, because this is the one
    // function every stack-scoped container op runs through (the single-stack
    // route, the bulk route, and the fleet label stop). A stop runs containers
    // concurrently against a 10s Docker timeout, and a gate poll landing in that
    // window would record the deliberate stop as a failed update.
    if (action !== 'start') {
      // Refuse the whole batch before anything is touched or any gate ends.
      await dockerController.assertNoDockerEndpointContainers(containers.map(c => c.Id), action);
      HealthGateService.getInstance().supersedeForContainerOp(
        nodeId,
        stackName,
        `the stack was ${action === 'stop' ? 'stopped' : 'restarted'} during the observation`,
      );
    }
    // The batch was just checked as a whole, so each container skips its own check.
    const op =
      action === 'restart' ? (id: string) => dockerController.restartContainer(id, { endpointGuard: 'batch-checked' })
        : action === 'stop' ? (id: string) => dockerController.stopContainer(id, { endpointGuard: 'batch-checked' })
          : (id: string) => dockerController.startContainer(id);
    await Promise.all(containers.map(c => op(c.Id)));
    return { kind: 'ok', count: containers.length };
  } catch (error: unknown) {
    if (isDockerEndpointProtectedError(error)) {
      return { kind: 'endpoint-protected', message: error.message, reason: error.reason };
    }
    if (isDataRestoreFenceError(error)) return { kind: 'data-restore', message: error.message };
    if (error instanceof ComposeExpansionRefusal) return { kind: 'compose-refused', message: error.message };
    if (isDockerUnavailableError(error)) {
      return { kind: 'docker-unavailable', message: getErrorMessage(error, 'Docker daemon is unreachable') };
    }
    return { kind: 'error', message: getErrorMessage(error, `Failed to ${action} containers`) };
  }
}

async function bulkContainerOp(
  req: Request,
  res: Response,
  action: StackContainerAction,
): Promise<void> {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (action === 'stop' && (await refuseIfSelfStack(req, res, stackName))) return;
  if (action !== 'start' && await refuseIfDockerEndpoint(req, res, stackName, { kind: action === 'stop' ? 'stop' : 'restart' })) return;
  // Lock held below. All early-returns must stay inside the try so finally fires.
  if (!tryAcquireStackOpLock(req, res, stackName, action)) return;
  const t0 = Date.now();
  let ok = false;
  try {
    const titleCase = action.charAt(0).toUpperCase() + action.slice(1);
    if (isDebugEnabled()) console.debug(`[Stacks:debug] ${titleCase} starting`, { stackName: sanitizeForLog(stackName), nodeId: req.nodeId });
    const outcome = await containerActionForStack(req.nodeId, stackName, action);

    if (outcome.kind === 'no-containers') {
      res.status(404).json({ error: 'No containers found for this stack.' });
      return;
    }
    if (outcome.kind === 'docker-unavailable') {
      console.error('[Stacks] %s failed: docker unavailable for %s', sanitizeForLog(titleCase), sanitizeForLog(stackName));
      if (action !== 'start') notifyActionFailure(action, stackName, new Error(outcome.message), req.user?.username ?? 'system');
      res.status(503).json({ error: outcome.message, code: 'docker_unavailable' });
      return;
    }
    if (outcome.kind === 'endpoint-protected') {
      res.status(409).json({ error: outcome.message, code: DOCKER_ENDPOINT_PROTECTED_CODE, reason: outcome.reason });
      return;
    }
    if (outcome.kind === 'data-restore') {
      res.status(409).json({ error: outcome.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    if (outcome.kind === 'compose-refused') {
      res.status(409).json({ error: outcome.message, code: COMPOSE_INPUTS_REFUSED_CODE });
      return;
    }
    if (outcome.kind === 'error') {
      console.error('[Stacks] %s failed: %s %s', sanitizeForLog(titleCase), sanitizeForLog(stackName), sanitizeForLog(outcome.message));
      if (action !== 'start') notifyActionFailure(action, stackName, new Error(outcome.message), req.user?.username ?? 'system');
      res.status(500).json({ error: outcome.message });
      return;
    }

    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] ${titleCase} completed: ${sanitizeForLog(stackName)} (${outcome.count} containers)`);
    ok = true;
    res.json({ success: true, message: `${titleCase} completed via Engine API.` });
    const { category, pastTense } = CONTAINER_ACTION_META[action];
    notifyActionSuccess(category, `${stackName} ${pastTense}`, stackName, req.user?.username ?? 'system');
  } catch (error: unknown) {
    console.error('[Stacks] %s threw unexpectedly: %s', sanitizeForLog(action), sanitizeForLog(stackName), error);
    if (!res.headersSent) {
      res.status(500).json({ error: getErrorMessage(error, `Failed to ${action} stack`) });
    }
  } finally {
    releaseStackOpLock(req, stackName);
    StackOpMetricsService.getInstance().record(req.nodeId, action as StackMetricAction, Date.now() - t0, ok);
  }
}

stacksRouter.post('/:stackName/restart', (req, res) => bulkContainerOp(req, res, 'restart'));
stacksRouter.post('/:stackName/stop', (req, res) => bulkContainerOp(req, res, 'stop'));
stacksRouter.post('/:stackName/start', (req, res) => bulkContainerOp(req, res, 'start'));

type ServiceAction = 'start' | 'stop' | 'restart';

async function handleServiceAction(
  req: Request,
  res: Response,
  action: ServiceAction,
): Promise<void> {
  const stackName = req.params.stackName as string;
  const serviceName = req.params.serviceName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (action === 'stop' && await refuseIfSelfStack(req, res, stackName)) return;
  if (!isValidServiceName(serviceName)) {
    res.status(400).json({ error: 'Invalid service name' });
    return;
  }
  // A service action is a stack lifecycle path like `stop` or `restart` above,
  // so it takes the same lock: a staged overwrite holds it with `data_restore`
  // for every stack whose model declares the fenced volume, and a concurrent
  // lifecycle must lose to it instead of stopping a workload under the swap.
  if (!tryAcquireStackOpLock(req, res, stackName, action)) return;
  try {
    if (action !== 'start' && await refuseIfDockerEndpoint(req, res, stackName, { kind: 'service', service: serviceName, restart: action === 'restart', engineOnly: true })) return;
    const dockerController = DockerController.getInstance(req.nodeId);
    const all = withoutSetAside(await dockerController.getContainersByStack(stackName) ?? []);
    if (all.length === 0) {
      res.status(404).json({ error: 'No containers found for this stack.' });
      return;
    }
    const matching = filterContainersByComposeService(all, serviceName);
    if (matching.length === 0) {
      res.status(404).json({ error: `Service '${serviceName}' not found in stack '${stackName}'.` });
      return;
    }
    // Before the op, for the same reason as the stack-level op: a stop runs
    // containers against a 10s Docker timeout, and a gate poll landing in that
    // window would record the deliberate stop as a failed update. Scoped to
    // this service: its own gate and the stack gate end, while a sibling's gate
    // keeps observing its own runtime with this service detached from the
    // collateral set it would otherwise fail on.
    if (action !== 'start') {
      HealthGateService.getInstance().supersedeForContainerOp(
        req.nodeId,
        stackName,
        `the service ${serviceName} was ${action === 'stop' ? 'stopped' : 'restarted'} during the observation`,
        [serviceName],
      );
    }
    const op =
      action === 'start'
        ? (id: string) => dockerController.startContainer(id)
        : action === 'stop'
          ? (id: string) => dockerController.stopContainer(id)
          : (id: string) => dockerController.restartContainer(id);
    await Promise.all(matching.map(c => op(c.Id)));
    invalidateNodeCaches(req.nodeId);
    dlog(
      `[Stacks] Service ${sanitizeForLog(action)} completed: ${sanitizeForLog(stackName)}/${sanitizeForLog(serviceName)} (${matching.length} containers)`,
    );
    res.json({
      success: true,
      message: `Service ${action} completed via Engine API.`,
      count: matching.length,
    });
  } catch (error: unknown) {
    console.error('[Stacks] Service %s failed: %s/%s', sanitizeForLog(action), sanitizeForLog(stackName), sanitizeForLog(serviceName), error);
    if (sendIfDockerEndpointProtected(res, error)) return;
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: error.code });
      return;
    }
    if (sendIfComposeInputsRefused(res, error)) return;
    res.status(500).json({ error: getErrorMessage(error, `Failed to ${action} service`) });
  } finally {
    releaseStackOpLock(req, stackName);
  }
}

stacksRouter.post('/:stackName/services/:serviceName/restart', (req, res) =>
  handleServiceAction(req, res, 'restart'));
stacksRouter.post('/:stackName/services/:serviceName/stop', (req, res) =>
  handleServiceAction(req, res, 'stop'));
stacksRouter.post('/:stackName/services/:serviceName/start', (req, res) =>
  handleServiceAction(req, res, 'start'));

/** Map an orchestrator `service_failed` code to an HTTP status. */
function serviceFailureStatus(code: string): number {
  switch (code) {
    case 'service_update_single_service':
    case 'service_not_updatable':
    case 'effective_model_render_failed':
    case 'recovery_id_required':
      return 400;
    case 'service_not_found':
    case 'recovery_not_found':
      return 404;
    case 'policy_blocked':
    case 'update_policy_blocked':
    case 'recovery_not_restorable':
    case 'recovery_claim_failed':
    case 'service_image_changed':
    case DOCKER_ENDPOINT_PROTECTED_CODE:
    case PROJECT_CLAIM_CONFLICT_CODE:
      return 409;
    case SECRET_VOLUME_PROTECTED_CODE:
      return 423;
    default:
      // Compose, retag, inspect, and replica-divergence failures are server-side.
      return 500;
  }
}

/** Send an orchestrator service result as an HTTP response. Returns success. */
function sendServiceResult(res: Response, result: OrchestratorResult, serviceName: string): boolean {
  if (result.kind === 'service_done') {
    res.json({
      serviceName: result.serviceName,
      healthGateId: result.healthGateId,
      observing: result.observing,
      recoveryId: result.recoveryId,
      recoveryAvailable: result.recoveryAvailable,
      ...(result.previousImageId ? { previousImageId: result.previousImageId } : {}),
      ...(result.newImageId ? { newImageId: result.newImageId } : {}),
      ...(result.recheckWarning ? { recheckWarning: result.recheckWarning } : {}),
      ...policyEvidenceFor(res),
    });
    return true;
  }
  if (result.kind === 'service_failed') {
    res.status(serviceFailureStatus(result.code)).json({
      error: result.error,
      code: result.code,
      serviceName: result.serviceName ?? serviceName,
      ...(result.mutationStage ? { mutationStage: result.mutationStage } : {}),
      ...(result.recoveryId ? { recoveryId: result.recoveryId } : {}),
      // The same block payload a stack-level refusal sends, so the dialog and
      // its admin bypass open for a single-service update too.
      ...(result.policyBlock ?? {}),
    });
    return false;
  }
  // Stack results never reach the service routes; treat defensively.
  res.status(500).json({ error: 'Unexpected orchestrator result', code: 'unexpected_result' });
  return false;
}

function requireServiceScopedUpdateCapability(res: Response): boolean {
  if (getActiveCapabilities().includes(SERVICE_SCOPED_UPDATE_CAPABILITY)) return true;
  res.status(400).json({ error: 'Service-scoped updates are not supported on this node', code: 'capability_unavailable' });
  return false;
}

async function handleServiceScopedMutation(
  req: Request,
  res: Response,
  options: {
    lockAction: 'update' | 'rollback';
    recoveryId?: string;
    notifyFailureAction: 'update' | 'rollback';
    failureCode: string;
    failureMessage: string;
    onSuccess: (
      stackName: string,
      serviceName: string,
      actor: string,
      meta: { previousImageId?: string | null; newImageId?: string | null; nodeId: number },
    ) => void;
  },
): Promise<void> {
  const stackName = req.params.stackName as string;
  const serviceName = req.params.serviceName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  if (!requireServiceScopedUpdateCapability(res)) return;
  if (await refuseIfDockerEndpoint(req, res, stackName, { kind: 'service', service: serviceName })) return;
  if (!tryAcquireStackOpLock(req, res, stackName, options.lockAction)) return;

  const t0 = Date.now();
  let ok = false;
  const actor = req.user?.username ?? null;
  try {
    let result: OrchestratorResult;
    if (options.recoveryId) {
      // Restore is not an image refresh, so it carries no policy decision. A
      // compose file a data restore is overwriting refuses it before anything
      // inside restore runs; the catch below answers it with the fence.
      await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
      result = await StackUpdateOrchestrator.getInstance().restore(
        { nodeId: req.nodeId, stackName, target: { scope: 'service', serviceName }, trigger: 'manual', actor },
        {
          policyOptions: buildPolicyGateOptions(req),
          terminalWs: getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
          recoveryId: options.recoveryId,
        },
      );
    } else {
      // The one service is the whole scope, so the policy is read for it alone,
      // inside the lock and before the security gate can record evidence for an
      // update this policy then refuses.
      const policy = await evaluateUpdatePolicyFor(
        req.nodeId,
        { stack: stackName, target: { scope: 'service', serviceName }, trigger: 'manual' },
        actor,
      );
      if (policy.decision !== 'allow') {
        res.status(409).json({
          error: updatePolicyRefusalText(`Update blocked by ${SENCHO_UPDATE_LABEL}`, policy),
          code: 'update_policy_blocked',
          serviceName,
          updatePolicy: toUpdatePolicyWire(policy),
        });
        return;
      }
      // A compose file a data restore is overwriting refuses the update before
      // the gate inside execute, so it writes no gate evidence and runs no
      // Compose. The catch below answers it with the fence.
      await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
      result = await StackUpdateOrchestrator.getInstance().execute(
        { nodeId: req.nodeId, stackName, target: { scope: 'service', serviceName }, trigger: 'manual', actor, policy },
        {
          policyOptions: buildPolicyGateOptions(req),
          terminalWs: getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
        },
      );
    }
    invalidateNodeCaches(req.nodeId);
    ok = sendServiceResult(res, result, serviceName);
    if (ok && result.kind === 'service_done') {
      options.onSuccess(stackName, serviceName, actor ?? 'system', {
        previousImageId: result.previousImageId,
        newImageId: result.newImageId,
        nodeId: req.nodeId,
      });
    }
    // A failure found by inspecting the new container comes after the old one was replaced.
    if (ok || (result.kind === 'service_failed' && result.mutationStage === 'inspect')) {
      NotificationService.getInstance().broadcastEvent({
        type: 'state-invalidate',
        scope: 'image-updates',
        nodeId: req.nodeId,
        stackName,
        action: 'stack-updated',
        ts: Date.now(),
      });
    }
    if (result.kind === 'service_failed' && result.code !== PROJECT_CLAIM_CONFLICT_CODE) {
      // A project claim refusal replaced nothing, so it stays out of the
      // failure feed, as it does for a stack update.
      notifyActionFailure(
        options.notifyFailureAction,
        stackName,
        new Error(result.error),
        actor ?? 'system',
        { serviceName, nodeId: req.nodeId },
      );
    }
  } catch (error: unknown) {
    // A data restore's fence refusal, raised by the pre-check above on either
    // branch, by the policy read or the endpoint check of an unrenderable
    // compose file, or by a fenced read inside the update or restore, is
    // answered as the fence and is not logged or notified as a failure.
    if (isDataRestoreFenceError(error)) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE, serviceName });
      return;
    }
    console.error(
      '[Stacks] Service %s failed: %s/%s: %s',
      sanitizeForLog(options.notifyFailureAction),
      sanitizeForLog(stackName),
      sanitizeForLog(serviceName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    if (sendIfDockerEndpointProtected(res, error)) return;
    if (sendIfSecretVolumeProtected(res, error)) return;
    if (error instanceof UpdatePolicyChangedError || error instanceof UpdatePolicyRefusedError) {
      if (!res.headersSent) {
        res.status(409).json({
          error: error.message,
          code: 'update_policy_blocked',
          serviceName,
          ...(error instanceof UpdatePolicyRefusedError
            ? { updatePolicy: toUpdatePolicyWire(error.result) }
            : {}),
        });
      }
      return;
    }
    notifyActionFailure(options.notifyFailureAction, stackName, error, actor ?? 'system', {
      serviceName, nodeId: req.nodeId,
    });
    if (!res.headersSent) {
      res.status(500).json({ error: getErrorMessage(error, options.failureMessage), code: options.failureCode });
    }
  } finally {
    StackOpMetricsService.getInstance().record(req.nodeId, 'update', Date.now() - t0, ok, {
      targetScope: 'service',
      serviceName,
    });
    releaseStackOpLock(req, stackName);
  }
}

stacksRouter.post('/:stackName/services/:serviceName/update', async (req: Request, res: Response) => {
  await handleServiceScopedMutation(req, res, {
    lockAction: 'update',
    notifyFailureAction: 'update',
    failureCode: 'service_update_failed',
    failureMessage: 'Failed to update service',
    onSuccess: (stackName, serviceName, actor, meta) => {
      const from = shortImageId(meta.previousImageId);
      const to = shortImageId(meta.newImageId);
      const transition = from && to && from !== to ? ` (${from} -> ${to})` : '';
      notifyActionSuccess(
        'image_update_applied',
        `${stackName}/${serviceName} updated${transition}`,
        stackName,
        actor,
        { serviceName, nodeId: meta.nodeId },
      );
    },
  });
});

/** Latest restorable service recovery snapshot (active, unexpired), for UI discovery outside Deploy Progress. */
stacksRouter.get('/:stackName/services/:serviceName/recovery', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  const serviceName = req.params.serviceName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (!requireServiceScopedUpdateCapability(res)) return;
  try {
    const row = ServiceUpdateRecoveryService.getInstance().listActive(req.nodeId, stackName, serviceName)[0];
    if (!row) {
      res.json({ recovery: null });
      return;
    }
    res.json({
      recovery: {
        id: row.id,
        status: row.status,
        healthGateId: row.health_gate_id,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        majorityImageId: row.majority_image_id,
        declaredImageRef: row.declared_image_ref,
      },
    });
  } catch (error: unknown) {
    console.error(
      '[Stacks] Failed to list service recovery for %s/%s: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(serviceName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    res.status(500).json({ error: 'Failed to load service recovery', code: 'service_recovery_lookup_failed' });
  }
});

/** Active stack recoveries with health-gate status, for overlapping service-update Restore resurfacing. */
stacksRouter.get('/:stackName/recoveries', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (!requireServiceScopedUpdateCapability(res)) return;
  try {
    const rows = ServiceUpdateRecoveryService.getInstance().listAllActiveForStack(req.nodeId, stackName);
    const recoveries = rows.map(row => {
      if (!row.health_gate_id) {
        return {
          serviceName: row.service_name,
          recoveryId: row.id,
          healthGateId: null,
          healthGateStatus: 'unknown' as const,
          healthGateReason: 'no health gate linked',
          healthGateFailureSource: null,
          expiresAt: row.expires_at,
        };
      }
      const report = HealthGateService.getInstance().getReport(req.nodeId, stackName, row.health_gate_id);
      return {
        serviceName: row.service_name,
        recoveryId: row.id,
        healthGateId: row.health_gate_id,
        healthGateStatus: (report.status === 'never-run' || !report.id) ? 'unknown' : report.status,
        healthGateReason: report.reason ?? null,
        healthGateFailureSource: report.failureSource,
        expiresAt: row.expires_at,
      };
    });
    res.json(recoveries);
  } catch (error: unknown) {
    console.error(
      '[Stacks] Failed to list stack recoveries for %s: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    res.status(500).json({ error: 'Failed to load stack recoveries', code: 'stack_recovery_lookup_failed' });
  }
});

stacksRouter.post('/:stackName/services/:serviceName/restore', async (req: Request, res: Response) => {
  const recoveryId = typeof req.body?.recoveryId === 'string' ? req.body.recoveryId : '';
  if (!recoveryId) {
    res.status(400).json({ error: 'A recoveryId is required to restore a service.', code: 'recovery_id_required' });
    return;
  }
  await handleServiceScopedMutation(req, res, {
    lockAction: 'rollback',
    recoveryId,
    notifyFailureAction: 'rollback',
    failureCode: 'service_restore_failed',
    failureMessage: 'Failed to restore service',
    onSuccess: (stackName, serviceName, actor, meta) => {
      const from = shortImageId(meta.previousImageId);
      const to = shortImageId(meta.newImageId);
      const transition = from && to && from !== to ? ` (${from} -> ${to})` : '';
      notifyActionSuccess(
        'deploy_success',
        `${stackName}/${serviceName} restored${transition}`,
        stackName,
        actor,
      );
    },
  });
});

stacksRouter.get('/:stackName/update-preview', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  try {
    // Anatomy and other GET consumers must not contact registries while
    // node-scoped detection is off.
    if (!ImageUpdateService.isChecksEnabled()) {
      res.json(buildDetectionDisabledPreview(stackName));
      return;
    }
    // Read-only: sticky reconciliation lives on POST so UpdateGuard and other
    // GET consumers never mutate persisted scanner state.
    const preview = await UpdatePreviewService.getInstance().getPreview(req.nodeId, stackName);
    res.json(preview);
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    if (sendIfComposeInputsRefused(res, error)) return;
    console.error('[Stacks] Update preview failed: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to compute update preview' });
  }
});

stacksRouter.post('/:stackName/update-preview', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  try {
    if (!ImageUpdateService.isChecksEnabled()) {
      // No registry I/O and no sticky reconcile on a synthetic disabled preview.
      res.json({ ...buildDetectionDisabledPreview(stackName), reconciled: false });
      return;
    }
    // Snapshot write-generation watermarks before the read-only preview so a
    // later clear can erase older confirmed/sticky rows without racing a
    // scanner that reserved or rewrote the row after this observation.
    const imageUpdates = ImageUpdateService.getInstance();
    const db = DatabaseService.getInstance();
    const observedMemoryGeneration = imageUpdates.peekStackWriteGeneration(req.nodeId, stackName);
    const observedRowGeneration = db.getStackUpdateWriteGeneration(req.nodeId, stackName);
    const preview = await UpdatePreviewService.getInstance().getPreview(req.nodeId, stackName);
    let reconciled = false;
    if (isAuthoritativeNegativePreview(preview)) {
      const clearResult = await imageUpdates.commitPreviewClear(
        req.nodeId,
        stackName,
        observedMemoryGeneration,
        observedRowGeneration,
      );
      if (clearResult === 'cleared') {
        reconciled = true;
        invalidateFleetUpdateCache();
        NotificationService.getInstance().broadcastEvent({
          type: 'state-invalidate',
          scope: 'image-updates',
          nodeId: req.nodeId,
          stackName,
          action: 'update-status-reconciled',
          ts: Date.now(),
        });
      }
    }
    res.json({ ...preview, reconciled });
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    if (sendIfComposeInputsRefused(res, error)) return;
    console.error('[Stacks] Update preview reconcile failed: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to compute update preview' });
  }
});

stacksRouter.post('/:stackName/update', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  if (await refuseIfDockerEndpoint(req, res, stackName, { kind: 'update' })) return;
  // Lock held below. All early-returns must stay inside the try so finally fires.
  if (!tryAcquireStackOpLock(req, res, stackName, 'update')) return;
  const t0 = Date.now();
  let ok = false;
  const trigger = updateTriggerForRequest(req);
  const actor = req.user?.username ?? null;
  try {
    // Update policy runs inside the lock and before the security gate: a refused
    // update must not write the gate's evidence rows or start a scan.
    const policy = await evaluateUpdatePolicyFor(
      req.nodeId,
      { stack: stackName, target: { scope: 'stack' }, trigger },
      actor,
    );
    if (policy.decision !== 'allow') {
      if (trigger !== 'manual') {
        // A trusted unattended caller treats a skip as an outcome, not a failure:
        // the operator declared that this stack is not to be updated automatically.
        // The note is the one run-history sentence every transport records, so a
        // webhook's remote pull reads exactly like a local one.
        res.json({
          status: 'skipped',
          message: describePolicySkip(policy),
          updatePolicy: toUpdatePolicyWire(policy),
        });
        return;
      }
      res.status(409).json({
        error: updatePolicyRefusalText(`Update blocked by ${SENCHO_UPDATE_LABEL}`, policy),
        code: 'update_policy_blocked',
        updatePolicy: toUpdatePolicyWire(policy),
      });
      return;
    }
    // A compose file a data restore is overwriting refuses the update before the
    // gate, so the refusal writes no gate evidence and starts no scan. The catch
    // below answers it with the fence.
    await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
    if (!(await runPolicyGate(req, res, stackName, req.nodeId, {
      imageSource: 'registry',
      unattended: trigger !== 'manual',
    }))) return;
    const skipScan = req.body?.skip_scan === true;
    const debug = isDebugEnabled();
    const atomic = true;
    if (debug) console.debug('[Stacks:debug] Update starting', { stackName, atomic, nodeId: req.nodeId });
    const orchResult = await StackUpdateOrchestrator.getInstance().execute(
      { nodeId: req.nodeId, stackName, target: { scope: 'stack' }, trigger, actor, policy },
      {
        atomic,
        terminalWs: getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
        verifyPulled: pulledCandidateVerifier(req, res, stackName, req.nodeId),
      },
    );
    // Health observation starts immediately after Compose; registry recheck is
    // isolated so a verification failure cannot turn Compose success into 500.
    ok = true;
    const healthGateId = HealthGateService.getInstance().beginStack(req.nodeId, stackName, 'update', req.user?.username ?? null, { deployedGenerationId: orchResult.kind === 'stack_compose_done' ? orchResult.deployedGenerationId : null });
    const recoveryId = orchResult.kind === 'stack_compose_done' ? orchResult.recoveryId : null;
    linkStackUpdateRecoveryGate(recoveryId, healthGateId);

    let recheckWarning: string | undefined;
    try {
      const recheck = await ImageUpdateService.getInstance().recheckStack(req.nodeId, stackName, { verification: true });
      if (recheck.warning) recheckWarning = recheck.warning;
    } catch (recheckErr) {
      console.warn(
        '[Stacks] Post-update recheck failed for %s: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(recheckErr, 'unknown')),
      );
      recheckWarning = UPDATE_VERIFICATION_INCOMPLETE_WARNING;
    }

    invalidateFleetUpdateCache();
    invalidateNodeCaches(req.nodeId);
    NotificationService.getInstance().broadcastEvent({
      type: 'state-invalidate',
      scope: 'image-updates',
      nodeId: req.nodeId,
      stackName,
      action: 'stack-updated',
      ts: Date.now(),
    });
    dlog(`[Stacks] Update completed: ${sanitizeForLog(stackName)}`);
    if (debug) console.debug(`[Stacks:debug] Update finished in ${Date.now() - t0}ms`);
    markCommunitySupportMilestone(res, 'update');
    res.json({
      status: 'Update completed',
      healthGateId,
      ...policyEvidenceFor(res),
      ...(recheckWarning ? { recheckWarning } : {}),
    });
    notifyActionSuccess('image_update_applied', `${stackName} updated`, stackName, req.user?.username ?? 'system', { nodeId: req.nodeId });
    if (!skipScan) {
      triggerPostDeployScan(stackName, req.nodeId).catch(err =>
        console.error('[Security] Post-deploy scan failed for %s:', sanitizeForLog(stackName), err),
      );
    }
  } catch (error: unknown) {
    // A file the update opens sits in, or links into, a directory a data
    // restore is overwriting. The refusal comes before any container is
    // removed or recreated (the up is admitted before legacy orphans are
    // cleaned up, and held until it exits), so the rollback point is
    // abandoned, not used; pulls that ran before it may have updated the local
    // image store. A refusal, not a failure to log.
    if (isDataRestoreFenceError(error)) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE });
      return;
    }
    // The project is also a foreign stack's: the refusal came before the
    // capture and the pulls, so no image or container was touched.
    if (error instanceof ComposeProjectClaimError) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: error.code, failureClass: 'pre_mutation' });
      return;
    }
    console.error('[Stacks] Update failed: %s', sanitizeForLog(stackName), error);
    if (sendIfDockerEndpointProtected(res, error)) return;
    if (sendIfSecretVolumeProtected(res, error)) return;
    // A policy refusal raised after the check passed: either a caller handed the
    // orchestrator a result that does not allow this update, or the label
    // changed while the images were being pulled. Answer it as a refusal.
    if (error instanceof UpdatePolicyChangedError || error instanceof UpdatePolicyRefusedError) {
      if (!res.headersSent) {
        res.status(409).json({
          error: error.message,
          code: 'update_policy_blocked',
          ...(error instanceof UpdatePolicyRefusedError
            ? { updatePolicy: toUpdatePolicyWire(error.result) }
            : {}),
        });
      }
      return;
    }
    if (error instanceof PulledCandidateBlockedError) {
      // The tag moved between the gate and the pull, and the image that landed
      // is refused. Nothing was recreated, so this is the same refusal the gate
      // would have sent, with the same dialog payload and bypass.
      if (!res.headersSent) {
        res.status(409).json({
          error: error.message,
          ...policyBlockPayload(error.gate.policy, error.gate.violations, error.gate.evidence),
        });
      }
      return;
    }
    const rollbackInfo = getComposeRollbackInfo(error);
    const rolledBack = rollbackInfo?.rolledBack ?? false;
    if (rolledBack) {
      console.warn(`[Stacks] Update failed, rolled back: ${sanitizeForLog(stackName)}`);
    } else if (rollbackInfo?.attempted) {
      console.warn(`[Stacks] Update failed, rollback did not complete: ${sanitizeForLog(stackName)}`);
    }
    notifyActionFailure('update', stackName, error, req.user?.username ?? 'system', { nodeId: req.nodeId });
    if (!res.headersSent) {
      const message = getErrorMessage(error, 'Failed to update');
      // ComposeRollbackError already carries the cause's message; see classifyFailure.
      const failure = classifyOperationFailure(error, message);
      if (isDockerUnavailableError(error)) {
        res.status(503).json({ error: message, code: 'docker_unavailable', rolledBack, failure });
      } else {
        res.status(500).json({ error: message, rolledBack, failure });
      }
    }
  } finally {
    releaseStackOpLock(req, stackName);
    StackOpMetricsService.getInstance().record(req.nodeId, 'update', Date.now() - t0, ok);
  }
});

/** The node's own pre/post classification of a restore failure, when the service attached one. */
function restoreFailureClassOf(error: unknown): { failureClass?: 'pre_mutation' | 'post_mutation' } {
  const failureClass = parseRestoreFailureClass(
    (error as { failureClass?: unknown } | null)?.failureClass,
  );
  return failureClass ? { failureClass } : {};
}

/**
 * Puts a stack's files back after its restore from a file backup was refused
 * before Compose ran, and words the refusal: `message` alone when every file is
 * back, or with a note and `post_mutation` when some are not. `incomplete` then
 * says which ones and why, for the alert. Never throws.
 */
async function undoRefusedRollback(
  stackName: string,
  revert: (() => Promise<void>) | null,
  message: string,
): Promise<{ error: string; failureClass?: 'post_mutation'; incomplete?: string }> {
  if (!revert) return { error: message };
  try {
    await revert();
    return { error: message };
  } catch (revertError) {
    console.error('[Stacks] Failed to revert files after a refused rollback: %s', sanitizeForLog(stackName), errorMessageForLog(revertError));
    return {
      error: `${message} Some stack files could not be put back as they were; check them before deploying again.`,
      failureClass: 'post_mutation',
      incomplete: getErrorMessage(revertError, 'Some stack files could not be put back after the rollback was refused.'),
    };
  }
}

/** The alert for a rollback that went through. It stays after the message in the browser is gone, so it names the kept files too. */
function rolledBackAlert(stackName: string, keptFiles: readonly string[]): string {
  const kept = keptFilesNote(keptFiles);
  return `${stackName} rolled back${kept && `. ${kept}`}`;
}

/** `text` with the note on kept files after it, for a rollback that did not go through: a container that Compose did not replace still writes to them. */
function withKeptNote(text: string, keptFiles: readonly string[]): string {
  const note = keptFilesNote(keptFiles, true);
  return note ? `${text.replace(/\.$/, '')}. ${note}` : text;
}

/** The alert for a rollback that failed, with where content was kept and whether its undo is not done. */
function failedRollbackAlert(message: string, runtimeNote: string | undefined): string {
  const note = undoNoteIn(runtimeNote);
  return note ? `${message.replace(/\.$/, '')}. ${note}` : message;
}

stacksRouter.post('/:stackName/rollback', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  // Coded so a rollback caller can tell "the stack is gone, nothing to
  // restore" from an anonymous failure it has to fail closed on.
  if (!(await requireStackExists(req.nodeId, stackName, res, 'STACK_NOT_FOUND'))) return;
  if (await refuseIfSelfStack(req, res, stackName)) return;
  // A compose file the rollback's up opens sits in, or links into, a directory
  // a data restore is overwriting: refused before anything is restored, whether
  // or not the connection check below can render. A recovery generation's up
  // names its files itself (the recovery layer is appended last): the root
  // file and its override, or the file set the generation captured, which is
  // known only once it is restored and is asked then, at the up's own argv.
  // The live root and overrides are asked here, never a COMPOSE_FILE
  // selection.
  let recoveryUp = false;
  let fromGit = false;
  try {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    // `getCurrent` answers undefined, not null, when no generation is current.
    const current = StackUpdateRecoveryService.getInstance().getCurrent(req.nodeId, stackName);
    recoveryUp = Boolean(current);
    fromGit = current !== undefined && isPointFromGit(current);
    await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName, { pinsComposeFiles: recoveryUp });
  } catch (error) {
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE, failureClass: 'pre_mutation' });
      return;
    }
    console.error('[Stacks] Rollback pre-check failed: %s', sanitizeForLog(stackName), errorMessageForLog(error));
    res.status(500).json({ error: getErrorMessage(error, 'Rollback failed.'), failureClass: 'pre_mutation' });
    return;
  }
  if (await runAsGitProject(fromGit, stackName, () => (
    refuseIfDockerEndpoint(req, res, stackName, { kind: 'update' }, { pinsComposeFiles: recoveryUp })
  ))) return;
  // Rollback restores files and re-deploys, so it must hold the same per-stack
  // lock deploy/update use. Without it a rollback racing an in-flight deploy
  // would mutate the compose files and run a second `docker compose up` against
  // the same project. Lock held below: all early-returns stay inside the try so
  // finally fires.
  if (!tryAcquireStackOpLock(req, res, stackName, 'rollback')) return;
  let revertRestore: (() => Promise<void>) | null = null;
  // Set once nothing can refuse the deploy any more: from then on the restored
  // files are what the containers may run, so they stay.
  let upStarted = false;
  let backupFileLease: { release(): void } | null = null;
  // Files the backup path kept before it replaced them; an undo puts them back.
  const kept: KeptEntry[] = [];
  const onKept = (entry: KeptEntry): void => { kept.push(entry); };
  // Their paths for the answer and its alert, once the rollback went through.
  let shown: string[] | null = null;
  // Words the answer of a rollback that did not go through, after undoing the
  // restore it leaves behind. Sends the one alert for it when the undo is
  // incomplete or the answer names a kept file, because a refusal is easy to
  // dismiss and the next deploy would use those files. A recovery point undoes
  // its own restore and has put the names in its message already.
  const describe = async (message: string, { undo = true, alert = false } = {}) => {
    const { incomplete, ...described } = undo
      ? await undoRefusedRollback(stackName, revertRestore, message)
      : { error: message, incomplete: undefined };
    if (kept.length > 0 && (undo || !shown)) {
      shown = (await FileSystemService.getInstance(req.nodeId).keptFilesNow(stackName, kept)).map((file) => file.path);
    }
    const error = withKeptNote(described.error, shown ?? []);
    if (alert || incomplete || keptFilesNoteIn(error)) {
      // The reason first: a long alert is cut before the note.
      const text = [incomplete, withKeptNote(message, shown ?? [])].filter(Boolean).join(' ');
      notifyActionFailure('rollback', stackName, new Error(text), req.user?.username ?? 'system');
    }
    return { ...described, error };
  };
  const undoAndDescribe = (message: string) => describe(message);
  try {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const recoverySvc = StackUpdateRecoveryService.getInstance();
    const currentGen = recoverySvc.getCurrent(req.nodeId, stackName);
    // A caller that names the application generation it means to restore
    // (the GitOps rollout rollback path) must be answered against that
    // generation, never against whatever recovery point happens to be current.
    // Restoring the wrong point under a rollback claim would report a rollout
    // recovery that never happened.
    const expectedGitopsGenerationId = typeof req.body?.expectedGitopsGenerationId === 'string'
      && req.body.expectedGitopsGenerationId.length > 0
      ? req.body.expectedGitopsGenerationId
      : null;
    if (expectedGitopsGenerationId !== null && !currentGen) {
      res.status(409).json({
        error: 'This stack has no recovery point to restore.',
        code: 'NO_RECOVERY_POINT',
      });
      return;
    }
    const refusal = expectedGitopsGenerationId !== null && currentGen
      ? namedRollbackRefusal(currentGen, expectedGitopsGenerationId)
      : null;
    if (refusal) {
      res.status(409).json({ error: refusal, code: 'RECOVERY_POINT_MISMATCH' });
      return;
    }
    let notRestored: string | undefined;
    // Any current recovery row uses compensateWithCandidate. Policy is evaluated
    // against the restored target inside compensate, not the live pre-restore project.
    if (currentGen) {
      dlog(`[Stacks] Rollback initiated via recovery generation: ${sanitizeForLog(stackName)}`);
      try {
        const compensation = await recoverySvc.compensateWithCandidateOutcome(
          currentGen.id,
          // Ends the gates the restore is about to invalidate, and returns the
          // Compose result rather than swallowing it, so a proven restore can
          // bind its deployed pointer and open a health run.
          //
          // The supersede is handed to the up as the step it runs once its own
          // guards have passed, just before Compose is spawned, rather than run
          // around the call, for two reasons. The restore can refuse first, on
          // integrity, policy or missing held references, and the up's guards
          // (another folder's project claim included) can refuse it too; a
          // refusal changes nothing, so it must not cost a live gate. And once
          // the restore lands it arms its own recovery observation, so ending
          // the gates after it would end that one too and the rollback could
          // never be verified healthy.
          (overridePath, invocation, overlay, beforeUp) => ComposeService.getInstance(req.nodeId).composeUpWithRecoveryOverride(
            stackName,
            overridePath,
            getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
            invocation,
            overlay,
            async (project) => {
              const ready = await beforeUp(project);
              HealthGateService.getInstance().supersedeForContainerOp(
                req.nodeId,
                stackName,
                'the stack was rolled back during the observation',
              );
              return ready;
            },
          ),
          buildPolicyGateOptions(req, { actor: req.user?.username ?? 'system' }),
          expectedGitopsGenerationId === null ? 'manual' : 'rollout',
        );
        if (!compensation.rolledBack) {
          // The reason ends with the note on the containers and the kept files.
          const error = compensation.reason
            ? `Rollback restore did not complete: ${compensation.reason}`
            : 'Rollback restore did not complete.';
          res.status(500).json({
            error,
            ...(compensation.stoppedBy ? { code: compensation.stoppedBy.code } : {}),
            // The service classified how far the restore got; the hub
            // restoring through this node needs it and cannot guess it.
            failureClass: compensation.failureClass,
          });
          notifyActionFailure('rollback', stackName, new Error(error), req.user?.username ?? 'system');
          return;
        }
        notRestored = compensation.notRestored;
        shown = compensation.keptFiles ?? [];
      } catch (compError: unknown) {
        const compCode = (compError as { code?: string }).code;
        const compFailureClass = restoreFailureClassOf(compError);
        const describeRefusal = (message: string) => (
          describe(message, { alert: (compError as { areFilesNotBack?: unknown }).areFilesNotBack === true })
        );
        if (compCode === 'ROLLBACK_PROHIBITED') {
          // A policy refusal carries the decision the block dialog renders; an
          // integrity or held-image refusal does not, and stays a plain 409.
          const block = compError as { violations?: PolicyViolation[]; policy?: ScanPolicy; evidence?: EvidenceGateDecision };
          res.status(409).json({
            ...await describeRefusal((compError as Error).message || 'Rollback is prohibited for this generation'),
            code: 'ROLLBACK_PROHIBITED',
            ...(block.violations ? policyBlockPayload(block.policy, block.violations, block.evidence) : {}),
            ...compFailureClass,
          });
          return;
        }
        if (compCode === PREVIOUS_VERSION_RUNS) {
          // The new version was removed, and the one before it was never replaced.
          HealthGateService.getInstance().supersedeForContainerOp(
            req.nodeId,
            stackName,
            'the stack was rolled back during the observation',
          );
          invalidateNodeCaches(req.nodeId);
          await retireRollbackServiceRecoveries(req.nodeId, stackName);
          res.status(409).json({
            ...await describeRefusal((compError as Error).message),
            code: PREVIOUS_VERSION_RUNS,
            ...compFailureClass,
          });
          return;
        }
        if (compCode === 'HELD_IMAGE_MISSING') {
          res.status(500).json({
            error: (compError as Error).message || 'Held recovery image is missing.',
            code: 'HELD_IMAGE_MISSING',
            ...compFailureClass,
          });
          notifyActionFailure('rollback', stackName, compError, req.user?.username ?? 'system');
          return;
        }
        if (compCode === 'RECOVERY_PROBE_FAILED') {
          // The restore itself completed; only the probe after it failed, so the
          // runtime really was replaced and this stack is settled like the
          // success path below. The gates were already ended by the restore
          // itself. ROLLBACK_PROHIBITED and HELD_IMAGE_MISSING do not reach this
          // point with a replaced runtime, so they skip it.
          await retireRollbackServiceRecoveries(req.nodeId, stackName);
          res.status(500).json({
            error: ['Rollback restore completed but recovery probe failed.', (compError as { runtimeNote?: string }).runtimeNote]
              .filter(Boolean).join(' '),
            code: 'RECOVERY_PROBE_FAILED',
            ...compFailureClass,
          });
          notifyActionFailure('rollback', stackName, new Error(failedRollbackAlert('recovery probe failed', (compError as { runtimeNote?: string }).runtimeNote)), req.user?.username ?? 'system');
          return;
        }
        throw compError;
      }
      invalidateNodeCaches(req.nodeId);
      // The restore replaced every service's runtime, so the per-service snapshots
      // taken before it are not rollback targets any more. The gates were already
      // ended by the restore itself, just before its compose up. The backup-based
      // rollback below gets both from `deployStack`.
      const { ServiceUpdateRecoveryService } = await import('../services/ServiceUpdateRecoveryService');
      ServiceUpdateRecoveryService.getInstance().invalidateActiveForStack(req.nodeId, stackName);
      dlog(`[Stacks] Rollback completed: ${sanitizeForLog(stackName)}`);
      clearRollbackNoteForStack(req.nodeId, stackName);
      // Echo the generation the point was bound to. A hub-driven rollout
      // rollback requires this to equal the generation it asked for, so a
      // node that ignored the request cannot be reported as a restore.
      markCommunitySupportMilestone(res, 'recovery');
      const stoppedServices = stoppedServicesOf(currentGen.services_json);
      res.json({
        message: [
          'Stack rolled back from recovery generation.',
          stoppedServices.length > 0 ? `Not running when captured, so left stopped: ${stoppedServices.join(', ')}.` : '',
          notRestored,
          keptFilesNote(shown),
        ].filter(Boolean).join(' '),
        note: 'The restored files are the ones captured, including edits made on the node before the capture.',
        ...(notRestored ? { notRestored } : {}),
        ...(shown.length > 0 ? { keptFiles: shown } : {}),
        recoveryId: currentGen.id,
        gitopsGenerationId: currentGen.gitops_generation_id ?? null,
        ...(stoppedServices.length > 0 ? { stoppedServices } : {}),
        ...policyEvidenceFor(res),
      });
      notifyActionSuccess('deploy_success', rolledBackAlert(stackName, shown), stackName, req.user?.username ?? 'system');
      return;
    }

    const fsSvc = FileSystemService.getInstance(req.nodeId);
    const backupInfo = await fsSvc.getBackupInfo(stackName);
    if (!backupInfo.exists) {
      res.status(404).json({ error: 'There is nothing to roll back to: this stack has no backup.' });
      return;
    }
    dlog(`[Stacks] Rollback initiated: ${sanitizeForLog(stackName)}`);
    // Snapshot the current files before restoring so a policy gate that blocks
    // the restored target can be undone: restoreStackFiles commits to disk, and
    // without this a blocked rollback would leave disk rolled back while the
    // deployed state is unchanged.
    // The snapshot, the restore, the deploy and any undo are one file
    // transaction: registered with a data restore's directory fences before
    // the first read, and held until the route answers, so a fence recorded
    // meanwhile waits for it, or refuses the deploy's own Compose commands,
    // instead of landing between the restore and its undo. A fence already
    // held refuses it here, with nothing moved.
    backupFileLease = await fsSvc.admitStackFileWork(stackName, [], [], { backupSlot: true });
    // A save does not wait for the rollback, so an edit can land while the
    // images are fetched. The record of what the restore left is what lets the
    // undo tell that edit from its own work. The compose lock makes a save wait
    // for the restore and its record, and later for the undo, but not for the
    // deploy between them.
    await withStackComposeLock(req.nodeId, stackName, async () => {
      const undo = await fsSvc.snapshotStackFiles(stackName);
      let restoredSince = Date.now();
      revertRestore = () => withStackComposeLock(req.nodeId, stackName, async () => undo.revert({
        // Docker can have restarted a container by itself, which then has the restored file open.
        mayHaveRun: await recoverySvc.hasStartedSince(req.nodeId, stackName, restoredSince),
        onKept,
      }));
      try {
        const deliveryPrepId = getRegistryDeliveryContext()?.envelope.prepId;
        const { mountedFilesForBackup } = await import('../services/composeProjectContext');
        const { PreparedSourceStore } = await import('../services/preparedSourceStore');
        const mounted = await mountedFilesForBackup(req.nodeId, stackName);
        restoredSince = Date.now();
        const replaced = await fsSvc.keepReplacedMounts(
          stackName,
          mounted,
          deliveryPrepId ? PreparedSourceStore.getInstance().peekPayloadPath(deliveryPrepId) : undefined,
          onKept,
        );
        undo.adoptKept(replaced);
        if (deliveryPrepId) {
          const { materializePreparedSourceToStack } = await import('../helpers/registryDeliveryMaterialize');
          await materializePreparedSourceToStack(deliveryPrepId, req.nodeId, stackName, replaced.unchanged);
        } else {
          await fsSvc.restoreStackFiles(stackName, replaced.unchanged);
        }
      } finally {
        // Also after a restore that stopped part way, so that can be undone.
        await undo.recordRestored();
      }
    });
    if (!(await runPolicyGate(req, res, stackName, req.nodeId, { imageSource: 'compose' }, undoAndDescribe))) return;
    await ComposeService.getInstance(req.nodeId).deployStack(
      stackName,
      getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
      false,
      {
        ...(req.deployContext ?? { source: 'rollback', actor: req.user?.username ?? null }),
        beforeUp: () => { upStarted = true; },
        keptFiles: kept,
      },
      pulledDeployCandidateVerification(req, res, stackName, req.nodeId),
    );
    const stillKept = await fsSvc.keptFilesNow(stackName, kept);
    logMissingKept(stackName, kept, stillKept);
    shown = stillKept.map((file) => file.path);
    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] Rollback completed: ${sanitizeForLog(stackName)}`);
    clearRollbackNoteForStack(req.nodeId, stackName);
    markCommunitySupportMilestone(res, 'recovery');
    res.json({
      message: ['Stack rolled back: compose and env files restored.', keptFilesNote(shown)].filter(Boolean).join(' '),
      ...(shown.length > 0 ? { keptFiles: shown } : {}),
      ...policyEvidenceFor(res),
    });
    notifyActionSuccess('deploy_success', rolledBackAlert(stackName, shown), stackName, req.user?.username ?? 'system');
  } catch (error: unknown) {
    // A data restore's fence refusing the rollback is answered below as a
    // refusal, not logged as a failed rollback.
    if (!isDataRestoreFenceError(error)) {
      console.error('[Stacks] Rollback failed: %s', sanitizeForLog(stackName), errorMessageForLog(error));
    }
    if (error instanceof PulledCandidateBlockedError) {
      // The pull landed an image the gate refused, so `up` never ran and the
      // previous containers are intact. The restored files are not what is
      // running, so put the stack back the way the block found it.
      const described = await undoAndDescribe(error.message);
      if (!res.headersSent) {
        res.status(409).json({
          ...described,
          code: 'policy_blocked',
          ...policyBlockPayload(error.gate.policy, error.gate.violations, error.gate.evidence),
        });
      }
      return;
    }
    if (isDataRestoreFenceError(error)) {
      // A compose file the deploy, or a recovery generation's up, names went
      // under a data restore's fence after the pre-check: refused before
      // Compose ran. The backup path puts its restored files back here, and
      // the answer says whether they could be; a generation's restore reverts
      // its own files and rethrows only once they are back (pre_mutation). The
      // refusal ended none of the live gates: a generation's up ends them only
      // once it is admitted.
      const described = await undoAndDescribe(error.message);
      if (!res.headersSent) {
        res.status(409).json({ failureClass: 'pre_mutation', ...described, code: DATA_RESTORE_FENCE_CODE });
      }
      return;
    }
    if (isRestoreLinkRefusedError(error) || error instanceof RollbackCopyError) {
      // Refused before the first restore write, so there is nothing to undo. A
      // file that was kept by then stays where it is: nothing shows that it can
      // take the place of its copy without losing what was written to that copy.
      const isLink = isRestoreLinkRefusedError(error);
      const areFilesChanged = isLink ? kept.length > 0 : error.restoreRevertFailed;
      const described = await describe(
        isLink && areFilesChanged ? linkRefusalAfterKeep(error) : error.message,
        { undo: false, alert: areFilesChanged },
      );
      if (!res.headersSent) {
        res.status(409).json({ ...described, code: error.code, failureClass: areFilesChanged ? 'post_mutation' : 'pre_mutation' });
      }
      return;
    }
    if (isDockerEndpointProtectedError(error)) {
      // Refused before compose ran, so the restored files are put back.
      const described = await undoAndDescribe(error.message);
      error.message = described.error;
      // Lets the hub treat the refusal as having moved something.
      if (described.failureClass) error.failureClass = described.failureClass;
      sendIfDockerEndpointProtected(res, error);
      return;
    }
    if (isSecretVolumeProtectedError(error)) {
      // Refused before compose ran, so the restored files are put back.
      const described = await undoAndDescribe(error.message);
      sendIfSecretVolumeProtected(res, error, described);
      return;
    }
    if (error instanceof ComposeProjectClaimError) {
      // Refused before compose ran, so the restored files are put back.
      const described = await undoAndDescribe(error.message);
      if (!res.headersSent) res.status(409).json({ failureClass: 'pre_mutation', ...described, code: error.code });
      return;
    }
    const { isMissingExternalNetworksError } = await import('../services/network/missingExternalNetworksError');
    if (isMissingExternalNetworksError(error)) {
      const described = await undoAndDescribe(error.message);
      const status = error.kind === 'unavailable' ? 503 : error.kind === 'create_failed' ? 500 : 409;
      if (!res.headersSent) {
        res.status(status).json({
          ...described,
          code: error.code,
          kind: error.kind,
          networks: error.networks,
        });
      }
      return;
    }
    const message = getErrorMessage(error, 'Rollback failed.');
    if (revertRestore && !upStarted) {
      // Failed before Compose ran (a required variable that is not set, a
      // registry sign-in, a restore that stopped part way), so the containers
      // still run the previous files and those are put back.
      const described = await describe(message, { alert: true });
      // The undo does not know of a file that the keep could not return.
      const isReturnOpen = (error as { restoreRevertFailed?: unknown } | null)?.restoreRevertFailed === true;
      if (!res.headersSent) {
        res.status(500).json({ failureClass: 'pre_mutation', ...described, ...(isReturnOpen ? { failureClass: 'post_mutation' } : {}) });
      }
      return;
    }
    // The restored files stay when Compose has started.
    const described = await describe(message, { undo: false, alert: true });
    if (!res.headersSent) {
      // A compensation failure classified by the service rides out even on
      // this generic path: the hub restoring through this node must get the
      // node's own pre/post verdict instead of guessing one back from an
      // error code it has to default to "may have mutated".
      res.status(500).json({ ...described, ...restoreFailureClassOf(error) });
    }
  } finally {
    backupFileLease?.release();
    releaseStackOpLock(req, stackName);
  }
});

stacksRouter.get('/:stackName/backup', async (req: Request, res: Response) => {
  try {
    const stackName = req.params.stackName as string;
    const fsSvc = FileSystemService.getInstance(req.nodeId);
    const info = await fsSvc.getBackupInfo(stackName);
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const currentGen = StackUpdateRecoveryService.getInstance().getCurrent(req.nodeId, stackName);
    const recoveryAvailable = !!currentGen;
    const exists = info.exists || recoveryAvailable;
    const timestamp = currentGen?.created_at ?? info.timestamp;
    res.json({
      exists,
      timestamp,
      recoveryAvailable,
      recoveryId: currentGen?.id ?? null,
      hasGenerationContent: !!(currentGen && currentGen.content_path),
    });
  } catch (error: unknown) {
    console.error('Failed to get backup info:', error);
    const message = getErrorMessage(error, 'Failed to get backup info.');
    res.status(500).json({ error: message });
  }
});

stacksRouter.post('/:stackName/backup', async (req: Request, res: Response) => {
  // Captures files, holds, and a recovery override, then hands off that
  // generation as current without compose or a runtime probe. Exposed so a
  // scheduled backup can run on a remote node through the proxy path, and so
  // an operator can capture an on-demand snapshot.
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  // Handoff mutates the current generation, so hold the stack-op lock against
  // a concurrent deploy/update/rollback. After a successful acquire, release
  // in finally.
  if (!tryAcquireStackOpLock(req, res, stackName, 'backup')) return;
  try {
    await StackUpdateRecoveryService.getInstance().captureCurrentBackup({
      nodeId: req.nodeId,
      stackName,
      createdBy: req.user?.username ?? null,
    });
    // A fresh recovery point changes the rollback verdict the readiness
    // rollup caches, so drop it or the finding this clears keeps showing.
    invalidateNodeCaches(req.nodeId);
    dlog(`[Stacks] Backup completed: ${sanitizeForLog(stackName)}`);
    markCommunitySupportMilestone(res, 'recovery');
    res.json({ success: true });
  } catch (error: unknown) {
    if ((error as { code?: string }).code === UNCERTAIN_BACKUP_CODE) {
      res.status(409).json({ error: getErrorMessage(error, 'No backup was taken'), code: UNCERTAIN_BACKUP_CODE });
      return;
    }
    console.error('[Stacks] Backup failed: %s', sanitizeForLog(stackName), error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to back up stack files') });
  } finally {
    releaseStackOpLock(req, stackName);
  }
});

function isFleetSnapshotFile(value: unknown): value is { filename: string; content: string } {
  return typeof value === 'object' && value !== null
    && 'filename' in value && 'content' in value
    && typeof value.filename === 'string'
    && typeof value.content === 'string';
}

stacksRouter.post('/:stackName/fleet-snapshot-apply', async (req: Request, res: Response) => {
  // Node-local capture-then-write used by hub Fleet snapshot restore.
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const rawFiles = req.body?.files;
  if (!Array.isArray(rawFiles) || !rawFiles.every(isFleetSnapshotFile)) {
    res.status(400).json({ error: 'files must be an array of { filename, content }' });
    return;
  }
  const files = selectFleetSnapshotApplyFiles(rawFiles);
  if (files.length === 0) {
    res.status(400).json({ error: 'files must include compose.yaml or .env' });
    return;
  }
  try {
    const result = await applyFleetSnapshotFiles({
      nodeId: req.nodeId,
      stackName,
      files,
      actor: req.user?.username ?? 'system',
    });
    res.json({ success: true, capturedGenerationId: result.capturedGenerationId });
  } catch (error: unknown) {
    const code = getCodedError(error)?.code;
    if (code === 'INVALID_STACK_NAME' || code === 'INVALID_SNAPSHOT_FILES') {
      res.status(400).json({ error: getErrorMessage(error, 'Invalid restore request'), code });
      return;
    }
    const conflict = fleetSnapshotApplyConflictCode(error);
    if (conflict) {
      res.status(409).json({ error: getErrorMessage(error, 'Restore conflict'), code: conflict });
      return;
    }
    console.error('[Stacks] Fleet snapshot apply failed: %s', sanitizeForLog(stackName), error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to restore snapshot files') });
  }
});

/**
 * Returns the latest post-deploy scan attempt for this stack (status is null
 * if none has been attempted) plus `scanning`, true while a scan for this
 * stack is running on this node. Used by the editor UI to flag stacks whose
 * latest deploy did not trigger a successful scan (Trivy missing, registry
 * rejection, etc) and to follow a rescan to its result.
 */
stacksRouter.get('/:stackName/scan-status', (req: Request, res: Response): void => {
  const stackName = req.params.stackName as string;
  const row = DatabaseService.getInstance().getStackScanAttempt(req.nodeId, stackName);
  const scanning = isPostDeployScanRunning(req.nodeId, stackName);
  if (!row) {
    res.json({ status: null, scanning });
    return;
  }
  res.json({
    status: row.status,
    attemptedAt: row.attempted_at,
    errorMessage: row.error_message,
    scanning,
  });
});

/**
 * Scan this stack's running images again, on the node that owns the stack.
 * Answers as soon as the scan has started: a scan walks every image and can
 * outlast a proxy hop, so the caller reads `scanning` and the new attempt from
 * GET scan-status. A second call while one is running starts nothing.
 * Same authority as the deploys that start this scan after each deploy.
 */
stacksRouter.post('/:stackName/scan-status/rescan', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:deploy', 'stack', stackName)) return;
  if (!(await requireStackExists(req.nodeId, stackName, res))) return;
  if (isPostDeployScanRunning(req.nodeId, stackName)) {
    res.status(202).json({ started: false, scanning: true });
    return;
  }
  triggerPostDeployScan(stackName, req.nodeId).catch(err =>
    console.error('[Security] Post-deploy scan failed for %s:', sanitizeForLog(stackName), err),
  );
  res.status(202).json({ started: true, scanning: true });
});

// ── File explorer endpoints ──

type FsErrorCode =
  | 'INVALID_PATH'
  | 'SYMLINK_ESCAPE'
  | 'INVALID_ROOT'
  | 'READONLY_ROOT'
  | 'ROOT_UNAVAILABLE'
  | 'UNSUPPORTED_ON_ROOT'
  | 'IS_DIRECTORY'
  | 'NOT_EMPTY'
  | 'NOT_FOUND'
  | 'TOO_LARGE'
  | 'ALREADY_EXISTS'
  | 'FILE_EXISTS'
  | 'DIR_EXISTS'
  | 'PROTECTED_FILE'
  | 'LINK_CHMOD_UNSUPPORTED'
  | 'sencho_volume_protected'
  | 'EXDEV';

function sendFsError(
  res: Response,
  err: unknown,
  fallback: string,
  opts: { notFoundMessage?: string } = {},
): Response {
  const e = err as NodeJS.ErrnoException & { code?: string };
  if (e.code === 'INVALID_PATH' || e.code === 'SYMLINK_ESCAPE') {
    return res.status(400).json({ error: e.message, code: e.code as FsErrorCode });
  }
  if (e.code === 'IS_DIRECTORY') {
    return res.status(400).json({ error: e.message, code: e.code as FsErrorCode });
  }
  if (e.code === 'NOT_EMPTY') {
    return res.status(409).json({ error: e.message, code: e.code as FsErrorCode });
  }
  if (e.code === 'PROTECTED_FILE') {
    return res.status(409).json({ error: e.message, code: 'PROTECTED_FILE' satisfies FsErrorCode });
  }
  if (e.code === 'LINK_CHMOD_UNSUPPORTED') {
    return res.status(409).json({ error: e.message, code: 'LINK_CHMOD_UNSUPPORTED' satisfies FsErrorCode });
  }
  if (e.code === 'EEXIST') {
    return res.status(409).json({ error: e.message, code: 'ALREADY_EXISTS' satisfies FsErrorCode });
  }
  if (e.code === 'EXDEV') {
    return res.status(409).json({ error: 'Cannot move across a storage boundary', code: 'EXDEV' satisfies FsErrorCode });
  }
  if (e.code === 'ENOTDIR') {
    return res.status(400).json({ error: 'Target path is not a directory', code: 'INVALID_PATH' satisfies FsErrorCode });
  }
  if (e.code === 'ENOENT') {
    return res.status(404).json({ error: opts.notFoundMessage ?? 'File not found', code: 'NOT_FOUND' });
  }
  if (e.code === 'UNSUPPORTED_ON_ROOT') {
    return res.status(400).json({ error: e.message, code: 'UNSUPPORTED_ON_ROOT' satisfies FsErrorCode });
  }
  if (e.code === 'FILE_EXISTS') {
    return res.status(409).json({ error: e.message, code: 'FILE_EXISTS' satisfies FsErrorCode });
  }
  if (isSenchoVolumeProtectedError(err)) {
    return res.status(403).json({ error: err.message, code: err.code });
  }
  if (isDataRestoreFenceError(err)) {
    return res.status(409).json({ error: err.message, code: DATA_RESTORE_FENCE_CODE });
  }
  // Helper-backed (named-volume) ops throw an ExecError carrying an HTTP status;
  // honour it (403 permission-denied, 409 conflict, 413 too-large, 504 timeout).
  // A 4xx message is a self-explanatory client error and is forwarded as-is; a
  // 5xx is a server-side failure, so log the detail and return a clean message.
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && status >= 400 && status < 600) {
    if (status >= 500) {
      // Constant format string + sanitized args (the status is already carried by
      // the HTTP response, so it is not repeated in the log).
      console.error('[files] %s (helper failure): %s', sanitizeForLog(fallback), sanitizeForLog(e.message));
      return res.status(status).json({ error: fallback });
    }
    if (status === 409 && /not empty/i.test(e.message)) {
      return res.status(409).json({ error: e.message, code: 'NOT_EMPTY' satisfies FsErrorCode });
    }
    return res.status(status).json({ error: e.message });
  }
  console.error(`[files] ${fallback}:`, sanitizeForLog(e.message));
  return res.status(500).json({ error: fallback });
}

const ROOT_ID_RE = /^[A-Za-z0-9:_-]{1,80}$/;

function readRootId(req: Request): string {
  const raw = req.query.rootId;
  return typeof raw === 'string' && raw ? raw : STACK_SOURCE_ROOT_ID;
}

/**
 * Resolve the client's rootId to a server-derived root, enforcing browsability
 * for reads and writability for writes. Sends the error response and returns
 * null when the root is unknown, read-only, or not browsable, so the caller
 * just does `if (!root) return;`. Writes resolve fresh (cache bypass) so a
 * removed mount cannot be written through a stale allowlist.
 */
async function resolveRootForOp(
  req: Request,
  res: Response,
  stackName: string,
  mode: 'read' | 'write',
  /** A write that writes nothing yet (an upload before its body), which a fence may cut off. */
  options: { cutOffable?: boolean } = {},
): Promise<StackFileRoot | null> {
  const rootId = readRootId(req);
  // Back-compat fast path: no rootId (or the stack-source root) is exactly the
  // legacy behaviour. Return a synthetic stack-source root without touching the
  // roots service, so plain stack-source ops never trigger a compose render.
  if (rootId === STACK_SOURCE_ROOT_ID) {
    // The stackName param check already refuses an escaping name; refusing it
    // again here keeps an escaping name from reaching the fence's realpath.
    const base = path.resolve(FileSystemService.getInstance(req.nodeId).getBaseDir());
    const stackDir = path.resolve(base, stackName);
    if (!stackDir.startsWith(base + path.sep)) {
      res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' satisfies FsErrorCode });
      return null;
    }
    // The fence compares the directory by its identity, so it is named from the
    // compose base's own listing rather than from the request. A stack whose
    // directory is not there yet is registered as the whole base, which overlaps
    // everything a fence can hold below it.
    const entry = (await fsp.readdir(base).catch(() => [] as string[])).find((name) => name === stackName);
    const fenceDir = entry === undefined ? base : path.join(base, entry);
    if (await refuseUnderDirectoryRestore(res, fenceDir, mode === 'read' || options.cutOffable === true)) return null;
    return stackSourceFileRoot();
  }
  if (!ROOT_ID_RE.test(rootId)) {
    res.status(400).json({ error: 'Invalid root', code: 'INVALID_ROOT' satisfies FsErrorCode });
    return null;
  }
  let root: StackFileRoot;
  try {
    root = await StackFileRootsService.getInstance(req.nodeId).resolveRoot(stackName, rootId, { fresh: mode === 'write' });
  } catch (err) {
    if ((err as { code?: string }).code === 'INVALID_ROOT') {
      res.status(400).json({ error: 'Unknown file root', code: 'INVALID_ROOT' satisfies FsErrorCode });
      return null;
    }
    sendFsError(res, err, 'Failed to resolve file root');
    return null;
  }
  if (mode === 'write' && !root.writable) {
    res.status(403).json({ error: root.warning ?? 'This location is read-only.', code: 'READONLY_ROOT' satisfies FsErrorCode });
    return null;
  }
  if (mode === 'read' && !root.browsable) {
    res.status(400).json({ error: root.warning ?? 'This location cannot be browsed.', code: 'ROOT_UNAVAILABLE' satisfies FsErrorCode });
    return null;
  }
  // A named-volume root is a stronger boundary than stack:edit: only an
  // administrator may reach the volume browser through a stack file root. The
  // service refuses Sencho's own volumes for everyone, administrators included.
  if (root.backend === 'helper' && !requireAdmin(req, res)) return null;
  // A browsable or writable bind root's path is already canonical: the roots
  // service resolved it with realpath when it listed the root, and the file
  // gateway refuses a root swapped for a link since then (SYMLINK_ESCAPE).
  if (root.backend === 'fs' && await refuseUnderDirectoryRestore(res, root.hostPathOrName, mode === 'read' || options.cutOffable === true)) return null;
  return root;
}

/**
 * Refuse a file operation on a directory that overlaps one a data restore is
 * overwriting, or whose relationship to it cannot be proven: reading it would
 * show a half-swapped tree, and writing it would change data the restore is
 * replacing. Otherwise admit it: the operation is registered until its handler
 * has finished and its response has closed, and a fence recorded meanwhile waits
 * for it before it captures or swaps anything. One query when no such restore
 * is live.
 */
async function refuseUnderDirectoryRestore(res: Response, dir: string, cutOffable: boolean): Promise<boolean> {
  const { matchFsWorkToFences, admitFsWork } = await import('../services/recovery/restoreFence');
  const match = await matchFsWorkToFences(dir);
  // A read (or an upload whose body is still to come) is cut off when a fence
  // lands rather than waited for, so a slow client cannot hold a restore off; a
  // write is waited for.
  const admitted = match.refusal ?? admitFsWork(dir, match.checked, cutOffable ? () => cutOffFileOp(res) : null);
  if (isDataRestoreFenceError(admitted)) {
    res.status(409).json({ error: admitted.message, code: DATA_RESTORE_FENCE_CODE });
    return true;
  }
  holdFsWork(res, admitted);
  return false;
}

/**
 * The stack file operations of one request: the directory fence leases it holds
 * and how many of its handlers are still running. A lease is released when the
 * response has closed and no handler is running, so neither a streamed download
 * that outlives its handler nor a handler that keeps writing after its client
 * went away is let go early.
 */
interface FileOpScope {
  active: number;
  closed: boolean;
  leases: FsWorkLease[];
}

const fileOpScopes = new WeakMap<Response, FileOpScope>();

function fileOpScopeOf(res: Response): FileOpScope {
  const existing = fileOpScopes.get(res);
  if (existing) return existing;
  const scope: FileOpScope = { active: 0, closed: res.writableFinished || res.destroyed, leases: [] };
  fileOpScopes.set(res, scope);
  res.once('close', () => {
    scope.closed = true;
    settleFileOpScope(scope);
  });
  return scope;
}

function settleFileOpScope(scope: FileOpScope): void {
  if (!scope.closed || scope.active > 0) return;
  for (const lease of scope.leases.splice(0)) lease.release();
}

function holdFsWork(res: Response, lease: FsWorkLease): void {
  const scope = fileOpScopeOf(res);
  scope.leases.push(lease);
  settleFileOpScope(scope);
}

/**
 * The refusal for a directory fenced since this request's file operation was
 * admitted, or null. Work with more than one step asks before each one.
 */
function fileOpRecheck(res: Response): { message: string } | null {
  for (const lease of fileOpScopes.get(res)?.leases ?? []) {
    const refusal = lease.recheck();
    if (refusal) return refusal;
  }
  return null;
}

/**
 * End a request whose file operation a restore fence cut off. The connection is
 * closed rather than answered, because the handler is still running and may
 * answer or stream on its own; a retry is refused with the fence's reason.
 */
function cutOffFileOp(res: Response): void {
  res.destroy();
}

/**
 * Whether this request's response is gone: closed by the client, or cut off by
 * a restore fence while the handler was still waiting on a source. A source
 * opened after that has no one to stream to, and the response's close event has
 * already fired, so the handler checks this after each wait and ends itself.
 */
function fileOpResponseGone(res: Response): boolean {
  return res.destroyed || fileOpScopes.get(res)?.closed === true;
}

/** From here the fence waits for this request's file operation instead of cutting it off: its write is under way. */
function stopCuttingOffFileOp(res: Response): void {
  for (const lease of fileOpScopes.get(res)?.leases ?? []) lease.setAbort(null);
}

/** Run a stack file route handler inside its request's file operation scope. */
function fileOp(
  handler: (req: Request, res: Response, next: NextFunction) => unknown,
): (req: Request, res: Response, next: NextFunction) => Promise<unknown> {
  return async (req, res, next) => {
    const scope = fileOpScopeOf(res);
    scope.active += 1;
    try {
      return await handler(req, res, next);
    } finally {
      scope.active -= 1;
      settleFileOpScope(scope);
    }
  };
}

/** Drop the cached root allowlist after a stack-source mutation that can change declared mounts. */
function afterStackMutation(req: Request, stackName: string): void {
  StackFileRootsService.invalidate(req.nodeId, stackName);
}

function logFileOperation(level: 'info' | 'warn', message: string, details: Record<string, unknown>): void {
  const cleaned = Object.fromEntries(
    Object.entries(details).map(([key, value]) => [key, sanitizeForLog(value)]),
  );
  const log = level === 'warn' ? console.warn : console.log;
  log(`[Files] ${message}`, cleaned);
}

function fsErrorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

function logFileDiag(message: string, details: Record<string, unknown>): void {
  if (DatabaseService.getInstance().getGlobalSettings().developer_mode !== '1') return;
  const cleaned = Object.fromEntries(
    Object.entries(details).map(([key, value]) => [key, sanitizeForLog(value)]),
  );
  console.debug(`[Files:diag] ${message}`, cleaned);
}

/**
 * Records one file-explorer op into the in-process metrics service. Always
 * called once per request from the route layer, regardless of success or
 * failure, so the counts in the `/api/file-explorer-metrics` snapshot stay
 * in step with the INFO log line emitted in the same handler.
 */
function recordFileOp(nodeId: number, op: FileExplorerOp, startedAt: number, ok: boolean): void {
  FileExplorerMetricsService.getInstance().record(nodeId, op, Date.now() - startedAt, ok);
}

/**
 * Emits the warn log, records the metric, and sends the JSON response for a
 * mutation rejected with a known error code (e.g. DIR_EXISTS, FILE_EXISTS,
 * PRECONDITION_FAILED). Centralizes the three-step shape so a future rejection
 * site cannot skip the metric and drift from the log.
 */
function rejectFileMutation(
  req: Request,
  res: Response,
  args: {
    op: FileExplorerOp;
    stack: string;
    path: string;
    startedAt: number;
    status: number;
    code: string;
    body: Record<string, unknown>;
  },
): Response {
  logFileOperation('warn', 'mutate rejected', {
    nodeId: req.nodeId,
    op: args.op,
    stack: args.stack,
    path: args.path,
    errorCode: args.code,
  });
  recordFileOp(req.nodeId, args.op, args.startedAt, false);
  return res.status(args.status).json({ ...args.body, code: args.code });
}

function isSafeUploadFilename(rawName: string): boolean {
  if (!rawName || rawName === '.' || rawName === '..') return false;
  if (rawName.includes('\0') || rawName.includes('/') || rawName.includes('\\')) return false;
  if (/^[a-zA-Z]:/.test(rawName) || path.isAbsolute(rawName)) return false;
  return path.basename(rawName) === rawName;
}

const DIR_LIST_LIMIT = 1000;

stacksRouter.get('/:stackName/file-roots', async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  try {
    const roots = await StackFileRootsService.getInstance(req.nodeId).listRoots(stackName);
    return res.json(roots);
  } catch (err: unknown) {
    return sendFsError(res, err, 'Failed to list file roots');
  }
});

stacksRouter.get('/:stackName/files', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (relPath !== '' && !isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'read');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('list start', { stackName, relPath, nodeId: req.nodeId, rootKind: root.kind });
  try {
    const result = await FileRootGateway.getInstance(req.nodeId).listDir(root, stackName, relPath, DIR_LIST_LIMIT);
    // Expose pagination context via headers; the JSON body stays
    // FileEntry[] for backward compatibility with any direct API caller.
    res.setHeader('X-Total-Count', String(result.total));
    res.setHeader('X-Returned-Count', String(result.entries.length));
    if (result.truncated) res.setHeader('X-Truncated', 'true');
    logFileDiag('list complete', {
      stackName,
      relPath,
      nodeId: req.nodeId,
      returned: result.entries.length,
      total: result.total,
      truncated: result.truncated,
      elapsedMs: Date.now() - startedAt,
    });
    recordFileOp(req.nodeId, 'list', startedAt, true);
    return res.json(result.entries);
  } catch (err: unknown) {
    logFileOperation('warn', 'list failed', { nodeId: req.nodeId, errorCode: fsErrorCode(err) });
    recordFileOp(req.nodeId, 'list', startedAt, false);
    return sendFsError(res, err, 'Failed to list directory');
  }
}));

stacksRouter.get('/:stackName/files/content', fileOp(async (req: Request, res: Response) => {
  const relPath = getRelPath(req);
  const stackName = req.params.stackName as string;
  const baseDir = FileSystemService.getInstance(req.nodeId).getBaseDir();
  if (!(await admitsHubBlueprintMarkerRead(req, relPath, baseDir, stackName)) && !requireUserSession(req, res)) return;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  if (!relPath) return res.status(400).json({ error: 'path query parameter is required', code: 'INVALID_PATH' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const forceText = req.query.force === 'text';
  const root = await resolveRootForOp(req, res, stackName, 'read');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('read start', { stackName, relPath, nodeId: req.nodeId, forceText, rootKind: root.kind });
  try {
    const result = await FileRootGateway.getInstance(req.nodeId).read(root, stackName, relPath, forceText);
    // ETag carries the opaque version token the matching PUT compares. For fs
    // roots it is the weak ETag over the integer mtimeMs (unchanged); for helper
    // roots it is a composite token. The body also carries `version` so the
    // client round-trips it verbatim as If-Match.
    res.setHeader('ETag', result.version);
    logFileDiag('read complete', {
      stackName,
      relPath,
      nodeId: req.nodeId,
      binary: result.binary,
      oversized: result.oversized,
      size: result.size,
      elapsedMs: Date.now() - startedAt,
    });
    recordFileOp(req.nodeId, 'read', startedAt, true);
    return res.json(result);
  } catch (err: unknown) {
    logFileOperation('warn', 'read failed', { nodeId: req.nodeId, errorCode: fsErrorCode(err) });
    recordFileOp(req.nodeId, 'read', startedAt, false);
    return sendFsError(res, err, 'Failed to read file');
  }
}));

stacksRouter.get('/:stackName/files/download', fileOp(async (req: Request, res: Response) => {
  if (!requireUserSession(req, res)) return;
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (!relPath) return res.status(400).json({ error: 'path query parameter is required', code: 'INVALID_PATH' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'read');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('download start', { stackName, relPath, nodeId: req.nodeId, rootKind: root.kind });
  try {
    const result = await FileRootGateway.getInstance(req.nodeId).download(root, stackName, relPath);
    // The response closed (a client gone, or a restore fence's cut-off) while
    // the source was being opened: nothing will read it, so it is closed here.
    if (fileOpResponseGone(res)) {
      if (result.kind !== 'buffer') result.stream.destroy();
      recordFileOp(req.nodeId, 'download', startedAt, false);
      return;
    }
    const setDownloadHeaders = (filename: string, size: number, mime: string): void => {
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', size);
      const encodedFilename = encodeURIComponent(filename);
      const safeFilename = filename.replace(/[\\"]/g, '');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`);
    };
    // Helper-backed (named-volume) downloads come back as a bounded buffer; send
    // it directly rather than through the file-stream lifecycle below.
    if (result.kind === 'buffer') {
      setDownloadHeaders(result.filename, result.size, 'application/octet-stream');
      recordFileOp(req.nodeId, 'download', startedAt, true);
      return res.end(result.buffer);
    }
    setDownloadHeaders(result.filename, result.size, result.mime);
    // Track download completion off both the file stream's lifecycle and the
    // response close. Under the in-process supertest transport, request close
    // events can race ahead of normal stream completion. End/error are the
    // durable source signals; a close (source or response) counts as success
    // only when the stream reports it read the full file, and as an abort
    // otherwise.
    let downloadRecorded = false;
    const streamWithBytes = result.stream as typeof result.stream & { bytesRead?: number };
    const hasReadFullFile = (): boolean => (
      result.size === 0 ||
      (typeof streamWithBytes.bytesRead === 'number' && streamWithBytes.bytesRead >= result.size)
    );
    let abortCleanupHandle: NodeJS.Immediate | null = null;
    const clearAbortCleanup = (): void => {
      if (!abortCleanupHandle) return;
      clearImmediate(abortCleanupHandle);
      abortCleanupHandle = null;
    };
    const recordDownloadOnce = (ok: boolean): void => {
      if (downloadRecorded) return;
      downloadRecorded = true;
      clearAbortCleanup();
      recordFileOp(req.nodeId, 'download', startedAt, ok);
    };
    result.stream.on('error', (streamErr) => {
      console.error('[files] stream error:', sanitizeForLog(getErrorMessage(streamErr, 'unknown')));
      if (!res.headersSent) {
        res.removeHeader('Content-Length');
        res.status(500).end();
      } else {
        res.destroy();
      }
      recordDownloadOnce(false);
    });
    result.stream.on('end', () => recordDownloadOnce(hasReadFullFile()));
    result.stream.on('close', () => recordDownloadOnce(hasReadFullFile()));
    res.on('close', () => {
      if (downloadRecorded) return;
      // This op measures a server-side file read, so once the source has
      // streamed the whole file a response close is a successful completion.
      // Record it here rather than waiting on the source stream's end/close,
      // which can be dropped once the response consumer is gone, leaving the
      // op unrecorded.
      if (hasReadFullFile()) { recordDownloadOnce(true); return; }
      // Otherwise response close is an abort signal. It can beat the source
      // stream's final events in the in-process test transport, so give a
      // same-turn clean source completion a chance to win before cleanup.
      abortCleanupHandle = setImmediate(() => {
        abortCleanupHandle = null;
        if (downloadRecorded) return;
        if (hasReadFullFile()) { recordDownloadOnce(true); return; }
        recordDownloadOnce(false);
        result.stream.destroy();
      });
      abortCleanupHandle.unref?.();
    });
    logFileDiag('download stream opened', { stackName, relPath, nodeId: req.nodeId, size: result.size, elapsedMs: Date.now() - startedAt });
    result.stream.pipe(res);
    return;
  } catch (err: unknown) {
    logFileOperation('warn', 'download failed', { nodeId: req.nodeId, errorCode: fsErrorCode(err) });
    recordFileOp(req.nodeId, 'download', startedAt, false);
    return sendFsError(res, err, 'Failed to download file');
  }
}));

type UploadStartedReq = Request & { _fileUploadStartedAt?: number; _fileUploadRoot?: StackFileRoot };

stacksRouter.post(
  '/:stackName/files/upload',
  // Authorize BEFORE multer touches the body, so an unauthorized caller or a
  // read-only/non-existent root is rejected without ever spooling a temp file.
  // The resolved root is stashed for the handler so it is not resolved twice.
  fileOp(async (req: Request, res: Response, next: NextFunction) => {
    const stackName = req.params.stackName as string;
    if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
    // Until the body has arrived the upload writes nothing in the directory, so a
    // fence cuts it off instead of waiting on a slow client.
    const root = await resolveRootForOp(req, res, stackName, 'write', { cutOffable: true });
    if (!root) return;
    (req as UploadStartedReq)._fileUploadRoot = root;
    next();
  }),
  (req: Request, res: Response, next: NextFunction) => {
    // Capture the time the upload entered the route so every downstream
    // metric reports the same latency window: the body-transfer +
    // parser-buffer time on success, plus the multer rejection branches
    // below. Reading a fresh Date.now() after multer would hide the
    // multipart upload's network and buffering cost from the histogram.
    const startedAt = Date.now();
    (req as UploadStartedReq)._fileUploadStartedAt = startedAt;
    upload.single('file')(req, res, (err) => {
      if (err && (err as multer.MulterError).code === 'LIMIT_FILE_SIZE') {
        logFileOperation('warn', 'mutate rejected', {
          nodeId: req.nodeId,
          op: 'upload',
          stack: req.params.stackName,
          errorCode: 'TOO_LARGE',
        });
        recordFileOp(req.nodeId, 'upload', startedAt, false);
        // diskStorage may have spooled a partial file before the limit fired.
        void cleanupUploadTemp(req).finally(() =>
          res.status(413).json({ error: 'File exceeds 25 MB limit', code: 'TOO_LARGE' }),
        );
        return;
      }
      if (err) {
        logFileOperation('warn', 'upload failed', {
          nodeId: req.nodeId,
          op: 'upload',
          stack: req.params.stackName,
          errorCode: 'MULTER_ERROR',
        });
        recordFileOp(req.nodeId, 'upload', startedAt, false);
        void cleanupUploadTemp(req).finally(() => res.status(500).json({ error: 'Upload failed' }));
        return;
      }
      next();
    });
  },
  fileOp(async (req: Request, res: Response) => {
    const stackName = req.params.stackName as string;
    // The pre-multer middleware already authorized and resolved the root.
    const root = (req as UploadStartedReq)._fileUploadRoot;
    if (!root) {
      await cleanupUploadTemp(req);
      return res.status(500).json({ error: 'Upload failed' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }
    const relPath = getRelPath(req);
    if (relPath !== '' && !isValidRelativeStackPath(relPath)) {
      await cleanupUploadTemp(req);
      return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
    }
    const originalName = req.file.originalname;
    if (!isSafeUploadFilename(originalName)) {
      await cleanupUploadTemp(req);
      return res.status(400).json({ error: 'Invalid filename' });
    }
    const targetRelPath = relPath ? `${relPath}/${originalName}` : originalName;
    if (rejectIfStackOpBlocksRootTrustFileWrite(req, res, stackName, targetRelPath, root)) {
      await cleanupUploadTemp(req);
      return;
    }
    const overwrite = String(req.query.overwrite) === '1';
    // The multer wrapper stashed the route-entry timestamp on the request so
    // the success path and the rejection paths share one window. Fall back to
    // Date.now() defensively in case the wrapper was bypassed in a test.
    const startedAt = (req as UploadStartedReq)._fileUploadStartedAt ?? Date.now();
    logFileDiag('upload start', { stackName, relPath: targetRelPath, nodeId: req.nodeId, size: req.file.size, overwrite });
    // From here the upload writes, so a fence waits for it; one recorded while
    // the body was arriving is refused here instead of written under. A response
    // that has already closed (a fence cut the upload off, or the client went
    // away) has released its fence registration, so nothing is written for it.
    stopCuttingOffFileOp(res);
    if (fileOpScopes.get(res)?.closed) {
      recordFileOp(req.nodeId, 'upload', startedAt, false);
      await cleanupUploadTemp(req);
      return;
    }
    const fenced = fileOpRecheck(res);
    if (fenced) {
      recordFileOp(req.nodeId, 'upload', startedAt, false);
      await cleanupUploadTemp(req);
      return res.status(409).json({ error: fenced.message, code: DATA_RESTORE_FENCE_CODE });
    }
    try {
      const gateway = FileRootGateway.getInstance(req.nodeId);
      const existing = await gateway.pathKind(root, stackName, targetRelPath);
      if (existing === 'directory') {
        // A directory can never be replaced by an upload; surface a distinct code
        // so the UI does not offer a useless "Replace" button.
        return rejectFileMutation(req, res, {
          op: 'upload',
          stack: stackName,
          path: targetRelPath,
          startedAt,
          status: 409,
          code: 'DIR_EXISTS',
          body: {
            error: `A folder named ${originalName} already exists in this folder. Rename the upload or remove the folder first.`,
          },
        });
      }
      if (existing === 'file' && !overwrite) {
        // Real FS work ran (pathKind) and the operator was rejected; surface
        // the conflict in metrics so a node with a hot overwrite-confirm
        // pattern shows up in the snapshot rather than disappearing.
        return rejectFileMutation(req, res, {
          op: 'upload',
          stack: stackName,
          path: targetRelPath,
          startedAt,
          status: 409,
          code: 'FILE_EXISTS',
          body: {
            error: `${originalName} already exists in this folder. Confirm to replace.`,
          },
        });
      }
      // Canonical js/path-injection barrier: the spool path is multer-generated
      // within UPLOAD_TMP_DIR (a random filename), but static analysis taints
      // req.file.*; confirm containment so the value handed to the gateway and
      // FileSystemService streaming sinks is credited as safe.
      const spoolBase = path.resolve(UPLOAD_TMP_DIR);
      const tempPath = path.resolve(req.file.path);
      if (!tempPath.startsWith(spoolBase + path.sep)) {
        return res.status(400).json({ error: 'Upload failed' });
      }
      // Copy the spooled temp file into place (the spool survives; the finally
      // removes it). The atomic exclusive create for the non-overwrite case means
      // a file created by another writer after the pathKind check above is not
      // silently clobbered (a race surfaces as FILE_EXISTS -> 409, same as the
      // pre-emptive check). overwrite=true intentionally allows the clobber.
      await gateway.writeFromTemp(root, stackName, targetRelPath, tempPath, !overwrite);
      afterStackMutation(req, stackName);
      logFileOperation('info', 'mutate', {
        nodeId: req.nodeId,
        op: 'upload',
        stack: stackName,
        path: targetRelPath,
        bytes: req.file.size,
        overwrite,
        rootKind: root.kind,
        backend: root.backend,
      });
      logFileDiag('upload timing', { stackName, relPath: targetRelPath, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
      recordFileOp(req.nodeId, 'upload', startedAt, true);
      FileExplorerMetricsService.getInstance().recordUploadBytes(req.nodeId, req.file.size);
      return res.status(204).send();
    } catch (err: unknown) {
      logFileOperation('warn', 'upload failed', {
        nodeId: req.nodeId,
        op: 'upload',
        stack: stackName,
        path: targetRelPath,
        errorCode: fsErrorCode(err),
      });
      recordFileOp(req.nodeId, 'upload', startedAt, false);
      return sendFsError(res, err, 'Failed to upload file', { notFoundMessage: 'Target directory not found' });
    } finally {
      // writeFromTemp streams (copies) the spool into place, so the temp file
      // always remains and must be removed on every exit (success, conflict, error).
      await cleanupUploadTemp(req);
    }
  }),
);

stacksRouter.put('/:stackName/files/content', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (!relPath) return res.status(400).json({ error: 'path query parameter is required', code: 'INVALID_PATH' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const { content } = req.body as { content?: unknown };
  if (typeof content !== 'string') {
    return res.status(400).json({ error: '"content" must be a string' });
  }
  const expectedVersion = req.header('if-match') || undefined;
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  if (rejectIfStackOpBlocksRootTrustFileWrite(req, res, stackName, relPath, root)) return;
  const startedAt = Date.now();
  logFileDiag('write start', { stackName, relPath, nodeId: req.nodeId, bytes: Buffer.byteLength(content, 'utf-8'), hasIfMatch: expectedVersion !== undefined, rootKind: root.kind });
  try {
    const result = await FileRootGateway.getInstance(req.nodeId).writeIfUnchanged(root, stackName, relPath, content, expectedVersion);
    if (!result.ok) {
      // Stale version: surface the current content + token so the client can
      // show a "file changed elsewhere" diff and retry with the fresh version.
      // Real work ran (the if-unchanged compare); record the attempted-and-
      // rejected write so concurrent-edit patterns show in the snapshot.
      res.setHeader('ETag', result.currentVersion);
      return rejectFileMutation(req, res, {
        op: 'write',
        stack: stackName,
        path: relPath,
        startedAt,
        status: 412,
        code: 'PRECONDITION_FAILED',
        body: {
          error: 'File has been modified since you last read it. Reload to see the current version.',
          currentMtimeMs: result.currentMtimeMs,
          currentContent: result.currentContent,
          currentVersion: result.currentVersion,
        },
      });
    }
    res.setHeader('ETag', result.version);
    afterStackMutation(req, stackName);
    logFileOperation('info', 'mutate', {
      nodeId: req.nodeId,
      op: 'write',
      stack: stackName,
      path: relPath,
      bytes: Buffer.byteLength(content, 'utf-8'),
      rootKind: root.kind,
      backend: root.backend,
    });
    logFileDiag('write timing', { stackName, relPath, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'write', startedAt, true);
    return res.status(204).send();
  } catch (err: unknown) {
    logFileOperation('warn', 'write failed', {
      nodeId: req.nodeId,
      op: 'write',
      stack: stackName,
      path: relPath,
      errorCode: fsErrorCode(err),
    });
    recordFileOp(req.nodeId, 'write', startedAt, false);
    return sendFsError(res, err, 'Failed to write file');
  }
}));

stacksRouter.delete('/:stackName/files', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (relPath === '') return res.status(400).json({ error: 'Path is required for delete' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const recursive = req.query.recursive === '1';
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('delete start', { stackName, relPath, recursive, nodeId: req.nodeId, rootKind: root.kind });
  try {
    await FileRootGateway.getInstance(req.nodeId).deletePath(root, stackName, relPath, recursive);
    afterStackMutation(req, stackName);
    logFileOperation('info', 'mutate', {
      nodeId: req.nodeId,
      op: 'delete',
      stack: stackName,
      path: relPath,
      recursive,
      rootKind: root.kind,
      backend: root.backend,
    });
    logFileDiag('delete timing', { stackName, relPath, recursive, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'delete', startedAt, true);
    return res.status(204).send();
  } catch (err: unknown) {
    logFileOperation('warn', 'delete failed', {
      nodeId: req.nodeId,
      op: 'delete',
      stack: stackName,
      path: relPath,
      recursive,
      errorCode: fsErrorCode(err),
    });
    recordFileOp(req.nodeId, 'delete', startedAt, false);
    return sendFsError(res, err, 'Failed to delete path');
  }
}));

stacksRouter.post('/:stackName/files/folder', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (relPath === '') return res.status(400).json({ error: 'Path is required to create a folder' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('mkdir start', { stackName, relPath, nodeId: req.nodeId, rootKind: root.kind });
  try {
    await FileRootGateway.getInstance(req.nodeId).mkdir(root, stackName, relPath);
    afterStackMutation(req, stackName);
    logFileOperation('info', 'mutate', {
      nodeId: req.nodeId,
      op: 'mkdir',
      stack: stackName,
      path: relPath,
      rootKind: root.kind,
      backend: root.backend,
    });
    logFileDiag('mkdir timing', { stackName, relPath, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'mkdir', startedAt, true);
    return res.status(204).send();
  } catch (err: unknown) {
    logFileOperation('warn', 'mkdir failed', {
      nodeId: req.nodeId,
      op: 'mkdir',
      stack: stackName,
      path: relPath,
      errorCode: fsErrorCode(err),
    });
    recordFileOp(req.nodeId, 'mkdir', startedAt, false);
    return sendFsError(res, err, 'Failed to create folder');
  }
}));

stacksRouter.patch('/:stackName/files/rename', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const { from, to } = req.body as { from?: unknown; to?: unknown };
  if (typeof from !== 'string' || !from) {
    return res.status(400).json({ error: '"from" must be a non-empty string' });
  }
  if (typeof to !== 'string' || !to) {
    return res.status(400).json({ error: '"to" must be a non-empty string' });
  }
  if (!isValidRelativeStackPath(from)) {
    return res.status(400).json({ error: 'Invalid source path', code: 'INVALID_PATH' });
  }
  if (!isValidRelativeStackPath(to)) {
    return res.status(400).json({ error: 'Invalid destination path', code: 'INVALID_PATH' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('rename start', { stackName, from, to, nodeId: req.nodeId, rootKind: root.kind });
  try {
    await FileRootGateway.getInstance(req.nodeId).rename(root, stackName, from, to);
    afterStackMutation(req, stackName);
    logFileOperation('info', 'mutate', {
      nodeId: req.nodeId,
      op: 'rename',
      stack: stackName,
      path: from,
      toPath: to,
      rootKind: root.kind,
      backend: root.backend,
    });
    logFileDiag('rename timing', { stackName, from, to, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'rename', startedAt, true);
    return res.status(204).send();
  } catch (err: unknown) {
    logFileOperation('warn', 'rename failed', {
      nodeId: req.nodeId,
      op: 'rename',
      stack: stackName,
      path: from,
      toPath: to,
      errorCode: fsErrorCode(err),
    });
    recordFileOp(req.nodeId, 'rename', startedAt, false);
    return sendFsError(res, err, 'Failed to rename');
  }
}));

stacksRouter.post('/:stackName/files/copy', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const { from, to } = req.body as { from?: unknown; to?: unknown };
  if (typeof from !== 'string' || !from) {
    return res.status(400).json({ error: '"from" must be a non-empty string' });
  }
  if (typeof to !== 'string' || !to) {
    return res.status(400).json({ error: '"to" must be a non-empty string' });
  }
  if (!isValidRelativeStackPath(from)) {
    return res.status(400).json({ error: 'Invalid source path', code: 'INVALID_PATH' });
  }
  if (!isValidRelativeStackPath(to)) {
    return res.status(400).json({ error: 'Invalid destination path', code: 'INVALID_PATH' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('copy start', { stackName, from, to, nodeId: req.nodeId, rootKind: root.kind });
  try {
    await FileRootGateway.getInstance(req.nodeId).copy(root, stackName, from, to);
    afterStackMutation(req, stackName);
    logFileOperation('info', 'mutate', {
      nodeId: req.nodeId,
      op: 'copy',
      stack: stackName,
      path: from,
      toPath: to,
      rootKind: root.kind,
      backend: root.backend,
    });
    logFileDiag('copy timing', { stackName, from, to, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'copy', startedAt, true);
    return res.status(204).send();
  } catch (err: unknown) {
    logFileOperation('warn', 'copy failed', {
      nodeId: req.nodeId,
      op: 'copy',
      stack: stackName,
      path: from,
      toPath: to,
      errorCode: fsErrorCode(err),
    });
    recordFileOp(req.nodeId, 'copy', startedAt, false);
    return sendFsError(res, err, 'Failed to copy');
  }
}));

// ── Bulk file operations (delete / move / download) ─────────────────────────

const MAX_BULK = 100; // selected paths accepted per bulk request
const MAX_ARCHIVE_ENTRIES = 5000; // files packed into one bulk-download archive
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024; // 1 GiB uncompressed cap

/**
 * Helper-backed named volumes are Linux containers (case-sensitive). Filesystem
 * roots follow the host: Windows/macOS fold case, Linux does not.
 */
function rootCaseSensitive(root: StackFileRoot): boolean {
  if (root.backend === 'helper') return true;
  return process.platform !== 'win32' && process.platform !== 'darwin';
}

/** Validate a bulk path array; sends the 400 and returns null on any problem. */
function parseBulkPaths(value: unknown, res: Response): string[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    res.status(400).json({ error: 'A non-empty list of paths is required' });
    return null;
  }
  if (value.length > MAX_BULK) {
    res.status(400).json({ error: `Select at most ${MAX_BULK} items at once`, code: 'TOO_MANY' });
    return null;
  }
  const out: string[] = [];
  for (const p of value) {
    if (typeof p !== 'string' || p === '' || !isValidRelativeStackPath(p)) {
      res.status(400).json({ error: 'Invalid path in selection', code: 'INVALID_PATH' satisfies FsErrorCode });
      return null;
    }
    out.push(p);
  }
  return out;
}

/** A clean per-item failure message for a bulk result, mapping the opaque
 *  filesystem codes that carry no friendly message of their own. */
function bulkItemError(err: unknown): string {
  const e = err as Error & { code?: string };
  switch (e.code) {
    case 'EXDEV': return 'Cannot move across a storage boundary';
    case 'EEXIST': return 'A file or folder with that name already exists';
    case 'ENOENT': return 'No longer exists';
    case 'EISDIR': case 'ENOTDIR': return 'Path type changed';
    default: return e.message || e.code || 'Operation failed';
  }
}

function archiveTooLargeError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'ARCHIVE_TOO_LARGE' });
}

/**
 * Walk the normalized selection and return every file to pack, enforcing the
 * entry and byte caps. Throws ARCHIVE_TOO_LARGE if either cap is exceeded (or an
 * fs directory listing is truncated), so the caller can 413 before any archive
 * byte is streamed. File sizes come from listDir; every directory is stat-ed once
 * (the walk recurses into each), but individual files in a listing are not re-stat-ed.
 */
async function enumerateArchiveFiles(
  gateway: FileRootGateway,
  root: StackFileRoot,
  stackName: string,
  selection: string[],
): Promise<string[]> {
  const files: string[] = [];
  let totalBytes = 0;
  const addFile = (relPath: string, size: number): void => {
    files.push(relPath);
    totalBytes += size;
    if (files.length > MAX_ARCHIVE_ENTRIES) throw archiveTooLargeError('The selection has too many files to download');
    if (totalBytes > MAX_ARCHIVE_BYTES) throw archiveTooLargeError('The selection is too large to download');
  };
  const visit = async (relPath: string): Promise<void> => {
    const st = await gateway.stat(root, stackName, relPath);
    if (st.type !== 'directory') {
      gateway.assertArchivable(root, relPath, st);
      addFile(relPath, st.size);
      return;
    }
    // Request one over the remaining budget so a directory that would push us one
    // entry past the cap is detected: the overflow entry reaches addFile (which
    // throws on >), or for larger directories the fs listing reports truncated.
    const remaining = MAX_ARCHIVE_ENTRIES - files.length + 1;
    const { entries, truncated } = await gateway.listDir(root, stackName, relPath, remaining);
    if (truncated) throw archiveTooLargeError('A selected folder has too many files to download');
    for (const entry of entries) {
      const childRel = `${relPath}/${entry.name}`;
      if (entry.type === 'directory') await visit(childRel);
      else {
        gateway.assertArchivable(root, childRel, entry);
        addFile(childRel, entry.size);
      }
    }
  };
  for (const p of selection) await visit(p);
  return files;
}

stacksRouter.post('/:stackName/files/bulk-delete', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const parsed = parseBulkPaths((req.body as { paths?: unknown }).paths, res);
  if (!parsed) return;
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  const normalized = normalizeBulkPaths(parsed, rootCaseSensitive(root));
  const gateway = FileRootGateway.getInstance(req.nodeId);
  const deleted: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const relPath of normalized) {
    const startedAt = Date.now();
    // A directory fenced while the earlier items ran stops the rest.
    const fenced = fileOpRecheck(res);
    if (fenced) {
      failed.push({ path: relPath, error: fenced.message });
      continue;
    }
    try {
      await gateway.deletePath(root, stackName, relPath, true);
      deleted.push(relPath);
      recordFileOp(req.nodeId, 'delete', startedAt, true);
    } catch (err: unknown) {
      failed.push({ path: relPath, error: bulkItemError(err) });
      recordFileOp(req.nodeId, 'delete', startedAt, false);
    }
  }
  // Partial-success: invalidate the roots cache if anything actually changed.
  if (deleted.length > 0) afterStackMutation(req, stackName);
  logFileOperation('info', 'mutate', { nodeId: req.nodeId, op: 'bulkDelete', stack: stackName, deleted: deleted.length, failed: failed.length, rootKind: root.kind, backend: root.backend });
  return res.json({ deleted, failed });
}));

stacksRouter.post('/:stackName/files/bulk-move', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const body = req.body as { from?: unknown; toDir?: unknown };
  const parsed = parseBulkPaths(body.from, res);
  if (!parsed) return;
  if (typeof body.toDir !== 'string') {
    return res.status(400).json({ error: '"toDir" must be a string (use "" for the root)' });
  }
  const toDir = body.toDir;
  if (toDir !== '' && !isValidRelativeStackPath(toDir)) {
    return res.status(400).json({ error: 'Invalid destination', code: 'INVALID_PATH' satisfies FsErrorCode });
  }
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  const caseSensitive = rootCaseSensitive(root);
  const normalized = normalizeBulkPaths(parsed, caseSensitive);
  // Reject the whole request if the destination is one of the moved folders or
  // sits inside one (which would move a folder into its own subtree).
  if (destWithinAnySource(toDir, normalized, caseSensitive)) {
    return res.status(400).json({ error: 'Cannot move the selection into itself', code: 'INVALID_PATH' satisfies FsErrorCode });
  }
  const gateway = FileRootGateway.getInstance(req.nodeId);
  const moved: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const fromRel of normalized) {
    const startedAt = Date.now();
    const name = fromRel.split('/').pop() as string;
    const toRel = toDir ? `${toDir}/${name}` : name;
    // A directory fenced while the earlier items ran stops the rest.
    const fenced = fileOpRecheck(res);
    if (fenced) {
      failed.push({ path: fromRel, error: fenced.message });
      continue;
    }
    try {
      await gateway.rename(root, stackName, fromRel, toRel);
      moved.push(fromRel);
      recordFileOp(req.nodeId, 'rename', startedAt, true);
    } catch (err: unknown) {
      failed.push({ path: fromRel, error: bulkItemError(err) });
      recordFileOp(req.nodeId, 'rename', startedAt, false);
    }
  }
  if (moved.length > 0) afterStackMutation(req, stackName);
  logFileOperation('info', 'mutate', { nodeId: req.nodeId, op: 'bulkMove', stack: stackName, moved: moved.length, failed: failed.length, rootKind: root.kind, backend: root.backend });
  return res.json({ moved, failed });
}));

stacksRouter.get('/:stackName/files/bulk-download', fileOp(async (req: Request, res: Response) => {
  if (!requireUserSession(req, res)) return;
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  const raw = req.query.path;
  const list = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
  const parsed = parseBulkPaths(list, res);
  if (!parsed) return;
  const root = await resolveRootForOp(req, res, stackName, 'read');
  if (!root) return;
  const gateway = FileRootGateway.getInstance(req.nodeId);
  const normalized = normalizeBulkPaths(parsed, rootCaseSensitive(root));
  const startedAt = Date.now();

  // Prewalk + cap enforcement BEFORE any response header is sent, so a too-large
  // selection fails as a clean 413 rather than a truncated archive.
  let files: string[];
  try {
    files = await enumerateArchiveFiles(gateway, root, stackName, normalized);
  } catch (err: unknown) {
    recordFileOp(req.nodeId, 'download', startedAt, false);
    const code = (err as { code?: string }).code;
    if (code === 'ARCHIVE_TOO_LARGE') {
      return res.status(413).json({ error: (err as Error).message, code: 'TOO_LARGE' });
    }
    if (code === 'ARCHIVE_UNSUPPORTED') {
      return res.status(400).json({ error: (err as Error).message, code: 'UNSUPPORTED' });
    }
    return sendFsError(res, err, 'Failed to prepare download');
  }
  if (files.length === 0) {
    recordFileOp(req.nodeId, 'download', startedAt, false);
    return res.status(404).json({ error: 'Nothing to download', code: 'NOT_FOUND' satisfies FsErrorCode });
  }
  // The response closed during the prewalk (a client gone, or a restore
  // fence's cut-off): its close event has fired, so no archive is started.
  if (fileOpResponseGone(res)) {
    recordFileOp(req.nodeId, 'download', startedAt, false);
    return;
  }

  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${stackName}-files.tar.gz"`);
  const pack = tar.pack();
  const gzip = zlib.createGzip();
  const onStreamError = (err: Error): void => {
    logFileOperation('warn', 'bulk download stream error', { nodeId: req.nodeId, stack: stackName, errorCode: fsErrorCode(err) });
    if (!res.writableEnded) res.destroy();
  };
  pack.on('error', onStreamError);
  gzip.on('error', onStreamError);
  // If the client aborts mid-download, or a restore fence cuts the request off,
  // stop fetching the remaining files (each helper-volume read is a container
  // exec) instead of streaming into a dead pipe. An entry being written when it
  // happens is settled here, because a destroyed pack never calls it back, and
  // its source is closed.
  let aborted = false;
  let abortEntry: (() => void) | null = null;
  res.on('close', () => {
    if (!res.writableEnded) {
      aborted = true;
      pack.destroy();
      abortEntry?.();
    }
  });
  pack.pipe(gzip).pipe(res);

  try {
    for (const relPath of files) {
      if (aborted) break;
      const dl = await gateway.download(root, stackName, relPath);
      if (aborted) {
        if (dl.kind !== 'buffer') dl.stream.destroy();
        break;
      }
      await new Promise<void>((resolve, reject) => {
        abortEntry = () => {
          if (dl.kind !== 'buffer') dl.stream.destroy();
          resolve();
        };
        if (dl.kind === 'buffer') {
          pack.entry({ name: relPath }, dl.buffer, (err) => (err ? reject(err) : resolve()));
        } else {
          const entry = pack.entry({ name: relPath, size: dl.size }, (err) => (err ? reject(err) : resolve()));
          dl.stream.on('error', reject);
          entry.on('error', reject);
          dl.stream.pipe(entry);
        }
      }).finally(() => { abortEntry = null; });
    }
    if (aborted) {
      recordFileOp(req.nodeId, 'download', startedAt, false);
      return;
    }
    pack.finalize();
    recordFileOp(req.nodeId, 'download', startedAt, true);
  } catch (err: unknown) {
    // Headers are already sent, so surface the failure by tearing the stream
    // down rather than trying to change the status.
    logFileOperation('warn', 'bulk download failed mid-stream', { nodeId: req.nodeId, stack: stackName, errorCode: fsErrorCode(err) });
    recordFileOp(req.nodeId, 'download', startedAt, false);
    pack.destroy();
    if (!res.writableEnded) res.destroy();
  }
}));

stacksRouter.get('/:stackName/files/permissions', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (!relPath) return res.status(400).json({ error: 'path query parameter is required', code: 'INVALID_PATH' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'read');
  if (!root) return;
  const startedAt = Date.now();
  logFileDiag('permissions read start', { stackName, relPath, nodeId: req.nodeId, rootKind: root.kind });
  try {
    const result = await FileRootGateway.getInstance(req.nodeId).getMode(root, stackName, relPath);
    logFileDiag('permissions read complete', { stackName, relPath, nodeId: req.nodeId, mode: result.octal, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'permissionsRead', startedAt, true);
    return res.json(result);
  } catch (err: unknown) {
    logFileOperation('warn', 'permissions read failed', { nodeId: req.nodeId, errorCode: fsErrorCode(err) });
    recordFileOp(req.nodeId, 'permissionsRead', startedAt, false);
    return sendFsError(res, err, 'Failed to read permissions');
  }
}));

stacksRouter.put('/:stackName/files/permissions', fileOp(async (req: Request, res: Response) => {
  const stackName = req.params.stackName as string;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const relPath = getRelPath(req);
  if (!relPath) return res.status(400).json({ error: 'path query parameter is required', code: 'INVALID_PATH' });
  if (!isValidRelativeStackPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path', code: 'INVALID_PATH' });
  }
  const { mode } = req.body as { mode?: unknown };
  if (typeof mode !== 'number') {
    return res.status(400).json({ error: '"mode" must be a number' });
  }
  const root = await resolveRootForOp(req, res, stackName, 'write');
  if (!root) return;
  if (rejectIfStackOpBlocksRootTrustFileWrite(req, res, stackName, relPath, root)) return;
  const startedAt = Date.now();
  logFileDiag('chmod start', { stackName, relPath, nodeId: req.nodeId, mode, rootKind: root.kind });
  try {
    await FileRootGateway.getInstance(req.nodeId).chmod(root, stackName, relPath, mode);
    afterStackMutation(req, stackName);
    logFileOperation('info', 'mutate', {
      nodeId: req.nodeId,
      op: 'chmod',
      stack: stackName,
      path: relPath,
      mode: mode.toString(8).padStart(3, '0'),
      rootKind: root.kind,
      backend: root.backend,
    });
    logFileDiag('chmod timing', { stackName, relPath, nodeId: req.nodeId, elapsedMs: Date.now() - startedAt });
    recordFileOp(req.nodeId, 'chmod', startedAt, true);
    return res.status(204).send();
  } catch (err: unknown) {
    logFileOperation('warn', 'chmod failed', {
      nodeId: req.nodeId,
      op: 'chmod',
      stack: stackName,
      path: relPath,
      mode: mode.toString(8).padStart(3, '0'),
      errorCode: fsErrorCode(err),
    });
    recordFileOp(req.nodeId, 'chmod', startedAt, false);
    return sendFsError(res, err, 'Failed to set permissions');
  }
}));

