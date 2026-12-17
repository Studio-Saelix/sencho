/**
 * An API token carries at most what its scope and its owner's current role both
 * allow, on every transport that accepts one: local HTTP, the remote-node proxy
 * and the WebSocket upgrade. The owner's resource grants never extend a token,
 * and a token without an owner is refused like any invalid token.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import WebSocket from 'ws';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { createTestApiToken, unbackedApiToken } from './helpers/apiTokenTestHelper';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import type { UserRole } from '../services/DatabaseService';
import { signTestSession } from './helpers/sessionToken';

type Scope = 'read-only' | 'deploy-only' | 'full-admin';

let tmpDir: string;
let app: import('express').Express;
let server: import('http').Server;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

let captureServer: http.Server;
let remoteNodeId: number;
let forwarded: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];

const ADMIN_ONLY = '/api/gitops-metrics';
const NODE_MANAGE = '/api/git-sources/polling';
const DEPLOY = '/api/stacks/owner-perm-stack/deploy';
const READ = '/api/stacks';

let seq = 0;

/** A user created with `role`, plus a session bearer for the control cases. */
function seedUser(role: UserRole): { id: number; username: string; session: string } {
  const db = DatabaseService.getInstance();
  const username = `owner-${role}-${++seq}`;
  const id = db.addUser({ username, password_hash: 'unused', role });
  const tv = db.getUser(id)!.token_version;
  const session = signTestSession({ username, role, tv }, TEST_JWT_SECRET, { expiresIn: '5m' });
  return { id, username, session };
}

/** Mint a token while its owner is an admin, then move the owner to `ownerRole`. */
function tokenForOwnerNow(scope: Scope, ownerRole: UserRole): { token: string; ownerId: number } {
  const owner = seedUser('admin');
  const token = createTestApiToken({ db: DatabaseService, scope, userId: owner.id });
  DatabaseService.getInstance().updateUser(owner.id, { role: ownerRole });
  return { token, ownerId: owner.id };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const get = (path: string, token: string) => request(app).get(path).set(bearer(token));
const post = (path: string, token: string) => request(app).post(path).set(bearer(token));

/** The deploy passed every permission gate: the answer is the handler's own, for a stack that does not exist. */
async function expectDeployAllowed(token: string): Promise<void> {
  const res = await post(DEPLOY, token);
  expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: { error: 'Stack not found' } });
}

