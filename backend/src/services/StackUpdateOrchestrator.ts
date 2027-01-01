import { isDeepStrictEqual } from 'util';
import WebSocket from 'ws';
import { DOCKER_ENDPOINT_PROTECTED_CODE, isDockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { isPreStartHookContainer } from '../helpers/preStartHook';
import { isSecretVolumeProtectedError } from '../helpers/secretVolume';
import DockerController from './DockerController';
import { ComposeProjectClaimError, ComposeService } from './ComposeService';
import { FileSystemService } from './FileSystemService';
import { HealthGateService } from './HealthGateService';
import { describeCapturedImage, inspectLocalImage, type CapturedImageTarget } from './capturedImageTarget';
import { AutoHealService } from './AutoHealService';
import { ImageUpdateService } from './ImageUpdateService';
import {
  ServiceUpdateRecoveryService,
  type ServiceReplicaSnapshot,
} from './ServiceUpdateRecoveryService';
import type { ServiceUpdateRecoveryRow } from './DatabaseService';
import { buildEffectiveServiceModel } from './effectiveServiceModel';
import { DriftLedgerService } from './DriftLedgerService';
import { MeshService } from './MeshService';
import { DatabaseService } from './DatabaseService';
import {
  enforcePolicyForCapturedImages,
  enforcePolicyForImageRefs,
  type EvaluatedCandidate,
  type PolicyEnforcementOptions,
  type PolicyEnforcementResult,
} from './PolicyEnforcement';
import {
  describePolicyBlock,
  PulledCandidateBlockedError,
  policyBlockPayload,
  verifyPulledCandidates,
} from '../helpers/policyGate';
import { parseImageRef, type ParsedRef } from './registry-api';
import { isIdOfImage, isImageId } from './imageReferenceKind';
import { IMAGE_ID_MISMATCH, type EvidenceGateDecision } from './securityEvidence';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { isSenchoRollbackHoldRef } from '../utils/senchoRollbackHold';
import type { EffectiveServiceSpec } from './effectiveServiceModel';
import {
  assertPolicyAllows,
  assertUpdatePolicyUnchanged,
  isUpdatePolicyRefusedError,
  UpdatePolicyChangedError,
  type UpdatePolicyResult,
  type UpdateTarget,
  type UpdateTrigger,
} from './updatePolicy';

export type { UpdateTarget, UpdateTrigger, UpdatePolicyResult } from './updatePolicy';

export interface UpdateOperationContext {
  nodeId: number;
  stackName: string;
  target: UpdateTarget;
  trigger: UpdateTrigger;
  actor: string | null;
}

/**
 * An update carries the one policy decision that authorizes it. The result is
 * branded, so it can only come from the policy module, and `execute` refuses
 * one that does not allow this exact stack, target and trigger.
 */
export type UpdateExecutionContext = UpdateOperationContext & { policy: UpdatePolicyResult };

export interface StackComposeOptions {
  atomic: boolean;
  terminalWs?: WebSocket | null;
  /**
   * Runs after the pull and before `up`. The update route passes the gate's
   * candidate verifier here so a tag that moved between the gate and the pull is
   * re-evaluated while the new image is local and not yet running.
   */
  verifyPulled?: () => Promise<void>;
}

export interface ServiceUpdateOptions {
  policyOptions: PolicyEnforcementOptions;
  terminalWs?: WebSocket | null;
  /** Restore only: binds the operation to a recovery snapshot. */
  recoveryId?: string;
}

export type OrchestratorResult =
  | { kind: 'stack_compose_done'; recoveryId: string | null; deployedGenerationId: string | null }
  | {
      kind: 'service_done';
      serviceName: string;
      healthGateId: string | null;
      observing: boolean;
      recoveryId: string | null;
      recoveryAvailable: boolean;
      previousImageId?: string | null;
      newImageId?: string | null;
      recheckWarning?: string;
    }
  | {
      kind: 'service_failed';
      code: string;
      error: string;
      serviceName?: string;
      mutationStage?: string;
      recoveryId?: string | null;
      /** The policy decision behind a `policy_blocked` refusal, for the block dialog. */
      policyBlock?: ReturnType<typeof policyBlockPayload>;
    };

function serviceFailed(
  code: string,
  error: string,
  extra?: {
    serviceName?: string;
    mutationStage?: string;
    recoveryId?: string | null;
    policyBlock?: ReturnType<typeof policyBlockPayload>;
  },
): Extract<OrchestratorResult, { kind: 'service_failed' }> {
  return { kind: 'service_failed', code, error, ...extra };
}

/** Shorten a local image id for activity copy (sha256:abcdef… → abcdef…). */
export function shortImageId(imageId: string | null | undefined): string | null {
  if (!imageId) return null;
  const bare = imageId.startsWith('sha256:') ? imageId.slice(7) : imageId;
  return bare.slice(0, 12);
}

/**
 * Post-mutation replica convergence rules shared by update and restore.
 * Requires the exact expected count of inspected running image ids and a
 * single shared image before success (independent of optional health gating).
 */
export function evaluateServiceReplicaConvergence(
  serviceName: string,
  expectedReplicas: number,
  ids: string[],
  inspectErrors: number,
):
  | { kind: 'converged'; imageId: string | null }
  | { kind: 'divergent'; error: string }
  | { kind: 'inspect_failed'; error: string } {
  if (expectedReplicas === 0) {
    return { kind: 'converged', imageId: null };
  }
  if (inspectErrors > 0 && ids.length === 0) {
    return {
      kind: 'inspect_failed',
      error: `Could not inspect replicas for service "${serviceName}" after the update.`,
    };
  }
  const distinct = new Set(ids);
  if (distinct.size === 0) {
    return { kind: 'divergent', error: `Service "${serviceName}" has no running replicas after the update.` };
  }
  if (ids.length !== expectedReplicas) {
    return {
      kind: 'divergent',
      error: `Service "${serviceName}" has ${ids.length} running replica(s); expected ${expectedReplicas}.`,
    };
  }
  if (distinct.size > 1) {
    return { kind: 'divergent', error: `Service "${serviceName}" replicas did not converge on a single image.` };
  }
  return { kind: 'converged', imageId: [...distinct][0] };
}

const SERVICE_IMAGE_CHANGED_CODE = 'service_image_changed';

/** What the files start for the service is not what this operation was judged for, so nothing was started. */
class ServiceImageChangedError extends Error {
  constructor(serviceName: string) {
    super(`The image or platform of service "${serviceName}", or an image of its hooks, changed or could not be read again while this was running. Its container was not replaced. Try again.`);
  }
}

/** Parse a tag image ref into a Docker tag() repo + tag pair. */
function splitImageRef(ref: string): { repo: string; tag: string } {
  const lastSlash = ref.lastIndexOf('/');
  const lastColon = ref.lastIndexOf(':');
  if (lastColon > lastSlash) {
    return { repo: ref.slice(0, lastColon), tag: ref.slice(lastColon + 1) };
  }
  return { repo: ref, tag: 'latest' };
}

/** What a tag names, however it is spelled; null for a digest or a local ID. */
function parseTag(ref: string): ParsedRef | null {
  return ref.includes('@') || /^[a-f0-9]{64}$/.test(ref) ? null : parseImageRef(ref);
}

/** The replicas that ran the image a restore is for. Empty when the snapshot is corrupt. */
function capturedReplicas(recovery: ServiceUpdateRecoveryRow): ServiceReplicaSnapshot[] {
  try {
    const parsed: unknown = JSON.parse(recovery.replicas_json);
    if (Array.isArray(parsed)) {
      return (parsed as ServiceReplicaSnapshot[]).filter((replica) => replica.imageId === recovery.majority_image_id);
    }
  } catch {
    // The image ID of the recovery still names the image.
  }
  return [];
}

/** What `up` starts for a service from the live files: its image, its platform and its hooks. */
interface ServiceStart {
  /** The name Compose gives the image it builds when the service declares none; null when that is not certain. */
  image: string | null;
  declared: boolean;
  hasBuild: boolean;
  hooks: string[];
  /** Its platform, and whether a hook runs its image too, for which the daemon picks the variant. */
  variant: { platform: string | null; hook: boolean } | null;
}

/** What only Compose can say about a service: its variant, and the images it lists for it when one has a generated name. */
interface ComposeAnswers {
  variant: ServiceStart['variant'];
  images: string[];
}

function serviceStart(
  { spec, projectName }: { spec: EffectiveServiceSpec; projectName: string | null },
  { variant, images }: ComposeAnswers,
): ServiceStart {
  // The separator depends on the compatibility mode of Compose. Both names are
  // listed when a service it depends on or a hook names the other one, and then
  // neither is certain.
  const generated = ['-', '_'].map((separator) => `${projectName}${separator}${spec.name}`).filter((name) => images.includes(name));
  return {
    image: spec.declaredImage ?? (generated.length === 1 ? generated[0] : null),
    declared: spec.declaredImage !== null,
    hasBuild: spec.hasBuild,
    hooks: spec.hookImages ?? [],
    variant,
  };
}

/** The answer of `read`, asked once more when it fails; null when it fails again. */
async function readTwice<T>(what: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return read().catch((error: unknown) => {
      console.warn('[StackUpdateOrchestrator] Could not read %s: %s', what, sanitizeForLog(getErrorMessage(error, 'unknown')));
      return null;
    });
  }
}

