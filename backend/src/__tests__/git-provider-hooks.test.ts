import './helpers/allowLoopbackTargets';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { PROVIDER_WEBHOOK_BODY_LIMIT } from '../services/gitops/providerWebhooks/types';
import { GitProviderWebhookStore } from '../services/gitops/providerWebhooks/store';
import { ProviderWebhookService } from '../services/gitops/providerWebhooks/ProviderWebhookService';
import { conditionalJsonParser } from '../middleware/jsonParser';
import { gitProviderHooksRouter } from '../routes/gitProviderHooks';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { commitBlueprintCreate } from '../services/gitops/blueprintProducers';
import { GitOpsBindingService } from '../services/gitops/binding';
import { GitOpsStore } from '../services/gitops/store';
import { GitOpsTransitions } from '../services/gitops/transitions';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let LicenseService: typeof import('../services/LicenseService').LicenseService;

function nodeProxyToken(): string {
  return jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
}

function sessionToken(): string {
  return signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '1m' });
}

function githubSign(rawBody: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function githubPushPayload(opts: {
  ref?: string;
  after?: string;
  padding?: string;
  cloneUrl?: string;
} = {}): Record<string, unknown> {
  return {
    ref: opts.ref ?? 'refs/heads/main',
    after: opts.after ?? 'a'.repeat(40),
    repository: { clone_url: opts.cloneUrl ?? 'https://github.com/example/repo.git' },
    ...(opts.padding ? { padding: opts.padding } : {}),
  };
}

/**
 * A delivery carrying the `html_url` a real provider sends, which is the
 * spelling that never matches a stored `.git` clone URL.
 */
function githubPushPayloadWithHtmlUrl(htmlUrl: string): Record<string, unknown> {
  return {
    ref: 'refs/heads/main',
    after: 'a'.repeat(40),
    repository: {
      html_url: htmlUrl,
      clone_url: htmlUrl.endsWith('.git') ? htmlUrl : `${htmlUrl}.git`,
    },
  };
}

function seedGitSource(stackName: string, repoUrl = 'https://github.com/example/repo.git'): void {
  DatabaseService.getInstance().upsertGitSource({
    stack_name: stackName,
    repo_url: repoUrl,
    branch: 'main',
    compose_path: 'compose.yaml',
    compose_paths: ['compose.yaml'],
    context_dir: null,
    sync_env: false,
    env_path: null,
    auth_type: 'none',
    encrypted_token: null,
    encrypted_deploy_key: null,
    ssh_known_hosts_entry: null,
    ssh_host_key_fingerprint: null,
    encrypted_ca_bundle: null,
    auto_apply_on_webhook: true,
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

function createGithubEndpoint(stackName: string): { id: string; secret: string } {
  return ProviderWebhookService.getInstance().createEndpoint({
    stackName,
    provider: 'github',
  });
}

function postInternalHook(
  endpointId: string,
  body: string,
  secret: string,
  extraHeaders: Record<string, string> = {},
  signatureBody?: string,
) {
  const signedBody = signatureBody ?? body;
  return request(app)
    .post(`/api/gitops/internal/hooks/${endpointId}`)
    .set('Authorization', `Bearer ${nodeProxyToken()}`)
    .set('Content-Type', 'application/json')
    .set('x-github-event', 'push')
    .set('x-github-delivery', crypto.randomUUID())
    .set('x-hub-signature-256', githubSign(signedBody, secret))
    .set(extraHeaders)
    .send(body);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ LicenseService } = await import('../services/LicenseService'));
});

afterAll(() => {
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
  GitOpsBindingService.resetForTests();
});

describe('git provider hooks audit R5: raw-body limits', () => {
  it('verifies a signed body larger than 100 KB on the internal path', async () => {
    const { GitSourceService } = await import('../services/GitSourceService');
    const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
      .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });
    const stackName = 'provider-hook-large-body';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const padding = 'x'.repeat(102_401 - 120);
    const body = JSON.stringify(githubPushPayload({ padding }));

    const res = await postInternalHook(id, body, secret);

    expect(res.status).toBe(202);
    expect(res.body.state).toBe('queued');
    handleSpy.mockRestore();
  });

  it('returns 413 for bodies larger than 1 MiB on the internal path', async () => {
    const stackName = 'provider-hook-internal-413';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload({ padding: 'x'.repeat(PROVIDER_WEBHOOK_BODY_LIMIT) }));

    const res = await postInternalHook(id, body, secret);

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
  });

  it('returns 413 for bodies larger than 1 MiB on the public path', async () => {
    const db = DatabaseService.getInstance();
    const nodeId = db.getDefaultNode()!.id!;
    const stackName = 'provider-hook-public-413';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload({ padding: 'x'.repeat(PROVIDER_WEBHOOK_BODY_LIMIT) }));

    const res = await request(app)
      .post(`/api/gitops/hooks/${nodeId}/${id}`)
      .set('Content-Type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-github-delivery', crypto.randomUUID())
      .set('x-hub-signature-256', githubSign(body, secret))
      .send(body);

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
  });

  it('rejects a tampered byte with the same uniform 404 as a bad signature', async () => {
    const stackName = 'provider-hook-tampered';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload());
    const tampered = body.replace('"refs/heads/main"', '"refs/heads/mail"');

    const res = await postInternalHook(id, tampered, secret, {}, body);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
  });
});

