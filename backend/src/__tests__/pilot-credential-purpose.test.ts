import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { WebSocket } from 'ws';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { DatabaseService } from '../services/DatabaseService';
import { ImageUpdateService } from '../services/ImageUpdateService';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { authMiddleware } from '../middleware/auth';
import { globalApiLimiter } from '../middleware/rateLimiters';
import { decodeJsonFrame } from '../pilot/protocol';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let port: number;
let admin: string;
let apiToken: string;
const machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET);

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app, server } = await import('../index'));
  const user = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
  admin = signTestSession({ username: user.username, tv: user.token_version }, TEST_JWT_SECRET);
  apiToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: user.id });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as import('net').AddressInfo).port;
});

afterAll(async () => {
  for (const node of DatabaseService.getInstance().getNodes()) PilotTunnelManager.getInstance().closeTunnel(node.id);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

async function enroll(): Promise<{ nodeId: number; token: string }> {
  const created = await request(app).post('/api/nodes').auth(admin, { type: 'bearer' }).send({
    name: `purpose-${crypto.randomUUID()}`, type: 'remote', mode: 'pilot_agent',
  });
  expect(created.status).toBe(200);
  return { nodeId: created.body.id, token: await tunnelToken(created.body.enrollment.token) };
}

async function tunnelToken(enrollment: string): Promise<string> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, { headers: { authorization: `Bearer ${enrollment}` } });
  const closed = new Promise<void>(resolve => ws.once('close', () => resolve()));
  const token = await new Promise<string>((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', data => {
      const frame = decodeJsonFrame(data.toString());
      if (frame.t === 'ctrl' && frame.op === 'enroll_ack' && typeof frame.payload?.token === 'string') resolve(frame.payload.token);
    });
  });
  ws.close();
  await closed;
  return token;
}

async function upgradeStatus(token: string, path = '/api/pilot/tunnel'): Promise<number> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return new Promise<number>((resolve, reject) => {
    ws.on('unexpected-response', (_req, res) => { res.resume(); res.destroy(); resolve(res.statusCode!); });
    ws.on('error', error => { if (!/Unexpected server response/.test(error.message)) reject(error); });
    ws.on('open', () => { ws.close(); resolve(101); });
  });
}

const administration = [
  ['post', '/api/users', { username: 'purpose-admin', password: 'long-enough-password', role: 'admin' }],
  ['get', '/api/users', {}],
  ['put', '/api/users/1', { role: 'admin' }],
  ['delete', '/api/users/999999', {}],
  ['post', '/api/users/1/mfa/reset', {}],
  ['get', '/api/users/1/roles', {}],
  ['post', '/api/users/1/roles', {}],
  ['delete', '/api/users/1/roles/1', {}],
  ['post', '/api/api-tokens', { name: 'purpose', scope: 'full-admin' }],
  ['get', '/api/api-tokens', {}],
  ['delete', '/api/api-tokens/1', {}],
  ['post', '/api/settings', { key: 'developer_mode', value: '1' }],
  ['patch', '/api/settings', { developer_mode: '1' }],
  ['post', '/api/nodes', { name: 'purpose-node', type: 'remote', mode: 'pilot_agent' }],
  ['post', '/api/system/images/delete', { id: 'abcdef012345' }],
  ['post', '/api/system/volumes/delete', { name: 'purpose' }],
  ['post', '/api/system/networks/delete', { id: 'abcdef012345' }],
  ['post', '/api/system/prune/system', { target: 'images' }],
  ['post', '/api/system/prune/orphans', { containerIds: [] }],
  ['post', '/api/system/networks', { name: 'purpose' }],
  ['post', '/api/system/rollback/generations/1/release', {}],
  ['post', '/api/auth/generate-node-token', {}],
] as const;

