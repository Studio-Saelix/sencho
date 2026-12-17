import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';

// Pass-through spy: lets a test queue a one-time refusal without
// changing any other behavior.
vi.mock('../helpers/registryDeliveryOutbound', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../helpers/registryDeliveryOutbound')>();
    return {
        ...actual,
        prepareOutboundRegistryDeliveryBody: vi.fn(
            (...args: Parameters<typeof actual.prepareOutboundRegistryDeliveryBody>) =>
                actual.prepareOutboundRegistryDeliveryBody(...args),
        ),
    };
});
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let LicenseService: typeof import('../services/LicenseService').LicenseService;
let WebhookService: typeof import('../services/WebhookService').WebhookService;

function adminToken(): string {
    return signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '1m' });
}

function seedGitSource(stackName: string): void {
    DatabaseService.getInstance().upsertGitSource({
        stack_name: stackName,
        repo_url: 'https://github.com/example/repo.git',
        branch: 'main',
        compose_path: 'compose.yaml',
        compose_paths: ['compose.yaml'],
        context_dir: null,
        sync_env: false,
        env_path: null,
        auth_type: 'none',
        encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null, ssh_host_key_fingerprint: null,
            encrypted_ca_bundle: null,
        auto_apply_on_webhook: false,
        auto_deploy_on_apply: false,
        last_applied_commit_sha: null,
        last_applied_content_hash: null,
        pending_commit_sha: null,
        pending_compose_content: null,
        pending_env_content: null,
        pending_fetched_at: null,
        last_debounce_at: null,
    });
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../index'));
    ({ DatabaseService } = await import('../services/DatabaseService'));
    ({ LicenseService } = await import('../services/LicenseService'));
    ({ WebhookService } = await import('../services/WebhookService'));
});

afterAll(() => {
    cleanupTestDb(tmpDir);
});

beforeEach(() => {
    vi.restoreAllMocks();
    // Webhooks are free; run at the Community tier.
    vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
});