function upgradeStatus(token: string, path: string): Promise<number> {
  const { port } = server.address() as AddressInfo;
  return new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: bearer(token) });
    ws.on('unexpected-response', (_req, res) => { ws.terminate(); resolve(res.statusCode ?? 0); });
    ws.on('open', () => { ws.terminate(); resolve(101); });
    ws.on('error', () => resolve(0));
  });
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ app, server } = await import('../index'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  captureServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.startsWith('/api/meta')) {
      res.end(JSON.stringify({ version: '0.98.0', capabilities: ['cross-node-rbac', 'scoped-stack-auth-evidence'] }));
      return;
    }
    forwarded.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    res.end('[]');
  });
  await new Promise<void>((resolve) => captureServer.listen(0, '127.0.0.1', resolve));
  remoteNodeId = DatabaseService.getInstance().addNode({
    name: 'owner-perm-remote',
    type: 'remote',
    mode: 'proxy',
    compose_dir: '/tmp',
    is_default: false,
    api_url: `http://127.0.0.1:${(captureServer.address() as AddressInfo).port}`,
    api_token: 'owner-perm-node-token',
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => captureServer.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

describe('API token authority over local HTTP', () => {
  it('gives a full-admin token of a current admin admin and node-manage access', async () => {
    const { token } = tokenForOwnerNow('full-admin', 'admin');
    expect((await get(ADMIN_ONLY, token)).status).toBe(200);
    expect((await get(NODE_MANAGE, token)).status).toBe(200);
  });

  it('lets a deploy-only token of a current admin deploy', async () => {
    const { token } = tokenForOwnerNow('deploy-only', 'admin');
    await expectDeployAllowed(token);
  });

  it('limits a full-admin token to its owner role once the owner is a viewer', async () => {
    const { token } = tokenForOwnerNow('full-admin', 'viewer');
    expect((await get(ADMIN_ONLY, token)).status).toBe(403);
    expect((await get(NODE_MANAGE, token)).status).toBe(403);
    expect((await post(DEPLOY, token)).status).toBe(403);
    expect((await get(READ, token)).status).toBe(200);
  });

  it('limits a full-admin token to node-admin for a node-admin owner', async () => {
    const { token } = tokenForOwnerNow('full-admin', 'node-admin');
    expect((await get(NODE_MANAGE, token)).status).toBe(200);
    expect((await get(ADMIN_ONLY, token)).status).toBe(403);
  });

  it('limits a full-admin token to deployer for a deployer owner', async () => {
    const { token } = tokenForOwnerNow('full-admin', 'deployer');
    await expectDeployAllowed(token);
    expect((await get(NODE_MANAGE, token)).status).toBe(403);
    expect((await get(ADMIN_ONLY, token)).status).toBe(403);
  });

  it('limits a full-admin token to auditor for an auditor owner', async () => {
    const { token } = tokenForOwnerNow('full-admin', 'auditor');
    expect((await get('/api/audit-log', token)).status).toBe(200);
    expect((await post(DEPLOY, token)).status).toBe(403);
    expect((await get(ADMIN_ONLY, token)).status).toBe(403);
  });

  it('keeps a deploy-only token deploying for a node-admin or deployer owner', async () => {
    for (const role of ['node-admin', 'deployer'] as const) {
      const { token } = tokenForOwnerNow('deploy-only', role);
      await expectDeployAllowed(token);
      expect((await get(NODE_MANAGE, token)).status).toBe(403);
    }
  });

  it('keeps a read-only token reading for node-admin, viewer and auditor owners', async () => {
    for (const role of ['node-admin', 'viewer', 'auditor'] as const) {
      const { token } = tokenForOwnerNow('read-only', role);
      expect((await get(READ, token)).status).toBe(200);
    }
  });

  // Neither role contains the other, so no role stays within both limits.
  it.each([
    ['deploy-only', 'viewer'],
    ['deploy-only', 'auditor'],
    ['read-only', 'deployer'],
  ] as const)('refuses a %s token whose owner is now %s', async (scope, role) => {
    const { token } = tokenForOwnerNow(scope, role);
    const invalid = await get(READ, unbackedApiToken());
    const res = scope === 'deploy-only' ? await post(DEPLOY, token) : await get(READ, token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(invalid.body);
  });

  it('refuses a token whose owner row is gone with the invalid-token body', async () => {
    const { token, ownerId } = tokenForOwnerNow('full-admin', 'admin');
    const sqlite = DatabaseService.getInstance().getDb();
    sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite.prepare('DELETE FROM users WHERE id = ?').run(ownerId);
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
    const invalid = await get(READ, unbackedApiToken());
    const res = await get(READ, token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(invalid.body);
  });

  it('refuses a token whose owner holds an unrecognised role', async () => {
    const { token, ownerId } = tokenForOwnerNow('full-admin', 'admin');
    DatabaseService.getInstance().updateUser(ownerId, { role: 'superuser' });
    expect((await get(READ, token)).status).toBe(401);
  });

  it('refuses a token once its owner account is deleted', async () => {
    const { token, ownerId } = tokenForOwnerNow('full-admin', 'admin');
    DatabaseService.getInstance().deleteUser(ownerId);
    expect((await get(READ, token)).status).toBe(401);
  });
});

describe('API tokens and the owner resource grants', () => {
  it('does not extend a read-only token with the owner node grant', async () => {
    const owner = seedUser('viewer');
    const db = DatabaseService.getInstance();
    db.addRoleAssignment({ user_id: owner.id, role: 'node-admin', resource_type: 'node', resource_id: String(db.getDefaultNode()!.id) });
    const token = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: owner.id });

    expect((await get(NODE_MANAGE, owner.session)).status).toBe(200);
    expect((await get(NODE_MANAGE, token)).status).toBe(403);
  });

  it('does not extend a full-admin token with the owner stack grant', async () => {
    const owner = seedUser('viewer');
    const db = DatabaseService.getInstance();
    db.addRoleAssignment({
      user_id: owner.id, role: 'deployer', resource_type: 'stack',
      resource_id: 'owner-perm-stack', node_id: db.getDefaultNode()!.id,
    });
    const token = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: owner.id });

    await expectDeployAllowed(owner.session);
    expect((await post(DEPLOY, token)).status).toBe(403);
  });

  it('reports no scoped permissions to a token', async () => {
    const owner = seedUser('viewer');
    const db = DatabaseService.getInstance();
    db.addRoleAssignment({ user_id: owner.id, role: 'node-admin', resource_type: 'node', resource_id: String(db.getDefaultNode()!.id) });
    const token = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: owner.id });

    expect(Object.keys((await get('/api/permissions/me', owner.session)).body.scopedPermissions)).toHaveLength(1);
    const res = await get('/api/permissions/me', token);
    expect(res.body.globalRole).toBe('viewer');
    expect(res.body.scopedPermissions).toEqual({});
  });

  it('builds no stack evidence from the owner grants for a token', async () => {
    const owner = seedUser('viewer');
    const db = DatabaseService.getInstance();
    const nodeId = db.getDefaultNode()!.id;
    db.addRoleAssignment({ user_id: owner.id, role: 'deployer', resource_type: 'stack', resource_id: 'evidence-stack', node_id: nodeId });
    const { scopedActionsForStack } = await import('../middleware/permissions');
    const subject = { username: owner.username, role: 'viewer' as const, userId: owner.id };

    expect(scopedActionsForStack(subject, nodeId, 'evidence-stack')).toContain('stack:deploy');
    expect(scopedActionsForStack({ ...subject, apiToken: true }, nodeId, 'evidence-stack')).toEqual([]);
  });

  it('does not authorise a token-triggered scheduled update through the owner grants', async () => {
    const owner = seedUser('viewer');
    const db = DatabaseService.getInstance();
    const nodeId = db.getDefaultNode()!.id;
    db.addRoleAssignment({ user_id: owner.id, role: 'deployer', resource_type: 'stack', resource_id: 'scheduled-stack', node_id: nodeId });
    const now = Date.now();
    const taskId = db.createScheduledTask({
      name: 'token-trigger', target_type: 'stack', target_id: 'scheduled-stack', node_id: nodeId,
      action: 'update', cron_expression: '0 3 * * *', enabled: 0, created_by: owner.username,
      creator_user_id: owner.id, created_at: now, updated_at: now, last_run_at: null, next_run_at: null,
      last_status: null, last_error: null, prune_targets: null, target_services: null, prune_label_filter: null,
      selector_type: null, selector_value: null, delete_after_run: 0, run_at: null,
    });
    const { SchedulerService } = await import('../services/SchedulerService');
    const actor = { username: owner.username, role: 'viewer' as const, userId: owner.id };
    const lastError = () => db.getScheduledTask(taskId)!.last_error ?? '';

    await SchedulerService.getInstance().triggerTask(taskId, actor).catch(() => undefined);
    expect(lastError()).not.toMatch(/no longer has permission/);
    await SchedulerService.getInstance().triggerTask(taskId, { ...actor, apiToken: true }).catch(() => undefined);
    expect(lastError()).toMatch(/no longer has permission/);
  });
});