/**
 * Single entry point for stack-scope Compose updates and the manual
 * service-scoped update/restore flows.
 *
 * Ownership boundaries (§3): the five stack update callers keep every
 * side effect (policy, lock, clear status, invalidate, broadcast, notify,
 * post-scan, and the post-success `beginStack`); this orchestrator's stack
 * branch only runs `ComposeService.updateStack`. The service branch (nested
 * manual routes only) owns policy, the recovery snapshot, the pre-mutation
 * health gate (prepare/attach/beginPrepared), Auto-Heal suppression, and the
 * per-service recheck; the route holds the stack lock and maps the result to
 * HTTP. Expected failures never throw past `execute`; they return a
 * `service_failed` result.
 */
export class StackUpdateOrchestrator {
  private static instance: StackUpdateOrchestrator;

  public static getInstance(): StackUpdateOrchestrator {
    if (!StackUpdateOrchestrator.instance) {
      StackUpdateOrchestrator.instance = new StackUpdateOrchestrator();
    }
    return StackUpdateOrchestrator.instance;
  }

  public async execute(
    ctx: UpdateExecutionContext,
    options: StackComposeOptions | ServiceUpdateOptions,
  ): Promise<OrchestratorResult> {
    const request = { stack: ctx.stackName, target: ctx.target, trigger: ctx.trigger };
    if (ctx.target.scope === 'stack') {
      // A stack refusal is thrown, mirroring DockerEndpointProtectedError, so a
      // caller can never record a refused update as a success.
      assertPolicyAllows(ctx.policy, request);
      return this.executeStack(ctx, options as StackComposeOptions);
    }
    // Service scope: automation never selects this branch.
    if (ctx.trigger !== 'manual') {
      throw new Error('Service-scoped updates require a manual trigger');
    }
    try {
      assertPolicyAllows(ctx.policy, request);
    } catch (error) {
      if (isUpdatePolicyRefusedError(error)) {
        return serviceFailed('update_policy_blocked', error.result.reason ?? error.message);
      }
      throw error;
    }
    return this.executeServiceUpdate(ctx, ctx.target.serviceName, options as ServiceUpdateOptions);
  }

