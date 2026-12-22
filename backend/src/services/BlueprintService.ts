import path from 'path';
import { promises as fsPromises } from 'fs';
import axios, { AxiosError } from 'axios';
import {
    DatabaseService,
    type Blueprint,
    type BlueprintDeployment,
    type BlueprintDeploymentStatus,
    type Node,
} from './DatabaseService';
import { ComposeService } from './ComposeService';
import { StackOpLockService, stackOpSkipMessage, type StackOpAction } from './StackOpLockService';
import { DeployedStackDeletionService } from './DeployedStackDeletionService';
import { FileSystemService } from './FileSystemService';
import { NodeRegistry, type ProxyTarget } from './NodeRegistry';
import { awaitHubPostUpdateVerification } from './hubPostUpdateVerification';
import { safeAxiosTransport } from '../utils/outboundTarget';
import { PROXY_TIER_HEADER, deployProvenanceHeaders } from './license-headers';
import { LicenseService } from './LicenseService';
import { assertPolicyGateAllows, buildSystemPolicyGateOptions, describePolicyBlock, evaluatedDeployCandidateVerification, triggerPostDeployScan } from '../helpers/policyGate';
import {
    appendRegistryDeliveryCode,
    prepareOutboundRegistryDeliveryBody,
    isResolvedTargetConfidential,
    registryDeliveryRefusal,
    throwRegistryDeliveryRefusal,
} from '../helpers/registryDeliveryOutbound';
import { getRegistryDeliveryLockContext } from '../helpers/registryDeliveryContext';
import { probeRemoteCapability } from '../helpers/remoteCapabilities';
import { removeStackMuteRules } from '../helpers/notificationSuppressionSync';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import {
    BLUEPRINT_DIGEST_PINS_V1_CAPABILITY,
    BLUEPRINT_ENV_INPUTS_V1_CAPABILITY,
    BLUEPRINT_SOPS_TARGET_V1_CAPABILITY,
    BLUEPRINT_REPAIR_ENV_CHECK_V1_CAPABILITY,
} from './CapabilityRegistry';
import { hubInstanceIdForBlueprintKeys } from './gitops/hubIdentity';
import { enforcePolicyForImageRefs } from './PolicyEnforcement';
import type { AllowedPolicyEvidence } from './allowedPolicyEvidence';
import { BlueprintAnalyzer } from './BlueprintAnalyzer';
import { sanitizeForLog } from '../utils/safeLog';
import { isPathWithinBase } from '../utils/validation';
import {
    BLUEPRINT_MARKER_FILENAME,
    parseBlueprintMarker,
    type BlueprintMarker,
} from '../helpers/blueprintMarker';
import { throwIfGitManagedDeploy } from './gitops/gitManaged';
import type { GitOpsRecoveryCapture } from './gitops/recoveryCapture';
import {
    commitBlueprintDeploymentCause,
    commitBlueprintDeploymentRemoved,
    freezeInlineRevisionAfterDeploy,
    retryInlineArtifactFreeze,
    type BlueprintDeploymentCause,
} from './gitops/blueprintDeploymentProducers';
import {
    fetchRemoteRuntimeArtifactIdentity,
    observeStackRuntimeArtifact,
    resolvePlatformLabelForNode,
} from './gitops/artifactResolve';
import {
    materializeAndFreezeGitManagedArtifactSet,
    readAppliedComposeContent,
} from './gitops/gitManagedMaterialization';
import {
    assertEnvInputsDeliverableHere,
    assertEnvInputsRestorable,
    assertMarkerRecordsEnvInputs,
    ENV_INPUTS_CONTRACT_VERSION,
    envDeliveryFrom,
    envInputRecords,
    toParsedEnvInputs,
    verifyEnvInputsEcho,
    markerEnvInputsAfterApply,
    writeDeliveredEnvInputs,
    deliveredEnvInputPaths,
    envInputAbsence,
    deliveredFileGoneMessage,
    unreadableRequiredEnvFile,
    parseEnvInputAbsenceAnswer,
    ENV_INPUT_PRESENCE_BATCH,
    EnvInputsAbsentError,
    type DeliveryEnvInput,
    type EnvDelivery,
    type EnvInputsEcho,
    type ParsedEnvInputFile,
} from './gitops/blueprintEnvInputs';
import { plaintextEnvTransport } from './gitops/envInputPolicy';
import {
    openHubBlueprintOverlay,
    openTargetBlueprintOverlay,
    recordBlueprintDecryptAudit,
    type HubDecryptBinding,
    type OpenedOverlay,
    type TargetDecryptBinding,
} from './gitops/hubBlueprintDecrypt';
import { SopsIdentityStore } from './gitops/sops/identityStore';
import { destroyGitOpsOverlay } from './gitops/sops/prepareOverlay';
import {
    buildDigestPinsFromArtifactSet,
    DigestPinsMismatchError,
    digestPinsMatchServiceNames,
    type DigestPinsMap,
} from './gitops/digestPins';
import { buildEffectiveServiceModel } from './effectiveServiceModel';
import { comparableObservationMatches } from './gitops/artifactIdentity';
import {
    decodeArtifactEvidenceJson,
    type ObservedArtifactIdentity,
    type ServiceArtifactEvidence,
} from './gitops/json';
import { GitOpsStore } from './gitops/store';
import {
    describeRuntimeRepairHold,
    resolveRuntimeRepairBinding,
    type RuntimeRepairBinding,
    type RuntimeRepairHoldReason,
} from './gitops/runtimeRepairBinding';
import { GitOpsTransitions } from './gitops/transitions';
import { envelopeFor, recordableApplication } from './gitops/blueprintProducers';
import { classifyNodeCredential } from '../helpers/nodeCredential';
import type {
    GitOpsApplicationRow,
    GitOpsArtifactSetRow,
} from './gitops/types';

/** On-disk compose name for Blueprint applies. Must match createStack scaffold and Sencho discovery priority. */
const COMPOSE_FILENAME = 'compose.yaml';
const REMOTE_HTTP_TIMEOUT_MS = 30_000;
/** Appended when a node connected with an API token refuses the marker read. */
export const API_TOKEN_MARKER_READ_HINT = 'This node is connected with an API token, which cannot read the Blueprint marker; reconnect it with a node token in Settings → Nodes.';

/**
 * Artifact qualifications a drift check re-resolves.
 *
 * `stale` is absent on purpose: it means a tag moved after the generation was
 * accepted, and resolving toward that is the acceptance this path is not allowed
 * to make. `local_build_unverified` is absent because a locally built service
 * never resolves to a published digest, so a retry could not succeed; that
 * absence is also what ends the loop for a build-only stack, whose expected
 * pointer stays `unresolved` for the generation's whole life.
 */
const RETRYABLE_ARTIFACT_QUALIFICATIONS: ReadonlySet<GitOpsArtifactSetRow['qualification']> = new Set([
    'unresolved',
    'unavailable',
]);

/**
 * Per-service failure classes a retry can actually clear.
 *
 * The qualification alone is too coarse to gate on: `unsupported_registry` and
 * `platform_ambiguity` are properties of the authored reference, not of the
 * registry's mood, so a set carrying either will resolve to the same answer
 * forever. Retrying them burns registry traffic and appends an evidence row per
 * attempt to a table nothing prunes, while the caveat promises a clearing that
 * cannot arrive. `unresolved` is included because a service with no declared
 * image genuinely may gain one when the Blueprint is edited, and `unresolved`
 * on the whole set is also what a not-yet-attempted freeze produces.
 *
 * `platform_unavailable` is the one that matters for remote nodes: it means the
 * node could not answer when asked, which is transient, and it is deliberately
 * distinct from `platform_ambiguity`, which means the leaf is too old to be asked
 * at all. Collapsing them permanently disabled the retry for a remote target
 * after a single timeout.
 */
const RETRYABLE_SERVICE_FAILURES: ReadonlySet<ServiceArtifactEvidence['failureClass']> = new Set([
    'registry_unavailable',
    'credential_failure',
    'digest_unavailable',
    'stale_resolution',
    'platform_unavailable',
    'unresolved',
]);

export type DriftCause = 'revision' | 'container' | 'digest';

/**
 * Why this target's drift cannot be repaired, discovered while detecting it.
 *
 * Detection and repair are separate decisions. A target whose repair authority
 * is unprovable can still be *seen* to be drifted, and hiding that behind the
 * hold is how a stopped container or a replaced image went unreported across a
 * whole fleet. So detection always completes and carries the block with it, and
 * the reconciler decides what the block means for the mode it is in.
 */
export type RepairBlock = {
    reason: RuntimeRepairHoldReason;
    detail: string;
};

export type DriftCheckResult =
    | { kind: 'matched' }
    | { kind: 'drifted'; reason: string; cause: DriftCause; repairBlock?: RepairBlock }
    | { kind: 'unverified'; reason: string; repairBlock?: RepairBlock };

function isDeveloperModeEnabled(): boolean {
    try {
        return DatabaseService.getInstance().getGlobalSettings().developer_mode === '1';
    } catch {
        return false;
    }
}

function diagnosticLog(message: string, fields: Record<string, string | number | boolean | null | undefined>): void {
    if (!isDeveloperModeEnabled()) return;
    const safeFields = Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [key, typeof value === 'string' ? sanitizeForLog(value) : value]),
    );
    console.info(`[BlueprintService:diag] ${message}`, safeFields);
}

export type { BlueprintMarker };

/**
 * The marker the hub sent, with the environment-file list this node records as
 * its removal authority. Only that list changes: a field a newer hub added and
 * this node does not know is written back as it came.
 */
function markerWithEnvInputs(markerContent: string, envInputs: BlueprintMarker['envInputs']): string {
    if (!parseBlueprintMarker(markerContent)) return markerContent;
    const raw = JSON.parse(markerContent) as Record<string, unknown>;
    delete raw.envInputs;
    if (envInputs && envInputs.length > 0) raw.envInputs = envInputs;
    return JSON.stringify(raw, null, 2);
}

export class BlueprintNameConflictError extends Error {
    readonly code = 'name_conflict' as const;
    constructor(message: string) {
        super(message);
        this.name = 'BlueprintNameConflictError';
    }
}

/** Thrown when a remote node lacks the atomic apply/withdraw endpoints. */
export class BlueprintRemoteUpgradeRequiredError extends Error {
    readonly code = 'remote_upgrade_required' as const;
    constructor(message: string) {
        super(message);
        this.name = 'BlueprintRemoteUpgradeRequiredError';
    }
}

/** Thrown when ownership cannot be verified (non-ENOENT I/O or remote probe failure). */
export class BlueprintOwnershipProbeError extends Error {
    readonly code = 'ownership_probe_failed' as const;
    constructor(message: string) {
        super(message);
        this.name = 'BlueprintOwnershipProbeError';
    }
}

export interface DeployOutcome {
    status: BlueprintDeploymentStatus;
    error?: string;
    /**
     * What a Git-managed apply delivered, as the target confirmed it: the
     * digest over the environment files it wrote (null when there were none)
     * and any previously delivered file it kept because it was edited.
     */
    envDelivery?: EnvDelivery;
    /** Machine-readable registry delivery refusal code, when the deploy failed on one. */
    code?: string;
    /**
     * Why a drift repair was held instead of attempted. Present only on a
     * `repair_held` outcome, so a caller can distinguish "the policy declined
     * this repair" from "the repair was attempted and failed".
     */
    holdReason?: RuntimeRepairHoldReason;
}

/**
 * The outcome of reading a node's `.blueprint.json`, separating a marker that
 * is not there from a marker this instance could not read.
 *
 * `missing` and `failed` are both "no marker object came back", and they are not
 * the same answer. `missing` is a fact about the node; `failed` is an absence of
 * evidence about it, and must never authorize a write to that node.
 *
 * Both the local disk read and the remote HTTP read produce these same three
 * arms, so a caller does not have to know which transport answered it.
 */
export type MarkerRead =
    | { kind: 'missing' }
    | { kind: 'present'; marker: BlueprintMarker }
    | { kind: 'failed'; error: string };

/**
 * BlueprintService is the orchestration layer between the reconciler and the
 * concrete deploy/withdraw primitives. It owns:
 *   - per-target marker-file management (writes, reads, validates ownership)
 *   - name-conflict guard (refuses apply/withdraw when the directory lacks a matching
 *     `.blueprint.json` for this blueprint ID)
 *   - local deploy via ComposeService + FileSystemService
 *   - remote deploy via direct HTTP calls to the remote Sencho instance
 *   - per-(blueprint,node) concurrency lock so overlapping ticks don't collide
 *
 * The reconciler decides *what* needs to happen; this service performs it.
 */
export class BlueprintService {
    private static instance: BlueprintService | null = null;
    private readonly inflight = new Set<string>();

    static getInstance(): BlueprintService {
        if (!BlueprintService.instance) {
            BlueprintService.instance = new BlueprintService();
        }
        return BlueprintService.instance;
    }

    private constructor() { /* singleton */ }

    private lockKey(blueprintId: number, nodeId: number): string {
        return `${blueprintId}:${nodeId}`;
    }

