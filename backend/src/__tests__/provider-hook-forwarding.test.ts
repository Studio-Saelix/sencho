/**
 * The hub forwards a provider delivery to the node that owns the endpoint. Only
 * the headers that node needs to verify and classify the delivery cross the hop,
 * over both remote transports. Each run uses the real app on both ends: a
 * proxy-mode node record pointing back at it, and a real Pilot agent whose
 * tunnel loops back into it.
 */
import './helpers/allowLoopbackTargets';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import zlib from 'zlib';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { pinTestHubOperatorKey } from './helpers/pinTestHubKey';
import * as trustHeaders from '../services/license-headers';
import type { GitProviderKind } from '../services/gitops/providerWebhooks/types';

const REPO = 'https://github.com/example/repo';
const AFTER = 'a'.repeat(40);

const hmac = (secret: string, body: Buffer): string => crypto.createHmac('sha256', secret).update(body).digest('hex');

interface ProviderCase {
  name: string;
  provider: GitProviderKind;
  body: Record<string, unknown>;
  headers: (secret: string, raw: Buffer) => Record<string, string>;
}

const giteaBody = { ref: 'refs/heads/main', after: AFTER, repository: { html_url: REPO } };
const gitlabBody = { object_kind: 'push', ref: 'refs/heads/main', after: AFTER, project: { web_url: REPO } };

const PROVIDERS: ProviderCase[] = [
  {
    name: 'GitHub',
    provider: 'github',
    body: { ref: 'refs/heads/main', after: AFTER, repository: { clone_url: `${REPO}.git` } },
    headers: (secret, raw) => ({
      'x-github-event': 'push', 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': `sha256=${hmac(secret, raw)}`,
    }),
  },
  {
    name: 'GitLab secret token',
    provider: 'gitlab',
    body: gitlabBody,
    headers: (secret) => ({ 'x-gitlab-event': 'Push Hook', 'x-gitlab-event-uuid': crypto.randomUUID(), 'x-gitlab-token': secret }),
  },
  {
    name: 'GitLab signature',
    provider: 'gitlab',
    body: gitlabBody,
    headers: (secret, raw) => ({
      'x-gitlab-event': 'Push Hook', 'webhook-id': crypto.randomUUID(), 'x-gitlab-hook-signature-256': `sha256=${hmac(secret, raw)}`,
    }),
  },
  {
    name: 'Gitea',
    provider: 'gitea',
    body: giteaBody,
    headers: (secret, raw) => ({ 'x-gitea-event': 'push', 'x-gitea-delivery': crypto.randomUUID(), 'x-gitea-signature': hmac(secret, raw) }),
  },
  {
    name: 'Forgejo',
    provider: 'forgejo',
    body: giteaBody,
    headers: (secret, raw) => ({ 'x-forgejo-event': 'push', 'x-forgejo-delivery': crypto.randomUUID(), 'x-forgejo-signature': hmac(secret, raw) }),
  },
  {
    name: 'Forgejo with Gitea headers',
    provider: 'forgejo',
    body: giteaBody,
    headers: (secret, raw) => ({ 'x-gitea-event': 'push', 'idempotency-key': crypto.randomUUID(), 'x-gitea-signature': hmac(secret, raw) }),
  },
  {
    name: 'Bitbucket Cloud',
    provider: 'bitbucket_cloud',
    body: { repository: { links: { html: { href: REPO } } }, push: { changes: [{ new: { name: 'main', target: { hash: AFTER } } }] } },
    headers: (secret, raw) => ({ 'x-event-key': 'repo:push', 'x-request-uuid': crypto.randomUUID(), 'x-hub-signature': `sha256=${hmac(secret, raw)}` }),
  },
];

const exportedByHeaderModule: Record<string, unknown> = trustHeaders;
const TRUST_HEADER_NAMES = Object.entries(exportedByHeaderModule)
  .filter(([key]) => key.endsWith('_HEADER'))
  .map(([, name]) => String(name));

/** Headers a sender can put on the public request that must never reach the owning node. */
const CALLER_HEADERS: Record<string, string> = {
  ...Object.fromEntries(TRUST_HEADER_NAMES.map((name) => [name, 'caller-value'])),
  'x-sencho-tier': 'paid',
  'x-sencho-actor-role': 'admin',
  'x-sencho-not-yet-defined': 'caller-value',
  'x-forwarded-for': '203.0.113.9',
  'x-forwarded-host': 'caller.example',
  'x-forwarded-proto': 'https',
  'x-real-ip': '203.0.113.9',
  'forwarded': 'for=203.0.113.9',
  'cookie': 'sencho_token=caller-value',
  'x-custom-caller': 'caller-value',
};

