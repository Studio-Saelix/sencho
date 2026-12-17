/**
 * Hub refusal of session-gated node administration to a node that does not
 * enforce operator sessions. The hop carries the hub's machine credential, so a
 * node that predates the node-side session boundary would accept the relayed
 * admin role on those routes. Each remote here is a loopback server that
 * answers /api/meta with or without the capability and records every other
 * request it receives.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { invalidateRemoteMetaCache } from '../helpers/cacheInvalidation';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let adminBearer: string;
let localNodeId: number;

let legacyServer: http.Server;
let currentServer: http.Server;
let enforcingServer: http.Server;
let unverifiedServer: http.Server;
let cacheServer: http.Server;
let timeoutServer: http.Server;
let legacyNodeId: number;
let currentNodeId: number;
let enforcingNodeId: number;
let unverifiedNodeId: number;
let cacheNodeId: number;
let downNodeId: number;
let timeoutNodeId: number;

interface Hop {
  method: string;
  url: string;
}
const legacyHops: Hop[] = [];
const currentHops: Hop[] = [];
const enforcingHops: Hop[] = [];
const unverifiedHops: Hop[] = [];
const cacheHops: Hop[] = [];
const legacyMetaAuth: Array<string | undefined> = [];

const LEGACY_TOKEN = 'legacy-node-credential';
const CURRENT_TOKEN = 'current-node-credential';
const ENFORCING_TOKEN = 'enforcing-node-credential';
const UNVERIFIED_TOKEN = 'unverified-node-credential';
const CACHE_TOKEN = 'cache-node-credential';
const CACHE_CAPABILITIES = ['fleet', 'stacks', 'cross-node-rbac'];
const cacheCapabilities = [...CACHE_CAPABILITIES];
let unverifiedMetaStatus = 500;

function metaAnswer(res: http.ServerResponse, capabilities: string[]): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ version: '0.98.6', capabilities }));
}

function remote(capabilities: string[], hops: Hop[], metaAuth?: Array<string | undefined>): http.Server {
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      metaAuth?.push(req.headers.authorization);
      metaAnswer(res, capabilities);
      return;
    }
    hops.push({ method: req.method ?? '', url: req.url ?? '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  });
}

/** A current node whose own session guard answers the forwarded request. */
function enforcingRemote(): http.Server {
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      metaAnswer(res, ['fleet', 'stacks', 'cross-node-rbac', 'operator-sessions-v1']);
      return;
    }
    enforcingHops.push({ method: req.method ?? '', url: req.url ?? '' });
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'This action requires a signed-in user session.',
      code: 'SESSION_REQUIRED',
    }));
  });
}

/** A node whose metadata cannot be read, so capability is unknown, not absent. */
function unverifiedRemote(): http.Server {
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      if (unverifiedMetaStatus === 200) {
        metaAnswer(res, ['fleet', 'stacks', 'cross-node-rbac', 'operator-sessions-v1']);
        return;
      }
      res.writeHead(unverifiedMetaStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'meta unavailable' }));
      return;
    }
    unverifiedHops.push({ method: req.method ?? '', url: req.url ?? '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([]));
  });
}

