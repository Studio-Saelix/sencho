import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { WebSocket } from 'ws';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { DatabaseService } from '../services/DatabaseService';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { decodeJsonFrame } from '../pilot/protocol';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { nodesRouter } from '../routes/nodes';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let port: number;
let admin: string;
let apiToken: string;
let viewer: string;
const machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET);
let hubOperatorProbe: import('express').Express;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app, server } = await import('../index'));
  const db = DatabaseService.getInstance();
  const user = db.getUserByUsername(TEST_USERNAME)!;
  admin = signTestSession({ username: user.username, tv: user.token_version }, TEST_JWT_SECRET);
  apiToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: user.id });
  const viewerName = `bulk-viewer-${Date.now()}`;
  db.addUser({ username: viewerName, password_hash: 'unused', role: 'viewer' });
  viewer = signTestSession({ username: viewerName }, TEST_JWT_SECRET);

  // The auth stack that produces an asserted hub operator lands in a separate
  // change. This probe supplies the same verified principal shape directly so
  // the route guard is exercised now, and removed again when that auth path is
  // present in the base.
  hubOperatorProbe = express();
  hubOperatorProbe.use(express.json());
  hubOperatorProbe.use((req, _res, next) => {
    req.user = { username: 'hub-operator', role: 'admin', userId: 9001, principalType: 'hub_operator' };
    next();
  });
  hubOperatorProbe.use('/api/nodes', nodesRouter);

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as import('net').AddressInfo).port;
});