type Transport = 'proxy' | 'pilot';

let tmpDir: string;
let server: http.Server;
let port: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let ProviderWebhookService: typeof import('../services/gitops/providerWebhooks/ProviderWebhookService').ProviderWebhookService;
let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
let agent: import('../pilot/agent').PilotAgent;
const nodeIds = {} as Record<Transport, number>;
let ownerRequests: http.IncomingHttpHeaders[] = [];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ ProviderWebhookService } = await import('../services/gitops/providerWebhooks/ProviderWebhookService'));
  ({ GitSourceService } = await import('../services/GitSourceService'));
  ({ server } = await import('../index'));
  server.prependListener('request', (req: http.IncomingMessage) => {
    if (req.url?.startsWith('/api/gitops/internal/hooks/')) ownerRequests.push({ ...req.headers });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  const db = DatabaseService.getInstance();
  nodeIds.proxy = db.addNode({
    name: 'hook-forward-proxy', type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
    api_url: `http://127.0.0.1:${port}`, api_token: jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '10m' }),
  });
  nodeIds.pilot = db.addNode({
    name: 'hook-forward-pilot', type: 'remote', mode: 'pilot_agent', compose_dir: '/tmp', is_default: false,
    api_url: '', api_token: '',
  });
  const enroll = jwt.sign(
    { scope: 'pilot_enroll', nodeId: nodeIds.pilot, enrollNonce: crypto.randomUUID() }, TEST_JWT_SECRET, { expiresIn: '15m' },
  );
  db.createPilotEnrollment(nodeIds.pilot, crypto.createHash('sha256').update(enroll).digest('hex'), Date.now() + 15 * 60 * 1000);
  await pinTestHubOperatorKey();
  const { PilotAgent } = await import('../pilot/agent');
  const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
  agent = new PilotAgent({
    primaryUrl: `http://127.0.0.1:${port}`, loopbackPort: port, initialToken: enroll, enrollToken: enroll, enrolling: true,
  });
  agent.start();
  await vi.waitFor(() => expect(PilotTunnelManager.getInstance().getLoopbackUrl(nodeIds.pilot)).toBeTruthy(), { timeout: 10_000 });
});

afterAll(async () => {
  const stopping = agent as unknown as { shuttingDown: boolean; reconnectTimer?: NodeJS.Timeout; ws: { terminate(): void } | null };
  stopping.shuttingDown = true;
  clearTimeout(stopping.reconnectTimer);
  stopping.ws?.terminate();
  const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
  PilotTunnelManager.getInstance().closeTunnel(nodeIds.pilot);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  vi.restoreAllMocks();
  ownerRequests = [];
  vi.spyOn(GitSourceService.getInstance(), 'handleWebhookPull')
    .mockResolvedValue({ status: 'success', message: 'Queued for reconciliation.' });
});

function seedEndpoint(provider: GitProviderKind): { id: string; secret: string; stackName: string } {
  const stackName = `hook-forward-${crypto.randomUUID().slice(0, 8)}`;
  DatabaseService.getInstance().upsertGitSource({
    stack_name: stackName, repo_url: `${REPO}.git`, branch: 'main', compose_path: 'compose.yaml',
    compose_paths: ['compose.yaml'], context_dir: null, sync_env: false, env_path: null, auth_type: 'none',
    encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null, ssh_host_key_fingerprint: null,
    encrypted_ca_bundle: null, auto_apply_on_webhook: true, auto_deploy_on_apply: false,
    last_applied_commit_sha: null, last_applied_content_hash: null, pending_commit_sha: null,
    pending_compose_content: null, pending_env_content: null, pending_fetched_at: null, last_debounce_at: null,
  });
  return { ...ProviderWebhookService.getInstance().createEndpoint({ stackName, provider }), stackName };
}