/** A node that accepts the connection but never answers at all. */
function silentRemote(): http.Server {
  return http.createServer(() => {
    // Deliberately never writes a response; the probe's own timeout ends it.
  });
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as import('net').AddressInfo).port;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  const { DatabaseService } = await import('../services/DatabaseService');
  const db = DatabaseService.getInstance();

  adminBearer = signTestSession(
    { username: TEST_USERNAME, role: 'admin' },
    TEST_JWT_SECRET,
    { expiresIn: '5m' },
  );

  legacyServer = remote(['fleet', 'stacks', 'cross-node-rbac'], legacyHops, legacyMetaAuth);
  currentServer = remote(['fleet', 'stacks', 'cross-node-rbac', 'operator-sessions-v1'], currentHops);
  enforcingServer = enforcingRemote();
  unverifiedServer = unverifiedRemote();
  cacheServer = remote(cacheCapabilities, cacheHops);
  timeoutServer = silentRemote();
  const downServer = http.createServer();
  const legacyPort = await listen(legacyServer);
  const currentPort = await listen(currentServer);
  const enforcingPort = await listen(enforcingServer);
  const unverifiedPort = await listen(unverifiedServer);
  const cachePort = await listen(cacheServer);
  const timeoutPort = await listen(timeoutServer);
  const downPort = await listen(downServer);
  await new Promise<void>((resolve) => downServer.close(() => resolve()));

  localNodeId = db.getDefaultNode()!.id!;
  legacyNodeId = db.addNode({
    name: 'legacy-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${legacyPort}`, api_token: LEGACY_TOKEN,
  });
  currentNodeId = db.addNode({
    name: 'current-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${currentPort}`, api_token: CURRENT_TOKEN,
  });
  enforcingNodeId = db.addNode({
    name: 'enforcing-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${enforcingPort}`, api_token: ENFORCING_TOKEN,
  });
  unverifiedNodeId = db.addNode({
    name: 'unverified-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${unverifiedPort}`, api_token: UNVERIFIED_TOKEN,
  });
  cacheNodeId = db.addNode({
    name: 'cache-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${cachePort}`, api_token: CACHE_TOKEN,
  });
  downNodeId = db.addNode({
    name: 'down-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${downPort}`, api_token: 'down-node-credential',
  });
  timeoutNodeId = db.addNode({
    name: 'timeout-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${timeoutPort}`, api_token: 'timeout-node-credential',
  });
});