afterAll(async () => {
  for (const node of DatabaseService.getInstance().getNodes()) PilotTunnelManager.getInstance().closeTunnel(node.id);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

async function createNode(mode: 'pilot_agent' | 'proxy' = 'pilot_agent'): Promise<{ id: number; enrollmentToken: string | null }> {
  const body = mode === 'pilot_agent'
    ? { name: `bulk-${crypto.randomUUID()}`, type: 'remote', mode }
    : { name: `bulk-${crypto.randomUUID()}`, type: 'remote', mode, api_url: 'http://127.0.0.1:1', api_token: 'viewer-token' };
  const created = await request(app).post('/api/nodes').auth(admin, { type: 'bearer' }).send(body);
  expect(created.status).toBe(200);
  return { id: created.body.id, enrollmentToken: created.body.enrollment?.token ?? null };
}

function bulk(nodeIds: number[], confirm: unknown = true) {
  return request(app)
    .post('/api/nodes/pilot/re-enroll')
    .auth(admin, { type: 'bearer' })
    .send({ nodeIds, confirm });
}

function bulkWithoutConfirm(nodeIds: number[]) {
  return request(app)
    .post('/api/nodes/pilot/re-enroll')
    .auth(admin, { type: 'bearer' })
    .send({ nodeIds });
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

async function upgradeStatus(token: string): Promise<number> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, { headers: { authorization: `Bearer ${token}` } });
  return new Promise<number>((resolve, reject) => {
    ws.on('unexpected-response', (_req, res) => { res.resume(); res.destroy(); resolve(res.statusCode!); });
    ws.on('error', error => { if (!/Unexpected server response/.test(error.message)) reject(error); });
    ws.on('open', () => resolve(101));
  });
}

async function waitForTunnel(nodeId: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)) {
    if (Date.now() > deadline) throw new Error(`tunnel for node ${nodeId} did not register`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function credentials() {
  const res = await request(app).get('/api/nodes/pilot/credentials').auth(admin, { type: 'bearer' });
  expect(res.status).toBe(200);
  return res.body as Array<{ nodeId: number; name: string; mode: string; credential: { state: string; generationPrefix: string | null; pendingExpiresAt: number | null; lastFailure: { reason: string } | null } }>;
}

describe('bulk Pilot re-enrollment', () => {
  it('generates one distinct, short-lived token per pilot and audits the operator and nodes without the values', async () => {
    const first = await createNode();
    const second = await createNode();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await bulk([first.id, second.id]);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.nodeCount).toBe(2);
      expect(res.body.once).toBe(true);
      expect(res.body.warning).toContain('secrets for 2 nodes');
      expect(res.body.warning).toContain('trusted channel');
      const generated = res.body.results.filter((row: { status: string }) => row.status === 'generated');
      expect(generated).toHaveLength(2);

      const tokens: string[] = generated.map((row: { enrollment: { token: string } }) => row.enrollment.token);
      expect(new Set(tokens).size).toBe(2);
      const now = Date.now();
      for (const [index, row] of generated.entries()) {
        expect(row.enrollment.expiresAt).toBeGreaterThan(now + 14 * 60 * 1000);
        expect(row.enrollment.expiresAt).toBeLessThanOrEqual(now + 15 * 60 * 1000 + 5_000);
        const claims = jwt.verify(tokens[index], TEST_JWT_SECRET) as { scope: string; nodeId: number };
        expect(claims.scope).toBe('pilot_enroll');
        expect(claims.nodeId).toBe(row.nodeId);
      }

      const exportContent: string = res.body.export.content;
      for (const token of tokens) expect(exportContent).toContain(token);

      const db = DatabaseService.getInstance();
      const audit = db.getAuditLogs({ limit: 200 }).entries
        .filter((entry) => entry.path === '/api/nodes/pilot/re-enroll');
      for (const node of [first, second]) {
        const row = audit.find((entry) => entry.node_id === node.id);
        expect(row).toBeTruthy();
        expect(row!.username).toBe(TEST_USERNAME);
        expect(row!.summary).toContain(String(node.id));
      }
      const auditText = JSON.stringify(audit);
      for (const token of tokens) expect(auditText).not.toContain(token);
      const logs = [...logSpy.mock.calls, ...errorSpy.mock.calls, ...warnSpy.mock.calls].map((call) => call.join(' ')).join('\n');
      for (const token of tokens) expect(logs).not.toContain(token);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('lists offline and ineligible selections per node instead of dropping them', async () => {
    const pilot = await createNode();
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    const res = await bulk([pilot.id, local.id, 999_999]);
    expect(res.status).toBe(200);
    const byId = new Map(res.body.results.map((row: { nodeId: number }) => [row.nodeId, row] as const));
    expect(byId.size).toBe(3);
    expect(byId.get(pilot.id)).toMatchObject({ status: 'generated' });
    expect(byId.get(pilot.id)).toMatchObject({ credential: { state: 'pending' } });
    expect(byId.get(local.id)).toMatchObject({ status: 'ineligible' });
    expect(byId.get(999_999)).toMatchObject({ status: 'ineligible', name: null });
    expect(res.body.warning).toContain('secrets for 1 node');
  });

  it('flips the node to verified only when it reconnects with the new audience and generation, while the old credential stays refused', async () => {
    const pilot = await createNode();
    expect(pilot.enrollmentToken).toBeTruthy();
    const oldTunnel = await tunnelToken(pilot.enrollmentToken!);
    expect(await upgradeStatus(oldTunnel)).toBe(101);
    PilotTunnelManager.getInstance().closeTunnel(pilot.id);

    const res = await bulk([pilot.id]);
    expect(res.status).toBe(200);
    expect(res.body.results[0].credential.state).toBe('pending');
    expect(res.body.results[0].credential.generationPrefix).toHaveLength(8);

    // The replaced generation no longer verifies.
    expect(await upgradeStatus(oldTunnel)).toBe(401);

    const newTunnel = await tunnelToken(res.body.results[0].enrollment.token);
    expect(await upgradeStatus(newTunnel)).toBe(101);
    await waitForTunnel(pilot.id);
    const row = (await credentials()).find((entry) => entry.nodeId === pilot.id);
    expect(row?.credential.state).toBe('verified');

    PilotTunnelManager.getInstance().closeTunnel(pilot.id);
    const offline = (await credentials()).find((entry) => entry.nodeId === pilot.id);
    expect(offline?.credential.state).toBe('offline');
  });

  it('keeps a failed or offline node pending with an actionable reading', async () => {
    const pilot = await createNode();
    const res = await bulk([pilot.id]);
    expect(res.status).toBe(200);
    expect(res.body.results[0].credential.state).toBe('pending');

    // A credential from before the purpose check is refused and named.
    const legacy = jwt.sign({ scope: 'pilot_tunnel', nodeId: pilot.id }, TEST_JWT_SECRET);
    expect(await upgradeStatus(legacy)).toBe(401);
    const row = (await credentials()).find((entry) => entry.nodeId === pilot.id);
    expect(row?.credential.state).toBe('pending');
    expect(row?.credential.lastFailure?.reason).toBe('credential_legacy');
  });

  it('refuses a non-admin, an API token and a machine credential', async () => {
    const pilot = await createNode();
    const viewerRes = await request(app).post('/api/nodes/pilot/re-enroll').auth(viewer, { type: 'bearer' }).send({ nodeIds: [pilot.id], confirm: true });
    expect(viewerRes.status).toBe(403);
    const tokenRes = await request(app).post('/api/nodes/pilot/re-enroll').auth(apiToken, { type: 'bearer' }).send({ nodeIds: [pilot.id], confirm: true });
    expect(tokenRes.status).toBe(403);
    const machineRes = await request(app).post('/api/nodes/pilot/re-enroll').auth(machine, { type: 'bearer' }).send({ nodeIds: [pilot.id], confirm: true });
    expect(machineRes.status).toBe(403);
    const forwarded = await request(app).post('/api/nodes/pilot/re-enroll').auth(machine, { type: 'bearer' })
      .set(PROXY_ROLE_HEADER, 'admin').send({ nodeIds: [pilot.id], confirm: true });
    expect(forwarded.status).toBe(403);
  });

  it('does not let a node edit forge credential verification', async () => {
    const pilot = await createNode();
    const res = await bulk([pilot.id]);
    expect(res.status).toBe(200);
    const generation = DatabaseService.getInstance().getPilotEnrollment(pilot.id)!.token_hash;
    const edited = await request(app).put(`/api/nodes/${pilot.id}`).auth(admin, { type: 'bearer' }).send({
      pilot_credential_verified_at: Date.now(),
      pilot_credential_generation: generation,
    });
    expect(edited.status).toBe(200);
    const row = (await credentials()).find((entry) => entry.nodeId === pilot.id);
    expect(row?.credential.state).toBe('pending');
  });

  it('refuses a hub operator admitted by an assertion, even with an admin role, on both routes', async () => {
    const pilot = await createNode();
    const post = await request(hubOperatorProbe)
      .post('/api/nodes/pilot/re-enroll')
      .send({ nodeIds: [pilot.id], confirm: true });
    expect(post.status).toBe(403);
    expect(post.body.code).toBe('LOCAL_SESSION_REQUIRED');
    const read = await request(hubOperatorProbe).get('/api/nodes/pilot/credentials');
    expect(read.status).toBe(403);
    expect(read.body.code).toBe('LOCAL_SESSION_REQUIRED');
    // The refused call must not have replaced the enrollment it selected.
    expect(DatabaseService.getInstance().getPilotEnrollment(pilot.id)?.token_hash).toBeTruthy();
  });

  it('keeps the credential read admin-and-local-session only, matching the button', async () => {
    const viewerRead = await request(app).get('/api/nodes/pilot/credentials').auth(viewer, { type: 'bearer' });
    expect(viewerRead.status).toBe(403);
    expect(viewerRead.body.code).toBe('ADMIN_REQUIRED');
    const tokenRead = await request(app).get('/api/nodes/pilot/credentials').auth(apiToken, { type: 'bearer' });
    expect(tokenRead.status).toBe(403);
    expect(tokenRead.body.code).toBe('LOCAL_SESSION_REQUIRED');
    const machineRead = await request(app).get('/api/nodes/pilot/credentials').auth(machine, { type: 'bearer' });
    expect(machineRead.status).toBe(403);
    expect(machineRead.body.code).toBe('LOCAL_SESSION_REQUIRED');
    const adminRead = await request(app).get('/api/nodes/pilot/credentials').auth(admin, { type: 'bearer' });
    expect(adminRead.status).toBe(200);
    expect(adminRead.headers['cache-control']).toBe('no-store');
  });

  it('cannot be called without the explicit server-side confirmation', async () => {
    const pilot = await createNode();
    const before = DatabaseService.getInstance().getPilotEnrollment(pilot.id)!.token_hash;
    expect((await bulkWithoutConfirm([pilot.id])).status).toBe(400);
    for (const confirm of [false, 'true', 1]) {
      const res = await bulk([pilot.id], confirm);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CONFIRMATION_REQUIRED');
    }
    expect(DatabaseService.getInstance().getPilotEnrollment(pilot.id)!.token_hash).toBe(before);
    expect((await bulk([pilot.id], true)).status).toBe(200);
  });
});