describe('API token authority across the remote-node proxy', () => {
  const proxied = (method: 'get' | 'post', path: string, token: string) =>
    request(app)[method](path).set(bearer(token)).set('x-node-id', String(remoteNodeId));

  it('forwards admin for a full-admin token of a current admin', async () => {
    forwarded = [];
    const { token } = tokenForOwnerNow('full-admin', 'admin');
    expect((await proxied('get', READ, token)).status).toBe(200);
    expect(forwarded.at(-1)?.headers[PROXY_ROLE_HEADER]).toBe('admin');
  });

  it('forwards the owner role once the owner is demoted', async () => {
    forwarded = [];
    const { token } = tokenForOwnerNow('full-admin', 'viewer');
    expect((await proxied('get', READ, token)).status).toBe(200);
    expect(forwarded.at(-1)?.headers[PROXY_ROLE_HEADER]).toBe('viewer');
  });

  it('forwards nothing for a token with no role inside both limits', async () => {
    forwarded = [];
    const { token } = tokenForOwnerNow('deploy-only', 'viewer');
    expect((await proxied('post', DEPLOY, token)).status).toBe(401);
    expect(forwarded).toEqual([]);
  });

  it('does not turn the owner stack grant into a remote deploy', async () => {
    forwarded = [];
    const owner = seedUser('viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: owner.id, role: 'deployer', resource_type: 'stack', resource_id: 'owner-perm-stack', node_id: remoteNodeId,
    });
    const token = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: owner.id });
    expect((await proxied('post', DEPLOY, token)).status).toBe(403);
    expect(forwarded).toEqual([]);
  });
});