afterAll(async () => {
  for (const server of [legacyServer, currentServer, enforcingServer, unverifiedServer, cacheServer, timeoutServer]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  legacyHops.length = 0;
  currentHops.length = 0;
  enforcingHops.length = 0;
  unverifiedHops.length = 0;
  cacheHops.length = 0;
  legacyMetaAuth.length = 0;
  cacheCapabilities.length = 0;
  cacheCapabilities.push(...CACHE_CAPABILITIES);
  unverifiedMetaStatus = 500;
  // Each test starts with no capability answer cached for the stand-ins.
  invalidateRemoteMetaCache(legacyNodeId);
});

async function auditRows(search: string) {
  const { DatabaseService } = await import('../services/DatabaseService');
  return DatabaseService.getInstance().getAuditLogs({ search, limit: 50 }).entries;
}

function settingsWrite(nodeId: number) {
  return request(app)
    .post('/api/settings')
    .set('Authorization', `Bearer ${adminBearer}`)
    .set('x-node-id', String(nodeId))
    .send({ key: 'host_alerts_enabled', value: '1' });
}

function expectRefused(res: request.Response, nodeName: string): void {
  expect(res.status).toBe(403);
  expect(res.body.code).toBe('NODE_UPGRADE_REQUIRED');
  expect(res.body.error).toContain(nodeName);
  expect(res.body.error).toMatch(/upgrade/i);
  expect(res.body.error).toMatch(/operator sessions/i);
  expect(res.body.error).toContain("node's own UI");
  // The refusal must not echo any credential: not the node's stored token, not
  // this hop's bearer, and not the other stand-in's token either.
  expect(res.body.error).not.toContain(LEGACY_TOKEN);
  expect(res.body.error).not.toContain(CURRENT_TOKEN);
  expect(res.body.error).not.toContain(adminBearer);
}

describe('remote proxy operator-sessions gate', () => {
  it('refuses a settings write to a node without operator-sessions-v1', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId))
      .send({ key: 'host_alerts_enabled', value: 'true' });

    expectRefused(res, 'legacy-remote');
    expect(legacyHops).toEqual([]);
    // The capability came from the node's own /api/meta, over the node credential.
    expect(legacyMetaAuth).toContain(`Bearer ${LEGACY_TOKEN}`);
    // The hub records the attempted administration with the operator, target,
    // route and stable code. The node never saw the request, so it has no row.
    const rows = await auditRows('Refused node administration');
    expect(rows.some((row) => row.path === '/api/settings'
      && row.node_id === legacyNodeId
      && row.username === TEST_USERNAME
      && row.status_code === 403
      && row.summary.includes('NODE_UPGRADE_REQUIRED'))).toBe(true);
  });

  it('refuses a users call to a node without operator-sessions-v1', async () => {
    const res = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId));

    expectRefused(res, 'legacy-remote');
    expect(legacyHops).toEqual([]);
    // A refused session-gated read is attributable on the hub too.
    const rows = await auditRows('Refused node administration');
    expect(rows.some((row) => row.path === '/api/users'
      && row.node_id === legacyNodeId
      && row.status_code === 403
      && row.summary.includes('NODE_UPGRADE_REQUIRED'))).toBe(true);
  });

  it('refuses a maintenance mutation to a node without operator-sessions-v1', async () => {
    const res = await request(app)
      .post('/api/system/prune/orphans')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId))
      .send({ containerIds: [] });

    expectRefused(res, 'legacy-remote');
    expect(legacyHops).toEqual([]);
  });

  it('refuses diagnostics to a node without operator-sessions-v1', async () => {
    const res = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId));

    expectRefused(res, 'legacy-remote');
    expect(legacyHops).toEqual([]);
    const rows = await auditRows('Refused node administration');
    expect(rows.some((row) => row.path === '/api/diagnostics'
      && row.node_id === legacyNodeId
      && row.status_code === 403)).toBe(true);
  });

  it('keeps stack, settings and fleet reads working on a node without the capability', async () => {
    const stacks = await request(app)
      .get('/api/stacks')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId));
    expect(stacks.status).toBe(200);
    expect(legacyHops).toEqual([{ method: 'GET', url: '/api/stacks' }]);

    const settings = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId));
    expect(settings.status).toBe(200);
    expect(legacyHops).toContainEqual({ method: 'GET', url: '/api/settings' });

    const fleet = await request(app)
      .get('/api/fleet/sync-status')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId));
    expect(fleet.status).toBe(200);
  });

  it('keeps the session-exempt maintenance plan working on a node without the capability', async () => {
    const res = await request(app)
      .post('/api/system/prune/plan')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId))
      .send({ targets: [] });

    expect(res.status).toBe(200);
    expect(legacyHops).toEqual([{ method: 'POST', url: '/api/system/prune/plan' }]);
  });

  it('forwards every session-gated route to a node that advertises operator-sessions-v1', async () => {
    const settings = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(currentNodeId))
      .send({ key: 'host_alerts_enabled', value: 'true' });
    expect(settings.status).toBe(200);

    const users = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(currentNodeId));
    expect(users.status).toBe(200);

    const maintenance = await request(app)
      .post('/api/system/prune/orphans')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(currentNodeId))
      .send({ containerIds: [] });
    expect(maintenance.status).toBe(200);

    const diagnostics = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(currentNodeId));
    expect(diagnostics.status).toBe(200);

    expect(currentHops).toEqual([
      { method: 'POST', url: '/api/settings' },
      { method: 'GET', url: '/api/users' },
      { method: 'POST', url: '/api/system/prune/orphans' },
      { method: 'GET', url: '/api/diagnostics' },
    ]);
  });

  it('leaves the node-side session guard to answer a capable node', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(enforcingNodeId))
      .send({ key: 'host_alerts_enabled', value: 'true' });

    // Forwarded as before: the node's own refusal is passed through untouched.
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SESSION_REQUIRED');
    expect(enforcingHops).toEqual([{ method: 'POST', url: '/api/settings' }]);
  });

  it('fails closed but not as an upgrade verdict when the capability cannot be read', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(unverifiedNodeId))
      .send({ key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('remote_unverified');
    expect(res.body.error).not.toMatch(/upgrade/i);
    expect(unverifiedHops).toEqual([]);

    // Reads still work on the same node while its metadata is unreadable.
    const stacks = await request(app)
      .get('/api/stacks')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(unverifiedNodeId));
    expect(stacks.status).toBe(200);
    expect(unverifiedHops).toEqual([{ method: 'GET', url: '/api/stacks' }]);

    const fleet = await request(app)
      .get('/api/fleet/sync-status')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(unverifiedNodeId));
    expect(fleet.status).toBe(200);

    // A failed probe is not cached: once the node answers with the capability,
    // the very next administration request is forwarded without waiting a TTL.
    unverifiedMetaStatus = 200;
    const recovered = await settingsWrite(unverifiedNodeId);
    expect(recovered.status).toBe(200);
    expect(unverifiedHops).toContainEqual({ method: 'POST', url: '/api/settings' });
  });

  it('answers 503 remote_unreachable, not unverified, when the probe cannot connect', async () => {
    const res = await settingsWrite(downNodeId);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('remote_unreachable');
    expect(res.body.error).not.toMatch(/upgrade/i);
  });

  it('answers 504 when the probe times out, never an upgrade verdict', async () => {
    const res = await settingsWrite(timeoutNodeId);
    expect(res.status).toBe(504);
    expect(res.body.code).toBe('remote_read_timeout');
    expect(res.body.error).not.toMatch(/upgrade/i);
  }, 15_000);

  it('does not catch hub-only endpoints', async () => {
    const res = await request(app)
      .get('/api/secrets')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HUB_ONLY_ENDPOINT');
    expect(res.body.code).not.toBe('NODE_UPGRADE_REQUIRED');
    expect(legacyHops).toEqual([]);
  });

  it('does not fire for a hub-local node route', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(localNodeId))
      .send({ key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(200);
    expect(res.body.code).not.toBe('NODE_UPGRADE_REQUIRED');
    expect(legacyHops).toEqual([]);
  });

  it('refuses a dot-segment path that resolves onto a session-gated route', async () => {
    const res = await request(app)
      .post('/api/users/../settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId))
      .send({ key: 'host_alerts_enabled', value: '1' });

    expectRefused(res, 'legacy-remote');
    expect(legacyHops).toEqual([]);
  });

  it('refuses a doubled-slash path that resolves onto a session-gated route', async () => {
    const res = await request(app)
      .post('/api//settings')
      .set('Authorization', `Bearer ${adminBearer}`)
      .set('x-node-id', String(legacyNodeId))
      .send({ key: 'host_alerts_enabled', value: '1' });

    expectRefused(res, 'legacy-remote');
    expect(legacyHops).toEqual([]);
  });

  it('leaves a direct request to the proxy node own UI alone', async () => {
    // The refusal is the hub path only: the node still serves its own UI and
    // its own session-gated routes when the operator signs in there.
    const res = await request(legacyServer)
      .post('/api/settings')
      .send({ key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(200);
    expect(legacyHops).toEqual([{ method: 'POST', url: '/api/settings' }]);
  });

  it('reuses the cached capability answer until a connection test clears it', async () => {
    const first = await settingsWrite(cacheNodeId);
    expect(first.status).toBe(403);
    expect(first.body.code).toBe('NODE_UPGRADE_REQUIRED');

    // The node now upgrades. The cached answer is still served for the TTL.
    cacheCapabilities.push('operator-sessions-v1');
    const cached = await settingsWrite(cacheNodeId);
    expect(cached.status).toBe(403);
    expect(cached.body.code).toBe('NODE_UPGRADE_REQUIRED');
    expect(cacheHops).toEqual([]);

    // The node connection test (or a completed update) clears the cache.
    invalidateRemoteMetaCache(cacheNodeId);
    const refreshed = await settingsWrite(cacheNodeId);
    expect(refreshed.status).toBe(200);
    expect(cacheHops).toEqual([{ method: 'POST', url: '/api/settings' }]);
  });

  it('does not fire for a local request', async () => {
    const res = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminBearer}`);

    expect(res.status).toBe(200);
    expect(res.body.code).not.toBe('NODE_UPGRADE_REQUIRED');
  });
});