for (const kind of ['tunnel', 'legacy tunnel', 'machine', 'api token'] as const) {
  describe(`${kind} administration boundary`, () => {
    let credential: string;
    beforeAll(async () => {
      credential = kind === 'tunnel' ? (await enroll()).token
        : kind === 'legacy tunnel' ? jwt.sign({ scope: 'pilot_tunnel', username: TEST_USERNAME }, TEST_JWT_SECRET)
        : kind === 'machine' ? machine : apiToken;
    });
    it.each(administration)('refuses %s %s', async (method, path, body) => {
      const res = await request(app)[method](path).auth(credential, { type: 'bearer' }).set(PROXY_ROLE_HEADER, 'admin').send(body);
      expect([401, 403]).toContain(res.status);
    });
  });
}

describe('tunnel credential lifecycle', () => {
  it('binds new tokens to purpose and enrollment, permits reconnects, and rejects other upgrades', async () => {
    const { nodeId, token } = await enroll();
    const claims = jwt.verify(token, TEST_JWT_SECRET);
    expect(claims).toMatchObject({ scope: 'pilot_tunnel', aud: 'pilot-tunnel', nodeId,
      enrollmentGeneration: DatabaseService.getInstance().getPilotEnrollment(nodeId)!.token_hash });
    expect(await upgradeStatus(token)).toBe(101);
    for (const path of ['/ws', '/ws/notifications', '/api/mesh/proxy-tunnel']) {
      expect(await upgradeStatus(token, path)).toBe(403);
    }
    PilotTunnelManager.getInstance().closeTunnel(nodeId);
  });

  it('rejects legacy credentials, missing generations, and wrong audiences', async () => {
    const { nodeId, token } = await enroll();
    const generation = DatabaseService.getInstance().getPilotEnrollment(nodeId)!.token_hash;
    const payloads = [
      { scope: 'pilot_tunnel', nodeId },
      { scope: 'pilot_tunnel', nodeId, aud: 'pilot-tunnel' },
      { scope: 'pilot_tunnel', nodeId, aud: 'http', enrollmentGeneration: generation },
    ];
    for (const payload of payloads) expect(await upgradeStatus(jwt.sign(payload, TEST_JWT_SECRET))).toBe(401);
    expect((await request(app).get('/api/stacks').auth(token, { type: 'bearer' })).status).toBe(401);
  });

  it('revokes old credentials and closes the active tunnel when enrollment is regenerated by a scoped node admin', async () => {
    const { nodeId, token } = await enroll();
    expect(await upgradeStatus(token)).toBe(101);
    const db = DatabaseService.getInstance();
    const username = `enroller-${crypto.randomUUID()}`;
    const userId = db.addUser({ username, password_hash: 'unused', role: 'viewer' });
    db.addRoleAssignment({ user_id: userId, role: 'node-admin', resource_type: 'node', resource_id: String(nodeId) });
    const viewer = signTestSession({ username }, TEST_JWT_SECRET);
    const res = await request(app).post(`/api/nodes/${nodeId}/pilot/enroll`).auth(viewer, { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(false);
    expect(await upgradeStatus(token)).toBe(401);
    expect((await request(app).get('/api/stacks').auth(token, { type: 'bearer' })).status).toBe(401);
    const replacement = await tunnelToken(res.body.enrollment.token);
    expect(await upgradeStatus(replacement)).toBe(101);
    PilotTunnelManager.getInstance().closeTunnel(nodeId);
    const other = (await enroll()).nodeId;
    expect((await request(app).post(`/api/nodes/${other}/pilot/enroll`).auth(viewer, { type: 'bearer' })).status).toBe(403);
    expect((await request(app).post('/api/nodes').auth(viewer, { type: 'bearer' }).send({ name: 'denied', type: 'remote', mode: 'pilot_agent' })).status).toBe(403);
  });

  it('revokes credentials when a node is deleted', async () => {
    const { nodeId, token } = await enroll();
    expect(await upgradeStatus(token)).toBe(101);
    expect((await request(app).delete(`/api/nodes/${nodeId}`).auth(admin, { type: 'bearer' })).status).toBe(200);
    expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(false);
    expect(await upgradeStatus(token)).toBe(404);
    expect((await request(app).get('/api/stacks').auth(token, { type: 'bearer' })).status).toBe(401);
  });
});

describe('HTTP machine roles', () => {
  it('grants default admin only to the enumerated background routes and preserves forwarded roles', async () => {
    const probe = express();
    probe.use(globalApiLimiter);
    probe.use((req, _res, next) => {
      req.cookies = {};
      next();
    });
    probe.use(authMiddleware, (req, res) => res.json({ role: req.user?.role, background: req.hubBackgroundCall }));
    for (const path of [
      '/api/system/stats', '/api/fleet/sync/scan_policies', '/api/system/internal/prune/system',
      '/api/fleet/role/reanchor', '/api/image-updates/refresh', '/api/stacks/web/backup',
      '/api/stacks/web/services/api/restart', '/api/stacks/web/git-source/webhook-pull',
    ]) {
      const method = path.endsWith('/stats') ? 'get' : 'post';
      const res = await request(probe)[method](path).auth(machine, { type: 'bearer' });
      expect(res.body).toEqual({ role: 'admin', background: true });
      const forwarded = await request(probe)[method](path).auth(machine, { type: 'bearer' }).set(PROXY_ROLE_HEADER, 'viewer');
      expect(forwarded.body).toEqual({ role: 'viewer', background: false });
    }
    for (const path of ['/api/users', '/api/api-tokens', '/api/nodes', '/api/settings', '/api/unlisted']) {
      const res = await request(probe).post(path).auth(machine, { type: 'bearer' });
      expect(res.body).toEqual({ role: 'viewer', background: false });
    }
  });

  it('lets hub coordinators reach refresh and anchor-reset handlers without a forwarded actor', async () => {
    const checks = vi.spyOn(ImageUpdateService, 'isChecksEnabled').mockReturnValue(false);
    try {
      const refresh = await request(app).post('/api/image-updates/refresh').auth(machine, { type: 'bearer' });
      expect(refresh.status).toBe(409);
      expect(refresh.body.enabled).toBe(false);
      const reset = await request(app).post('/api/fleet/role/reanchor').auth(machine, { type: 'bearer' }).send({});
      expect(reset.status).toBe(400);
      expect(reset.body.error).toContain('override');
    } finally {
      checks.mockRestore();
    }
  });

  it('keeps operational reads available and refuses interactive callers on internal maintenance', async () => {
    expect((await request(app).get('/api/settings').auth(machine, { type: 'bearer' })).status).toBe(200);
    expect((await request(app).get('/api/stacks').auth(machine, { type: 'bearer' })).status).toBe(200);
    const invalid = await request(app).post('/api/system/internal/prune/system').auth(machine, { type: 'bearer' }).send({});
    expect(invalid.status).toBe(400);
    for (const credential of [admin, apiToken]) {
      const res = await request(app).post('/api/system/internal/prune/system').auth(credential, { type: 'bearer' }).send({});
      expect(res.status).toBe(403);
    }
    const forwarded = await request(app).post('/api/system/internal/prune/system').auth(machine, { type: 'bearer' }).set(PROXY_ROLE_HEADER, 'admin').send({});
    expect(forwarded.status).toBe(403);
  });
});

describe('Pilot credentials and sign out', () => {
  it('refuses a user session at the tunnel, and keeps an enrollment made from a session working after that session signs out', async () => {
    const user = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
    const session = signTestSession({ username: user.username, tv: user.token_version }, TEST_JWT_SECRET);
    expect(await upgradeStatus(session)).toBe(403);

    const created = await request(app).post('/api/nodes').auth(session, { type: 'bearer' }).send({
      name: `signout-${crypto.randomUUID()}`, type: 'remote', mode: 'pilot_agent',
    });
    expect(created.status).toBe(200);
    expect((await request(app).post('/api/auth/logout').auth(session, { type: 'bearer' })).status).toBe(200);
    expect((await request(app).get('/api/auth/check').auth(session, { type: 'bearer' })).status).toBe(401);

    const token = await tunnelToken(created.body.enrollment.token);
    expect(await upgradeStatus(token)).toBe(101);
    PilotTunnelManager.getInstance().closeTunnel(created.body.id);
  });
});