describe('git provider hooks audit R6: unreachable remote node', () => {
  it('returns 5xx and writes no hub delivery row when the remote node is unreachable', async () => {
    const db = DatabaseService.getInstance();
    const remoteNodeId = db.addNode({
      name: 'provider-hook-remote-unreachable',
      type: 'remote',
      compose_dir: '/tmp',
      is_default: false,
      api_url: '',
      api_token: '',
    });
    const stackName = 'provider-hook-remote-stack';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload());

    const res = await request(app)
      .post(`/api/gitops/hooks/${remoteNodeId}/${id}`)
      .set('Content-Type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-github-delivery', crypto.randomUUID())
      .set('x-hub-signature-256', githubSign(body, secret))
      .send(body);

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(GitProviderWebhookStore.getInstance().listDeliveries(id)).toHaveLength(0);
  });
});

async function startOwningNode(): Promise<{
  server: http.Server;
  port: number;
  seen: { authorization?: string; contentType?: string };
}> {
  const seen: { authorization?: string; contentType?: string } = {};
  // Stand-in for the owning node: the real JSON parser and internal hook
  // router, with machine auth supplied the way the node hop would.
  const owningNode = express();
  owningNode.use((req, _res, next) => {
    seen.authorization = req.headers.authorization;
    seen.contentType = req.headers['content-type'];
    req.machineAuthScope = 'node_proxy';
    next();
  });
  owningNode.use(conditionalJsonParser);
  owningNode.use('/api/gitops', gitProviderHooksRouter);
  const server = http.createServer(owningNode);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('net').AddressInfo).port;
  return { server, port, seen };
}