describe('API token authority on the WebSocket upgrade', () => {
  const adminSurfaces = () => ['/ws', `/ws?nodeId=${remoteNodeId}`, '/api/mesh/proxy-tunnel'];

  it('opens the exec socket for a full-admin token of a current admin', async () => {
    const { token } = tokenForOwnerNow('full-admin', 'admin');
    expect(await upgradeStatus(token, '/ws')).toBe(101);
    expect(await upgradeStatus(token, '/api/mesh/proxy-tunnel')).toBe(101);
  });

  it.each(['viewer', 'node-admin', 'deployer', 'auditor'] as const)(
    'refuses admin sockets to a full-admin token whose owner is now %s',
    async (role) => {
      const { token } = tokenForOwnerNow('full-admin', role);
      for (const path of adminSurfaces()) {
        expect(await upgradeStatus(token, path), path).toBe(403);
      }
      expect(await upgradeStatus(token, '/ws/notifications')).toBe(101);
    },
  );

  it('refuses every socket to a token with no role inside both limits', async () => {
    const { token } = tokenForOwnerNow('read-only', 'deployer');
    expect(await upgradeStatus(token, '/ws/notifications')).toBe(401);
    expect(await upgradeStatus(token, '/api/stacks/owner-perm-stack/logs')).toBe(401);
  });

  it('refuses every socket to a token whose owner row is gone', async () => {
    const { token, ownerId } = tokenForOwnerNow('full-admin', 'admin');
    const sqlite = DatabaseService.getInstance().getDb();
    sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite.prepare('DELETE FROM users WHERE id = ?').run(ownerId);
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
    expect(await upgradeStatus(token, '/ws/notifications')).toBe(401);
    expect(await upgradeStatus(token, '/ws')).toBe(401);
  });
});

describe('user deletion cleanup', () => {
  const OWNED_TABLES = ['api_tokens', 'role_assignments', 'user_mfa', 'mfa_used_tokens', 'user_preferences'] as const;

  function seedOwnedRows(): number {
    const db = DatabaseService.getInstance();
    const user = seedUser('viewer');
    createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: user.id });
    db.addRoleAssignment({ user_id: user.id, role: 'deployer', resource_type: 'node', resource_id: String(db.getDefaultNode()!.id) });
    db.upsertUserMfa(user.id, {
      enabled: true, totp_secret_encrypted: 'x', backup_codes_json: '[]',
      sso_enforce_mfa: false, failed_attempts: 0, locked_until: null,
    });
    const sqlite = db.getDb();
    sqlite.prepare('INSERT INTO mfa_used_tokens (user_id, code, window, used_at) VALUES (?, ?, ?, ?)').run(user.id, '000000', 1, Date.now());
    sqlite.prepare('INSERT INTO user_preferences (user_id, domain, schema_version, revision, data, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?, ?)')
      .run(user.id, 'cleanup-test', '{}', Date.now(), Date.now());
    return user.id;
  }

  const rowCounts = (userId: number) => Object.fromEntries(OWNED_TABLES.map((table) => [
    table,
    (DatabaseService.getInstance().getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as { n: number }).n,
  ]));
  const none = Object.fromEntries(OWNED_TABLES.map((table) => [table, 0]));

  it.each(['ON', 'OFF'])('leaves no owned rows behind with foreign keys %s', (mode) => {
    const db = DatabaseService.getInstance();
    const userId = seedOwnedRows();
    const bystander = seedOwnedRows();
    const before = rowCounts(bystander);
    db.getDb().pragma(`foreign_keys = ${mode}`);
    try {
      expect(db.deleteUserIfNotLastAdmin(userId)).toBe(true);
    } finally {
      db.getDb().pragma('foreign_keys = ON');
    }
    expect(rowCounts(userId)).toEqual(none);
    expect(rowCounts(bystander)).toEqual(before);
  });
});