    private acquireLock(blueprintId: number, nodeId: number): boolean {
        const key = this.lockKey(blueprintId, nodeId);
        if (this.inflight.has(key)) return false;
        this.inflight.add(key);
        return true;
    }

    private releaseLock(blueprintId: number, nodeId: number): void {
        this.inflight.delete(this.lockKey(blueprintId, nodeId));
    }

    /** Hold the per-blueprint/node deploy lock before recording deploy-started. */
    tryAcquireAuthorizedDeployLock(blueprintId: number, nodeId: number): boolean {
        return this.acquireLock(blueprintId, nodeId);
    }

    releaseAuthorizedDeployLock(blueprintId: number, nodeId: number): void {
        this.releaseLock(blueprintId, nodeId);
    }

    /**
     * The on-node record of what was deployed. For Git-managed content it also
     * names the generation and artifact set the deploy came from, so a later
     * drift check can prove what a repair would overwrite instead of assuming.
     */
    private buildMarker(blueprint: Blueprint, binding?: RuntimeRepairBinding): BlueprintMarker {
        const marker: BlueprintMarker = {
            blueprintId: blueprint.id,
            revision: blueprint.revision,
            lastApplied: Date.now(),
        };
        if (binding?.kind === 'binding') {
            marker.generationId = binding.acceptedGenerationId;
            marker.artifactSetId = binding.artifactSetId;
            if (binding.rolloutGenerationId) marker.rolloutGenerationId = binding.rolloutGenerationId;
        }
        return marker;
    }

    /**
     * Digest-pinned Enforce repair: restore the frozen expected identity without
     * rewriting authored compose tags on disk. Fails closed when the approved
     * digest cannot be retrieved; LKG/expected pointers stay untouched.
     *
     * The pinned set is the one the target acknowledged. The application's
     * current artifact set is deliberately not consulted: a newer accepted
     * generation must not be able to change what an older target repairs.
     */
    async enforceDigestRepair(blueprint: Blueprint, node: Node): Promise<DeployOutcome> {
        const store = GitOpsStore.getInstance();
        const app = store.getLiveBlueprintApplication(blueprint.id);
        if (!recordableApplication(app)) {
            return { status: 'failed', error: 'no recordable GitOps application for digest repair' };
        }
        const binding = resolveRuntimeRepairBinding(store, app, store.getTarget(app.id, node.id));
        if (binding.kind === 'hold') {
            return BlueprintService.heldRepair(binding.reason);
        }
        const platformLabel = await resolvePlatformLabelForNode(node.id, blueprint.name);
        const digestPins = buildDigestPinsFromArtifactSet(binding.artifactSetId, platformLabel);
        if (!digestPins) {
            return { status: 'failed', error: 'approved digest unavailable for digest repair' };
        }
        return this.reapplyAuthorizedMaterialization(blueprint, node, digestPins);
    }

    /**
     * Re-apply already-authorized compose without rewriting authored tags.
     * Used by Enforce for git-managed container/revision drift, where
     * deployToNode would refuse Git-managed content.
     *
     * The compose bytes come from the generation the target acknowledged, not
     * from the application's newest accepted generation. Reading the newest one
     * turns a repair into an unauthorized content upgrade: the target would
     * receive a generation no rollout ever authorized for it.
     */
    async reapplyAuthorizedMaterialization(
        blueprint: Blueprint,
        node: Node,
        digestPins?: DigestPinsMap,
    ): Promise<DeployOutcome> {
        const store = GitOpsStore.getInstance();
        const app = store.getLiveBlueprintApplication(blueprint.id);
        if (!recordableApplication(app)) {
            return { status: 'failed', error: 'no recordable GitOps application for authorized reapply' };
        }
        const binding = resolveRuntimeRepairBinding(store, app, store.getTarget(app.id, node.id));
        if (binding.kind === 'hold') {
            return BlueprintService.heldRepair(binding.reason);
        }
        let composeContent = blueprint.compose_content;
        let requireEnvInputs: string[] = [];
        if (app.target_mode === 'blueprint') {
            const generation = store.getGeneration(binding.acceptedGenerationId);
            if (!generation) {
                return { status: 'failed', error: 'acknowledged generation missing for authorized reapply' };
            }
            try {
                composeContent = await readAppliedComposeContent(app, generation);
                requireEnvInputs = await deliveredEnvInputPaths(app, generation, store.getTarget(app.id, node.id));
            } catch (err) {
                return { status: 'failed', error: BlueprintService.formatError(err) };
            }
        }
        // A repair carries no environment files: it re-applies compose and
        // leaves the delivered files where they are. When the target received
        // some with this generation and one is gone (or the stack directory is, so the
        // repair would create the stack), going ahead would start the services
        // on Compose defaults while the target kept its delivery evidence and
        // read as converged. Holding is the fail-closed choice over carrying the
        // files: carrying them would make a repair a delivery, with its own
        // transport, key and evidence checks, for a state only a rollout should
        // produce. The hold is checked here, before the deploy starts, so it
        // records a decision rather than a failed attempt; the node checks again
        // under the stack lease, which closes the window between the two.
        if (requireEnvInputs.length > 0) {
            const presence = await this.envInputsPresence(blueprint.name, node, requireEnvInputs);
            if (presence.kind === 'absent') return BlueprintService.heldRepair('env_inputs_absent');
            if (presence.kind === 'unverifiable') return BlueprintService.heldRepair('env_inputs_unverifiable');
            if (presence.kind === 'failed') {
                return {
                    status: 'failed',
                    error: `Could not confirm that the environment files of "${blueprint.name}" are on node "${node.name}", so the repair was not sent: ${presence.error}`,
                };
            }
        }
        const marker = this.buildMarker(blueprint, binding);
        // Named as a rollout names it: a node takes a request as Git-managed,
        // and so checks the required files, only when its marker says which
        // application it belongs to.
        if (app.target_mode === 'blueprint') marker.applicationId = app.id;
        return this.deployAuthorizedMaterialization({
            blueprint,
            node,
            composeContent,
            marker,
            auditPath: `/api/blueprints/${blueprint.id}/enforce-reapply`,
            digestPins,
            ...(requireEnvInputs.length > 0 ? { requireEnvInputs } : {}),
        });
    }

    /**
     * Whether every listed environment file is a regular file in the
     * Blueprint's stack on a node, read before a repair. A remote node answers
     * with the same check it runs under its stack lease, and names files only:
     * no content crosses the hop. A node that cannot answer that question, or
     * enforce it under the lease, is `unverifiable`, which holds the repair. A
     * node that should answer and does not is `failed`: a 404 or any other
     * answer that is not the check's own is never read as a missing file.
     */
    private async envInputsPresence(
        blueprintName: string,
        node: Node,
        paths: readonly string[],
    ): Promise<{ kind: 'present' } | { kind: 'absent' } | { kind: 'unverifiable' } | { kind: 'failed'; error: string }> {
        if (node.type === 'local') {
            try {
                const absence = await envInputAbsence(NodeRegistry.getInstance().getComposeDir(node.id), blueprintName, paths);
                return absence === null ? { kind: 'present' } : { kind: 'absent' };
            } catch (err) {
                return { kind: 'failed', error: BlueprintService.formatError(err) };
            }
        }
        const probe = await probeRemoteCapability(node.id, BLUEPRINT_REPAIR_ENV_CHECK_V1_CAPABILITY);
        if (probe.kind === 'unsupported') return { kind: 'unverifiable' };
        if (probe.kind !== 'supported') return { kind: 'failed', error: `its version could not be checked (${probe.detail})` };
        const target = NodeRegistry.getInstance().getProxyTarget(node.id);
        if (!target) return { kind: 'failed', error: `no proxy target is configured for node "${node.name}"` };
        for (let start = 0; start < paths.length; start += ENV_INPUT_PRESENCE_BATCH) {
            try {
                const res = await axios.post(
                    `${target.apiUrl.replace(/\/$/, '')}/api/blueprints/env-inputs-presence`,
                    { stackName: blueprintName, paths: paths.slice(start, start + ENV_INPUT_PRESENCE_BATCH) },
                    {
                        ...safeAxiosTransport(target.trustedLoopback),
                        headers: this.remoteHeaders(target.apiToken),
                        timeout: REMOTE_HTTP_TIMEOUT_MS,
                        validateStatus: () => true,
                    },
                );
                const answer = res.status === 200 ? parseEnvInputAbsenceAnswer(res.data) : null;
                if (!answer) {
                    const detail = BlueprintService.extractApiError(res.data);
                    return { kind: 'failed', error: `the node answered HTTP ${res.status}${detail ? `: ${detail}` : ''}` };
                }
                if (answer.missing !== null) return { kind: 'absent' };
            } catch (err) {
                return { kind: 'failed', error: BlueprintService.formatError(err) };
            }
        }
        return { kind: 'present' };
    }

    /**
     * Deploy already-authorized materialized compose bytes to one node.
     *
     * Used by Git-managed Blueprint rollout after rollout_authorization resolves.
     * Never reads blueprints.compose_content; the caller supplies the generation
     * materialization. Bypasses the Inline git-managed refuse gate because the
     * content is not the stored snapshot.
     *
     * Pass `lockHeld: true` when the caller already acquired the lock (so
     * deploy-started is not recorded before the lock is held). The caller
     * releases in that case; otherwise this method acquires and releases.
     *
     * `captureRecovery` asks the node to capture a recovery generation of the
     * pre-deploy state before it deploys, which is what lets a Git-managed
     * rollout be rolled back later. `recoveryBinding` names the GitOps
     * generation that state belongs to, because a remote node cannot resolve a
     * hub-owned GitOps application itself. Both travel to the remote in the
     * apply-local request so the capture happens where the files are.
     */
    async deployAuthorizedMaterialization(args: {
        blueprint: Blueprint;
        node: Node;
        composeContent: string;
        marker: BlueprintMarker;
        auditPath: string;
        lockHeld?: boolean;
        digestPins?: DigestPinsMap;
        captureRecovery?: boolean;
        recoveryBinding?: GitOpsRecoveryCapture;
        /**
         * The generation's environment files. Undefined for an apply that does
         * not carry the env contract; an empty list still tells the target that
         * nothing is delivered, so it can drop files an earlier apply delivered.
         */
        envInputs?: DeliveryEnvInput[];
        /** Hub records to decrypt age-encrypted env files with, for the hub's own target only. */
        hubDecrypt?: HubDecryptBinding;
        /**
         * A drift repair only: environment files that must already be in the
         * stack, checked by the node under its stack lease before anything is
         * written. The repair is refused when one is absent.
         */
        requireEnvInputs?: string[];
    }): Promise<DeployOutcome> {
        const manageLock = !args.lockHeld;
        if (manageLock && !this.acquireLock(args.blueprint.id, args.node.id)) {
            return { status: 'pending' };
        }
        try {
            this.setStatus(args.blueprint.id, args.node.id, 'deploying', 'deploy_start');
            if (await this.hasNameConflict(args.blueprint.name, args.node, args.blueprint.id)) {
                this.setStatus(args.blueprint.id, args.node.id, 'name_conflict', 'name_conflict', {
                    last_error: `A stack named "${args.blueprint.name}" already exists on this node and is not managed by Sencho.`,
                });
                return { status: 'name_conflict', error: 'name_conflict' };
            }
            const marker: BlueprintMarker = args.envInputs
                ? { ...args.marker, envInputs: envInputRecords(args.envInputs) }
                : args.marker;
            const markerContent = JSON.stringify(marker, null, 2);
            let envDelivery: EnvDelivery | undefined;
            if (args.node.type === 'local') {
                const outcome = await this.applyLocalUnderLock(
                    args.node.id,
                    args.blueprint.name,
                    args.composeContent,
                    markerContent,
                    args.auditPath,
                    {
                        allowGitManaged: true,
                        digestPins: args.digestPins,
                        captureRecovery: args.captureRecovery,
                        recoveryBinding: args.recoveryBinding,
                        envInputs: args.envInputs ? toParsedEnvInputs(args.envInputs) : undefined,
                        hubDecrypt: args.hubDecrypt,
                        requireEnvInputs: args.requireEnvInputs,
                    },
                );
                if (!outcome.ran) {
                    throw new Error(stackOpSkipMessage(args.blueprint.name, outcome.existingAction));
                }
                if (args.envInputs) envDelivery = envDeliveryFrom(args.envInputs, outcome.envInputs);
            } else {
                const echo = await this.deployRemoteMaterialization(
                    args.blueprint,
                    args.node,
                    args.composeContent,
                    markerContent,
                    args.digestPins,
                    args.captureRecovery === true,
                    args.recoveryBinding,
                    args.envInputs,
                    args.requireEnvInputs,
                );
                if (args.envInputs) envDelivery = envDeliveryFrom(args.envInputs, echo);
            }
            this.setStatus(args.blueprint.id, args.node.id, 'active', 'deploy_ack', {
                applied_revision: args.blueprint.revision,
                last_deployed_at: Date.now(),
                last_drift_at: null,
                drift_summary: null,
                last_error: null,
            });
            await freezeInlineRevisionAfterDeploy({
                blueprintId: args.blueprint.id,
                nodeId: args.node.id,
                actor: null,
            });
            return { status: 'active', ...(envDelivery ? { envDelivery } : {}) };
        } catch (err) {
            if (err instanceof BlueprintNameConflictError) {
                this.setStatus(args.blueprint.id, args.node.id, 'name_conflict', 'name_conflict', { last_error: err.message });
                return { status: 'name_conflict', error: 'name_conflict' };
            }
            // The node's own check under its stack lease found a delivered
            // file gone after the hub's check passed. Nothing was changed, so
            // this is the same decision as the hub's hold, not a failed repair:
            // the started operation ends as refused with the workload intact,
            // the row stays drifted, and the caller records the hold.
            if (err instanceof EnvInputsAbsentError) {
                this.setStatus(args.blueprint.id, args.node.id, 'drifted', 'deploy_refused', { last_error: null });
                return BlueprintService.heldRepair('env_inputs_absent');
            }
            const refusal = registryDeliveryRefusal(err);
            const message = refusal
                ? appendRegistryDeliveryCode(BlueprintService.formatError(err), refusal.code)
                : BlueprintService.formatError(err);
            this.setStatus(args.blueprint.id, args.node.id, 'failed', 'deploy_fail', { last_error: message });
            return { status: 'failed', error: message, code: refusal?.code };
        } finally {
            if (manageLock) {
                this.releaseLock(args.blueprint.id, args.node.id);
            }
        }
    }