describe('node-aware Git source webhooks', () => {
    it('persists node_id when creating a webhook', async () => {
        const db = DatabaseService.getInstance();
        const nodeId = db.getDefaultNode()!.id;
        seedGitSource('webhook-local-git');

        const res = await request(app)
            .post('/api/webhooks')
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({
                node_id: nodeId,
                name: 'local git webhook',
                stack_name: 'webhook-local-git',
                action: 'git-pull',
            });

        expect(res.status).toBe(201);
        const row = db.getWebhook(res.body.id);
        expect(row?.node_id).toBe(nodeId);
    });

    it('checks remote git-source existence through the target node', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-git-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote.example',
            api_token: 'remote-token',
        });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

        const res = await request(app)
            .post('/api/webhooks')
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({
                node_id: remoteNodeId,
                name: 'remote git webhook',
                stack_name: 'remote-stack',
                action: 'git-pull',
            });

        expect(res.status).toBe(201);
        expect(fetchSpy).toHaveBeenCalledWith(
            'http://remote.example/api/stacks/remote-stack/git-source',
            expect.objectContaining({ method: 'GET' }),
        );
    });

    it('rejects malformed webhook node_id values', async () => {
        const res = await request(app)
            .post('/api/webhooks')
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({
                node_id: 'remote',
                name: 'bad node id webhook',
                stack_name: 'remote-stack',
                action: 'deploy',
            });

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/node_id/i);
    });

    it('rejects retargeting an existing git-pull webhook without a Git source', async () => {
        const db = DatabaseService.getInstance();
        const nodeId = db.getDefaultNode()!.id;
        seedGitSource('retarget-source-stack');
        const webhookId = db.addWebhook({
            node_id: nodeId,
            name: 'retarget git webhook',
            stack_name: 'retarget-source-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });

        const res = await request(app)
            .put(`/api/webhooks/${webhookId}`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ stack_name: 'retarget-no-source-stack' });

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Git source/i);
    });

    it('records failure when remote node disconnects before execution', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-disconnected-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: '',
            api_token: '',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'disconnected remote git',
            stack_name: 'remote-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });

        const result = await WebhookService.getInstance().execute(db.getWebhook(webhookId)!, 'git-pull', 'test');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/unreachable|configured/i);
        const history = db.getWebhookExecutions(webhookId);
        expect(history[0].status).toBe('failure');
        expect(history[0].error).toMatch(/unreachable|configured/i);
    });

    it('records failure when remote node request times out', async () => {
        vi.useFakeTimers();
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-timeout-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote-timeout.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'timeout remote git',
            stack_name: 'remote-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
            const signal = (init as RequestInit | undefined)?.signal;
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }));

        const pending = WebhookService.getInstance().execute(db.getWebhook(webhookId)!, 'git-pull', 'test');
        await vi.advanceTimersByTimeAsync(30_000);
        const result = await pending;

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/timed out/i);
        const history = db.getWebhookExecutions(webhookId);
        expect(history[0].status).toBe('failure');
        expect(history[0].error).toMatch(/timed out/i);
        vi.useRealTimers();
    });

    it.each(['verified', 'failed', 'mixed'] as const)('preserves remote pull success after %s verification without retrying', async mode => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-verification-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote-verification.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'verification remote git',
            stack_name: 'remote-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        let release!: () => void;
        const recheck = vi.fn(() => new Promise<{ warning: null }>((resolve, reject) => {
            release = () => mode === 'failed' ? reject(new Error('verification offline')) : resolve({ warning: null });
        }));
        vi.doMock('../services/RemoteImageUpdateService', () => ({
            RemoteImageUpdateService: { getInstance: () => ({ recheckRemoteStack: recheck }) },
        }));
        const NodeRegistry = (await import('../services/NodeRegistry')).NodeRegistry;
        const { OFFLINE_META } = await import('../services/CapabilityRegistry');
        vi.spyOn(NodeRegistry.getInstance(), 'getNode').mockReturnValue(db.getNode(remoteNodeId));
        vi.spyOn(NodeRegistry.getInstance(), 'probeRemoteMeta').mockResolvedValue({
            kind: 'ok', meta: { ...OFFLINE_META, online: true, capabilities: mode === 'mixed' ? [] : ['remote-image-inspect-v1'] },
        });
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ success: true }), { status: 200 }),
        );

        let settled = false;
        const execution = WebhookService.getInstance().execute(db.getWebhook(webhookId)!, 'git-pull', 'test')
            .then(result => { settled = true; return result; });
        if (mode !== 'mixed') {
            await vi.waitFor(() => expect(recheck).toHaveBeenCalledWith(remoteNodeId, 'remote-stack', expect.any(AbortSignal), { verification: true }));
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(settled).toBe(false);
            release();
        }
        const result = await execution;

        expect(recheck).toHaveBeenCalledTimes(mode === 'mixed' ? 0 : 1);
        vi.doUnmock('../services/RemoteImageUpdateService');
        expect(result.success).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const history = db.getWebhookExecutions(webhookId);
        expect(history[0].status).toBe('success');
        db.deleteNode(remoteNodeId);
    });

    it('records a debounced (202 skipped) remote git-pull as success, not failure', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-debounce-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote-debounce.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'debounced remote git',
            stack_name: 'remote-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        // 202 Accepted + status "skipped" is a debounce, not a failure.
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ status: 'skipped', message: 'Rate limited (debounced).' }), { status: 202 }),
        );

        const result = await WebhookService.getInstance().execute(db.getWebhook(webhookId)!, 'git-pull', 'test');

        expect(result.success).toBe(true);
        const history = db.getWebhookExecutions(webhookId);
        expect(history[0].status).toBe('success');
        expect(history[0].error).toMatch(/debounced/i);
    });

    it('forwards a provider delivery id to a remote node under the webhook namespace', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-delivery-id-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote-delivery.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'delivery id remote git',
            stack_name: 'remote-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ status: 'success', message: 'Fetched.' }), { status: 200 }),
        );

        const webhook = db.getWebhook(webhookId)!;
        const deliverySourceId = db.getGlobalSettings().delivery_source_id;
        const result = await WebhookService.getInstance().execute(
            webhook,
            'git-pull',
            'test',
            undefined,
            'provider-delivery-1',
        );

        expect(result.success).toBe(true);
        expect(fetchSpy).toHaveBeenCalledWith(
            'http://remote-delivery.example/api/stacks/remote-stack/git-source/webhook-pull',
            expect.objectContaining({
                method: 'POST',
                body: expect.stringContaining(`"deliveryId":"webhook:${deliverySourceId}:${webhookId}:provider-delivery-1"`),
            }),
        );
    });

    it('passes the same producer-scoped delivery identity to a local Git source', async () => {
        const db = DatabaseService.getInstance();
        const nodeId = db.getDefaultNode()!.id;
        const webhookId = db.addWebhook({
            node_id: nodeId,
            name: 'delivery id local git',
            stack_name: 'local-delivery-stack',
            action: 'git-pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        const webhook = db.getWebhook(webhookId)!;
        const deliverySourceId = db.getGlobalSettings().delivery_source_id;
        const { FileSystemService } = await import('../services/FileSystemService');
        const { GitSourceService } = await import('../services/GitSourceService');
        const stacksSpy = vi.spyOn(FileSystemService.prototype, 'getStacks')
            .mockResolvedValue(['local-delivery-stack']);
        const pullSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
            .mockResolvedValue({ status: 'success', message: 'Fetched.' });

        try {
            const result = await WebhookService.getInstance().execute(
                webhook,
                'git-pull',
                'test',
                undefined,
                'provider-delivery-2',
            );

            expect(result).toEqual({ success: true, duration_ms: expect.any(Number) });
            expect(pullSpy).toHaveBeenCalledWith(
                'local-delivery-stack',
                true,
                `webhook:${deliverySourceId}:${webhookId}:provider-delivery-2`,
            );

            const secondWebhookId = db.addWebhook({
                node_id: nodeId,
                name: 'second delivery id local git',
                stack_name: 'local-delivery-stack',
                action: 'git-pull',
                secret: webhook.secret,
                enabled: true,
            });
            pullSpy.mockClear();
            await WebhookService.getInstance().execute(
                db.getWebhook(secondWebhookId)!,
                'git-pull',
                'test',
                undefined,
                'provider-delivery-2',
            );
            expect(pullSpy).toHaveBeenCalledWith(
                'local-delivery-stack',
                true,
                `webhook:${deliverySourceId}:${secondWebhookId}:provider-delivery-2`,
            );

            db.updateGlobalSetting('delivery_source_id', 'second-control-source');
            pullSpy.mockClear();
            await WebhookService.getInstance().execute(
                webhook,
                'git-pull',
                'test',
                undefined,
                'provider-delivery-2',
            );
            expect(pullSpy).toHaveBeenCalledWith(
                'local-delivery-stack',
                true,
                `webhook:second-control-source:${webhookId}:provider-delivery-2`,
            );
            db.updateGlobalSetting('delivery_source_id', deliverySourceId!);

            const oversizedDeliveryId = 'x'.repeat(300);
            const boundedId = crypto.createHash('sha256').update(oversizedDeliveryId).digest('hex');
            pullSpy.mockClear();
            await WebhookService.getInstance().execute(
                webhook,
                'git-pull',
                'test',
                undefined,
                oversizedDeliveryId,
            );
            expect(pullSpy).toHaveBeenCalledWith(
                'local-delivery-stack',
                true,
                `webhook:${deliverySourceId}:${webhookId}:sha256:${boundedId}`,
            );
        } finally {
            if (deliverySourceId) db.updateGlobalSetting('delivery_source_id', deliverySourceId);
            stacksSpy.mockRestore();
            pullSpy.mockRestore();
        }
    });

    it('keeps the registry delivery refusal code on a failed remote update', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-refusal-webhook-node',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'remote-refusal-webhook',
            stack_name: 'remote-stack',
            action: 'pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

        // The remote pull first confirms the node evaluates io.sencho.update;
        // a node that answers keeps the delivery gate's refusal in front.
        const NodeRegistry = (await import('../services/NodeRegistry')).NodeRegistry;
        const { OFFLINE_META } = await import('../services/CapabilityRegistry');
        vi.spyOn(NodeRegistry.getInstance(), 'probeRemoteMeta').mockResolvedValue({
            kind: 'ok', meta: { ...OFFLINE_META, online: true, capabilities: ['sencho-label-policy-v1'] },
        });

        const outbound = await import('../helpers/registryDeliveryOutbound');
        vi.mocked(outbound.prepareOutboundRegistryDeliveryBody).mockResolvedValueOnce({
            ok: false as const,
            status: 409,
            code: 'REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE',
            error: 'Registry credentials unavailable for challenged image hosts',
        });

        // atomic=true is what makes the update carry a JSON body, which is
        // the shape the registry delivery gate inspects before any fetch.
        const result = await WebhookService.getInstance().execute(
            db.getWebhook(webhookId)!,
            'pull',
            'test',
            true,
        );

        expect(result.success).toBe(false);
        expect(result.code).toBe('REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE');
        expect(result.error).toContain('[REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE]');
        expect(fetchSpy).not.toHaveBeenCalled();

        const history = db.getWebhookExecutions(webhookId);
        expect(history[0].status).toBe('failure');
        expect(history[0].error).toContain('[REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE]');
    });

    it('keeps the registry delivery refusal code when the update sends no JSON body', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-refusal-webhook-node-bodyless',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'remote-refusal-webhook-bodyless',
            stack_name: 'remote-stack',
            action: 'pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

        // The remote pull first confirms the node evaluates io.sencho.update;
        // a node that answers keeps the delivery gate's refusal in front.
        const NodeRegistry = (await import('../services/NodeRegistry')).NodeRegistry;
        const { OFFLINE_META } = await import('../services/CapabilityRegistry');
        vi.spyOn(NodeRegistry.getInstance(), 'probeRemoteMeta').mockResolvedValue({
            kind: 'ok', meta: { ...OFFLINE_META, online: true, capabilities: ['sencho-label-policy-v1'] },
        });

        const outbound = await import('../helpers/registryDeliveryOutbound');
        vi.mocked(outbound.prepareOutboundRegistryDeliveryBody).mockResolvedValueOnce({
            ok: false as const,
            status: 409,
            code: 'REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE',
            error: 'Registry credentials unavailable for challenged image hosts',
        });

        // No atomic flag: the update carries no JSON body of its own, so the
        // delivery gate synthesizes an empty body to inspect before any fetch.
        const result = await WebhookService.getInstance().execute(
            db.getWebhook(webhookId)!,
            'pull',
            'test',
        );

        expect(result.success).toBe(false);
        expect(result.code).toBe('REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE');
        expect(result.error).toContain('[REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE]');
        expect(fetchSpy).not.toHaveBeenCalled();

        const history = db.getWebhookExecutions(webhookId);
        expect(history[0].status).toBe('failure');
        expect(history[0].error).toContain('[REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE]');
    });

    it('forwards a remote image pull to the node\'s update route and records its data restore refusal as the failure', async () => {
        const db = DatabaseService.getInstance();
        const remoteNodeId = db.addNode({
            name: 'remote-fenced-pull-webhook',
            type: 'remote',
            compose_dir: '/tmp',
            is_default: false,
            api_url: 'http://remote-fenced.example',
            api_token: 'remote-token',
        });
        const webhookId = db.addWebhook({
            node_id: remoteNodeId,
            name: 'fenced remote pull',
            stack_name: 'remote-stack',
            action: 'pull',
            secret: WebhookService.getInstance().generateSecret(),
            enabled: true,
        });
        const service = WebhookService.getInstance() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        vi.spyOn(service, 'remotePullPolicyRefusal').mockResolvedValue(null);
        const policyGate = await import('../helpers/policyGate');
        vi.spyOn(policyGate, 'remoteCandidateGateRefusal').mockResolvedValue(null);
        const refusal = 'This location overlaps the directory "/srv/web/data", which a data restore is overwriting.';
        const forward = vi.spyOn(service, 'remoteStackRequest').mockResolvedValue(
            new Response(JSON.stringify({ error: refusal, code: 'data_restore' }), { status: 409 }),
        );
        try {
            const result = await WebhookService.getInstance().execute(db.getWebhook(webhookId)!, 'pull', 'test');
            expect(forward).toHaveBeenCalledWith(remoteNodeId, 'remote-stack', 'update', 'POST', undefined);
            expect(result).toMatchObject({ success: false, error: refusal });
            const history = db.getWebhookExecutions(webhookId);
            expect(history[0]).toMatchObject({ status: 'failure', error: refusal });
        } finally {
            db.deleteNode(remoteNodeId);
        }
    });
});