describe('git provider hooks remote forwarding', () => {
  it.each(['application/json', 'application/json; charset=utf-8'])(
    'delivers a signed push through the owning node ingest pipeline (%s)',
    async (inboundContentType) => {
      const { GitSourceService } = await import('../services/GitSourceService');
      const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
        .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });
      const suffix = crypto.randomUUID().slice(0, 8);
      const stackName = `provider-hook-remote-forward-${suffix}`;
      seedGitSource(stackName);
      const { id, secret } = createGithubEndpoint(stackName);
      const body = JSON.stringify(githubPushPayload());
      const deliveryId = crypto.randomUUID();
      const { server, port, seen } = await startOwningNode();

      try {
        const remoteNodeId = DatabaseService.getInstance().addNode({
          name: `provider-hook-remote-forward-${suffix}`,
          type: 'remote',
          mode: 'proxy',
          compose_dir: '/tmp',
          is_default: false,
          api_url: `http://127.0.0.1:${port}`,
          api_token: 'remote-forward-token',
        });

        const res = await request(app)
          .post(`/api/gitops/hooks/${remoteNodeId}/${id}`)
          .set('Content-Type', inboundContentType)
          .set('x-github-event', 'push')
          .set('x-github-delivery', deliveryId)
          .set('x-hub-signature-256', githubSign(body, secret))
          .send(body);

        expect(res.status).toBe(202);
        expect(res.body.state).toBe('queued');
        expect(seen.contentType).toBe('application/json');
        expect(seen.authorization).toBe('Bearer remote-forward-token');
        expect(handleSpy).toHaveBeenCalledTimes(1);
        expect(handleSpy).toHaveBeenCalledWith(
          stackName,
          true,
          `provider:${id}:${deliveryId}`,
          { trigger: 'provider_event', actor: 'system:provider_event' },
        );
      } finally {
        handleSpy.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('omits the authorization header when the owning node is a Pilot target', async () => {
    const { GitSourceService } = await import('../services/GitSourceService');
    const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
      .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });
    const stackName = 'provider-hook-remote-forward-pilot';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload());
    const { server, port, seen } = await startOwningNode();
    const tunnelSpy = vi.spyOn(PilotTunnelManager.getInstance(), 'getLoopbackUrl')
      .mockReturnValue(`http://127.0.0.1:${port}`);
    const deliveryId = crypto.randomUUID();

    try {
      const pilotNodeId = DatabaseService.getInstance().addNode({
        name: 'provider-hook-remote-forward-pilot',
        type: 'remote',
        mode: 'pilot_agent',
        compose_dir: '/tmp',
        is_default: false,
        api_url: '',
        api_token: '',
      });

      const res = await request(app)
        .post(`/api/gitops/hooks/${pilotNodeId}/${id}`)
        .set('Content-Type', 'application/json')
        .set('x-github-event', 'push')
        .set('x-github-delivery', deliveryId)
        .set('x-hub-signature-256', githubSign(body, secret))
        .send(body);

      expect(res.status).toBe(202);
      expect(res.body.state).toBe('queued');
      expect(seen.authorization).toBeUndefined();
      expect(handleSpy).toHaveBeenCalledWith(
        stackName,
        true,
        `provider:${id}:${deliveryId}`,
        { trigger: 'provider_event', actor: 'system:provider_event' },
      );
    } finally {
      tunnelSpy.mockRestore();
      handleSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('git provider hooks audit R7: internal hop auth and policy', () => {
  it('rejects a browser session JWT on the internal hook path', async () => {
    const stackName = 'provider-hook-session-reject';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload());

    const res = await request(app)
      .post(`/api/gitops/internal/hooks/${id}`)
      .set('Authorization', `Bearer ${sessionToken()}`)
      .set('Content-Type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-github-delivery', crypto.randomUUID())
      .set('x-hub-signature-256', githubSign(body, secret))
      .send(body);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/machine authentication/i);
  });

  it('accepts a signed push on the internal machine-auth path and hands off to provider_event reconcile', async () => {
    const { GitSourceService } = await import('../services/GitSourceService');
    const stackName = 'provider-hook-auto-policy';
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload({ after: 'b'.repeat(40) }));
    const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
      .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });

    const res = await postInternalHook(id, body, secret);

    expect(res.status).toBe(202);
    expect(res.body.state).toBe('queued');
    expect(handleSpy).toHaveBeenCalledWith(
      stackName,
      true,
      expect.stringMatching(new RegExp(`^provider:${id}:`)),
      { trigger: 'provider_event', actor: 'system:provider_event' },
    );
    handleSpy.mockRestore();
  });
});