  /**
   * Restore is not an image refresh, so it carries no policy field: there is no
   * string marker to forget. Its own guards are unchanged.
   */
  public async restore(
    ctx: UpdateOperationContext,
    options: ServiceUpdateOptions & { recoveryId: string },
  ): Promise<OrchestratorResult> {
    if (ctx.target.scope !== 'service') {
      throw new Error('Service-scoped restores require a service target');
    }
    if (ctx.trigger !== 'manual') {
      throw new Error('Service-scoped restores require a manual trigger');
    }
    return this.executeRestore(ctx, ctx.target.serviceName, options);
  }

  /**
   * Stack branch: run the full-stack Compose update only. Side effects and the
   * post-success `beginStack(..., 'update')` stay with the caller.
   */
  private async executeStack(
    ctx: UpdateExecutionContext,
    options: StackComposeOptions,
  ): Promise<OrchestratorResult> {
    const updateResult = await ComposeService.getInstance(ctx.nodeId).updateStack(
      ctx.stackName, options.terminalWs ?? undefined, options.atomic,
      // Both checks run after the pull and before `up`: the update policy is
      // confirmed against a fresh render, and the pulled digests are compared
      // with the candidates the security gate evaluated.
      async () => {
        await assertUpdatePolicyUnchanged(ctx.nodeId, ctx.policy);
        await options.verifyPulled?.();
      },
    );
    const recoveryId = updateResult?.recoveryId ?? null;
    return {
      kind: 'stack_compose_done',
      recoveryId,
      deployedGenerationId: updateResult?.deployedGenerationId ?? null,
    };
  }

  private async executeServiceUpdate(
    ctx: UpdateExecutionContext,
    serviceName: string,
    options: ServiceUpdateOptions,
  ): Promise<OrchestratorResult> {
    const { nodeId, stackName } = ctx;

    {
      const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
      if (StackUpdateRecoveryService.getInstance().isRestoredCurrentPinActive(nodeId, stackName)) {
        return serviceFailed(
          'stack_recovery_pin_active',
          'This stack is pinned to a restored recovery generation. Run a full-stack Update to continue.',
        );
      }
    }

    const loaded = await this.loadServiceSpec(nodeId, stackName, serviceName);
    if (!loaded.ok) return loaded.result;
    const { spec, services } = loaded;

    if (services.length <= 1) {
      return serviceFailed(
        'service_update_single_service',
        'Service-scoped updates require a stack with more than one service.',
      );
    }
    if (!spec.hasBuild && !spec.declaredImage) {
      return serviceFailed(
        'service_not_updatable',
        `Service "${serviceName}" has neither an image nor a build, so it cannot be updated.`,
      );
    }
    // Before the gate, the recovery row, or any retag exists: a refusal here
    // leaves nothing behind.
    const updateRefusal = await ComposeService.getInstance(nodeId)
      .evaluateDockerEndpoint(stackName, { kind: 'service', service: serviceName });
    // A compose file a data restore is swapping does not render: the fence answers.
    if (updateRefusal?.renderFailed) await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
    if (updateRefusal) {
      return serviceFailed(DOCKER_ENDPOINT_PROTECTED_CODE, updateRefusal.message, { serviceName });
    }
    const updateClaim = await this.projectClaimRefusal(nodeId, stackName);
    if (updateClaim) return serviceFailed(updateClaim.code, updateClaim.message, { serviceName });

    const judged = serviceStart(loaded, await this.composeAnswers(nodeId, stackName, serviceName, spec.declaredImage !== null));
    const heldImageId = await this.localImageId(nodeId, judged.image);
    // A build fetches no hook image, so the policy judges the ones the node holds now.
    // A pull can fetch them, so for a service that pulls they are read after it.
    const judgedHookIds = spec.hasBuild ? await this.localImageIds(nodeId, judged.hooks) : null;

    AutoHealService.getInstance().suppress(nodeId, stackName, serviceName);
    let observing = false;
    let recoveryId: string | null = null;
    let recoveryAvailable = false;
    try {
      // A registry image the update would pull for this service only; a
      // build-backed service has no registry image to evaluate, so the installed
      // one is what runs. The images of its hooks run with it.
      const gate = await this.checkPolicyOrFail(
        stackName,
        nodeId,
        serviceName,
        [...(spec.declaredImage ? [spec.declaredImage] : []), ...(spec.hookImages ?? [])],
        { ...options.policyOptions, imageSource: spec.hasBuild ? 'installed' : 'registry' },
        undefined,
        // The service update pulls with its own pull policy, and no other
        // service starts, so the gate needs the model of this one.
        { renderable: true, services: [spec] },
      );
      if (!gate.ok) return gate.failure;
      const evaluatedCandidates = gate.candidates;
      // A service the update does not pull for is judged by the image the node
      // holds, so that one has to be what starts. A digest names its image itself.
      const judgedAsHeld = !spec.hasBuild && !spec.declaredImage?.includes('@')
        && gate.evidence?.records.some((record) => record.subject === 'installed' && record.target === spec.declaredImage) === true;

      const prepared = await HealthGateService.getInstance().prepare({
        nodeId, stackName,
        target: { scope: 'service', serviceName },
        trigger: 'service_update',
        expectedReplicas: spec.expectedReplicas,
      });
      const prepareToken = prepared.prepareToken;
      const prepareSnapshotOk = prepared.snapshotOk;

      const replicas = await this.snapshotServiceReplicas(nodeId, stackName, serviceName);
      const recovery = ServiceUpdateRecoveryService.getInstance().createIfEligible({
        nodeId, stackName, serviceName,
        replicas,
        declaredImageRef: spec.declaredImage,
        createdBy: ctx.actor,
      });
      const previousImageId = recovery.eligible
        ? recovery.row.majority_image_id
        : (replicas[0]?.imageId ?? null);
      if (recovery.eligible) {
        recoveryId = recovery.row.id;
        recoveryAvailable = true;
      }

      let startedImageId: string | null = null;
      try {
        await ComposeService.getInstance(nodeId).updateService(
          stackName, serviceName, spec.hasBuild, options.terminalWs ?? undefined,
          async () => {
            await assertUpdatePolicyUnchanged(nodeId, ctx.policy);
            // Read before the pulled images are verified, so a tag that moves after that is noticed.
            const [localImageId, hooks] = await Promise.all([
              this.localImageId(nodeId, judged.image),
              judgedHookIds ?? this.localImageIds(nodeId, judged.hooks),
            ]);
            startedImageId = judgedAsHeld ? heldImageId : localImageId;
            await verifyPulledCandidates(stackName, nodeId, evaluatedCandidates, options.policyOptions);
            await this.assertServiceStartUnchanged(nodeId, stackName, serviceName, judged, {
              own: startedImageId,
              hooks,
              built: spec.hasBuild ? localImageId : null,
            });
          },
        );
      } catch (composeError) {
        // A compose file the service's pull or up names went under a data
        // restore's fence: that command did not start and no container was
        // replaced, so the route answers it as the fence's refusal, not as a
        // failed update.
        if (isDataRestoreFenceError(composeError)) throw composeError;
        if (composeError instanceof PulledCandidateBlockedError) {
          return serviceFailed(
            'policy_blocked',
            composeError.message,
            {
              serviceName,
              mutationStage: 'policy',
              recoveryId,
              policyBlock: policyBlockPayload(
                composeError.gate.policy,
                composeError.gate.violations,
                composeError.gate.evidence,
              ),
            },
          );
        }
        if (composeError instanceof ServiceImageChangedError) {
          return serviceFailed(SERVICE_IMAGE_CHANGED_CODE, composeError.message, { serviceName, recoveryId });
        }
        if (composeError instanceof UpdatePolicyChangedError) {
          return serviceFailed(
            'update_policy_blocked',
            composeError.message,
            { serviceName, mutationStage: 'policy', recoveryId },
          );
        }
        if (composeError instanceof ComposeProjectClaimError) {
          return serviceFailed(composeError.code, composeError.message, { serviceName, recoveryId });
        }
        if (isDockerEndpointProtectedError(composeError) || isSecretVolumeProtectedError(composeError)) {
          return serviceFailed(
            composeError.code,
            composeError.message,
            { serviceName, mutationStage: 'compose', recoveryId },
          );
        }
        return serviceFailed(
          'service_update_compose_failed',
          getErrorMessage(composeError, 'Service update failed'),
          { serviceName, mutationStage: 'compose', recoveryId },
        );
      }

      const observed = await this.observePreparedService(
        prepareToken, nodeId, stackName, serviceName, spec.expectedReplicas, ctx.actor,
        'service_update_replica_divergence', recoveryId, prepareSnapshotOk, startedImageId,
      );
      if (!observed.ok) return observed.result;
      observing = observed.observing;
      const healthGateId = observed.healthGateId;

      if (recoveryId && healthGateId) {
        try {
          ServiceUpdateRecoveryService.getInstance().linkHealthGate(recoveryId, healthGateId);
        } catch (linkError) {
          console.warn(
            '[StackUpdateOrchestrator] Failed to link recovery %s to gate %s: %s',
            sanitizeForLog(recoveryId), sanitizeForLog(healthGateId),
            sanitizeForLog(getErrorMessage(linkError, 'unknown')),
          );
        }
      }
      const recheck = await ImageUpdateService.getInstance().recheckStack(nodeId, stackName, {
        updatedService: serviceName,
        verification: true,
      });
      await DriftLedgerService.getInstance().reconcileServiceForStack(nodeId, stackName, serviceName);
      await this.refreshMeshIfEnabled(nodeId, stackName);

      const warnings = [observed.gateWarning, recheck.warning].filter((w): w is string => !!w);
      return {
        kind: 'service_done',
        serviceName,
        healthGateId,
        observing,
        recoveryId,
        recoveryAvailable,
        previousImageId,
        newImageId: observed.newImageId ?? null,
        recheckWarning: warnings.length > 0 ? warnings.join(' ') : undefined,
      };
    } finally {
      if (!observing) {
        AutoHealService.getInstance().clearSuppress(nodeId, stackName, serviceName);
      }
    }
  }

