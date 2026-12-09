import crypto from 'crypto';
import { ComposeService } from './ComposeService';
import { StackUpdateOrchestrator } from './StackUpdateOrchestrator';
import { StackOpLockService, stackOpSkipMessage, type StackOpAction } from './StackOpLockService';
import { DatabaseService, type Webhook } from './DatabaseService';
import { FileSystemService } from './FileSystemService';
import { GitSourceService } from './GitSourceService';
import { HealthGateService } from './HealthGateService';
import { LicenseService } from './LicenseService';
import { PROXY_TIER_HEADER, deployProvenanceHeaders } from './license-headers';
import { NodeRegistry } from './NodeRegistry';
import { safeRemoteFetch } from '../utils/outboundTarget';
import { getErrorMessage } from '../utils/errors';
import { redactSensitiveText } from '../utils/safeLog';
import { isValidStackName } from '../utils/validation';
import {
    assertPolicyGateAllows,
    buildSystemPolicyGateOptions,
    evaluatedDeployCandidateVerification,
    remoteCandidateGateRefusal,
    verifyPulledCandidates,
} from '../helpers/policyGate';
import { probeRemoteCapability } from '../helpers/remoteCapabilities';
import { SENCHO_LABEL_POLICY_CAPABILITY, SENCHO_UPDATE_LABEL } from '../helpers/senchoLabels';
import {
    describePolicySkip,
    recordUpdatePolicyDecision,
    resolveUpdatePolicy,
    unsupportedNodeMessage,
} from './updatePolicy';
import { awaitHubPostUpdateVerification } from './hubPostUpdateVerification';
import {
    appendRegistryDeliveryCode,
    prepareOutboundRegistryDeliveryBody,
    registryDeliveryRefusal,
    throwRegistryDeliveryRefusal,
} from '../helpers/registryDeliveryOutbound';

type ExecutionResult = {
    success: boolean;
    error?: string;
    duration_ms: number;
    /** Machine-readable registry delivery refusal code, when the run failed on one. */
    code?: string;
};
type ExecutionStatus = 'success' | 'failure';

const REMOTE_WEBHOOK_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PROVIDER_DELIVERY_ID_LENGTH = 256;

// Maps a webhook lifecycle action to the per-stack lock action. 'pull' updates,
// so it locks as 'update'; 'git-pull' is excluded (it locks inside GitSourceService).
const WEBHOOK_LOCK_ACTION: Record<string, StackOpAction | undefined> = {
    deploy: 'deploy',
    restart: 'restart',
    stop: 'stop',
    start: 'start',
    pull: 'update',
};

export class WebhookService {
    private static instance: WebhookService;
    // Stable per-process decoy secret used to keep HMAC work non-skippable on
    // reject paths (unknown webhook id, disabled, etc.). Never accepts a
    // signature: the trigger handler decides the final 202 / 404 outcome from
    // independent conditions and only consults the HMAC result when every
    // other check has already passed.
    private static decoySecret: string | null = null;

    public static getInstance(): WebhookService {
        if (!WebhookService.instance) {
            WebhookService.instance = new WebhookService();
        }
        return WebhookService.instance;
    }

    public static getDecoySecret(): string {
        if (!WebhookService.decoySecret) {
            WebhookService.decoySecret = crypto.randomBytes(32).toString('hex');
        }
        return WebhookService.decoySecret;
    }

    public generateSecret(): string {
        return crypto.randomBytes(32).toString('hex');
    }

    public validateSignature(payload: string, secret: string, signature: string): boolean {
        // Always perform HMAC and timingSafeEqual against a fixed-length
        // buffer so the wall-clock cost of this call is independent of the
        // shape of the input signature. Without this, the early-return paths
        // (missing header, wrong prefix, malformed hex) would skip the HMAC
        // and let an attacker distinguish those cases from a real-shape
        // wrong-secret case through repeated near-rate-limit probes with a
        // large attacker-controlled body. Timing now depends only on the
        // size of `payload`, which the attacker already controls and which
        // does not reveal anything about the webhook id.
        const expected = crypto.createHmac('sha256', secret).update(payload).digest();
        const provided = Buffer.alloc(32);
        let formatOk = false;

        const parts = signature.split('=');
        if (parts.length === 2 && parts[0] === 'sha256' && /^[0-9a-fA-F]{64}$/.test(parts[1])) {
            provided.write(parts[1], 'hex');
            formatOk = true;
        }

        const sigEq = crypto.timingSafeEqual(expected, provided);
        return formatOk && sigEq;
    }