describe('git provider hooks audit R8: blueprint-adopted source', () => {
  it('records ignored_by_policy and does not queue reconcile for a blueprint-adopted source', async () => {
    const stackName = 'provider-hook-blueprint-source';
    seedGitSource(stackName);
    const blueprint = commitBlueprintCreate({
      name: 'bp-provider-hook',
      description: null,
      compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
      selector: { type: 'nodes', ids: [1] },
      drift_mode: 'suggest',
      classification: 'stateless',
      classification_reasons: [],
      enabled: true,
      created_by: 'tester',
    }, () => [1]);
    const application = {
      ...directApplicationFixture(`app-${stackName}`, stackName),
      configured_repo_url: 'https://github.com/example/repo.git',
    };
    GitOpsTransitions.getInstance().activateDirect({
      application,
      nodeId: 1,
      envelope: { operationId: `op-${stackName}`, actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    GitOpsBindingService.getInstance().convertInlineToGit({
      blueprintId: blueprint.id,
      applicationId: application.id,
      actor: 'tester',
    });

    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload());
    const res = await postInternalHook(id, body, secret);

    expect(res.status).toBe(202);
    expect(res.body.state).toBe('ignored_by_policy');
    expect(res.body.message).toMatch(/blueprint/i);
    const deliveries = GitProviderWebhookStore.getInstance().listDeliveries(id);
    expect(deliveries[0]?.state).toBe('ignored_by_policy');
    expect(
      DatabaseService.getInstance().getDb()
        .prepare("SELECT COUNT(*) AS n FROM gitops_history WHERE trigger = 'provider_event'")
        .get() as { n: number },
    ).toEqual({ n: 0 });
  });
});

describe('git provider hooks audit F3: ingest-level replay', () => {
  it('returns duplicate for a replayed delivery id and does not start a second reconcile', async () => {
    const { GitSourceService } = await import('../services/GitSourceService');
    const stackName = `provider-hook-replay-${crypto.randomUUID().slice(0, 8)}`;
    seedGitSource(stackName);
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload());
    const deliveryId = crypto.randomUUID();
    const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
      .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });

    const first = await postInternalHook(id, body, secret, { 'x-github-delivery': deliveryId });
    const second = await postInternalHook(id, body, secret, { 'x-github-delivery': deliveryId });

    expect(first.status).toBe(202);
    expect(first.body.state).toBe('queued');
    expect(second.status).toBe(202);
    expect(second.body.state).toBe('duplicate');
    expect(handleSpy).toHaveBeenCalledTimes(1);
    expect(handleSpy).toHaveBeenCalledWith(
      stackName,
      true,
      `provider:${id}:${deliveryId}`,
      { trigger: 'provider_event', actor: 'system:provider_event' },
    );
    const deliveries = GitProviderWebhookStore.getInstance().listDeliveries(id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.state).toBe('queued');
    handleSpy.mockRestore();
  });
});