    /**
     * Refuses a digest-pinned remote apply unless the leaf advertises digestPins
     * support. A leaf that predates the field drops it and redeploys by tag,
     * which re-pulls the drifted image the pin exists to keep out, so the
     * repair must fail rather than quietly lose its pin. An unreachable probe
     * fails closed for the same reason.
     */
    private async assertRemoteSupportsDigestPins(node: Node): Promise<void> {
        const probe = await probeRemoteCapability(node.id, BLUEPRINT_DIGEST_PINS_V1_CAPABILITY);
        if (probe.kind === 'supported') return;
        if (probe.kind === 'unsupported') {
            console.warn(
                '[BlueprintService] Refusing digest-pinned apply on node %s: it does not advertise %s',
                sanitizeForLog(node.name),
                BLUEPRINT_DIGEST_PINS_V1_CAPABILITY,
            );
            throw new BlueprintRemoteUpgradeRequiredError(
                `Remote node "${node.name}" does not support digest-pinned blueprint apply. Upgrade that Sencho instance, then retry.`,
            );
        }
        console.warn(
            '[BlueprintService] Could not verify digest-pinned apply support on node %s (probe: %s); refusing to redeploy by tag',
            sanitizeForLog(node.name),
            sanitizeForLog(probe.detail),
        );
        throw new Error(
            `Could not confirm that remote node "${node.name}" supports digest-pinned blueprint apply, so the repair was not sent. Check that node is online, then retry.`,
        );
    }

    private async deployRemoteMaterialization(
        blueprint: Blueprint,
        node: Node,
        composeContent: string,
        markerContent: string,
        digestPins?: DigestPinsMap,
        captureRecovery = false,
        recoveryBinding?: GitOpsRecoveryCapture,
        envInputs?: DeliveryEnvInput[],
        requireEnvInputs?: string[],
    ): Promise<EnvInputsEcho | null> {
        const target = NodeRegistry.getInstance().getProxyTarget(node.id);
        if (!target) throw new Error(`Remote node "${node.name}" has no proxy target configured`);
        if (envInputs && envInputs.length > 0) {
            await this.assertRemoteCanReceiveEnvInputs(node, target, envInputs);
        }
        const baseUrl = target.apiUrl.replace(/\/$/, '');
        const headers = this.remoteHeaders(target.apiToken);
        const applyBody: Record<string, unknown> = {
            stackName: blueprint.name,
            composeContent,
            markerContent,
            allowGitManagedContent: true,
        };
        if (digestPins) {
            await this.assertRemoteSupportsDigestPins(node);
            applyBody.digestPins = digestPins;
        }
        if (envInputs?.some((input) => input.encryption === 'sops-age')) {
            applyBody.hubInstanceId = hubInstanceIdForBlueprintKeys();
        }
        if (envInputs) {
            applyBody.envInputs = {
                contractVersion: ENV_INPUTS_CONTRACT_VERSION,
                files: envInputs.map((input) => ({
                    path: input.path,
                    encryption: input.encryption,
                    contentBase64: input.contentBase64,
                    sha256: input.sha256,
                })),
            };
        }
        if (requireEnvInputs && requireEnvInputs.length > 0) {
            // A node that does not know the field ignores it, and the recheck
            // under its stack lease would silently not happen.
            const recheck = await probeRemoteCapability(node.id, BLUEPRINT_REPAIR_ENV_CHECK_V1_CAPABILITY);
            if (recheck.kind === 'unsupported') {
                throw new BlueprintRemoteUpgradeRequiredError(
                    `Remote node "${node.name}" cannot check the environment files a repair needs, so the repair was not sent. Upgrade that Sencho instance, then retry.`,
                );
            }
            if (recheck.kind !== 'supported') {
                throw new Error(
                    `Could not confirm that remote node "${node.name}" can check the environment files a repair needs, so the repair was not sent. Check that node is online, then retry.`,
                );
            }
            applyBody.requireEnvInputs = requireEnvInputs;
        }
        if (captureRecovery) {
            applyBody.captureRecovery = true;
            if (recoveryBinding) {
                applyBody.recoveryBinding = {
                    generationId: recoveryBinding.gitops_generation_id,
                    artifactSetId: recoveryBinding.gitops_artifact_set_id,
                    sourceAcceptanceRef: recoveryBinding.gitops_source_acceptance_ref,
                };
            }
        }
        const augmented = await prepareOutboundRegistryDeliveryBody({
            method: 'POST',
            apiPath: '/api/blueprints/apply-local',
            nodeId: node.id,
            body: applyBody,
        });
        if (!augmented.ok) {
            throwRegistryDeliveryRefusal(augmented);
        }
        // Checked again here, with no await before the send: the digest and
        // registry checks above wait on the network, and the mark can be
        // cleared meanwhile.
        if (envInputs) BlueprintService.assertPlaintextTransport(node, target, envInputs);
        const res = await axios.post(
            `${baseUrl}/api/blueprints/apply-local`,
            augmented.body,
            {
                ...safeAxiosTransport(target.trustedLoopback),
                headers,
                timeout: REMOTE_HTTP_TIMEOUT_MS,
                validateStatus: () => true,
            },
        );
        if (res.status === 404) {
            throw new BlueprintRemoteUpgradeRequiredError(
                `Remote node "${node.name}" does not support atomic blueprint apply (/api/blueprints/apply-local). Upgrade that Sencho instance, then retry.`,
            );
        }
        if (res.status === 409) {
            if (BlueprintService.extractApiCode(res.data) === 'name_conflict') {
                throw new BlueprintNameConflictError(
                    BlueprintService.extractApiError(res.data)
                    || `A stack named "${blueprint.name}" already exists on this node and is not managed by this blueprint.`,
                );
            }
            if (BlueprintService.extractApiCode(res.data) === 'env_inputs_absent') {
                throw new EnvInputsAbsentError('', 'absent', BlueprintService.extractApiError(res.data) || undefined);
            }
            throw new Error(`blueprint apply skipped: ${BlueprintService.extractApiError(res.data) || 'another operation is already in progress'}`);
        }
        if (res.status >= 400) {
            throw new Error(`blueprint apply: HTTP ${res.status} ${BlueprintService.extractApiError(res.data)}`);
        }
        if (!envInputs) return null;
        return verifyEnvInputsEcho(node.name, envInputs, (res.data as { envInputs?: unknown } | null)?.envInputs);
    }

    /**
     * Refuse before anything is sent when the node cannot take these files:
     * it does not advertise the contract (it would ignore the field and the
     * services would start on defaults), it is sent ciphertext it has no way to
     * decrypt, or a plaintext file would cross a hop the transport policy does
     * not allow.
     */
    private async assertRemoteCanReceiveEnvInputs(
        node: Node,
        target: ProxyTarget,
        envInputs: DeliveryEnvInput[],
    ): Promise<void> {
        const probe = await probeRemoteCapability(node.id, BLUEPRINT_ENV_INPUTS_V1_CAPABILITY);
        if (probe.kind === 'unsupported') {
            throw new BlueprintRemoteUpgradeRequiredError(
                `Remote node "${node.name}" runs a Sencho version that cannot receive environment files from a Blueprint rollout. Upgrade that Sencho instance, then retry.`,
            );
        }
        if (probe.kind !== 'supported') {
            throw new Error(
                `Could not confirm that remote node "${node.name}" can receive environment files, so the apply was not sent. Check that node is online, then retry.`,
            );
        }
        const unsupported = envInputs.find((input) => input.encryption === 'sops-unsupported');
        if (unsupported) {
            throw new Error(`"${unsupported.path}" is encrypted with a SOPS backend Sencho cannot decrypt, so the apply was not sent.`);
        }
        if (envInputs.some((input) => input.encryption === 'sops-age')) {
            // Ciphertext is decrypted on the node with its own key, so the
            // node must be able to; the hop itself carries nothing secret.
            const keys = await probeRemoteCapability(node.id, BLUEPRINT_SOPS_TARGET_V1_CAPABILITY);
            if (keys.kind === 'unsupported') {
                throw new BlueprintRemoteUpgradeRequiredError(
                    `Remote node "${node.name}" runs a Sencho version that cannot decrypt a Blueprint's encrypted environment files. Upgrade that Sencho instance, then retry.`,
                );
            }
            if (keys.kind !== 'supported') {
                throw new Error(
                    `Could not confirm that remote node "${node.name}" can decrypt environment files, so the apply was not sent. Check that node is online, then retry.`,
                );
            }
        }
        BlueprintService.assertPlaintextTransport(node, target, envInputs);
    }

    /**
     * Refuse plaintext environment files over a hop the transport policy does
     * not allow. Synchronous, so a caller can run it with no await between the
     * check and the send. The mark is read from the node's row as it stands
     * now, not from the node the deploy was handed: that object was read before
     * the awaited checks, and a change of address or connection mode made
     * since clears the mark.
     */
    private static assertPlaintextTransport(node: Node, target: ProxyTarget, envInputs: readonly DeliveryEnvInput[]): void {
        if (envInputs.every((input) => input.encryption !== 'none')) return;
        const transport = plaintextEnvTransport({
            confidential: isResolvedTargetConfidential(node.id, target),
            trustedNetwork: DatabaseService.getInstance().getNode(node.id)?.env_trusted_network === true,
        });
        if (transport === null) {
            throw new Error(
                `Remote node "${node.name}" is reached over plain HTTP, so its environment files were not sent. Connect it over HTTPS or a Pilot tunnel that connects over HTTPS, or mark the node as on a trusted network, then retry.`,
            );
        }
    }

    /**
     * Write the deployment row, recording what caused the move.
     *
     * The cause is explicit because it cannot be recovered from the status: a
     * deploy that failed and a withdraw that failed both land on `failed`, and
     * they mean opposite things about whether the deployment is still there.
     */
    private setStatus(
        blueprintId: number,
        nodeId: number,
        status: BlueprintDeploymentStatus,
        cause: BlueprintDeploymentCause,
        extras: Partial<{
            applied_revision: number | null;
            last_deployed_at: number | null;
            last_drift_at: number | null;
            drift_summary: string | null;
            last_error: string | null;
        }> = {},
    ): BlueprintDeployment {
        return commitBlueprintDeploymentCause(cause, blueprintId, nodeId, {
            status,
            last_checked_at: Date.now(),
            ...extras,
        }, null);
    }

    /**
     * Re-run the name-conflict check for a deployment parked in `name_conflict`,
     * and release the row to `pending` only when the check finds the name free.
     * It never deploys: a `pending` row is picked up by the next reconcile tick,
     * which applies its own approval and state-review rules.
     *
     * A probe that cannot tell throws BlueprintOwnershipProbeError and leaves the
     * row untouched, because "could not check" is not "clear". A row that moved
     * while the probe ran (a tick, another operator) is not overwritten.
     */
    async recheckNameConflict(blueprint: Blueprint, node: Node): Promise<{ cleared: boolean; deployment: BlueprintDeployment }> {
        const db = DatabaseService.getInstance();
        const conflicting = await this.hasNameConflict(blueprint.name, node, blueprint.id);
        const current = db.getDeployment(blueprint.id, node.id);
        if (!current) throw new Error(`No deployment for blueprint ${blueprint.id} on node ${node.id}`);
        if (conflicting || current.status !== 'name_conflict') return { cleared: false, deployment: current };
        const deployment = this.setStatus(blueprint.id, node.id, 'pending', 'name_conflict_cleared', { last_error: null });
        return { cleared: true, deployment };
    }