  private async executeRestore(
    ctx: UpdateOperationContext,
    serviceName: string,
    options: ServiceUpdateOptions,
  ): Promise<OrchestratorResult> {
    const { nodeId, stackName } = ctx;
    const recoveryId = options.recoveryId as string;

    {
      const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
      if (StackUpdateRecoveryService.getInstance().isRestoredCurrentPinActive(nodeId, stackName)) {
        return serviceFailed(
          'stack_recovery_pin_active',
          'This stack is pinned to a restored recovery generation. Run a full-stack Update to continue.',
          { recoveryId },
        );
      }
    }
    const recovery = ServiceUpdateRecoveryService.getInstance().get(recoveryId);
    if (
      !recovery ||
      recovery.node_id !== nodeId ||
      recovery.stack_name !== stackName ||
      recovery.service_name !== serviceName
    ) {
      return serviceFailed('recovery_not_found', 'No matching recovery snapshot for this service.');
    }
    if (recovery.status !== 'active') {
      return serviceFailed(
        'recovery_not_restorable',
        `This recovery snapshot is ${recovery.status} and can no longer be restored.`,
        { recoveryId },
      );
    }
    // A compose file a data restore is overwriting throws the fence's refusal
    // here, before the endpoint check's render, the spec load, the rollback
    // gate, the claim or the recreate, so a file the swap moved aside is
    // answered with the fence and not as one that cannot be rendered. The route
    // asks the same before calling restore; this keeps the order for every caller.
    await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
    // Before the claim, the retag, or the gate: a refusal here leaves nothing behind.
    const restoreRefusal = await ComposeService.getInstance(nodeId)
      .evaluateDockerEndpoint(stackName, { kind: 'service', service: serviceName });
    // The endpoint check is not fenced file work, so a fence can be recorded
    // while it renders: a compose file that did not render is asked again, as
    // service update does, and a fence that holds a file Compose reads answers
    // instead of the connection.
    if (restoreRefusal?.renderFailed) await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
    if (restoreRefusal) {
      return serviceFailed(DOCKER_ENDPOINT_PROTECTED_CODE, restoreRefusal.message, { serviceName, recoveryId });
    }
    const restoreClaim = await this.projectClaimRefusal(nodeId, stackName);
    if (restoreClaim) return serviceFailed(restoreClaim.code, restoreClaim.message, { serviceName, recoveryId });

    AutoHealService.getInstance().suppress(nodeId, stackName, serviceName);
    let observing = false;
    let claimed = false;
    let consumed = false;
    try {
      const loaded = await this.loadServiceSpec(nodeId, stackName, serviceName, recoveryId);
      if (!loaded.ok) return loaded.result;
      const { spec, services } = loaded;
      if (services.length <= 1) {
        return serviceFailed(
          'service_update_single_service',
          'Service-scoped restore requires a stack with more than one service.',
          { recoveryId },
        );
      }

      const judged = serviceStart(loaded, await this.composeAnswers(nodeId, stackName, serviceName, spec.declaredImage !== null));
      const image = await this.restoreImage(nodeId, spec, recovery);
      if (!image.ok) return serviceFailed(SERVICE_IMAGE_CHANGED_CODE, image.error, { serviceName, recoveryId });

      const judgedHookIds = await this.localImageIds(nodeId, judged.hooks);
      const scanTargets = [
        ...await this.resolveRestoreScanTargets(nodeId, stackName, serviceName, recovery),
        // Its hooks run what the node holds under their own reference.
        // One given by an ID that means another image is refused whatever the settings say, as on an update.
        ...judged.hooks.map((ref, index) => {
          const held = judgedHookIds[index];
          const mismatch = isImageId(ref) && held !== null && !isIdOfImage(ref, held);
          return { ref, platform: null, names: [ref], ...(mismatch ? { unproven: IMAGE_ID_MISMATCH } : {}) };
        }),
      ];
      const restoreGate = this.policyGateOrFail(
        await enforcePolicyForCapturedImages(stackName, nodeId, scanTargets, options.policyOptions),
        serviceName, 'rollback', recoveryId,
      );
      if (!restoreGate.ok) return restoreGate.failure;

      const prepared = await HealthGateService.getInstance().prepare({
        nodeId, stackName,
        target: { scope: 'service', serviceName },
        trigger: 'service_restore',
        expectedReplicas: spec.expectedReplicas,
      });
      const prepareToken = prepared.prepareToken;
      const prepareSnapshotOk = prepared.snapshotOk;

      const claimedRow = ServiceUpdateRecoveryService.getInstance().claim(recoveryId);
      if (!claimedRow) {
        return serviceFailed(
          'recovery_claim_failed',
          'This recovery snapshot is being restored by another operation.',
          { recoveryId },
        );
      }
      claimed = true;
      ServiceUpdateRecoveryService.getInstance().startClaimRenewal(recoveryId);

      const previousImageId = (await this.snapshotServiceReplicas(nodeId, stackName, serviceName))[0]?.imageId ?? null;

      // The retag is the recreate's last step that can refuse, run by
      // recreateServiceFromLocal once its files are admitted against a data
      // restore's directory fences. A refusal or a failed render that comes
      // first therefore leaves the declared tag untouched, and the stack's
      // services running what they ran.
      let retagFailure: { error: unknown } | null = null;
      try {
        await ComposeService.getInstance(nodeId).recreateServiceFromLocal(
          stackName, serviceName, options.terminalWs ?? undefined,
          async () => {
            await this.assertServiceStartUnchanged(nodeId, stackName, serviceName, judged, {
              // When no tag is moved, the name in the file has to mean the captured image still.
              ...(image.retag ? {} : { own: recovery.majority_image_id }),
              hooks: judgedHookIds,
            });
            if (!image.retag) return;
            try {
              const { repo, tag } = splitImageRef(image.retag);
              await DockerController.getInstance(nodeId).getDocker()
                .getImage(recovery.majority_image_id).tag({ repo, tag });
            } catch (retagError) {
              retagFailure = { error: retagError };
              throw retagError;
            }
          },
        );
      } catch (composeError) {
        if (retagFailure) {
          return serviceFailed(
            'restore_retag_failed',
            getErrorMessage((retagFailure as { error: unknown }).error, 'Could not retag the recovery image'),
            { serviceName, mutationStage: 'retag', recoveryId },
          );
        }
        if (composeError instanceof ServiceImageChangedError) {
          return serviceFailed(SERVICE_IMAGE_CHANGED_CODE, composeError.message, { serviceName, recoveryId });
        }
        // As for a service update: the fence's refusal is not a failed restore.
        if (isDataRestoreFenceError(composeError)) throw composeError;
        if (composeError instanceof ComposeProjectClaimError) {
          return serviceFailed(composeError.code, composeError.message, { serviceName, recoveryId });
        }
        if (isDockerEndpointProtectedError(composeError) || isSecretVolumeProtectedError(composeError)) {
          return serviceFailed(
            composeError.code,
            composeError.message,
            { serviceName, mutationStage: 'compose', recoveryId },
          );
        }
        return serviceFailed(
          'restore_compose_failed',
          getErrorMessage(composeError, 'Service restore failed'),
          { serviceName, mutationStage: 'compose', recoveryId },
        );
      }

      const observed = await this.observePreparedService(
        prepareToken, nodeId, stackName, serviceName, spec.expectedReplicas, ctx.actor,
        'restore_replica_divergence', recoveryId, prepareSnapshotOk, recovery.majority_image_id,
      );
      if (!observed.ok) return observed.result;
      observing = observed.observing;
      const healthGateId = observed.healthGateId;

      try {
        ServiceUpdateRecoveryService.getInstance().markConsumed(recoveryId, healthGateId);
        consumed = true;
      } catch (consumeError) {
        console.warn(
          '[StackUpdateOrchestrator] Failed to mark recovery %s consumed: %s',
          sanitizeForLog(recoveryId), sanitizeForLog(getErrorMessage(consumeError, 'unknown')),
        );
        // Compose already succeeded; treat as consumed for lease/cleanup purposes so
        // we do not reactivate a snapshot that may no longer match the running image.
        consumed = true;
      }

      const recheck = await ImageUpdateService.getInstance().recheckStack(nodeId, stackName, {
        updatedService: serviceName,
        verification: true,
      });
      await this.refreshMeshIfEnabled(nodeId, stackName);

      const warnings = [observed.gateWarning, recheck.warning].filter((w): w is string => !!w);
      return {
        kind: 'service_done',
        serviceName,
        healthGateId,
        observing,
        recoveryId,
        recoveryAvailable: false,
        previousImageId,
        newImageId: observed.newImageId ?? null,
        recheckWarning: warnings.length > 0 ? warnings.join(' ') : undefined,
      };
    } finally {
      ServiceUpdateRecoveryService.getInstance().stopClaimRenewal(recoveryId);
      if (claimed && !consumed) {
        const stillLocal = await this.imageIsLocal(nodeId, recovery.majority_image_id);
        if (stillLocal) {
          ServiceUpdateRecoveryService.getInstance().reactivate(recoveryId);
        } else {
          ServiceUpdateRecoveryService.getInstance().invalidate(recoveryId);
        }
      }
      if (!observing) {
        AutoHealService.getInstance().clearSuppress(nodeId, stackName, serviceName);
      }
    }
  }