describe('git provider hooks repository identity matching', () => {
  // Each pair names one repository in two spellings: the first is what the
  // operator configured on the source, the second is what the provider puts in
  // the delivery. A stored `.git` clone URL against a provider `html_url` is the
  // shape every real push has, and the ssh forms are how a source with a deploy
  // key is configured.
  const oneRepository: [configured: string, delivered: string][] = [
    ['https://github.com/example/repo.git', 'https://github.com/example/repo'],
    ['https://github.com/example/repo', 'https://github.com/example/repo.git'],
    ['https://github.com/example/repo/', 'https://github.com/example/repo.git/'],
    ['https://GitHub.com/example/repo.git', 'https://github.com/example/repo'],
    // scp-style URLs preserve host case, unlike the https parser.
    ['git@GitHub.com:example/repo.git', 'https://github.com/example/repo.git'],
    ['git@github.com:example/repo.git', 'https://github.com/example/repo'],
    ['ssh://git@github.com/example/repo.git', 'https://github.com/example/repo'],
    ['ssh://git@github.com:2222/example/repo.git', 'https://github.com/example/repo'],
    // A port is not part of the key, so the https spelling merges too.
    ['https://github.com:8443/example/repo.git', 'https://github.com/example/repo'],
    // Folding runs before the `.git` suffix is stripped, in both directions.
    ['https://github.com/example/repo.git', 'https://github.com/example/repo.GIT'],
    ['https://github.com/example/repo.GIT', 'https://github.com/example/repo.git'],
    // Path case is folded on purpose here; the comparator's doc comment owns
    // the trade.
    ['https://github.com/Example/Repo', 'https://github.com/example/repo'],
  ];

  it.each(oneRepository)(
    'queues a delivery for a source configured as %s when the provider names %s',
    async (configured, delivered) => {
      const { GitSourceService } = await import('../services/GitSourceService');
      const stackName = `provider-hook-identity-${crypto.randomUUID().slice(0, 8)}`;
      seedGitSource(stackName, configured);
      const { id, secret } = createGithubEndpoint(stackName);
      const body = JSON.stringify(githubPushPayloadWithHtmlUrl(delivered));
      const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
        .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });

      const res = await postInternalHook(id, body, secret);

      expect(res.status).toBe(202);
      expect(res.body.state).toBe('queued');
      expect(handleSpy).toHaveBeenCalledTimes(1);
      handleSpy.mockRestore();
    },
  );

  it('queues a push whose clone_url drops the configured .git suffix', async () => {
    const { GitSourceService } = await import('../services/GitSourceService');
    const stackName = `provider-hook-identity-clone-${crypto.randomUUID().slice(0, 8)}`;
    seedGitSource(stackName, 'https://github.com/example/repo.git');
    const { id, secret } = createGithubEndpoint(stackName);
    const body = JSON.stringify(githubPushPayload({ cloneUrl: 'https://github.com/example/repo' }));
    const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
      .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });

    const res = await postInternalHook(id, body, secret);

    expect(res.status).toBe(202);
    expect(res.body.state).toBe('queued');
    expect(handleSpy).toHaveBeenCalledTimes(1);
    handleSpy.mockRestore();
  });

  const differentRepository: [configured: string, delivered: string][] = [
    ['https://github.com/example/repo.git', 'https://github.com/example/other.git'],
    ['https://github.com/example/repo.git', 'https://github.com/example/repo-two'],
    ['https://github.com/example/repo.git', 'https://gitlab.com/example/repo.git'],
    ['https://github.com/example/repo.git', 'https://github.com/example/nested/repo'],
  ];

  it('refuses an identity that names no repository, on one side or both', async () => {
    const { deliveryRepoMatchesConfigured } = await import('../services/gitops/providerWebhooks/normalize');
    const repo = { host: 'github.com', pathname: '/example/repo.git' };
    expect(deliveryRepoMatchesConfigured({ host: 'github.com', pathname: '/example/../repo' }, repo)).toBe(false);
    expect(deliveryRepoMatchesConfigured(repo, { host: '', pathname: '/example/repo' })).toBe(false);
    // Both sides unparseable: without the null guard, null would equal null.
    expect(deliveryRepoMatchesConfigured({ host: 'github.com', pathname: '/' }, { host: 'github.com', pathname: '/' })).toBe(false);
  });

  it.each(differentRepository)(
    'refuses a delivery for a source configured as %s when the provider names %s',
    async (configured, delivered) => {
      const { GitSourceService } = await import('../services/GitSourceService');
      const stackName = `provider-hook-identity-other-${crypto.randomUUID().slice(0, 8)}`;
      seedGitSource(stackName, configured);
      const { id, secret } = createGithubEndpoint(stackName);
      const body = JSON.stringify(githubPushPayloadWithHtmlUrl(delivered));
      const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
        .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });

      const res = await postInternalHook(id, body, secret);

      expect(res.status).toBe(202);
      expect(res.body.state).toBe('ignored_by_policy');
      const delivery = GitProviderWebhookStore.getInstance().listDeliveries(id)[0];
      expect(delivery?.outcome_class).toBe('source_mismatch');
      expect(handleSpy).not.toHaveBeenCalled();
      handleSpy.mockRestore();
    },
  );
});

describe('git provider hooks audit F4: pull request event action', () => {
  it('records the pull_request action and ignores labeled events even when PR scope is enabled', async () => {
    const { GitSourceService } = await import('../services/GitSourceService');
    const stackName = `provider-hook-pr-labeled-${crypto.randomUUID().slice(0, 8)}`;
    seedGitSource(stackName);
    const { id, secret } = ProviderWebhookService.getInstance().createEndpoint({
      stackName,
      provider: 'github',
      eventScope: 'configured_ref_and_prs',
    });
    const body = JSON.stringify({
      action: 'labeled',
      pull_request: { number: 12 },
      repository: { clone_url: 'https://github.com/example/repo.git' },
    });
    const handleSpy = vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
      .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });

    const res = await postInternalHook(id, body, secret, { 'x-github-event': 'pull_request' });

    expect(res.status).toBe(202);
    expect(res.body.state).toBe('ignored_by_policy');
    expect(handleSpy).not.toHaveBeenCalled();
    const delivery = GitProviderWebhookStore.getInstance().listDeliveries(id)[0];
    expect(delivery?.event_action).toBe('labeled');
    expect(delivery?.event_type).toBe('pull_request');
    handleSpy.mockRestore();
  });
});