    public async gitSourceExists(stackName: string, nodeId: number): Promise<boolean> {
        const node = NodeRegistry.getInstance().getNode(nodeId);
        if (!node) return false;
        if (node.type !== 'remote') return GitSourceService.getInstance().get(stackName) !== undefined;

        const response = await this.remoteStackRequest(nodeId, stackName, 'git-source', 'GET');
        return response.ok;
    }

    public async execute(
        webhook: Webhook,
        action: string,
        triggerSource: string | null,
        atomic?: boolean,
        deliveryId?: string,
    ): Promise<ExecutionResult> {
        if (webhook.id === undefined) {
            throw new Error('Webhook must be loaded from the database before execution');
        }
        const webhookId = webhook.id;

        const nodeId = webhook.node_id || NodeRegistry.getInstance().getDefaultNodeId();
        const node = NodeRegistry.getInstance().getNode(nodeId);
        if (!node) {
            const error = `Node for webhook "${webhook.name}" was not found`;
            this.recordExecution(webhookId, action, 'failure', triggerSource, 0, error);
            return { success: false, error, duration_ms: 0 };
        }

        const scopedDeliveryId = action === 'git-pull'
            ? WebhookService.scopedDeliveryId(
                DatabaseService.getInstance().getGlobalSettings().delivery_source_id,
                webhookId,
                deliveryId,
            )
            : undefined;

        if (node.type === 'remote') {
            return this.executeRemote(webhookId, nodeId, webhook.stack_name, action, triggerSource, atomic, scopedDeliveryId);
        }

        return this.executeLocal(webhookId, nodeId, webhook.stack_name, action, triggerSource, atomic, scopedDeliveryId);
    }

    /** Stable external identity, isolated to one configured webhook producer. */
    private static scopedDeliveryId(
        deliverySourceId: string | undefined,
        webhookId: number,
        deliveryId: string | undefined,
    ): string | undefined {
        const normalized = deliveryId?.trim();
        if (!normalized) return undefined;
        if (!deliverySourceId) throw new Error('Webhook delivery source identity is not configured');
        const bounded = normalized.length <= MAX_PROVIDER_DELIVERY_ID_LENGTH
            ? normalized
            : `sha256:${crypto.createHash('sha256').update(normalized).digest('hex')}`;
        return `webhook:${deliverySourceId}:${webhookId}:${bounded}`;
    }

    public maskSecret(secret: string): string {
        if (secret.length <= 8) return '********';
        return '********' + secret.slice(-4);
    }