    /**
     * Read the marker file from a target node, as a discriminated result.
     *
     * The three arms are load-bearing. `missing` is a fact about the node and
     * may be acted on; `failed` is an absence of evidence about it and may not,
     * because a node that could not be read cannot be assumed to be in any
     * particular state. Collapsing the two is what once let a network blip be
     * reported as drift, so the remote arm discriminates the same way the local
     * one already did.
     */
    async readMarker(blueprintName: string, node: Node): Promise<MarkerRead> {
        if (node.type === 'local') {
            return this.readLocalMarkerFromDisk(node.id, blueprintName);
        }
        return this.readRemoteMarker(blueprintName, node);
    }

    /**
     * Read a remote node's marker over HTTP, discriminating the same way the
     * local read does. A 404 is the leaf reporting the file is not there; every
     * other way of not getting a marker is `failed`, because a response Sencho
     * could not read says nothing about what is on the node.
     */
    private async readRemoteMarker(blueprintName: string, node: Node): Promise<MarkerRead> {
        const target = NodeRegistry.getInstance().getProxyTarget(node.id);
        if (!target) {
            return {
                kind: 'failed',
                error: `no proxy target is configured for node "${node.name}"`,
            };
        }
        const url = `${target.apiUrl.replace(/\/$/, '')}/api/stacks/${encodeURIComponent(blueprintName)}/files/content?path=${encodeURIComponent(BLUEPRINT_MARKER_FILENAME)}`;
        try {
            const res = await axios.get(url, {
                ...safeAxiosTransport(target.trustedLoopback),
                headers: this.remoteHeaders(target.apiToken),
                timeout: REMOTE_HTTP_TIMEOUT_MS,
                validateStatus: () => true,
            });
            // A 404 status alone does not mean the marker is absent. A leaf
            // predating this route, an apiUrl pointing at the wrong base path, or
            // any middlebox in between all answer 404 too, and each of those is a
            // node that could not be read, which is the case this discrimination
            // exists for. The leaf's own not-found answer is the one that carries
            // the code: this URL sends no rootId, so the read always resolves the
            // stack-source root, whose only absent path is sendFsError's ENOENT
            // branch. That body is ours and changes under our control; an
            // infrastructure 404 is not, so a bare 404 fails closed.
            if (res.status !== 200) {
                if (res.status === 404 && BlueprintService.extractApiCode(res.data) === 'NOT_FOUND') {
                    return { kind: 'missing' };
                }
                // The leaf's own message is the most useful part of a 4xx here: a
                // 403 from the leaf's permission check is a permission deny, not
                // a node that happened to be down.
                const detail = BlueprintService.extractApiError(res.data);
                const answer = `the node answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
                // A node connected with an API token is refused this read on
                // every version, because only the node credential's background
                // call may read the marker. Upgrading cannot fix that; the
                // stored credential has to change, so the error says so.
                const viaApiToken = res.status === 403
                    && !target.trustedLoopback
                    && classifyNodeCredential(target.apiToken) === 'api-token';
                return {
                    kind: 'failed',
                    error: viaApiToken
                        ? `${answer}${/[.!?]$/.test(answer) ? ' ' : '. '}${API_TOKEN_MARKER_READ_HINT}`
                        : answer,
                };
            }
            const body = res.data;
            const content = typeof body === 'string' ? body : (typeof body?.content === 'string' ? body.content : null);
            if (content == null) {
                return { kind: 'failed', error: 'the node answered with no file content' };
            }
            const marker = parseBlueprintMarker(content);
            // A 200 whose body does not parse is not treated the way an unparseable
            // marker on disk is. Locally those bytes were read from the file, so a
            // parse failure is provably a corrupt marker and reads as repairable
            // drift. Remotely the same signal is confounded with a body that some
            // intermediary rewrote, and a marker Sencho cannot read cannot prove
            // what a repair would overwrite. Marker writes are atomic, so the
            // corrupt-file case is close to unreachable anyway; the ambiguous one
            // is the response, and it is the response that must not authorize a
            // write.
            return marker ? { kind: 'present', marker } : { kind: 'failed', error: 'the marker file could not be parsed' };
        } catch (err) {
            return { kind: 'failed', error: BlueprintService.formatError(err) };
        }
    }

    /**
     * Returns true when a stack directory by this name exists on the target
     * node and the on-disk marker is missing, malformed, or references a
     * different blueprint ID. Throws BlueprintOwnershipProbeError when the
     * directory or marker cannot be probed (non-ENOENT I/O, a remote list
     * failure, a remote list this version cannot read, or a marker read that
     * failed).
     *
     * "Malformed" is local-only. A corrupt marker read off local disk is a fact
     * about the node and reports a conflict, while a remote marker that could
     * not be read is a failure to find out and throws, because calling it a
     * conflict would tell the operator an unowned stack is sitting there.
     */
    async hasNameConflict(blueprintName: string, node: Node, blueprintId: number): Promise<boolean> {
        if (node.type === 'local') {
            const baseDir = NodeRegistry.getInstance().getComposeDir(node.id);
            const stackDir = path.resolve(baseDir, blueprintName);
            if (!isPathWithinBase(stackDir, baseDir)) return true;
            try {
                const stat = await fsPromises.stat(stackDir);
                if (!stat.isDirectory()) return false;
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (code === 'ENOENT') return false;
                throw BlueprintService.ownershipProbeError(blueprintName, BlueprintService.formatError(err));
            }
            const markerRead = await this.readLocalMarkerFromDisk(node.id, blueprintName);
            if (markerRead.kind === 'failed') {
                throw BlueprintService.ownershipProbeError(blueprintName, markerRead.error);
            }
            return markerRead.kind === 'missing' || markerRead.marker.blueprintId !== blueprintId;
        }
        const target = NodeRegistry.getInstance().getProxyTarget(node.id);
        if (!target) {
            throw new BlueprintOwnershipProbeError(
                `Cannot verify stack ownership on remote node "${node.name}": no proxy target configured`,
            );
        }
        const baseUrl = target.apiUrl.replace(/\/$/, '');
        let listRes;
        try {
            listRes = await axios.get(`${baseUrl}/api/stacks`, {
                ...safeAxiosTransport(target.trustedLoopback),
                headers: this.remoteHeaders(target.apiToken),
                timeout: REMOTE_HTTP_TIMEOUT_MS,
                validateStatus: () => true,
            });
        } catch (err) {
            throw new BlueprintOwnershipProbeError(
                `Cannot verify stack ownership on remote node "${node.name}": ${BlueprintService.formatError(err)}`,
            );
        }
        if (listRes.status !== 200) {
            throw new BlueprintOwnershipProbeError(
                `Cannot verify stack ownership on remote node "${node.name}" (HTTP ${listRes.status})`,
            );
        }
        const raw: unknown = listRes.data;
        const listed: unknown[] = Array.isArray(raw) ? raw : [];
        // GET /api/stacks answers with the stack names themselves, so the
        // entries are the names and not objects carrying one. The list is
        // load-bearing rather than a fast path: the marker read below cannot
        // tell "stack is here with no marker" from "there is no such stack",
        // because both answer not-found. Reading the entries as objects made
        // the match below silently match nothing, so every remote name read as
        // clear from the day this arm was written.
        const names = listed.filter((entry): entry is string => typeof entry === 'string');
        // The array check is load-bearing: without it a non-array body yields two
        // empty lists, whose lengths match, and the body would read as a fully
        // readable empty node.
        const fullyReadable = Array.isArray(raw) && names.length === listed.length;
        if (!names.includes(blueprintName)) {
            // A name absent from a list this probe could read end to end is a
            // real answer. A name absent from a list that also held entries this
            // version cannot read is not: the entry that was dropped could be
            // the one being asked about, so refuse rather than report the name
            // free. Reading it as free is the failure this reader exists to
            // stop repeating.
            if (!fullyReadable) {
                throw new BlueprintOwnershipProbeError(
                    `Cannot verify stack ownership on remote node "${node.name}": the node answered with a stack list this version cannot read`,
                );
            }
            return false;
        }
        // A marker this node could not be asked about is not a marker that is
        // absent, and reporting it as a conflict would tell the operator a stack
        // they do not own is sitting there. The local arm above throws in the
        // same situation; the remote arm does too, which is what the function's
        // own contract already promised.
        const markerRead = await this.readMarker(blueprintName, node);
        if (markerRead.kind === 'failed') {
            throw BlueprintService.ownershipProbeError(blueprintName, markerRead.error);
        }
        return markerRead.kind === 'missing' || markerRead.marker.blueprintId !== blueprintId;
    }

    /** Read and parse a local on-disk marker without going through the remote HTTP path. */
    private async readLocalMarkerFromDisk(nodeId: number, stackName: string): Promise<MarkerRead> {
        try {
            // Canonical js/path-injection barrier inline with the read sink.
            const baseResolved = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
            const safePath = path.resolve(baseResolved, stackName, BLUEPRINT_MARKER_FILENAME);
            if (!safePath.startsWith(baseResolved + path.sep)) {
                return { kind: 'failed', error: 'Invalid stack path for blueprint marker' };
            }
            const content = await fsPromises.readFile(safePath, 'utf-8');
            const marker = parseBlueprintMarker(content);
            if (!marker) return { kind: 'missing' };
            return { kind: 'present', marker };
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') return { kind: 'missing' };
            return { kind: 'failed', error: BlueprintService.formatError(err) };
        }
    }

    /**
     * Deploy this blueprint to the given target node. Caller must have already
     * resolved that the target should receive this blueprint (selector match
     * passed, no state-review pending, etc.). This method handles the
     * name-conflict guard and the local/remote dispatch.
     */
    async deployToNode(blueprint: Blueprint, node: Node): Promise<DeployOutcome> {
        throwIfGitManagedDeploy(blueprint);
        if (!this.acquireLock(blueprint.id, node.id)) {
            return { status: 'pending' };
        }
        const started = Date.now();
        console.info('[BlueprintService] deploy start blueprint=%s node=%s type=%s revision=%s',
            sanitizeForLog(blueprint.name), node.id, node.type, blueprint.revision);
        diagnosticLog('deploy inputs', {
            blueprintId: blueprint.id,
            blueprintName: blueprint.name,
            nodeId: node.id,
            nodeType: node.type,
            revision: blueprint.revision,
            classification: blueprint.classification,
            driftMode: blueprint.drift_mode,
        });
        try {
            this.setStatus(blueprint.id, node.id, 'deploying', 'deploy_start');
            if (await this.hasNameConflict(blueprint.name, node, blueprint.id)) {
                this.setStatus(blueprint.id, node.id, 'name_conflict', 'name_conflict', {
                    last_error: `A stack named "${blueprint.name}" already exists on this node and is not managed by Sencho.`,
                });
                console.warn('[BlueprintService] deploy name conflict blueprint=%s node=%s durationMs=%s',
                    sanitizeForLog(blueprint.name), node.id, Date.now() - started);
                return { status: 'name_conflict', error: 'name_conflict' };
            }
            // Best-effort stamping: a fresh Inline deploy is not a repair, so an
            // unresolvable binding must not block it. When it does resolve, the
            // marker records what was installed so later drift checks have
            // on-node evidence to compare against.
            const store = GitOpsStore.getInstance();
            const liveApp = store.getLiveBlueprintApplication(blueprint.id);
            const marker = this.buildMarker(
                blueprint,
                recordableApplication(liveApp)
                    ? resolveRuntimeRepairBinding(store, liveApp, store.getTarget(liveApp.id, node.id))
                    : undefined,
            );
            if (node.type === 'local') {
                diagnosticLog('deploy branch', { blueprintId: blueprint.id, nodeId: node.id, target: 'local' });
                await this.deployLocal(blueprint, node, marker);
            } else {
                diagnosticLog('deploy branch', { blueprintId: blueprint.id, nodeId: node.id, target: 'remote' });
                await this.deployRemote(blueprint, node, marker);
            }
            this.setStatus(blueprint.id, node.id, 'active', 'deploy_ack', {
                applied_revision: blueprint.revision,
                last_deployed_at: Date.now(),
                last_drift_at: null,
                drift_summary: null,
                last_error: null,
            });
            await freezeInlineRevisionAfterDeploy({
                blueprintId: blueprint.id,
                nodeId: node.id,
                actor: null,
            });
            console.info('[BlueprintService] deploy complete blueprint=%s node=%s durationMs=%s',
                sanitizeForLog(blueprint.name), node.id, Date.now() - started);
            return { status: 'active' };
        } catch (err) {
            if (err instanceof BlueprintNameConflictError) {
                this.setStatus(blueprint.id, node.id, 'name_conflict', 'name_conflict', { last_error: err.message });
                console.warn('[BlueprintService] deploy name conflict blueprint=%s node=%s durationMs=%s',
                    sanitizeForLog(blueprint.name), node.id, Date.now() - started);
                return { status: 'name_conflict', error: 'name_conflict' };
            }
            // A registry delivery refusal keeps its machine-readable code on
            // the outcome; the message also carries it because the blueprint
            // deployment's last_error record is a string column.
            const refusal = registryDeliveryRefusal(err);
            const message = refusal
                ? appendRegistryDeliveryCode(BlueprintService.formatError(err), refusal.code)
                : BlueprintService.formatError(err);
            this.setStatus(blueprint.id, node.id, 'failed', 'deploy_fail', { last_error: message });
            console.error('[BlueprintService] deploy failed blueprint=%s node=%s durationMs=%s error=%s',
                sanitizeForLog(blueprint.name), node.id, Date.now() - started, sanitizeForLog(message));
            return { status: 'failed', error: message, code: refusal?.code };
        } finally {
            this.releaseLock(blueprint.id, node.id);
        }
    }

    /**
     * Withdraw a blueprint from the target node: docker compose down, delete
     * the directory. Caller must have already cleared the eviction guard
     * (stateful blueprints require explicit operator confirmation).
     */
    async withdrawFromNode(blueprint: Blueprint, node: Node): Promise<DeployOutcome> {
        if (!this.acquireLock(blueprint.id, node.id)) {
            return { status: 'pending' };
        }
        const started = Date.now();
        console.info('[BlueprintService] withdraw start blueprint=%s node=%s type=%s',
            sanitizeForLog(blueprint.name), node.id, node.type);
        diagnosticLog('withdraw inputs', {
            blueprintId: blueprint.id,
            blueprintName: blueprint.name,
            nodeId: node.id,
            nodeType: node.type,
            classification: blueprint.classification,
        });
        try {
            this.setStatus(blueprint.id, node.id, 'withdrawing', 'withdraw_start');
            // Ownership is validated on the node that owns the stack, inside the delete lock.
            if (node.type === 'local') {
                diagnosticLog('withdraw branch', { blueprintId: blueprint.id, nodeId: node.id, target: 'local' });
                const localOutcome = await this.withdrawLocal(blueprint, node);
                if (localOutcome.status !== 'withdrawn') return localOutcome;
            } else {
                diagnosticLog('withdraw branch', { blueprintId: blueprint.id, nodeId: node.id, target: 'remote' });
                const remoteOutcome = await this.withdrawRemote(blueprint, node);
                if (remoteOutcome.status !== 'withdrawn') return remoteOutcome;
            }
            commitBlueprintDeploymentRemoved(blueprint.id, node.id, null);
            console.info('[BlueprintService] withdraw complete blueprint=%s node=%s durationMs=%s',
                sanitizeForLog(blueprint.name), node.id, Date.now() - started);
            return { status: 'withdrawn' };
        } catch (err) {
            const message = BlueprintService.formatError(err);
            this.setStatus(blueprint.id, node.id, 'failed', 'withdraw_fail', { last_error: `withdraw failed: ${message}` });
            console.error('[BlueprintService] withdraw failed blueprint=%s node=%s durationMs=%s error=%s',
                sanitizeForLog(blueprint.name), node.id, Date.now() - started, sanitizeForLog(message));
            return { status: 'failed', error: message };
        } finally {
            this.releaseLock(blueprint.id, node.id);
        }
    }

    /**
     * Inspect deployment state on a node and classify drift for the reconciler.
     * `matched` means marker + running containers + a comparable exact/qualified
     * expected set whose identity matches the observation. `drifted` means a
     * divergence (marker/revision/not-running/digest mismatch), optionally
     * carrying a `repairBlock` saying Enforce may not act on it. `unverified`
     * means the check could not prove either side (no application row,
     * unreachable node, missing expected set, or non-comparable observation).
     * It carries a block only when a repair is barred outright; a marker that
     * merely fails to prove the repair authority is not one, because nothing
     * would have attempted a repair anyway.
     *
     * Drift is detected even when the repair is blocked. A legacy marker or a
     * superseded rollout says Sencho may not overwrite what is running; it does
     * not say the workload is fine.
     */
    async checkForDrift(blueprint: Blueprint, node: Node): Promise<DriftCheckResult> {
        // Two blocks, named apart, because they reach different surfaces.
        //
        // A binding hold is a standing decision that Sencho must not write to this
        // target, whatever the check can or cannot classify. A marker that names
        // no generation, or a different one, says only that a repair could not
        // prove what it would overwrite, and nothing about whether the workload
        // is drifted.
        //
        // A drifted result carries whichever applies, because a repair is about to
        // be attempted and the mutation sites trust this result: `deployToNode` and
        // `reapplyAuthorizedMaterialization` will write to the node on its strength.
        // An unverified result attempts no repair, and the reconciler's only use of
        // its block is recording a hold and an alert, so it carries the binding
        // hold alone. Carrying the marker case there would report every target
        // whose marker predates the generation fields as held on any tick the check
        // could not classify, and announce a declined auto-fix that was never due.
        //
        // Declared out here rather than inside the try so the catch can reach them:
        // a transport failure is exactly the case where a hold must survive.
        let bindingBlock: RepairBlock | undefined;
        let markerBlock: RepairBlock | undefined;
        const drifted = (reason: string, cause: DriftCause): DriftCheckResult => {
            const block = bindingBlock ?? markerBlock;
            return { kind: 'drifted', reason, cause, ...(block ? { repairBlock: block } : {}) };
        };
        const unverified = (reason: string): DriftCheckResult => ({
            kind: 'unverified',
            reason,
            ...(bindingBlock ? { repairBlock: bindingBlock } : {}),
        });
        try {
            const store = GitOpsStore.getInstance();
            const app = store.getLiveBlueprintApplication(blueprint.id);
            if (!recordableApplication(app)) {
                return { kind: 'unverified', reason: 'no recordable GitOps application' };
            }

            const target = store.getTarget(app.id, node.id);
            // A Blueprint with no target row has no runtime to speak about, so
            // this check cannot classify anything. That is missing evidence, not
            // a decision to decline a repair.
            if (!target) return { kind: 'unverified', reason: 'no GitOps target for this node' };

            // Resolved first so the rest of the check can carry the block, not
            // stop on it.
            const binding = resolveRuntimeRepairBinding(store, app, target);
            if (binding.kind === 'hold') {
                bindingBlock = { reason: binding.reason, detail: describeRuntimeRepairHold(binding.reason) };
            }

            const markerRead = await this.readMarker(blueprint.name, node);
            // A marker that could not be read is not a marker that is gone. This
            // is the same transport failure the catch at the end of this function
            // already refuses to answer with drift for, so it has to be refused
            // here too: returning `drifted` would send Enforce to write to a node
            // that has just demonstrated it cannot be read.
            if (markerRead.kind === 'failed') {
                return unverified(`marker file could not be read: ${markerRead.error}`);
            }
            if (markerRead.kind === 'missing') {
                return drifted('marker file missing on node', 'revision');
            }
            const marker = markerRead.marker;
            if (marker.blueprintId !== blueprint.id) {
                return drifted('marker references a different blueprint', 'revision');
            }
            // A marker that names no generation, or a different one than the
            // target acknowledged, means a repair could not prove what it would
            // overwrite. It says nothing about whether the workload is drifted,
            // so it blocks the repair and the container and digest checks below
            // still run. Returning here instead is what let an upgrade hide a
            // stopped container on every Git-managed target in the fleet.
            if (app.target_mode === 'blueprint' && !bindingBlock && binding.kind === 'binding') {
                if (!marker.generationId) {
                    markerBlock = {
                        reason: 'evidence_incomplete',
                        detail: 'the marker on this node names no generation, so a repair could not prove what it would overwrite',
                    };
                } else if (marker.generationId !== binding.acceptedGenerationId) {
                    markerBlock = {
                        reason: 'binding_incoherent',
                        detail: `the node runs generation ${marker.generationId} but this target acknowledged ${binding.acceptedGenerationId}`,
                    };
                }
            }
            if (marker.revision !== blueprint.revision) {
                return drifted(
                    `revision drift (node has ${marker.revision}, blueprint is ${blueprint.revision})`,
                    'revision',
                );
            }

            const containerState = await this.containerHealth(blueprint.name, node);
            if (containerState.kind === 'unreachable') {
                return unverified(containerState.detail);
            }
            if (containerState.kind === 'not_running') {
                return drifted(containerState.detail, 'container');
            }

            const observed = await this.observeRuntimeIdentity(blueprint.name, node);
            if (!observed) {
                return unverified('runtime identity could not be collected');
            }
            // Recorded on every path that reaches here, including a blocked one.
            // A hold says Sencho may not overwrite the workload; it is not a
            // reason to stop recording what the workload is.
            this.recordRuntimeObservation(blueprint.name, node, app.id, observed);

            // With no resolved binding there is no authority to compare against,
            // so the artifact question cannot be answered either way. The block
            // travels with the answer so the hold is still visible.
            if (binding.kind === 'hold') {
                return unverified('no authoritative artifact set to compare the observation against');
            }

            // The expected set is the one this target acknowledged. Reading the
            // application's current set here would let a newer accepted
            // generation redefine what an older target is compared against, and
            // a target matching a generation it never acknowledged is not
            // converged.
            const expectedSetId = binding.artifactSetId;
            const expectedRow = store.getArtifactSet(expectedSetId);
            if (
                !expectedRow
                || (expectedRow.qualification !== 'exact' && expectedRow.qualification !== 'qualified')
            ) {
                // The freeze could not resolve an identity when it ran, so this
                // target has nothing approved to compare against until a resolve
                // succeeds. Today only the next deploy of this revision produces
                // one, which makes an unrelated redeploy the price of proving what
                // is running. The freeze cannot simply be re-run to fix that: it
                // is keyed to the revision and short-circuits once a generation
                // exists, so retrying means re-resolving the generation that is
                // already frozen.
                const retried = await this.retryArtifactFreeze(
                    blueprint, node, app.id, binding, expectedRow,
                );
                if (!retried) {
                    return unverified('expected artifact set is not comparable');
                }
                // The expectation the retry just produced has not been reviewed
                // by anyone, and Enforce would act on it this same tick. A
                // resolve that resolves a tag which moved while the identity was
                // unproven would otherwise let Enforce redeploy the node onto a
                // digest no approval ever saw, which is precisely the automatic
                // advancement a retry must not cause.
                //
                // So the tick that produces the expectation declines to judge by
                // it. What that buys is exactly one reconciler interval and no
                // more: the next tick compares against the new expectation and,
                // if the tag moved, reports drift that Enforce will repair. It is
                // a delay, not an approval gate, and it does not hand an operator
                // a review window. Claiming otherwise here would be the kind of
                // comment that makes a reader believe a hold exists.
                return unverified('expected artifact set resolved on this pass, awaiting a settled comparison');
            }
            let expectedIdentity: string | null = null;
            let expectedServices: ServiceArtifactEvidence[] | undefined;
            try {
                const decoded = decodeArtifactEvidenceJson(expectedRow.evidence_json);
                expectedIdentity = 'identity' in decoded ? decoded.identity : null;
                expectedServices = 'services' in decoded ? decoded.services : undefined;
            } catch {
                return unverified('expected artifact evidence is invalid');
            }
            if (!expectedIdentity) {
                return unverified('expected artifact identity missing');
            }

            if (observed.kind !== 'exact' && observed.kind !== 'qualified') {
                return unverified(`observation is ${observed.kind}`);
            }
            if (expectedServices && expectedServices.length > 0) {
                if (!observed.services || observed.services.length === 0) {
                    return unverified('observation has no per-service digest evidence');
                }
                if (comparableObservationMatches(expectedServices, observed)) {
                    return { kind: 'matched' };
                }
                return drifted('runtime artifact identity differs from the expected artifact set', 'digest');
            }
            if (observed.identity !== expectedIdentity) {
                return drifted('runtime artifact identity differs from the expected artifact set', 'digest');
            }
            return { kind: 'matched' };
        } catch (err) {
            // Prefer unverified over drifted so a transport failure cannot
            // trigger Enforce against an unreachable or half-observed node.
            return unverified(BlueprintService.formatError(err));
        }
    }

    /**
     * Generations whose retry has been refused, keyed `applicationId:nodeId`.
     *
     * A refusal is a statement about the authored content, so it stays true for
     * that generation no matter how many times it is asked. Without this the
     * refusal is re-derived on every reconcile tick: a refusal writes no evidence
     * row, so the latest row's stamp never moves, the throttle never closes, and
     * an unmodellable Blueprint would be re-parsed and re-logged every minute
     * forever. Remembering the generation is enough because anything that could
     * change the answer (an edit, a redeploy) mints a new one, and the deploy path
     * resolves from the rendered model without consulting this.
     *
     * In memory on purpose: the worst case after a restart is one redundant
     * refusal per affected target, which is not worth a persisted contract.
     */
    private readonly refusedFreezeRetries = new Map<string, string>();

    /**
     * Whether the recorded failure is one a retry can clear.
     *
     * Read from the evidence of the row that was actually recorded last, not from
     * the expected set. The distinction is the whole reason this gate works: a
     * resolve that fails records a fresh row that does **not** advance the
     * expected pointer (`allowedExpectedAdvance` refuses anything but
     * exact/qualified), so a gate keyed to the expected set reads the original
     * freeze placeholder forever and re-tries a permanently failed resolve every
     * interval. A build-only stack is the sharpest case: its expected set stays
     * `unresolved` for the generation's whole life, while every recorded row says
     * `local_build_unverified`, which no retry can ever change.
     *
     * Decoded from per-service evidence rather than inferred from the
     * qualification alone, because the qualification collapses distinct causes.
     * A set whose services all failed permanently is skipped: retrying it would
     * re-derive the same answer on every interval, spend registry traffic, and
     * append an evidence row each time to a table nothing prunes, while telling
     * the operator it will clear.
     *
     * A set with no per-service evidence at all is retried. That is what the
     * freeze placeholder looks like before any resolve has run, and it is exactly
     * the case this path exists for. Genuine damage to the evidence blob is
     * reported as its own limitation by the projection rather than being retried
     * silently here.
     */
    private artifactRetryCanSucceed(latestRow: GitOpsArtifactSetRow): boolean {
        let services: ServiceArtifactEvidence[] | undefined;
        try {
            const decoded = decodeArtifactEvidenceJson(latestRow.evidence_json);
            services = 'services' in decoded ? decoded.services : undefined;
        } catch {
            // Unreadable evidence is a projection-level defect. Retrying cannot
            // repair the blob, and the drift check reports it either way.
            return false;
        }
        if (!services || services.length === 0) return true;
        // Every service must have a clearable cause. One permanent failure is
        // enough to hold the set back, because the resolve reduces to the
        // weakest qualification across services.
        return services.every((service) => {
            // A resolved service (null failureClass) inside an otherwise
            // unresolved set is the mixed case the freeze can still complete.
            if (service.failureClass === null) return true;
            return RETRYABLE_SERVICE_FAILURES.has(service.failureClass);
        });
    }

    /**
     * Whether a Git-managed application's accepted generation still needs a
     * preparation retry.
     *
     * Same durable gate as the per-target artifact retry: a set whose recorded
     * evidence says every service failed permanently is not retried, because
     * each attempt appends an evidence row to a table nothing prunes. The clock
     * is the latest recorded evidence row, not an in-memory timestamp, so a
     * restart does not bypass the interval.
     */
    gitManagedPreparationRetryDue(app: GitOpsApplicationRow): boolean {
        if (app.target_mode !== 'blueprint' || !app.accepted_generation_id) return false;
        const store = GitOpsStore.getInstance();
        const expected = app.artifact_set_id ? store.getArtifactSet(app.artifact_set_id) : undefined;
        if (expected && (expected.qualification === 'exact' || expected.qualification === 'qualified')) {
            return false;
        }
        const latest = app.latest_artifact_set_id
            ? store.getArtifactSet(app.latest_artifact_set_id)
            : expected;
        if (latest) {
            if (!RETRYABLE_ARTIFACT_QUALIFICATIONS.has(latest.qualification)) return false;
            if (!this.artifactRetryCanSucceed(latest)) return false;
            const intervalMs = DatabaseService.getInstance().getGitOpsArtifactRetryIntervalMins() * 60_000;
            if (Date.now() - latest.created_at < intervalMs) return false;
        }
        return true;
    }

    /**
     * Re-resolve a freeze whose registry resolve could not complete.
     *
     * Answers whether a *new* expectation was produced, so the caller can hold
     * this tick's comparison back and let the next one judge evidence nobody has
     * seen yet.
     *
     * Gated on how recently the unresolved expectation was recorded, because the
     * reconciler runs this whole check every 60 seconds and a registry that is
     * down would otherwise be asked once per target per tick forever.
     *
     * The gate reads the *latest* evidence for the generation, not the expected
     * set. The distinction is load-bearing: a failed resolve records a fresh
     * `unavailable` row that does **not** advance the expected pointer
     * (`allowedExpectedAdvance` refuses it), so dating the window from the
     * expected set would pin it to the original freeze forever and the second
     * tick onwards would retry every 60 seconds. The latest pointer advances on
     * every recorded resolve, successful or not, so it moves with each attempt.
     *
     * Reading a row rather than keeping a timer means there is no schedule to
     * manage and no state to reconcile across restarts: the next attempt happens
     * once the current window has elapsed. The interval is the operator's to set.
     *
     * Failure is logged and dropped rather than raised, and answers false. A
     * retry that cannot resolve leaves exactly the state it found, and the caller
     * is about to report `unverified`, which is the honest answer for a target
     * with no provable approved identity. Letting the rejection escape would fail
     * the whole drift check, including the parts that had already answered.
     */
    private async retryArtifactFreeze(
        blueprint: Blueprint,
        node: Node,
        applicationId: string,
        binding: Extract<ReturnType<typeof resolveRuntimeRepairBinding>, { kind: 'binding' }>,
        expectedRow: GitOpsArtifactSetRow | undefined,
    ): Promise<boolean> {
        if (!expectedRow) {
            // No set to date the window from, so there is nothing to throttle
            // against. A missing pointer is a different defect from a failed
            // resolve, and re-resolving on every tick would paper over it.
            return false;
        }
        // A generation whose retry was already refused is not asked again. See
        // `refusedFreezeRetries` for why this cannot be a time-based gate.
        if (this.refusedFreezeRetries.get(`${applicationId}:${node.id}`) === binding.acceptedGenerationId) {
            return false;
        }

        // Everything below judges the *latest* recorded evidence, which is the one
        // row a failed resolve can actually move. Reading the expected set here
        // was the bug in this gate: a failed resolve writes a new row without
        // advancing the expected pointer, so the expected set keeps describing the
        // original freeze and a permanent failure looked clearable forever.
        const store = GitOpsStore.getInstance();
        const target = store.getTarget(applicationId, node.id);
        const latestRow = (target?.latest_artifact_set_id
            ? store.getArtifactSet(target.latest_artifact_set_id)
            : undefined) ?? expectedRow;

        if (!RETRYABLE_ARTIFACT_QUALIFICATIONS.has(latestRow.qualification)) return false;
        if (!this.artifactRetryCanSucceed(latestRow)) return false;

        // Falls back to the expected set's own age for a target that never
        // recorded one, so a missing latest pointer throttles on the original
        // freeze rather than retrying every tick.
        const lastAttemptAt = latestRow.created_at;
        const intervalMs = DatabaseService.getInstance().getGitOpsArtifactRetryIntervalMins() * 60_000;
        // No clamp on the age, and deliberately: a stamp dated in the future (a
        // clock step backwards, or a database restored from a host whose clock
        // ran ahead) makes the age negative, which fails the same comparison and
        // therefore waits out a full interval rather than retrying at once. That
        // is the direction to be wrong in: a wrong-in-the-past stamp delays a
        // retry by one interval, a wrong-in-the-future one would hammer a
        // registry that is already struggling.
        if (Date.now() - lastAttemptAt < intervalMs) return false;

        // Skipped, not blocked, when a deploy holds this target's lock. A
        // deploy resolves the freeze itself, so a concurrent retry would only
        // contend for the same artifact rows.
        if (!this.acquireLock(blueprint.id, node.id)) return false;
        try {
            // Whether the expectation actually moved is what separates "resolved,
            // so hold this tick's comparison" from "tried, and there was nothing
            // to resolve". The producer reports it from the target's pointer,
            // because it is the pointer the next tick compares against and the one
            // Enforce would pin to. A Git-managed Blueprint resolves from the
            // accepted generation's own materialization through the same
            // approved-content parser the Inline retry uses; its accepted
            // generation is the binding's, and the application-level set it
            // advances is what rollout authorization reads.
            const liveApp = store.getLiveBlueprintApplication(blueprint.id);
            const outcome = liveApp?.target_mode === 'blueprint'
                ? (await materializeAndFreezeGitManagedArtifactSet({
                    applicationId,
                    generationId: binding.acceptedGenerationId,
                    actor: null,
                    trigger: 'git_managed_artifact_freeze_retried',
                    nodeId: node.id,
                })).status
                : await retryInlineArtifactFreeze({
                    blueprintId: blueprint.id,
                    nodeId: node.id,
                    generationId: binding.acceptedGenerationId,
                });
            if (outcome === 'refused') {
                this.refusedFreezeRetries.set(
                    `${applicationId}:${node.id}`,
                    binding.acceptedGenerationId,
                );
            }
            return outcome === 'resolved';
        } catch (err) {
            // Nothing was resolved, so the caller keeps the expectation it had.
            // Answering false rather than falling through matters: this return is
            // the only thing that stops a second attempt running outside the lock
            // that the `finally` just released.
            console.error(
                '[BlueprintService] artifact freeze retry failed blueprint=%s node=%s error=%s',
                sanitizeForLog(blueprint.name),
                node.id,
                sanitizeForLog(BlueprintService.formatError(err)),
            );
            return false;
        } finally {
            this.releaseLock(blueprint.id, node.id);
        }
    }

    /**
     * Record the identity a target is actually running, so the drift surfaces
     * and the projection can report it. A failure to record is logged and
     * swallowed: the observation is evidence, not authority, and losing it must
     * not turn into a crash on the reconciler tick.
     */
    private recordRuntimeObservation(
        blueprintName: string,
        node: Node,
        applicationId: string,
        observed: ObservedArtifactIdentity,
    ): void {
        try {
            GitOpsTransitions.getInstance().recordObservedRuntimeArtifact({
                applicationId,
                nodeId: node.id,
                observed,
                envelope: envelopeFor(null, 'blueprint_drift_observe'),
            });
        } catch (error) {
            console.error(
                '[BlueprintService] Failed to record runtime observation for blueprint %s node %d:',
                sanitizeForLog(blueprintName),
                node.id,
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    private async observeRuntimeIdentity(
        blueprintName: string,
        node: Node,
    ): Promise<ObservedArtifactIdentity | null> {
        if (node.type === 'local') {
            return observeStackRuntimeArtifact({ stackName: blueprintName, nodeId: node.id });
        }
        return fetchRemoteRuntimeArtifactIdentity(node.id, blueprintName);
    }

    private async containerHealth(
        blueprintName: string,
        node: Node,
    ): Promise<{ kind: 'running' } | { kind: 'not_running'; detail: string } | { kind: 'unreachable'; detail: string }> {
        try {
            // Docker Compose normalizes the project name to lowercase. Match the same canonical form.
            const projectName = blueprintName.toLowerCase();
            if (node.type === 'local') {
                const docker = NodeRegistry.getInstance().getDocker(node.id);
                const containers = await docker.listContainers({
                    all: true,
                    filters: { label: [`com.docker.compose.project=${projectName}`] },
                });
                if (containers.length === 0) {
                    return { kind: 'not_running', detail: 'no containers running for this blueprint' };
                }
                const notRunning = containers.filter(c => c.State !== 'running');
                if (notRunning.length > 0) {
                    const first = notRunning[0];
                    return {
                        kind: 'not_running',
                        detail: `container "${first.Names[0] ?? first.Id.slice(0, 12)}" is ${first.State}`,
                    };
                }
                return { kind: 'running' };
            }
            const target = NodeRegistry.getInstance().getProxyTarget(node.id);
            if (!target) {
                return { kind: 'unreachable', detail: 'remote node not reachable (no proxy target)' };
            }
            const url = `${target.apiUrl.replace(/\/$/, '')}/api/stacks/${encodeURIComponent(blueprintName)}/containers`;
            const res = await axios.get(url, {
                ...safeAxiosTransport(target.trustedLoopback),
                headers: this.remoteHeaders(target.apiToken),
                timeout: REMOTE_HTTP_TIMEOUT_MS,
                validateStatus: () => true,
            });
            if (res.status !== 200) {
                return { kind: 'unreachable', detail: `remote stack lookup returned HTTP ${res.status}` };
            }
            const list = Array.isArray(res.data) ? res.data as Array<{ State?: string; Names?: string[]; Id?: string }> : [];
            if (list.length === 0) {
                return { kind: 'not_running', detail: 'remote stack has no containers' };
            }
            const notRunning = list.filter(c => (c.State ?? '') !== 'running');
            if (notRunning.length > 0) {
                const first = notRunning[0];
                return {
                    kind: 'not_running',
                    detail: `remote container "${first.Names?.[0] ?? first.Id?.slice(0, 12)}" is ${first.State}`,
                };
            }
            return { kind: 'running' };
        } catch (err) {
            return { kind: 'unreachable', detail: BlueprintService.formatError(err) };
        }
    }

    // ---- local primitives ----

    /** Returns whether the stack directory exists. Throws on non-ENOENT I/O. */
    private async stackDirExists(nodeId: number, blueprintName: string): Promise<boolean> {
        // Inline containment barrier at the stat sink. The scanner does not
        // credit the wrapped isPathWithinBase helper, so the check has to sit
        // with the call it protects.
        const baseResolved = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
        const stackDir = path.resolve(baseResolved, blueprintName);
        if (!stackDir.startsWith(baseResolved + path.sep)) {
            throw new BlueprintOwnershipProbeError(`Invalid stack path for "${blueprintName}"`);
        }
        try {
            const stat = await fsPromises.stat(stackDir);
            return stat.isDirectory();
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') return false;
            throw new BlueprintOwnershipProbeError(
                `Cannot access stack directory "${blueprintName}": ${BlueprintService.formatError(err)}`,
            );
        }
    }

    private async deployLocal(blueprint: Blueprint, node: Node, marker: BlueprintMarker): Promise<void> {
        const imageRefs = BlueprintAnalyzer.extractImageRefs(blueprint.compose_content);
        const gate = await enforcePolicyForImageRefs(blueprint.name, node.id, imageRefs, {
            bypass: false,
            actor: 'blueprint-reconciler',
            // The blueprint's own content is what will be applied and pulled, and
            // the reconciler has nobody to ask.
            imageSource: 'compose',
            unattended: true,
            auditMethod: 'POST',
            auditPath: `/api/blueprints/${blueprint.id}/apply`,
            // The apply below runs the gate again against the stack as written to
            // disk and audits that decision. This earlier one evaluates the
            // blueprint's authored content for the same operation, so a row from
            // each would count one apply twice.
            recordAllowedEvidence: false,
        }, undefined, true);
        if (!gate.ok) {
            throw new Error(describePolicyBlock(gate.policy, gate.violations, 'deploy', gate.evidence));
        }

        const outcome = await this.applyLocalUnderLock(
            node.id,
            blueprint.name,
            blueprint.compose_content,
            JSON.stringify(marker, null, 2),
            `/api/blueprints/${blueprint.id}/deployments/${node.id}`,
        );
        if (!outcome.ran) {
            throw new Error(stackOpSkipMessage(blueprint.name, outcome.existingAction));
        }
        triggerPostDeployScan(blueprint.name, node.id).catch(err => {
            console.error('[BlueprintService] post-deploy scan failed for "%s" on node %s: %s',
                sanitizeForLog(blueprint.name), node.id, sanitizeForLog(BlueprintService.formatError(err)));
        });
    }

    /**
     * Create the stack if needed, write the compose file, run the deploy policy
     * gate and deploy, then write the marker, all under the per-stack operation
     * lock. The marker is written only after a successful deploy so a failed
     * apply cannot claim an applied revision that never ran. Runs on the node
     * that owns the stack: deployLocal calls it for the hub's own node, and the
     * /api/blueprints/apply-local route calls it on a remote node receiving a
     * blueprint apply from its hub. On lock conflict nothing is written and
     * { ran: false } is returned.
     */
    async applyLocalUnderLock(
        nodeId: number,
        stackName: string,
        composeContent: string,
        markerContent: string,
        auditPath: string,
        options: {
            allowGitManaged?: boolean;
            digestPins?: DigestPinsMap;
            /** Capture a recovery generation of the pre-deploy state (atomic deploy). */
            captureRecovery?: boolean;
            /** GitOps binding to record on that recovery generation, when known. */
            recoveryBinding?: GitOpsRecoveryCapture;
            /**
             * The environment files the hub sends with a Git-managed rollout.
             * Undefined means the hub sent none (an older hub, or an Inline
             * apply), and nothing on disk is written or removed.
             */
            envInputs?: ParsedEnvInputFile[];
            /**
             * In-process only, for the hub's own target: what the dispatcher
             * resolved from hub records to decrypt age-encrypted env files with.
             * The `apply-local` route never sets it, so a node never decrypts
             * on a request's say-so.
             */
            hubDecrypt?: HubDecryptBinding;
            /**
             * From the hub-to-node hop: the hub and Blueprint this node's own
             * keys must be pinned to. The route sets it only on that hop.
             */
            targetDecrypt?: TargetDecryptBinding;
            /**
             * A drift repair only: environment files that must already be in
             * the stack. Checked under the stack lease before anything is
             * created or written; the apply is refused when one is absent.
             */
            requireEnvInputs?: string[];
        } = {},
    ): Promise<{ ran: true; policyEvidence?: AllowedPolicyEvidence; envInputs?: EnvInputsEcho } | { ran: false; existingAction: StackOpAction }> {
        const expected = parseBlueprintMarker(markerContent);
        if (!expected) {
            throw new Error('Invalid blueprint marker');
        }
        if (options.envInputs) {
            assertEnvInputsDeliverableHere(options.envInputs, {
                canDecryptAge: options.hubDecrypt !== undefined || options.targetDecrypt !== undefined,
            });
            assertMarkerRecordsEnvInputs(expected, options.envInputs);
        }
        if (!options.allowGitManaged) {
            throwIfGitManagedDeploy(DatabaseService.getInstance().getBlueprint(expected.blueprintId));
        }
        const fs = FileSystemService.getInstance(nodeId);
        let policyEvidence: AllowedPolicyEvidence | undefined;
        let envEcho: EnvInputsEcho | undefined;
        const lock = await StackOpLockService.getInstance().runExclusive(
            nodeId, stackName, 'deploy', 'system',
            async () => {
                let createdStack = false;
                let previousMarker: BlueprintMarker | null = null;
                let undoEnvInputs: (() => Promise<void>) | null = null;
                const stackExists = await this.stackDirExists(nodeId, stackName);
                if (stackExists) {
                    const existing = await this.readLocalMarkerFromDisk(nodeId, stackName);
                    if (existing.kind === 'failed') {
                        throw new BlueprintOwnershipProbeError(
                            `Cannot verify ownership of stack "${stackName}": ${existing.error}`,
                        );
                    }
                    if (existing.kind === 'missing' || existing.marker.blueprintId !== expected.blueprintId) {
                        throw new BlueprintNameConflictError(
                            `A stack named "${stackName}" already exists on this node and is not managed by this blueprint.`,
                        );
                    }
                    previousMarker = existing.marker;
                }
                // A repair's required files are checked after ownership, so a
                // stack another owner holds reads as the name conflict it is,
                // and before anything is created or written.
                const required = options.requireEnvInputs ?? [];
                if (required.length > 0) {
                    const absent = await envInputAbsence(NodeRegistry.getInstance().getComposeDir(nodeId), stackName, required);
                    if (absent !== null) throw new EnvInputsAbsentError(absent.path, absent.state);
                }
                if (stackExists) {
                    // Under the lock and before this apply changes anything
                    // (no recovery point, no compose write, no env write): a
                    // delivery the apply could not undo is refused here. A new
                    // stack has no file to keep a copy of.
                    if (options.envInputs) await assertEnvInputsRestorable(fs, stackName, options.envInputs);
                } else {
                    await fs.createStack(stackName);
                    createdStack = true;
                }
                let previousComposeContent: string | null = null;
                if (!createdStack) {
                    const prior = await fs.readStackFile(stackName, COMPOSE_FILENAME);
                    if (prior.oversized || prior.binary || prior.content === undefined) {
                        throw new Error(
                            `Cannot snapshot existing compose for blueprint apply on "${stackName}"`,
                        );
                    }
                    previousComposeContent = prior.content;
                }
                // The recovery point must describe the project as it stands
                // before this apply, so it is captured before the new compose
                // is written. A newly created stack has no prior state and no
                // rollback to offer.
                let recoveryId: string | null = null;
                if (options.captureRecovery === true && !createdStack) {
                    const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
                    const recoverySvc = StackUpdateRecoveryService.getInstance();
                    let candidate: Awaited<ReturnType<typeof recoverySvc.captureCandidate>>;
                    try {
                        candidate = await recoverySvc.captureCandidate({
                            nodeId,
                            stackName,
                            createdBy: 'blueprint-rollout',
                            operationKind: 'deployment',
                            gitopsBinding: options.recoveryBinding,
                        });
                    } catch (captureErr) {
                        // The capture's own error, whatever is shown below.
                        console.warn(
                            '[BlueprintService] Could not record the recovery point of "%s" before a rollout: %s',
                            sanitizeForLog(stackName),
                            sanitizeForLog(BlueprintService.formatError(captureErr)),
                        );
                        // The capture renders the stack as it stands. A required
                        // env_file an earlier rollout delivered that Compose
                        // cannot read is a cause of that failure: name it,
                        // instead of the render error that only points at the
                        // compose and env files. Nothing is named otherwise.
                        // This apply writes nothing before the capture.
                        let unreadable: Awaited<ReturnType<typeof unreadableRequiredEnvFile>> = null;
                        try {
                            if (previousComposeContent !== null && (previousMarker?.envInputs?.length ?? 0) > 0) {
                                unreadable = await unreadableRequiredEnvFile(
                                    path.join(fs.getBaseDir(), stackName),
                                    previousComposeContent,
                                    (previousMarker?.envInputs ?? []).map((entry) => entry.path),
                                );
                            }
                        } catch (lookupErr) {
                            // The capture's own failure is what the operator
                            // needs; a failed look for the cause must not hide it.
                            console.warn(
                                '[BlueprintService] Could not check the delivered environment files of "%s": %s',
                                sanitizeForLog(stackName),
                                sanitizeForLog(BlueprintService.formatError(lookupErr)),
                            );
                        }
                        if (unreadable !== null) throw new Error(deliveredFileGoneMessage(unreadable), { cause: captureErr });
                        throw captureErr;
                    }
                    if (!recoverySvc.markAcquired(candidate.id)) {
                        await recoverySvc.abandon(candidate.id);
                        throw new Error('Failed to acquire the recovery generation for this Blueprint apply');
                    }
                    if (!recoverySvc.handoff(candidate.id, nodeId, stackName)) {
                        await recoverySvc.abandon(candidate.id);
                        throw new Error('Failed to hand off the recovery generation for this Blueprint apply');
                    }
                    // From here the row is the stack's current recovery point,
                    // so every later failure path must settle it: the catch
                    // below compensates it rather than leaving a current row
                    // nothing owns.
                    recoveryId = candidate.id;
                }
                try {
                    if (recoveryId !== null) {
                        const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
                        if (!StackUpdateRecoveryService.getInstance().markReconciling(recoveryId)) {
                            throw new Error('Failed to mark the recovery generation reconciling for this Blueprint apply');
                        }
                    }
                    await fs.writeStackFile(stackName, COMPOSE_FILENAME, composeContent);
                    // Clear lower-priority compose siblings so discovery cannot shadow compose.yaml.
                    await fs.removeAlternateRootComposeFiles(stackName);
                    // Before anything renders the project: the model and the
                    // deploy must both read the environment this apply delivers.
                    if (options.envInputs) {
                        const delivery = await writeDeliveredEnvInputs(fs, stackName, options.envInputs, previousMarker);
                        envEcho = delivery.echo;
                        undoEnvInputs = delivery.undo;
                    }
                    if (options.digestPins) {
                        const model = await buildEffectiveServiceModel(nodeId, stackName);
                        if (!model.renderable) {
                            throw new Error(
                                `Cannot validate digestPins: composed model is not renderable (${model.error})`,
                            );
                        }
                        if (!digestPinsMatchServiceNames(
                            options.digestPins,
                            model.services.map((service) => service.name),
                        )) {
                            throw new DigestPinsMismatchError();
                        }
                    }
                    const applyPolicyOptions = buildSystemPolicyGateOptions('blueprint', {
                        auditPath,
                        // A blueprint applies its content with a plain `up`,
                        // unless digest pins turn it into `--pull never`.
                        imageSource: options.digestPins ? 'installed' : 'compose',
                        unattended: true,
                    });
                    const applyGate = await assertPolicyGateAllows(stackName, nodeId, applyPolicyOptions);
                    ({ policyEvidence } = applyGate);
                    const stackDir = path.join(fs.getBaseDir(), stackName);
                    let overlay: OpenedOverlay | null = null;
                    if (options.envInputs && options.hubDecrypt) {
                        overlay = await openHubBlueprintOverlay({ stackName, nodeId, stackDir, files: options.envInputs, binding: options.hubDecrypt });
                    } else if (options.envInputs && options.targetDecrypt) {
                        overlay = await openTargetBlueprintOverlay({ stackName, nodeId, stackDir, files: options.envInputs, binding: options.targetDecrypt });
                    }
                    try {
                        await ComposeService.getInstance(nodeId).deployStack(
                            stackName,
                            undefined,
                            false,
                            {
                                source: 'blueprint',
                                actor: 'system:blueprint',
                                digestPins: options.digestPins,
                                ...(overlay ? { overlayDir: overlay.overlayDir, overlayBinding: overlay.binding } : {}),
                            },
                            evaluatedDeployCandidateVerification(
                                stackName,
                                nodeId,
                                applyGate.evaluatedCandidates,
                                applyPolicyOptions,
                                applyGate.pullServices,
                                applyGate.noPullOnUp,
                            ),
                        );
                    } finally {
                        // A cleanup failure must not replace the deploy's own
                        // outcome. It is logged with the stack's name; what is
                        // left stays until a startup sweep finds it older than
                        // a day.
                        if (overlay) {
                            try {
                                await destroyGitOpsOverlay(overlay.binding);
                            } catch (cleanupErr) {
                                console.error(
                                    '[BlueprintService] Could not remove the decrypt overlay for "%s": %s',
                                    sanitizeForLog(stackName),
                                    sanitizeForLog(BlueprintService.formatError(cleanupErr)),
                                );
                            }
                        }
                    }
                    if (overlay) {
                        // Pinned only after the keys proved they open this
                        // Blueprint's files, so a key is never claimed by a
                        // deploy that failed. The deploy has succeeded by now,
                        // so bookkeeping that fails is logged, not turned into
                        // a failed apply that would compensate a healthy stack.
                        try {
                            if (options.targetDecrypt && overlay.unpinnedIds.length > 0) {
                                SopsIdentityStore.getInstance().pinBlueprintTargets(stackName, overlay.unpinnedIds, {
                                    hubInstanceId: options.targetDecrypt.hubInstanceId,
                                    blueprintId: options.targetDecrypt.blueprintId,
                                });
                            }
                            recordBlueprintDecryptAudit({
                                nodeId,
                                stackName,
                                blueprintId: expected.blueprintId,
                                generationId: expected.generationId ?? null,
                                paths: overlay.paths,
                                recipients: overlay.recipients,
                                action: 'apply',
                            });
                        } catch (bookkeepingErr) {
                            console.error(
                                '[BlueprintService] Could not record the key pin or decrypt audit for "%s": %s',
                                sanitizeForLog(stackName),
                                sanitizeForLog(BlueprintService.formatError(bookkeepingErr)),
                            );
                        }
                    }
                    if (recoveryId !== null) {
                        const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
                        if (!StackUpdateRecoveryService.getInstance().markImmediateVerified(recoveryId)) {
                            console.warn(
                                '[BlueprintService] Could not mark recovery %s immediate_verified',
                                sanitizeForLog(recoveryId),
                            );
                        }
                    }
                    await fs.writeStackFile(
                        stackName,
                        BLUEPRINT_MARKER_FILENAME,
                        markerWithEnvInputs(markerContent, markerEnvInputsAfterApply(envEcho, previousMarker)),
                    );
                } catch (err) {
                    // A failed apply attempts to restore the project and the
                    // runtime the recovery point captured, so the node is not
                    // left running a half-applied generation. A restore that
                    // cannot complete is logged and the original failure still
                    // surfaces.
                    let compensated = false;
                    if (recoveryId !== null) {
                        try {
                            // A data restore overwriting a compose file the
                            // restore's up names refuses it before any file
                            // moves (compensateWithCandidate asks).
                            const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
                            const recovered = await StackUpdateRecoveryService.getInstance().compensateWithCandidate(
                                recoveryId,
                                (overridePath, invocation, overlay) => ComposeService.getInstance(nodeId)
                                    .composeUpWithRecoveryOverride(stackName, overridePath, undefined, invocation, overlay),
                                undefined,
                                // A node restores encrypted files with the same
                                // pinned keys the apply used.
                                options.targetDecrypt
                                    ? { blueprintKeyPin: { hubInstanceId: options.targetDecrypt.hubInstanceId, blueprintId: options.targetDecrypt.blueprintId } }
                                    : undefined,
                            );
                            compensated = recovered;
                            if (!recovered) {
                                console.warn(
                                    '[BlueprintService] Recovery compensation did not complete for "%s"',
                                    sanitizeForLog(stackName),
                                );
                            }
                        } catch (compError) {
                            // A data restore's fence refusing the restore is
                            // a refusal, not a failed compensation.
                            if (isDataRestoreFenceError(compError)) {
                                console.warn(
                                    '[BlueprintService] Recovery compensation for "%s" was refused by a data restore: %s',
                                    sanitizeForLog(stackName),
                                    sanitizeForLog(BlueprintService.formatError(compError)),
                                );
                            } else {
                                console.error(
                                    '[BlueprintService] Recovery compensation failed for "%s": %s',
                                    sanitizeForLog(stackName),
                                    sanitizeForLog(BlueprintService.formatError(compError)),
                                );
                            }
                        }
                    }
                    if (createdStack) {
                        try {
                            await fs.deleteStack(stackName);
                        } catch (cleanupErr) {
                            console.warn(
                                '[BlueprintService] Failed to roll back newly created stack "%s" after apply error: %s',
                                sanitizeForLog(stackName),
                                sanitizeForLog(BlueprintService.formatError(cleanupErr)),
                            );
                        }
                    } else if (previousComposeContent !== null) {
                        try {
                            await fs.writeStackFile(stackName, COMPOSE_FILENAME, previousComposeContent);
                        } catch (restoreErr) {
                            console.warn(
                                '[BlueprintService] Failed to restore prior compose for "%s" after apply error: %s',
                                sanitizeForLog(stackName),
                                sanitizeForLog(BlueprintService.formatError(restoreErr)),
                            );
                        }
                        // A completed restore put the environment files back
                        // with the project. Otherwise, with no recovery point or
                        // one that could not restore, put back each file this
                        // apply wrote or removed, so the previous marker still
                        // describes what is on disk.
                        if (!compensated && undoEnvInputs) {
                            try {
                                await undoEnvInputs();
                            } catch (undoErr) {
                                console.error(
                                    '[BlueprintService] Failed to restore environment files for "%s" after apply error: %s',
                                    sanitizeForLog(stackName),
                                    sanitizeForLog(BlueprintService.formatError(undoErr)),
                                );
                            }
                        }
                    }
                    throw err;
                }
            },
            getRegistryDeliveryLockContext(),
        );
        return lock.ran
            ? { ran: true, ...(policyEvidence ? { policyEvidence } : {}), ...(envEcho ? { envInputs: envEcho } : {}) }
            : { ran: false, existingAction: lock.existing.action };
    }

    private async withdrawLocal(blueprint: Blueprint, node: Node): Promise<DeployOutcome> {
        const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
            nodeId: node.id,
            stackName: blueprint.name,
            pruneVolumes: false,
            actor: 'system:blueprint',
            requireBlueprintId: blueprint.id,
        });
        if (result.ok) {
            return { status: 'withdrawn' };
        }
        if (result.code === 'name_conflict') {
            this.setStatus(blueprint.id, node.id, 'name_conflict', 'withdraw_name_conflict', { last_error: result.error });
            return { status: 'name_conflict' };
        }
        this.setStatus(blueprint.id, node.id, 'failed', 'withdraw_fail', { last_error: result.error });
        return { status: 'failed', error: result.error };
    }

    // ---- remote primitives ----

    private remoteHeaders(apiToken: string): Record<string, string> {
        const proxy = LicenseService.getInstance().getProxyHeaders();
        return {
            Authorization: `Bearer ${apiToken}`,
            [PROXY_TIER_HEADER]: proxy.tier,
            'Content-Type': 'application/json',
            ...deployProvenanceHeaders('blueprint', 'system:blueprint'),
        };
    }

    private async deployRemote(blueprint: Blueprint, node: Node, marker: BlueprintMarker): Promise<void> {
        const target = NodeRegistry.getInstance().getProxyTarget(node.id);
        if (!target) throw new Error(`Remote node "${node.name}" has no proxy target configured`);
        const baseUrl = target.apiUrl.replace(/\/$/, '');
        const headers = this.remoteHeaders(target.apiToken);

        const applyBody = {
            stackName: blueprint.name,
            composeContent: blueprint.compose_content,
            markerContent: JSON.stringify(marker, null, 2),
        };
        const augmented = await prepareOutboundRegistryDeliveryBody({
            method: 'POST',
            apiPath: '/api/blueprints/apply-local',
            nodeId: node.id,
            body: applyBody,
        });
        if (!augmented.ok) {
            throwRegistryDeliveryRefusal(augmented);
        }

        // Atomic apply: the remote validates ownership and writes under its stack lock.
        const res = await axios.post(
            `${baseUrl}/api/blueprints/apply-local`,
            augmented.body,
            {
                ...safeAxiosTransport(target.trustedLoopback),
                headers,
                timeout: REMOTE_HTTP_TIMEOUT_MS,
                validateStatus: () => true,
            },
        );
        if (res.status === 404) {
            throw new BlueprintRemoteUpgradeRequiredError(
                `Remote node "${node.name}" does not support atomic blueprint apply (/api/blueprints/apply-local). Upgrade that Sencho instance, then retry.`,
            );
        }
        if (res.status === 409) {
            if (BlueprintService.extractApiCode(res.data) === 'name_conflict') {
                throw new BlueprintNameConflictError(
                    BlueprintService.extractApiError(res.data)
                    || `A stack named "${blueprint.name}" already exists on this node and is not managed by this blueprint.`,
                );
            }
            throw new Error(`blueprint apply skipped: ${BlueprintService.extractApiError(res.data) || 'another operation is already in progress'}`);
        }
        if (res.status >= 400) {
            throw new Error(`blueprint apply: HTTP ${res.status} ${BlueprintService.extractApiError(res.data)}`);
        }
        // Verification does not change the already completed apply outcome.
        const verification = await awaitHubPostUpdateVerification({
            nodeId: node.id,
            stack: blueprint.name,
            targetResponse: { status: res.status, body: res.data },
            caller: 'blueprint',
            transport: {
                recheckRemoteStack: (id, stack, signal) =>
                    import('./RemoteImageUpdateService').then(
                        m => m.RemoteImageUpdateService.getInstance().recheckRemoteStack(id, stack, signal, { verification: true }),
                    ),
            },
        });
        if (verification.source === 'hub_authority' && verification.status !== 'verified') {
            console.warn(`[BlueprintService] Apply completed; verification incomplete for "${blueprint.name}" on node ${node.id}: ${verification.detail}`);
        }
    }

    private async withdrawRemote(blueprint: Blueprint, node: Node): Promise<DeployOutcome> {
        const target = NodeRegistry.getInstance().getProxyTarget(node.id);
        if (!target) throw new Error(`Remote node "${node.name}" has no proxy target configured`);
        const baseUrl = target.apiUrl.replace(/\/$/, '');
        const headers = this.remoteHeaders(target.apiToken);

        let res;
        try {
            res = await axios.post(
                `${baseUrl}/api/blueprints/withdraw-local`,
                { stackName: blueprint.name, blueprintId: blueprint.id },
                {
                    ...safeAxiosTransport(target.trustedLoopback),
                    headers,
                    timeout: REMOTE_HTTP_TIMEOUT_MS,
                    validateStatus: () => true,
                },
            );
        } catch (err) {
            const message = BlueprintService.formatError(err);
            this.setStatus(blueprint.id, node.id, 'failed', 'withdraw_fail', { last_error: message });
            return { status: 'failed', error: message };
        }

        if (res.status === 404) {
            throw new BlueprintRemoteUpgradeRequiredError(
                `Remote node "${node.name}" does not support atomic blueprint withdraw (/api/blueprints/withdraw-local). Upgrade that Sencho instance, then retry.`,
            );
        }
        if (res.status === 200) {
            DatabaseService.getInstance().deleteRoleAssignmentsByStack(node.id, blueprint.name);
            removeStackMuteRules(node.id, blueprint.name);
            return { status: 'withdrawn' };
        }
        if (res.status === 409) {
            const error = BlueprintService.extractApiError(res.data) || 'withdraw refused';
            if (BlueprintService.extractApiCode(res.data) === 'name_conflict') {
                this.setStatus(blueprint.id, node.id, 'name_conflict', 'withdraw_name_conflict', { last_error: error });
                return { status: 'name_conflict' };
            }
            // stack_op_in_progress and any other 409: match local withdraw lock-conflict → failed
            this.setStatus(blueprint.id, node.id, 'failed', 'withdraw_fail', { last_error: error });
            return { status: 'failed', error };
        }
        const message = `blueprint withdraw: HTTP ${res.status} ${BlueprintService.extractApiError(res.data)}`;
        this.setStatus(blueprint.id, node.id, 'failed', 'withdraw_fail', { last_error: message });
        return { status: 'failed', error: message };
    }

    static parseMarker(content: string): BlueprintMarker | null {
        return parseBlueprintMarker(content);
    }

    private static ownershipProbeError(blueprintName: string, detail: string): BlueprintOwnershipProbeError {
        return new BlueprintOwnershipProbeError(
            `Cannot verify stack ownership for "${blueprintName}": ${detail}`,
        );
    }

    static extractApiCode(body: unknown): string {
        if (!body || typeof body !== 'object') return '';
        const code = (body as Record<string, unknown>).code;
        return typeof code === 'string' ? code : '';
    }

    /**
     * A repair that must not be attempted. Carries the reason so the caller can
     * record an explicit hold instead of an opaque failure, and keeps the
     * human-readable explanation in one place.
     */
    private static heldRepair(reason: RuntimeRepairHoldReason): DeployOutcome {
        return { status: 'repair_held', error: describeRuntimeRepairHold(reason), holdReason: reason };
    }

    static formatError(err: unknown): string {
        if (axios.isAxiosError(err)) {
            const ax = err as AxiosError<{ error?: string; message?: string }>;
            if (ax.response?.data) {
                const body = ax.response.data;
                if (body && typeof body === 'object') {
                    if (typeof body.error === 'string') return body.error;
                    if (typeof body.message === 'string') return body.message;
                }
            }
            if (ax.code) return `${ax.code}: ${ax.message}`;
            return ax.message;
        }
        if (err instanceof Error) return err.message;
        return String(err);
    }

    static extractApiError(body: unknown): string {
        if (!body || typeof body !== 'object') return '';
        const obj = body as Record<string, unknown>;
        if (typeof obj.error === 'string') return obj.error;
        if (typeof obj.message === 'string') return obj.message;
        return '';
    }
}