/** POST to the public ingest route. Several writes with no length make the request chunked. */
function deliver(
  transport: Transport,
  endpointId: string,
  headers: Record<string, string>,
  chunks: Buffer[],
  chunked = false,
): Promise<{ status: number; body: { state?: string } }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: `/api/gitops/hooks/${nodeIds[transport]}/${endpointId}`,
      headers: {
        'content-type': 'application/json',
        ...(chunked ? {} : { 'content-length': String(chunks.reduce((n, c) => n + c.length, 0)) }),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') }));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

describe.each(['proxy', 'pilot'] as const)('provider delivery forwarding over %s', (transport) => {
  it.each(PROVIDERS)('queues a signed $name push on the owning node', async ({ provider, body, headers }) => {
    const endpoint = seedEndpoint(provider);
    const raw = Buffer.from(JSON.stringify(body));
    const sent = { 'user-agent': 'provider-agent/1.0', ...headers(endpoint.secret, raw) };

    const res = await deliver(transport, endpoint.id, sent, [raw]);

    expect(res).toMatchObject({ status: 202, body: { state: 'queued' } });
    expect(GitSourceService.getInstance().handleWebhookPull).toHaveBeenCalledWith(
      endpoint.stackName, true, expect.any(String), { trigger: 'provider_event', actor: 'system:provider_event' },
    );
    expect(ownerRequests).toHaveLength(1);
    expect(ownerRequests[0]).toMatchObject(sent);
  });

  it('carries none of the other headers the sender added', async () => {
    const endpoint = seedEndpoint('github');
    const raw = Buffer.from(JSON.stringify(PROVIDERS[0].body));
    const localNodeId = String(DatabaseService.getInstance().getDefaultNode()!.id);

    const res = await deliver(transport, endpoint.id, {
      ...PROVIDERS[0].headers(endpoint.secret, raw), ...CALLER_HEADERS,
      'x-node-id': localNodeId, authorization: 'Bearer caller-value',
    }, [raw]);

    expect(res).toMatchObject({ status: 202, body: { state: 'queued' } });
    const seen = ownerRequests[0];
    for (const name of [...Object.keys(CALLER_HEADERS), 'x-node-id']) expect(seen[name], name).toBeUndefined();
    expect(seen.authorization).not.toBe('Bearer caller-value');
    expect(seen.authorization).toMatch(/^Bearer /);
  });

  it('delivers a chunked request', async () => {
    const endpoint = seedEndpoint('github');
    const raw = Buffer.from(JSON.stringify(PROVIDERS[0].body));

    const res = await deliver(transport, endpoint.id, PROVIDERS[0].headers(endpoint.secret, raw),
      [raw.subarray(0, 20), raw.subarray(20)], true);

    expect(res).toMatchObject({ status: 202, body: { state: 'queued' } });
    expect(ownerRequests[0]['transfer-encoding']).toBeUndefined();
  });

  it('delivers a request carrying connection-level headers', async () => {
    const endpoint = seedEndpoint('github');
    const raw = Buffer.from(JSON.stringify(PROVIDERS[0].body));

    const res = await deliver(transport, endpoint.id, {
      ...PROVIDERS[0].headers(endpoint.secret, raw), 'keep-alive': 'timeout=5', te: 'trailers', expect: '100-continue',
    }, [raw]);

    expect(res).toMatchObject({ status: 202, body: { state: 'queued' } });
    expect(ownerRequests[0].expect).toBeUndefined();
  });

  it('delivers a compressed request as the decoded body the signature covers', async () => {
    const endpoint = seedEndpoint('github');
    const raw = Buffer.from(JSON.stringify(PROVIDERS[0].body));

    const res = await deliver(transport, endpoint.id, {
      ...PROVIDERS[0].headers(endpoint.secret, raw), 'content-encoding': 'gzip',
    }, [zlib.gzipSync(raw)]);

    expect(res).toMatchObject({ status: 202, body: { state: 'queued' } });
    expect(ownerRequests[0]['content-encoding']).toBeUndefined();
  });
});

describe('forwarded endpoint id', () => {
  it.each(['../../users', 'not-a-uuid', '00000000-0000-0000-0000-000000000000/extra', ''])(
    'sends nothing to the owning node for %j',
    async (endpointId) => {
      const outcome = await ProviderWebhookService.getInstance().forwardToRemoteNode({
        nodeId: nodeIds.proxy, endpointId, rawBody: Buffer.from('{}'), headers: {},
      });
      expect(outcome).toEqual({ httpStatus: 404, state: 'rejected_auth' });
      expect(ownerRequests).toEqual([]);
    },
  );
});