    private async executeLocal(
        webhookId: number,
        nodeId: number,
        stackName: string,
        action: string,
        triggerSource: string | null,
        atomic?: boolean,
        deliveryId?: string,
    ): Promise<ExecutionResult> {
        const stacks = await FileSystemService.getInstance(nodeId).getStacks();
        if (!stacks.includes(stackName)) {
            const error = `Stack "${stackName}" not found`;
            this.recordExecution(webhookId, action, 'failure', triggerSource, 0, error);
            return { success: false, error, duration_ms: 0 };
        }

        const startTime = Date.now();
        try {
            // git-pull pulls then deploys through GitSourceService, which holds
            // the per-stack lock itself; locking here too would self-conflict.
            if (action === 'git-pull') {
                return this.executeLocalGitPull(webhookId, stackName, action, triggerSource, startTime, deliveryId);
            }
            const lockAction = WEBHOOK_LOCK_ACTION[action];
            if (!lockAction) throw new Error(`Unknown action: ${action}`);
            const compose = ComposeService.getInstance(nodeId);
            // A `pull` is an image refresh, so update policy can skip it. The
            // skip is an outcome the operator declared, recorded as a success
            // carrying the note rather than as a webhook failure.
            let policySkipNote: string | null = null;
            // Run the lifecycle op under the per-stack lock so a webhook cannot
            // race a manual deploy/update/rollback/backup on the same stack.
            const lock = await StackOpLockService.getInstance().runExclusive(
                nodeId, stackName, lockAction, 'system',
                async () => {
                    switch (action) {
                        case 'deploy': {
                            // A webhook deploy is a plain `up`: it pulls only
                            // what Compose's own pull policy makes it pull.
                            const deployPolicyOptions = buildSystemPolicyGateOptions('webhook', {
                                auditPath: `/api/webhooks/${webhookId}/execute`,
                                imageSource: 'compose',
                            });
                            const deployGate = await assertPolicyGateAllows(stackName, nodeId, deployPolicyOptions);
                            const deployResult = await compose.deployStack(
                                stackName,
                                undefined,
                                atomic,
                                { source: 'webhook', actor: 'system:webhook' },
                                evaluatedDeployCandidateVerification(
                                    stackName, nodeId, deployGate.evaluatedCandidates,
                                    deployPolicyOptions, deployGate.pullServices, deployGate.noPullOnUp,
                                ),
                            );
                            const healthGateId = HealthGateService.getInstance().beginStack(nodeId, stackName, 'deploy', 'system:webhook', { deployedGenerationId: deployResult.deployedGenerationId });
                            if (deployResult.recoveryId) {
                                const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
                                StackUpdateRecoveryService.getInstance().linkGateOrRetain(deployResult.recoveryId, healthGateId);
                            }
                            break;
                        }
                        case 'restart':
                            await compose.runCommand(stackName, 'restart');
                            break;
                        case 'stop':
                            await compose.runCommand(stackName, 'stop');
                            break;
                        case 'start':
                            await compose.runCommand(stackName, 'start');
                            break;
                        case 'pull': {
                            const updatePolicy = await resolveUpdatePolicy(nodeId, {
                                stack: stackName, target: { scope: 'stack' }, trigger: 'webhook',
                            });
                            // A compose file a data restore is swapping does
                            // not render: the fence answers before the skip,
                            // and the catch below records it as the failure.
                            if (updatePolicy.evaluation === 'unrenderable') {
                                await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
                            }
                            if (updatePolicy.decision !== 'allow') {
                                recordUpdatePolicyDecision(nodeId, updatePolicy, 'system:webhook');
                                policySkipNote = describePolicySkip(updatePolicy);
                                break;
                            }
                            // A compose file a data restore is overwriting
                            // refuses the pull before the gate and the rollback
                            // capture, as the update route does; the catch
                            // below records the fence's reason as the failure.
                            await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
                            const webhookGate = await assertPolicyGateAllows(
                                stackName,
                                nodeId,
                                buildSystemPolicyGateOptions('webhook', {
                                    auditPath: `/api/webhooks/${webhookId}/execute`,
                                    imageSource: 'registry',
                                }),
                            );
                            const orchResult = await StackUpdateOrchestrator.getInstance().execute(
                                { nodeId, stackName, target: { scope: 'stack' }, trigger: 'webhook', actor: 'system:webhook', policy: updatePolicy },
                                {
                                    atomic: atomic ?? false,
                                    terminalWs: null,
                                    verifyPulled: () => verifyPulledCandidates(
                                        stackName, nodeId, webhookGate.evaluatedCandidates,
                                        buildSystemPolicyGateOptions('webhook'),
                                    ),
                                },
                            );
                            const healthGateId = HealthGateService.getInstance().beginStack(nodeId, stackName, 'update', 'system:webhook', { deployedGenerationId: orchResult.kind === 'stack_compose_done' ? orchResult.deployedGenerationId : null });
                            const recoveryId = orchResult.kind === 'stack_compose_done' ? orchResult.recoveryId : null;
                            if (recoveryId) {
                                const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
                                StackUpdateRecoveryService.getInstance().linkGateOrRetain(recoveryId, healthGateId);
                            }
                            break;
                        }
                    }
                },
            );

            const durationMs = Date.now() - startTime;
            if (!lock.ran) {
                const error = stackOpSkipMessage(stackName, lock.existing.action);
                this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, error);
                return { success: false, error, duration_ms: durationMs };
            }
            if (policySkipNote) {
                this.recordExecution(webhookId, action, 'success', triggerSource, durationMs, policySkipNote);
                return { success: true, duration_ms: durationMs };
            }
            this.recordExecution(webhookId, action, 'success', triggerSource, durationMs, null);
            return { success: true, duration_ms: durationMs };
        } catch (err) {
            const durationMs = Date.now() - startTime;
            const error = getErrorMessage(err, 'Unknown error');
            this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, error);
            return { success: false, error, duration_ms: durationMs };
        }
    }

    private async executeLocalGitPull(
        webhookId: number,
        stackName: string,
        action: string,
        triggerSource: string | null,
        startTime: number,
        deliveryId?: string,
    ): Promise<ExecutionResult> {
        const result = await GitSourceService.getInstance().handleWebhookPull(stackName, true, deliveryId);
        const durationMs = Date.now() - startTime;
        if (result.status === 'error') {
            this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, result.message);
            return { success: false, error: result.message, duration_ms: durationMs };
        }

        const skipped = result.status === 'skipped';
        // A debounced pull is rate-limited, not failed (the route answers 202
        // Accepted). Record it as a success carrying the debounce note so it
        // does not pollute the webhook's failure history.
        this.recordExecution(
            webhookId,
            action,
            'success',
            triggerSource,
            durationMs,
            skipped ? result.message : null,
        );
        return { success: true, error: undefined, duration_ms: durationMs };
    }

    private async executeRemote(
        webhookId: number,
        nodeId: number,
        stackName: string,
        action: string,
        triggerSource: string | null,
        atomic?: boolean,
        deliveryId?: string,
    ): Promise<ExecutionResult> {
        const startTime = Date.now();
        try {
            // A remote `pull` is an image refresh, so the node must evaluate
            // io.sencho.update. A node that answers and does not is too old; a
            // node that does not answer is unreachable. Neither is a skip.
            if (action === 'pull') {
                const refusal = await this.remotePullPolicyRefusal(nodeId, stackName);
                if (refusal) {
                    const durationMs = Date.now() - startTime;
                    this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, refusal);
                    return { success: false, error: refusal, duration_ms: durationMs };
                }
            }
            // Any forwarded action that can install an image: a node whose build
            // evaluates the installed image cannot see the image this operation
            // would pull. When a blocking policy matches, the Candidate not
            // evaluated rule holds it here, on the hub, before anything is
            // forwarded. A restart, stop or start installs nothing and is not
            // held.
            if (action === 'pull' || action === 'deploy') {
                const candidateRefusal = await remoteCandidateGateRefusal(
                    nodeId,
                    stackName,
                    buildSystemPolicyGateOptions('webhook', {
                        auditPath: `/api/webhooks/${webhookId}/execute`,
                    }),
                );
                if (candidateRefusal) {
                    const durationMs = Date.now() - startTime;
                    this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, candidateRefusal);
                    return { success: false, error: candidateRefusal, duration_ms: durationMs };
                }
            }
            const endpoint = action === 'git-pull'
                ? 'git-source/webhook-pull'
                : action === 'pull'
                    ? 'update'
                    : action;
            const body = action === 'git-pull'
                ? { ...(atomic === undefined ? {} : { atomic }), ...(deliveryId ? { deliveryId } : {}) }
                : atomic === undefined ? undefined : { atomic };
            const response = await this.remoteStackRequest(nodeId, stackName, endpoint, 'POST', body);
            const durationMs = Date.now() - startTime;
            const payload = await response.json().catch(() => ({})) as { error?: string; message?: string; status?: string };

            if (!response.ok || payload.status === 'error') {
                const error = payload.error || payload.message || `Remote ${action} failed with status ${response.status}`;
                this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, error);
                return { success: false, error, duration_ms: durationMs };
            }

            // A debounced remote pull comes back 202 with status "skipped": it was
            // accepted and rate-limited, not failed. Record it as a success with
            // the debounce note rather than failure noise.
            const skipped = payload.status === 'skipped';
            // Keep verification warnings separate from the successful mutation.
            let note = skipped ? (payload.message ?? null) : null;
            if (!skipped && (action === 'deploy' || action === 'pull' || action === 'git-pull')) {
                const verification = await awaitHubPostUpdateVerification({
                    nodeId,
                    stack: stackName,
                    targetResponse: { status: response.status, body: payload },
                    caller: 'webhook',
                    transport: {
                        recheckRemoteStack: (id, stack, signal) =>
                            import('./RemoteImageUpdateService').then(
                                m => m.RemoteImageUpdateService.getInstance().recheckRemoteStack(id, stack, signal, { verification: true }),
                            ),
                    },
                });
                if (verification.source === 'hub_authority' && verification.status !== 'verified') {
                    note = verification.detail;
                }
            }
            this.recordExecution(webhookId, action, 'success', triggerSource, durationMs, note);
            return { success: true, duration_ms: durationMs };
        } catch (err) {
            const durationMs = Date.now() - startTime;
            // A registry delivery refusal keeps its machine-readable code on
            // the result; the message also carries it because the webhook
            // execution row persists the message string only.
            const refusal = registryDeliveryRefusal(err);
            const error = refusal
                ? appendRegistryDeliveryCode(getErrorMessage(err, 'Remote node operation failed'), refusal.code)
                : getErrorMessage(err, 'Remote node operation failed');
            this.recordExecution(webhookId, action, 'failure', triggerSource, durationMs, error);
            return { success: false, error, duration_ms: durationMs, code: refusal?.code };
        }
    }

    /**
     * Refuse a remote pull whose node cannot evaluate io.sencho.update, or that
     * did not answer. Fails closed: an unevaluated remote pull would otherwise
     * run an update the operator may have disabled in the Compose file.
     */
    private async remotePullPolicyRefusal(nodeId: number, stackName: string): Promise<string | null> {
        const nodeName = NodeRegistry.getInstance().getNode(nodeId)?.name ?? `node ${nodeId}`;
        const capability = await probeRemoteCapability(nodeId, SENCHO_LABEL_POLICY_CAPABILITY);
        if (capability.kind === 'supported') return null;
        if (capability.kind === 'unsupported') return unsupportedNodeMessage(nodeName, stackName);
        return `Stack "${stackName}" failed: node "${nodeName}" did not answer, so the update could not be checked against ${SENCHO_UPDATE_LABEL}.`;
    }

    private async remoteStackRequest(
        nodeId: number,
        stackName: string,
        endpoint: string,
        method: 'GET' | 'POST',
        body?: unknown,
    ): Promise<Response> {
        const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
        if (!target) throw new Error('Remote node is unreachable or not configured');

        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (target.apiToken) headers.Authorization = `Bearer ${target.apiToken}`;
        // Trusted provenance: the remote records the update as a webhook run, so
        // its own update policy applies as to any unattended update.
        if (method === 'POST') Object.assign(headers, deployProvenanceHeaders('webhook', 'system:webhook'));

        const licenseHeaders = LicenseService.getInstance().getProxyHeaders();
        headers[PROXY_TIER_HEADER] = licenseHeaders.tier;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REMOTE_WEBHOOK_REQUEST_TIMEOUT_MS);
        try {
            // nodeId selects a server-controlled entry from the registry
            // (CodeQL GOOD pattern: user input maps to known values, not concatenated into the URL).
            const targetBase = new URL(target.apiUrl);
            const protocol = targetBase.protocol;
            const host = targetBase.host;
            const hostname = targetBase.hostname;

            // Verify the hostname is in the configured-node allow-list. A Pilot
            // target is a loopback tunnel to a node that is configured, so its
            // hostname is never one of the configured urls; the tunnel is the
            // trust boundary and the request still carries the node's own token.
            const allowedHosts = DatabaseService.getInstance().getNodes()
                .filter(n => n.api_url)
                .map(n => new URL(n.api_url!).hostname);
            if (!target.trustedLoopback && !allowedHosts.includes(hostname)) {
                throw new Error('Remote node hostname is not a configured node');
            }

            // Restrict protocol to http/https (prevents file://, ftp://, etc.).
            if (protocol !== 'http:' && protocol !== 'https:') {
                throw new Error('Remote node URL must use http:// or https://');
            }

            // Validate path components to prevent traversal.
            if (!isValidStackName(stackName)) {
                throw new Error('Invalid stack name');
            }
            if (!/^[a-z][a-z0-9/-]*$/.test(endpoint) || endpoint.includes('..')) {
                throw new Error('Invalid endpoint');
            }

            // Build URL from validated, server-controlled components. Keep the
            // target's own base path: a Pilot loopback target carries its bridge
            // secret there, and the bridge refuses a request that omits it.
            const basePath = targetBase.pathname.replace(/\/$/, '');
            const url = `${protocol}//${host}${basePath}/api/stacks/${encodeURIComponent(stackName)}/${endpoint}`;
            const apiPath = `/api/stacks/${encodeURIComponent(stackName)}/${endpoint}`;
            let bodyToSend = body;
            if (method === 'POST' && body !== undefined) {
                const bodyRecord = typeof body === 'object' && body !== null && !Array.isArray(body)
                    ? body as Record<string, unknown>
                    : {};
                const augmented = await prepareOutboundRegistryDeliveryBody({
                    method,
                    apiPath,
                    nodeId,
                    body: bodyRecord,
                });
                if (!augmented.ok) {
                    throwRegistryDeliveryRefusal(augmented);
                }
                bodyToSend = augmented.body;
            } else if (method === 'POST') {
                const augmented = await prepareOutboundRegistryDeliveryBody({
                    method,
                    apiPath,
                    nodeId,
                    body: {},
                });
                if (!augmented.ok) {
                    throwRegistryDeliveryRefusal(augmented);
                }
                bodyToSend = augmented.body;
            }
            return await safeRemoteFetch(url, {
                method,
                headers,
                body: method === 'GET' || bodyToSend === undefined ? undefined : JSON.stringify(bodyToSend),
                signal: controller.signal,
            }, target.trustedLoopback);
        } catch (err) {
            if (controller.signal.aborted) {
                throw new Error('Remote node request timed out', { cause: err });
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    private recordExecution(
        webhookId: number,
        action: string,
        status: ExecutionStatus,
        triggerSource: string | null,
        durationMs: number,
        error: string | null,
    ): void {
        // Execution history is readable in the UI; scrub bearer tokens,
        // JWTs, URL credentials, and homedir paths before persisting so a
        // compose / remote-node error surfacing on the dashboard cannot leak
        // operator secrets or infrastructure details.
        const safeError = error === null ? null : redactSensitiveText(error);
        try {
            DatabaseService.getInstance().addWebhookExecution({
                webhook_id: webhookId,
                action,
                status,
                trigger_source: triggerSource,
                duration_ms: durationMs,
                error: safeError,
                executed_at: Date.now(),
            });
        } catch (err) {
            // The webhook_executions table has ON DELETE CASCADE on webhook_id,
            // so a delete that races an in-flight execution removes the parent
            // row and any insert here fails the FK constraint. Swallow that
            // race: the trigger already returned 202 and the action either
            // ran or failed before reaching this point. Other write errors
            // are still worth logging as warnings so a structural problem
            // does not go silent.
            console.warn(
                `[Webhooks] Could not record execution for webhook ${webhookId} ` +
                `(parent webhook may have been deleted mid-flight): ${getErrorMessage(err, 'Unknown error')}`,
            );
        }
    }
}
