/**
 * Regression guard for `hubOnlyGuard` middleware.
 *
 * Hub-only paths (e.g. /api/scheduled-tasks, /api/audit-log,
 * /api/notification-routes) manage state owned by the local hub. When a
 * request carries `x-node-id` for a remote node, the guard must reject
 * with 403 before the remote proxy forwards it. Without this guard, a
 * scripted client could trick the proxy into running hub-level operations
 * on a remote instance, crossing a node-authority boundary that the UI
 * promises will not happen.
 *
 * The guard sits between `enforceApiTokenScope` (step 13) and
 * `createRemoteProxyMiddleware` (step 15).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

describe('hubOnlyGuard', () => {
  let tmpDir: string;
  let app: import('express').Express;
  let authHeader: string;
  let remoteNodeId: number;
  let proxyRemoteNodeId: number;
  let pilotRemoteNodeId: number;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../index'));

    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    remoteNodeId = db.addNode({
      name: 'hub-only-remote',
      type: 'remote',
      compose_dir: '/tmp',
      is_default: false,
      api_url: 'http://127.0.0.1:1',
      api_token: 'hub-only-token',
    });
    proxyRemoteNodeId = db.addNode({
      name: 'hub-only-sso-proxy',
      type: 'remote',
      mode: 'proxy',
      compose_dir: '/tmp',
      is_default: false,
      api_url: 'http://127.0.0.1:1',
      api_token: 'hub-only-sso-proxy-token',
    });
    pilotRemoteNodeId = db.addNode({
      name: 'hub-only-sso-pilot',
      type: 'remote',
      mode: 'pilot_agent',
      compose_dir: '/tmp',
      is_default: false,
      api_token: 'hub-only-sso-pilot-token',
    });

    const token = signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '1m' });
    authHeader = `Bearer ${token}`;
  });

  afterAll(() => {
    cleanupTestDb(tmpDir);
  });

  it.each([
    '/api/image-updates/inspect-facts',
    '/api/image-updates/inspect-facts/',
  ])('rejects %s before remote forwarding', async (endpoint) => {
    const res = await request(app)
      .post(endpoint)
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId))
      .send({ contractVersion: 1, requestNonce: 'a'.repeat(32), roster: true });

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/scheduled-tasks with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/scheduled-tasks/')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
    expect(res.body?.error).toMatch(/hub-only/i);
  });

  it('rejects /api/cloud-backup/config when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/cloud-backup/config')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/audit-log with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/audit-log/')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/notification-routes with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/notification-routes/')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('lets /api/scheduled-tasks through to the local handler when no nodeId is set', async () => {
    const res = await request(app)
      .get('/api/scheduled-tasks/')
      .set('Authorization', authHeader);

    // Anything other than 403 with HUB_ONLY_ENDPOINT proves the guard fell
    // through. Local handler may return 200 or a tier-gate 403; both are
    // acceptable here, so assert on the body code rather than the status.
    expect(res.body?.code).not.toBe('HUB_ONLY_ENDPOINT');
  });

  // Regression: HUB_ONLY_PREFIXES entries carry a trailing slash, and a bare
  // startsWith() match would let the collection paths (no trailing slash) fall
  // through to the remote proxy. The matcher must accept both forms.
  it('rejects /api/scheduled-tasks (no trailing slash) with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/scheduled-tasks')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/audit-log (no trailing slash) with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/audit-log')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/notification-routes (no trailing slash) with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/notification-routes')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/notification-suppression-rules with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/notification-suppression-rules/')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/notification-suppression-rules (no trailing slash) with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/notification-suppression-rules')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  // Regression for the Global Observability admin gate: the logs feed's
  // `requireAdmin` lives in the local route handler, which the proxy skips when
  // forwarding a remote nodeId. Without these prefixes the guard would let the
  // request through to the proxy and a hub user could read a remote node's logs
  // as the node-proxy admin. Cover the collection, the SSE sub-path, and the
  // stream-metrics endpoint, with and without a trailing slash.
  it('rejects /api/logs/global with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/logs/global')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/logs/global/stream with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/logs/global/stream')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/logs/global/stream via the ?nodeId= query param (SSE transport)', async () => {
    const res = await request(app)
      .get(`/api/logs/global/stream?nodeId=${remoteNodeId}`)
      .set('Authorization', authHeader);

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/system/log-stream-metrics with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/system/log-stream-metrics')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  // Regression: registry credentials are stored and managed per instance.
  // Without the guard, a scripted `x-node-id: <remote>` request would be
  // forwarded by the proxy and carry a plaintext secret to the remote. Cover
  // the collection (no trailing slash, the form a bare startsWith would leak)
  // and a sub-path, plus the local pass-through so a future over-broadening of
  // the prefix that 403s legitimate local registry management is caught.
  it('rejects /api/registries with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/registries')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects a registry sub-path (/api/registries/1/test) with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .post('/api/registries/1/test')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('lets /api/registries through to the local handler when no nodeId is set', async () => {
    const res = await request(app)
      .get('/api/registries')
      .set('Authorization', authHeader);

    // The local handler may return 200 or a tier/role gate 403; what matters is
    // the guard did not reject with HUB_ONLY_ENDPOINT.
    expect(res.body?.code).not.toBe('HUB_ONLY_ENDPOINT');
  });

  // Regression for Fleet Secrets: bundles are stored and decrypted per instance,
  // and the reveal endpoints hand one value to a signed-in admin. A proxied
  // secrets request would reach a remote instance's bundles as the node-proxy
  // admin, and the routes' own requireUserSession / requireAdmin gates live in
  // the local handler the proxy skips. Cover the collection (no trailing slash)
  // and a sub-path.
  it('rejects /api/secrets with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/secrets')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects a secrets sub-path (/api/secrets/5) with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/secrets/5')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('does not interfere with non-hub paths even when nodeId targets a remote node', async () => {
    // /api/stacks is not hub-only and should be forwarded by the proxy.
    // The exact upstream-error status is not the contract here; what
    // matters is that the guard did not reject with HUB_ONLY_ENDPOINT.
    const res = await request(app)
      .get('/api/stacks')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.body?.code).not.toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/blueprints with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/blueprints')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/node-labels with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/node-labels')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('does not treat /api/git-sources as hub-only', async () => {
    const res = await request(app)
      .get('/api/git-sources')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.body?.code).not.toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects mixed-case /api/Secrets with 403 when nodeId targets a remote node', async () => {
    const res = await request(app)
      .get('/api/Secrets')
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  const ssoCases = [
    { method: 'get' as const, path: '/api/sso/config' },
    { method: 'get' as const, path: '/api/sso/config/ldap' },
    { method: 'put' as const, path: '/api/sso/config/ldap', body: { enabled: true } },
    { method: 'delete' as const, path: '/api/sso/config/ldap' },
    { method: 'post' as const, path: '/api/sso/config/ldap/test' },
    { method: 'get' as const, path: '/api/sso/config/role-sync' },
    { method: 'put' as const, path: '/api/sso/config/role-sync', body: { enabled: true } },
    { method: 'get' as const, path: '/api/sso/auth-mode' },
    { method: 'put' as const, path: '/api/sso/auth-mode', body: { mode: 'local_and_sso' } },
  ];

  for (const remoteLabel of ['proxy', 'pilot_agent'] as const) {
    const nodeIdForLabel = () => (remoteLabel === 'proxy' ? proxyRemoteNodeId : pilotRemoteNodeId);

    for (const { method, path, body } of ssoCases) {
      it(`rejects ${method.toUpperCase()} ${path} with 403 for ${remoteLabel} remote node`, async () => {
        const req = request(app)[method](path)
          .set('Authorization', authHeader)
          .set('x-node-id', String(nodeIdForLabel()));
        if (body !== undefined) {
          req.send(body);
        }
        const res = await req;

        expect(res.status).toBe(403);
        expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
      });
    }
  }

  it('rejects mixed-case GET /api/SSO/config with 403 for proxy remote node', async () => {
    const res = await request(app)
      .get('/api/SSO/config')
      .set('Authorization', authHeader)
      .set('x-node-id', String(proxyRemoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('returns guard 403 (not proxy 503) for pilot_agent without a live tunnel', async () => {
    const res = await request(app)
      .get('/api/sso/config')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotRemoteNodeId));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
    expect(res.status).not.toBe(503);
  });

  // Regression for api-tokens hub-only boundary: /api/api-tokens manages
  // sensitive bearer material and must stay hub-only.
  it('rejects /api/api-tokens (GET proxy) with 403', async () => {
    const res = await request(app)
      .get('/api/api-tokens')
      .set('Authorization', authHeader)
      .set('x-node-id', String(proxyRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/api-tokens (POST proxy) with 403', async () => {
    const res = await request(app)
      .post('/api/api-tokens')
      .set('Authorization', authHeader)
      .set('x-node-id', String(proxyRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/api-tokens/:id (DELETE proxy) with 403', async () => {
    const res = await request(app)
      .delete('/api/api-tokens/1')
      .set('Authorization', authHeader)
      .set('x-node-id', String(proxyRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/api-tokens (GET pilot_agent) with 403', async () => {
    const res = await request(app)
      .get('/api/api-tokens')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/api-tokens (POST pilot_agent) with 403', async () => {
    const res = await request(app)
      .post('/api/api-tokens')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/api-tokens/:id (DELETE pilot_agent) with 403', async () => {
    const res = await request(app)
      .delete('/api/api-tokens/1')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects /api/api-tokens via ?nodeId= (Pilot mode, GET)', async () => {
    const res = await request(app)
      .get(`/api/api-tokens?nodeId=${pilotRemoteNodeId}`)
      .set('Authorization', authHeader);
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('rejects mixed-case /api/API-Tokens with 403 for proxy', async () => {
    const res = await request(app)
      .get('/api/API-Tokens')
      .set('Authorization', authHeader)
      .set('x-node-id', String(proxyRemoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it('lets /api/api-tokens through locally (hub-local GET)', async () => {
    const res = await request(app)
      .get('/api/api-tokens')
      .set('Authorization', authHeader);
    expect(res.status).toBe(200);
  });

  it('lets /api/api-tokens through locally (hub-local POST creates token)', async () => {
    const res = await request(app)
      .post('/api/api-tokens')
      .set('Authorization', authHeader)
      .send({ name: 'local-test', scope: 'read-only', expires_in: 30 });
    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
  });

  it('lets /api/api-tokens through locally and deletes created token (hub-local DELETE)', async () => {
    // Create, then delete using the returned ID for a deterministic lifecycle.
    const postRes = await request(app)
      .post('/api/api-tokens')
      .set('Authorization', authHeader)
      .send({ name: 'local-delete-test', scope: 'full-admin', expires_in: 30 });
    expect(postRes.status).toBe(201);
    expect(postRes.body.id).toBeDefined();

    const delRes = await request(app)
      .delete(`/api/api-tokens/${postRes.body.id}`)
      .set('Authorization', authHeader);
    expect(delRes.status).toBe(200);
  });

  it.each([
    '/api/public-exposure',
    '/api/public-exposure/account',
    '/api/public-exposure/zones/x',
  ])('rejects %s when the header names a remote node', async (endpoint) => {
    const res = await request(app)
      .get(endpoint)
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId));
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it.each([
    '/api/public-exposure',
    '/api/public-exposure/account',
    '/api/public-exposure/zones/x',
  ])('rejects %s when ?nodeId= names a remote node', async (endpoint) => {
    const res = await request(app)
      .get(`${endpoint}?nodeId=${remoteNodeId}`)
      .set('Authorization', authHeader);
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });

  it.each([
    '/api/public-exposure',
    '/api/public-exposure/account',
    '/api/public-exposure/zones/x',
  ])('lets %s through locally when no node is named', async (endpoint) => {
    const res = await request(app)
      .get(endpoint)
      .set('Authorization', authHeader);
    expect(res.body?.code).not.toBe('HUB_ONLY_ENDPOINT');
  });

  it.each([
    ['put', '/api/public-exposure/account'],
    ['post', '/api/public-exposure/account/verify'],
    ['post', '/api/public-exposure/account/dns-check'],
    ['delete', '/api/public-exposure/account'],
    ['put', '/api/public-exposure/zones/x'],
  ] as const)('rejects %s %s when the header names a remote node', async (method, endpoint) => {
    const res = await request(app)[method](endpoint)
      .set('Authorization', authHeader)
      .set('x-node-id', String(remoteNodeId))
      .send({ token: 'never-forwarded-token-0123456789', accountId: 'a'.repeat(32) });
    expect(res.status).toBe(403);
    expect(res.body?.code).toBe('HUB_ONLY_ENDPOINT');
  });
});