  /**
   * The project claim, asked before the recovery row, the gate or the retag
   * exist, so a refusal leaves nothing behind. The recreate asks it again.
   */
  private async projectClaimRefusal(nodeId: number, stackName: string): Promise<ComposeProjectClaimError | null> {
    try {
      await ComposeService.getInstance(nodeId).assertUpProjectClaimSafe(stackName);
      return null;
    } catch (error) {
      if (error instanceof ComposeProjectClaimError) return error;
      throw error;
    }
  }

  /** Best-effort mesh alias refresh when this stack is opted into Mesh. */
  private async refreshMeshIfEnabled(nodeId: number, stackName: string): Promise<void> {
    try {
      if (!DatabaseService.getInstance().isMeshStackEnabled(nodeId, stackName)) return;
      await MeshService.getInstance().refreshAliasCache();
    } catch (error) {
      console.warn(
        '[StackUpdateOrchestrator] Mesh alias refresh failed for %s on node %d: %s',
        sanitizeForLog(stackName), nodeId, sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
  }

  private async loadServiceSpec(
    nodeId: number,
    stackName: string,
    serviceName: string,
    recoveryId?: string | null,
  ): Promise<
    | { ok: true; spec: EffectiveServiceSpec; services: EffectiveServiceSpec[]; projectName: string | null }
    | { ok: false; result: Extract<OrchestratorResult, { kind: 'service_failed' }> }
  > {
    const model = await buildEffectiveServiceModel(nodeId, stackName);
    if (!model.renderable) {
      return { ok: false, result: serviceFailed(model.code, model.error, { recoveryId }) };
    }
    const spec = model.services.find(s => s.name === serviceName);
    if (!spec) {
      return {
        ok: false,
        result: serviceFailed(
          'service_not_found',
          `Service "${serviceName}" is not declared in this stack.`,
          { recoveryId },
        ),
      };
    }
    return { ok: true, spec, services: model.services, projectName: model.projectName ?? null };
  }

  /** The variant is null when it cannot be read: the policy gate decides that case itself. */
  private async composeAnswers(nodeId: number, stackName: string, serviceName: string, declared: boolean): Promise<ComposeAnswers> {
    const compose = ComposeService.getInstance(nodeId);
    const [platforms, images] = await Promise.all([
      readTwice('the platforms of the services', () => compose.servicePlatforms(stackName)),
      declared ? null : readTwice('the image names of the service', () => compose.listStackImages(stackName, null, undefined, serviceName)),
    ]);
    return { variant: platforms?.get(serviceName) ?? null, images: images ?? [] };
  }

  /**
   * The files can be saved, and a tag moved, while the policy judges or an image
   * is pulled, and Compose reads them again. The platform is read first: that
   * takes a Compose run of its own, and the file must be read close to `up`.
   * A data restore that holds the files is why they could not be read, so its
   * refusal is the answer then.
   */
  private async assertServiceStartUnchanged(
    nodeId: number,
    stackName: string,
    serviceName: string,
    judged: ServiceStart,
    images: {
      /** The image the name of the service has to mean; left out when a restore moves that name. */
      own?: string | null;
      /** The image of each hook. */
      hooks: Array<string | null>;
      /** The image this operation built for the service, which a hook may run too. */
      built?: string | null;
    },
  ): Promise<void> {
    const answers = await this.composeAnswers(nodeId, stackName, serviceName, judged.declared);
    const [loaded, own, hooks] = await Promise.all([
      this.loadServiceSpec(nodeId, stackName, serviceName),
      this.localImageId(nodeId, judged.image),
      this.localImageIds(nodeId, judged.hooks),
    ]);
    const starts = loaded.ok ? serviceStart(loaded, answers) : null;
    // Only a generated name can be open. It is no change then, and is not compared.
    if (starts && (!starts.image || !judged.image)) starts.image = judged.image;
    if (
      isDeepStrictEqual(starts, judged)
      && (images.own === undefined || own === images.own)
      && hooks.every((id, index) => id === images.hooks[index] || (id !== null && id === images.built))
    ) return;
    await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
    throw new ServiceImageChangedError(serviceName);
  }

  /** The image a reference means on the node; null when the node does not hold it. */
  private async localImageId(nodeId: number, ref: string | null): Promise<string | null> {
    return ref ? (await inspectLocalImage(nodeId, ref))?.Id ?? null : null;
  }

  private localImageIds(nodeId: number, refs: string[]): Promise<Array<string | null>> {
    return Promise.all(refs.map((ref) => this.localImageId(nodeId, ref)));
  }

  /**
   * A restore starts the captured image, but Compose starts the one the files
   * name. They are the same when that name already means the captured image, or
   * is the tag the restore is for, which is then moved back (`retag`). Any
   * other name is refused.
   */
  private async restoreImage(
    nodeId: number,
    spec: EffectiveServiceSpec,
    recovery: ServiceUpdateRecoveryRow,
  ): Promise<{ ok: true; retag: string | null } | { ok: false; error: string }> {
    const { declaredImage } = spec;
    const restoredTag = parseTag(recovery.declared_image_ref);
    if (declaredImage) {
      // The tag as the file spells it is the one moved, because Compose starts that one.
      if (restoredTag && isDeepStrictEqual(parseTag(declaredImage), restoredTag)) return { ok: true, retag: declaredImage };
      if (await this.localImageId(nodeId, declaredImage) === recovery.majority_image_id) return { ok: true, retag: null };
    }
    const target = restoredTag ? recovery.declared_image_ref : await this.capturedImageName(nodeId, recovery);
    return {
      ok: false,
      error: `The Compose file names ${declaredImage ? `the image "${declaredImage}"` : 'no image'} for service "${spec.name}", `
        + `and this restore is for "${target}". Nothing was changed. `
        + 'Set that image in the file to restore it, or deploy the stack to run the file as it is.',
    };
  }

  /** A name the captured image can be started by: the one it ran as while that still means it, or its ID. */
  private async capturedImageName(nodeId: number, recovery: ServiceUpdateRecoveryRow): Promise<string> {
    const name = capturedReplicas(recovery).find((replica) => replica.imageRef)?.imageRef;
    const usable = name && !isSenchoRollbackHoldRef(name)
      && await this.localImageId(nodeId, name) === recovery.majority_image_id;
    return usable ? name : recovery.majority_image_id;
  }

  private async checkPolicyOrFail(
    stackName: string,
    nodeId: number,
    serviceName: string,
    refs: string[],
    policyOptions: PolicyEnforcementOptions,
    recoveryId?: string | null,
    candidateModel: Awaited<ReturnType<typeof buildEffectiveServiceModel>> | null = null,
  ): Promise<
    | { ok: true; candidates: EvaluatedCandidate[]; evidence?: EvidenceGateDecision }
    | { ok: false; failure: Extract<OrchestratorResult, { kind: 'service_failed' }> }
  > {
    if (refs.length === 0) return { ok: true, candidates: [] };
    const gate = await enforcePolicyForImageRefs(
      stackName, nodeId, refs, policyOptions, undefined, false, candidateModel,
    );
    return this.policyGateOrFail(gate, serviceName, 'update', recoveryId);
  }

  private policyGateOrFail(
    gate: PolicyEnforcementResult,
    serviceName: string,
    action: 'update' | 'rollback',
    recoveryId?: string | null,
  ):
    | { ok: true; candidates: EvaluatedCandidate[]; evidence?: EvidenceGateDecision }
    | { ok: false; failure: Extract<OrchestratorResult, { kind: 'service_failed' }> } {
    if (gate.ok || gate.bypassed) return { ok: true, candidates: gate.evaluatedCandidates ?? [], evidence: gate.evidence };
    return {
      ok: false,
      failure: serviceFailed(
        'policy_blocked',
        `Service "${serviceName}": ${describePolicyBlock(gate.policy, gate.violations, action, gate.evidence)}`,
        {
          serviceName,
          mutationStage: 'policy',
          recoveryId,
          // The dialog and its bypass open on the same payload a stack-level
          // block sends, rather than on a bare error string.
          policyBlock: policyBlockPayload(gate.policy, gate.violations, gate.evidence),
        },
      ),
    };
  }

  private async observePreparedService(
    prepareToken: string,
    nodeId: number,
    stackName: string,
    serviceName: string,
    expectedReplicas: number,
    actor: string | null,
    divergenceCode: string,
    recoveryId: string | null,
    prepareSnapshotOk: boolean,
    /** The image the service has to run now; null when it could not be named. */
    expectedImageId: string | null,
  ): Promise<
    | { ok: true; healthGateId: string | null; observing: boolean; newImageId: string | null; gateWarning?: string }
    | { ok: false; result: Extract<OrchestratorResult, { kind: 'service_failed' }> }
  > {
    const convergence = await this.resolvePrimaryImage(nodeId, stackName, serviceName, expectedReplicas);
    if (convergence.kind === 'inspect_failed') {
      return {
        ok: false,
        result: serviceFailed('replica_inspect_failed', convergence.error, {
          serviceName, mutationStage: 'inspect', recoveryId,
        }),
      };
    }
    if (convergence.kind === 'divergent') {
      return {
        ok: false,
        result: serviceFailed(divergenceCode, convergence.error, {
          serviceName, mutationStage: 'inspect', recoveryId,
        }),
      };
    }
    // A file or tag that changed in the moment Compose read it. The container was
    // replaced all the same, so what Sencho shows about the service has to follow.
    if (convergence.imageId && expectedImageId && convergence.imageId !== expectedImageId) {
      await ImageUpdateService.getInstance().recheckStack(nodeId, stackName, { updatedService: serviceName, verification: true });
      await DriftLedgerService.getInstance().reconcileServiceForStack(nodeId, stackName, serviceName);
      await this.refreshMeshIfEnabled(nodeId, stackName);
      return {
        ok: false,
        result: serviceFailed(
          divergenceCode,
          `Service "${serviceName}" was recreated, but not on the expected image, which changed at that moment. Try again.`,
          { serviceName, mutationStage: 'inspect', recoveryId },
        ),
      };
    }
    if (!prepareSnapshotOk) {
      return {
        ok: true,
        healthGateId: null,
        observing: false,
        newImageId: convergence.imageId,
        gateWarning: 'Health gate skipped: pre-update container snapshot was unavailable.',
      };
    }
    const begin = this.beginPrepared(prepareToken, convergence.imageId, actor);
    return {
      ok: true,
      healthGateId: begin.runId,
      observing: begin.observing,
      newImageId: convergence.imageId,
      // A deliberate container operation ended the observation the update would
      // have opened, so there is no gate to resolve. Saying so beats an update
      // that simply reports success with nothing watching it.
      ...(begin.droppedByContainerOp && {
        gateWarning: 'Health gate skipped: a container operation ended the observation for this update.',
      }),
    };
  }

  /** Attach the single converged image id (scale>0) and begin the prepared gate. */
  private beginPrepared(
    prepareToken: string,
    imageId: string | null,
    actor: string | null,
  ): { runId: string | null; observing: boolean; droppedByContainerOp: boolean } {
    if (imageId) {
      HealthGateService.getInstance().attachExpectedImage(prepareToken, imageId);
    }
    return HealthGateService.getInstance().beginPrepared({ prepareToken, actor });
  }

  /**
   * Post-mutation replica convergence check. Returns the single shared image id
   * when every expected primary replica agrees, null for a scale-0 service, or a
   * typed divergence when replicas are missing or run 2+ distinct images.
   */
  private async resolvePrimaryImage(
    nodeId: number,
    stackName: string,
    serviceName: string,
    expectedReplicas: number,
  ): Promise<
    | { kind: 'converged'; imageId: string | null }
    | { kind: 'divergent'; error: string }
    | { kind: 'inspect_failed'; error: string }
  > {
    if (expectedReplicas === 0) {
      return { kind: 'converged', imageId: null };
    }
    const inspected = await this.inspectServiceContainers(nodeId, stackName, serviceName);
    return evaluateServiceReplicaConvergence(
      serviceName, expectedReplicas, inspected.ids, inspected.inspectErrors,
    );
  }

  private async inspectPrimaryImageIds(nodeId: number, stackName: string, serviceName: string): Promise<string[]> {
    return (await this.inspectServiceContainers(nodeId, stackName, serviceName)).ids;
  }

  /** Snapshot the current per-replica image ids + repo digests for the recovery row. */
  private async snapshotServiceReplicas(
    nodeId: number,
    stackName: string,
    serviceName: string,
  ): Promise<ServiceReplicaSnapshot[]> {
    const docker = DockerController.getInstance(nodeId).getDocker();
    const snapshots: ServiceReplicaSnapshot[] = [];
    for (const { imageId, imageRef } of (await this.inspectServiceContainers(nodeId, stackName, serviceName)).images) {
      let repoDigest: string | null = null;
      try {
        const image = await docker.getImage(imageId).inspect();
        const digests = (image.RepoDigests ?? []) as string[];
        repoDigest = digests.length > 0 ? digests[0] : null;
      } catch {
        // The digest is optional context; a missing image inspect leaves it null.
      }
      snapshots.push({ imageId, repoDigest, imageRef });
    }
    return snapshots;
  }

  private async inspectServiceContainers(
    nodeId: number,
    stackName: string,
    serviceName: string,
  ): Promise<{ ids: string[]; images: Array<{ imageId: string; imageRef: string | null }>; inspectErrors: number }> {
    const docker = DockerController.getInstance(nodeId).getDocker();
    const listed = await docker.listContainers({
      all: true,
      filters: { label: [`com.docker.compose.project=${stackName}`, `com.docker.compose.service=${serviceName}`] },
    });
    const images: Array<{ imageId: string; imageRef: string | null }> = [];
    let inspectErrors = 0;
    for (const info of listed) {
      // The container of a hook is no replica of its service, and can run another image.
      if (isPreStartHookContainer(info.Labels)) continue;
      try {
        const inspect = await docker.getContainer(info.Id).inspect();
        // Convergence requires running replicas; exited/created leftovers must
        // not count toward the expected replica total or the shared image id.
        if (inspect.State?.Status !== 'running') continue;
        if (inspect.Image) images.push({ imageId: inspect.Image, imageRef: inspect.Config?.Image || null });
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode === 404) continue;
        inspectErrors += 1;
        console.warn('[Orchestrator] Replica inspect failed for %s/%s:',
          sanitizeForLog(stackName), sanitizeForLog(serviceName), getErrorMessage(error, 'unknown'));
      }
    }
    return { ids: images.map((image) => image.imageId), images, inspectErrors };
  }

  /**
   * Immutable restore scan targets: the captured repo digest when it resolves
   * locally to the majority image id, otherwise the majority image id directly.
   * Never the moving declared tag (RESTORE-POLICY-TARGET-2). The recreate runs
   * from the live files, so they say which platform variant it starts.
   */
  private async resolveRestoreScanTargets(
    nodeId: number,
    stackName: string,
    serviceName: string,
    recovery: ServiceUpdateRecoveryRow,
  ): Promise<CapturedImageTarget[]> {
    const captured = capturedReplicas(recovery);
    return describeCapturedImage(nodeId, {
      serviceName,
      imageId: recovery.majority_image_id,
      repoDigest: captured.find(r => r.repoDigest)?.repoDigest,
      imageRef: captured.find(r => r.imageRef)?.imageRef,
      declaredImageRef: recovery.declared_image_ref,
      // Only a service that names its image has such a recovery.
      built: false,
    }, () => ComposeService.getInstance(nodeId).servicePlatforms(stackName));
  }

  private async imageIsLocal(nodeId: number, imageId: string): Promise<boolean> {
    try {
      await DockerController.getInstance(nodeId).getDocker().getImage(imageId).inspect();
      return true;
    } catch {
      return false;
    }
  }
}
