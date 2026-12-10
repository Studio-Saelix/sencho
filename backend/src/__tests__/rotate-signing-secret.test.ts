/**
 * The supported instance signing-secret rotation, exercised through the real
 * route and the credentials it invalidates.
 *
 * - Only a signed-in admin on this instance may rotate: an opaque full-admin
 *   API token, a node credential and a forwarded role are refused.
 * - A successful rotation replaces the stored value atomically, ends the
 *   caller's own session, invalidates node tokens this instance issued and
 *   Pilot tunnel credentials, and leaves the secret out of the response, the
 *   audit summary and the logs.
 * - A failed write leaves the old secret working and returns an error.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'net';
import type { Request, Response } from 'express';
import {
  setupTestDb,
  cleanupTestDb,
  TEST_USERNAME,
  TEST_PASSWORD,
  TEST_JWT_SECRET,
} from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { SIGNING_SECRET_ROTATION_CONSEQUENCES } from '../services/SigningSecretService';
import { PilotCloseCode } from '../pilot/protocol';
import { requireLocalUserSession } from '../middleware/tierGates';
import { systemMaintenanceRouter } from '../routes/systemMaintenance';
import { RegistryDeliveryService } from '../services/RegistryDeliveryService';
import { ImageUpdateObservationService } from '../services/ImageUpdateObservationService';

let tmpDir: string;
let app: import('express').Express;
let server: import('http').Server;
let port: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let PilotTunnelManager: typeof import('../services/PilotTunnelManager').PilotTunnelManager;
let pilotNodeId: number;
let remoteNodeId: number;

const ROTATE_PATH = '/api/system/rotate-signing-secret';

function currentSecret(): string {
  const secret = DatabaseService.getInstance().getGlobalSettings().auth_jwt_secret;
  if (!secret) throw new Error('test DB has no auth_jwt_secret');
  return secret;
}

async function login(username: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ username, password });
  expect(res.status).toBe(200);
  const cookies = res.headers['set-cookie'] as string | string[];
  return Array.isArray(cookies) ? cookies[0] : cookies;
}

async function rotate(cookie: string) {
  return request(app).post(ROTATE_PATH).set('Cookie', cookie).send({});
}

function guardResponse(): { res: Response; statusCode: number; body?: { code?: string } } {
  const holder = {
    statusCode: 200,
    body: undefined as { code?: string } | undefined,
    status(code: number) {
      holder.statusCode = code;
      return holder;
    },
    json(body: { code?: string }) {
      holder.body = body;
      return holder;
    },
  };
  return { res: holder as unknown as Response, get statusCode() { return holder.statusCode; }, get body() { return holder.body; } };
}

function mintEnrollToken(nodeId: number): string {
  const ttlSeconds = 15 * 60;
  const token = jwt.sign(
    { scope: 'pilot_enroll', nodeId, enrollNonce: crypto.randomUUID() },
    currentSecret(),
    { expiresIn: ttlSeconds },
  );
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  DatabaseService.getInstance().createPilotEnrollment(nodeId, hash, Date.now() + ttlSeconds * 1000);
  return token;
}

function frameReader(ws: WebSocket): () => Promise<Record<string, any>> {
  const queue: Record<string, any>[] = [];
  const waiters: Array<(frame: Record<string, any>) => void> = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const frame = JSON.parse(data.toString()) as Record<string, any>;
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  return () => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a tunnel frame')), 5000);
      waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  };
}

async function openPilotTunnel(token: string): Promise<{
  ws: WebSocket;
  nextFrame: () => Promise<Record<string, any>>;
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-sencho-agent-version': 'rotate-signing-secret-test/1.0',
    },
  });
  // Attach the reader before the handshake opens so the server's first frame
  // cannot arrive between `open` and the listener.
  const nextFrame = frameReader(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, nextFrame };
}

async function pilotUpgradeStatus(token: string): Promise<number | 'open'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'x-sencho-agent-version': 'rotate-signing-secret-test/1.0',
      },
    });
    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      res.destroy();
      resolve(status);
    });
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('error', (error) => {
      // Reject paths emit both unexpected-response and this error. Only a
      // transport failure should reach here without a status.
      if (!/Unexpected server response/.test(error.message)) resolve(-1);
    });
  });
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app, server } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ PilotTunnelManager } = await import('../services/PilotTunnelManager'));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('listen returned an unexpected address'));
        return;
      }
      port = (address as AddressInfo).port;
      resolve();
    });
  });

  const db = DatabaseService.getInstance();
  const viewerHash = await bcrypt.hash('rotate-viewer-password', 1);
  db.addUser({ username: 'rotate-viewer', password_hash: viewerHash, role: 'viewer' });

  pilotNodeId = db.addNode({
    name: `rotate-pilot-${Date.now()}`,
    type: 'remote',
    mode: 'pilot_agent',
    compose_dir: '/tmp/rotate-pilot',
    is_default: false,
    api_url: '',
    api_token: '',
  });
  remoteNodeId = db.addNode({
    name: `rotate-remote-${Date.now()}`,
    type: 'remote',
    compose_dir: '/tmp/rotate-remote',
    is_default: false,
    api_url: 'http://127.0.0.1:1',
    api_token: 'rotate-remote-token',
  });
});

afterAll(async () => {
  PilotTunnelManager?.getInstance().closeTunnel(pilotNodeId);
  PilotTunnelManager?.getInstance().removeAllListeners('tunnel-up');
  PilotTunnelManager?.getInstance().removeAllListeners('tunnel-down');
  if (server?.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  vi.restoreAllMocks();
  DatabaseService.getInstance().updateGlobalSetting('auth_jwt_secret', TEST_JWT_SECRET);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/system/rotate-signing-secret', () => {
  it('rotates for an admin session, invalidates the old cookie, and allows a fresh sign-in', async () => {
    const oldSecret = currentSecret();
    const cookie = await login(TEST_USERNAME, TEST_PASSWORD);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await rotate(cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, consequences: SIGNING_SECRET_ROTATION_CONSEQUENCES });
    expect(res.headers['cache-control']).toBe('no-store');

    const newSecret = currentSecret();
    expect(newSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(newSecret).not.toBe(oldSecret);

    // The caller's own session was signed with the old value.
    const stale = await request(app).get('/api/auth/check').set('Cookie', cookie);
    expect(stale.status).toBe(401);

    // Signing in again issues a cookie under the new value.
    const freshCookie = await login(TEST_USERNAME, TEST_PASSWORD);
    const fresh = await request(app).get('/api/auth/check').set('Cookie', freshCookie);
    expect(fresh.status).toBe(200);

    // The value is never in the response, the logs, or the audit summary.
    expect(JSON.stringify(res.body)).not.toContain(oldSecret);
    expect(JSON.stringify(res.body)).not.toContain(newSecret);
    for (const spy of [logSpy, errorSpy, warnSpy]) {
      for (const call of spy.mock.calls) {
        const line = call.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
        expect(line).not.toContain(oldSecret);
        expect(line).not.toContain(newSecret);
      }
    }

    DatabaseService.getInstance().flushAuditLogBuffer();
    const { entries } = DatabaseService.getInstance().getAuditLogs({
      method: 'POST',
      username: TEST_USERNAME,
      search: 'Rotated the instance signing secret',
    });
    const entry = entries.find((row) => row.path === ROTATE_PATH && row.status_code === 200);
    expect(entry).toBeDefined();
    expect(entry!.summary).toBe('Rotated the instance signing secret');
    expect(entry!.summary).not.toContain(oldSecret);
    expect(entry!.summary).not.toContain(newSecret);
  });

  it('refuses an opaque full-admin API token, a node credential with a forwarded role, and a viewer', async () => {
    const db = DatabaseService.getInstance();
    const adminId = db.getUserByUsername(TEST_USERNAME)!.id;
    const apiToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: adminId });

    const tokenRes = await request(app)
      .post(ROTATE_PATH)
      .set('Authorization', `Bearer ${apiToken}`)
      .send({});
    expect(tokenRes.status).toBe(403);
    expect(tokenRes.body.code).toBe('SESSION_REQUIRED');

    const machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    const machineRes = await request(app)
      .post(ROTATE_PATH)
      .set('Authorization', `Bearer ${machine}`)
      .set('x-sencho-actor-role', 'admin')
      .send({});
    expect(machineRes.status).toBe(403);
    expect(machineRes.body.code).toBe('SESSION_REQUIRED');

    const viewerCookie = await login('rotate-viewer', 'rotate-viewer-password');
    const viewerRes = await request(app)
      .post(ROTATE_PATH)
      .set('Cookie', viewerCookie)
      .send({});
    expect(viewerRes.status).toBe(403);
    expect(viewerRes.body.code).toBe('ADMIN_REQUIRED');

    // A refused request changes nothing.
    expect(currentSecret()).toBe(TEST_JWT_SECRET);
  });

  it('leaves the old secret working and returns an error when the write fails', async () => {
    const oldSecret = currentSecret();
    const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
    const db = DatabaseService.getInstance();
    // The write is a single transaction; a failure before it commits must
    // leave the previous value in place without a compensating write.
    const writeSpy = vi.spyOn(db, 'updateGlobalSetting').mockImplementation(() => {
      throw new Error('disk I/O failure');
    });

    const res = await rotate(cookie);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Failed to rotate the instance signing secret.');
    expect(JSON.stringify(res.body)).not.toContain(oldSecret);

    // The stored value is unchanged and the old session still authenticates.
    expect(db.getGlobalSettingFresh('auth_jwt_secret')).toBe(oldSecret);
    const check = await request(app).get('/api/auth/check').set('Cookie', cookie);
    expect(check.status).toBe(200);

    DatabaseService.getInstance().flushAuditLogBuffer();
    const { entries } = DatabaseService.getInstance().getAuditLogs({
      method: 'POST',
      username: TEST_USERNAME,
      search: 'Signing secret rotation failed',
    });
    const entry = entries.find((row) => row.path === ROTATE_PATH && row.status_code === 500);
    expect(entry?.summary).toBe('Signing secret rotation failed (500)');

    writeSpy.mockRestore();
  });
});

describe('route classification', () => {
  it('refuses a hub_operator principal with LOCAL_SESSION_REQUIRED', () => {
    const req = {
      user: {
        username: 'hub-operator',
        role: 'admin',
        userId: -1,
        principalType: 'hub_operator',
      },
    } as unknown as Request;
    const res = guardResponse();

    expect(requireLocalUserSession(req, res.res)).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body?.code).toBe('LOCAL_SESSION_REQUIRED');
  });

  it('applies the local-session guard at the rotation route', async () => {
    const routeApp = express();
    routeApp.use(express.json());
    routeApp.use((req, _res, next) => {
      req.nodeId = 1;
      req.user = {
        username: 'hub-operator',
        role: 'admin',
        userId: -1,
        principalType: 'hub_operator',
      };
      next();
    });
    routeApp.use('/api/system', systemMaintenanceRouter);

    const res = await request(routeApp).post(ROTATE_PATH).send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('LOCAL_SESSION_REQUIRED');
    expect(currentSecret()).toBe(TEST_JWT_SECRET);
  });
});

describe('credentials signed before rotation', () => {
  it('refuses a node token this instance issued before rotation', async () => {
    const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
    const issued = await request(app)
      .post('/api/auth/generate-node-token')
      .set('Cookie', cookie)
      .send({});
    expect(issued.status).toBe(200);
    const nodeToken = issued.body.token as string;

    // Valid as a node credential, which a person-only route refuses.
    const before = await request(app)
      .get('/api/build-info')
      .set('Authorization', `Bearer ${nodeToken}`);
    expect(before.status).toBe(403);
    expect(before.body.code).toBe('SESSION_REQUIRED');

    expect((await rotate(cookie)).status).toBe(200);

    const after = await request(app)
      .get('/api/build-info')
      .set('Authorization', `Bearer ${nodeToken}`);
    expect(after.status).toBe(401);
  });

  it('closes a live Pilot tunnel on rotation and refuses its credential on the next handshake', async () => {
    const enrollToken = mintEnrollToken(pilotNodeId);
    const first = await openPilotTunnel(enrollToken);
    expect((await first.nextFrame()).t).toBe('hello');
    const ack = await first.nextFrame();
    expect(ack.t).toBe('ctrl');
    expect(ack.op).toBe('enroll_ack');
    const tunnelToken = ack.payload?.token as string;
    expect(tunnelToken).toBeTypeOf('string');
    expect(PilotTunnelManager.getInstance().hasActiveTunnel(pilotNodeId)).toBe(true);

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      first.ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });

    const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
    expect((await rotate(cookie)).status).toBe(200);

    // The live tunnel is evicted with a clear reason, not left authenticated
    // against the replaced secret.
    const close = await closed;
    expect(close.code).toBe(PilotCloseCode.SigningSecretRotated);
    expect(close.reason).toBe('signing secret rotated');
    await vi.waitFor(
      () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(pilotNodeId)).toBe(false),
      { timeout: 2000 },
    );

    expect(await pilotUpgradeStatus(tunnelToken)).toBe(401);
  });
});

describe('rotation consequences', () => {
  it('keeps the frontend consequence list identical to the server list', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../frontend/src/lib/signingSecretRotation.ts'),
      'utf8',
    );
    const script = source.replace(
      /export const SIGNING_SECRET_ROTATION_CONSEQUENCES[^=]*=/,
      'const SIGNING_SECRET_ROTATION_CONSEQUENCES =',
    );
    const frontend = vm.runInNewContext(
      `${script}\nSIGNING_SECRET_ROTATION_CONSEQUENCES`,
      {},
    ) as string[];
    expect(frontend).toEqual([...SIGNING_SECRET_ROTATION_CONSEQUENCES]);
  });

  it('invalidates old registry and image-update attestations and signs fresh ones', async () => {
    const registry = RegistryDeliveryService.getInstance();
    const observations = ImageUpdateObservationService.getInstance();
    const registryPayload = {
      nodeIdClaim: 1,
      stack: 'web',
      op: 'deploy',
      sourceHash: 'a'.repeat(64),
      referencedHostsHash: 'b'.repeat(64),
      referencedPullRefsHash: 'c'.repeat(64),
      coveredHostsHash: 'd'.repeat(64),
      actionSetHash: 'e'.repeat(64),
      deliveryContractVersion: 1,
    };
    const observationBinding = {
      contractVersion: 1 as const,
      requestNonce: 'f'.repeat(32),
      stack: 'web',
      observationRevision: 1,
      factsHash: 'a'.repeat(64),
      triggerRefs: ['nginx:1'],
    };
    const oldAttestation = registry.signAttestation(registryPayload);
    const oldObservation = observations.issue(observationBinding);

    const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
    expect((await rotate(cookie)).status).toBe(200);

    expect(() => registry.parseAttestation(oldAttestation)).toThrow();
    expect(() => observations.verify(oldObservation, observationBinding)).toThrow();

    // Both services sign on every use from the current setting, so the next
    // use after rotation gets a fresh attestation with no operator action.
    expect(registry.parseAttestation(registry.signAttestation(registryPayload)))
      .toMatchObject({ stack: 'web', op: 'deploy' });
    expect(observations.verify(observations.issue(observationBinding), observationBinding))
      .toMatchObject({ expiresAt: expect.any(Number) });
  });
});

describe('instance boundary', () => {
  function useRemoteDefault(): { localNodeId: number; restore: () => void } {
    const db = DatabaseService.getInstance();
    const localNodeId = db.getLocalNodeId();
    expect(localNodeId).not.toBeNull();
    db.getDb().prepare('UPDATE nodes SET is_default = 0').run();
    db.getDb().prepare('UPDATE nodes SET is_default = 1 WHERE id = ?').run(remoteNodeId);
    return {
      localNodeId: localNodeId!,
      restore: () => {
        db.getDb().prepare('UPDATE nodes SET is_default = 0').run();
        db.getDb().prepare('UPDATE nodes SET is_default = 1 WHERE id = ?').run(localNodeId!);
      },
    };
  }

  function expectControlInstanceRefusal(body: { code?: string; error?: string }): void {
    expect(body.code).toBe('CONTROL_INSTANCE_ONLY');
    expect(body.error).toMatch(/control instance/i);
  }

  it('refuses a remote x-node-id, keeps the secret, and audits the refusal', async () => {
    const { restore } = useRemoteDefault();
    try {
      const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
      const refused = await request(app)
        .post(ROTATE_PATH)
        .set('Cookie', cookie)
        .set('x-node-id', String(remoteNodeId))
        .send({});
      expect(refused.status).toBe(409);
      expectControlInstanceRefusal(refused.body);
      expect(currentSecret()).toBe(TEST_JWT_SECRET);

      const rows = DatabaseService.getInstance().getAuditLogs({ page: 1, limit: 50, method: 'POST' }).entries;
      const refusal = rows.find((row) => row.path === ROTATE_PATH && row.status_code === 409);
      expect(refusal?.summary).toMatch(/not this instance/i);
    } finally {
      restore();
    }
  });

  it('refuses a remote nodeId query selection', async () => {
    const { restore } = useRemoteDefault();
    try {
      const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
      const refused = await request(app)
        .post(ROTATE_PATH)
        .query({ nodeId: remoteNodeId })
        .set('Cookie', cookie)
        .send({});
      expect(refused.status).toBe(409);
      expectControlInstanceRefusal(refused.body);
      expect(currentSecret()).toBe(TEST_JWT_SECRET);
    } finally {
      restore();
    }
  });

  it('refuses an unknown or deleted node id from a stale selector', async () => {
    const { restore } = useRemoteDefault();
    const db = DatabaseService.getInstance();
    const stale = db.addNode({
      name: `rotate-stale-${Date.now()}`,
      type: 'remote',
      compose_dir: '/tmp/rotate-stale',
      is_default: false,
      api_url: 'http://127.0.0.1:1',
      api_token: 'rotate-stale-token',
    });
    db.deleteNode(stale);
    try {
      const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
      for (const id of [stale, 999_999]) {
        const refused = await request(app)
          .post(ROTATE_PATH)
          .set('Cookie', cookie)
          .set('x-node-id', String(id))
          .send({});
        expect(refused.status, String(id)).toBe(409);
        expectControlInstanceRefusal(refused.body);
      }
      expect(currentSecret()).toBe(TEST_JWT_SECRET);
    } finally {
      restore();
    }
  });

  it('rotates when no node is selected, even if the default is remote', async () => {
    const { restore } = useRemoteDefault();
    try {
      const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
      const accepted = await request(app).post(ROTATE_PATH).set('Cookie', cookie).send({});
      expect(accepted.status).toBe(200);
      expect(currentSecret()).not.toBe(TEST_JWT_SECRET);
    } finally {
      restore();
    }
  });

  it('rotates when this instance is explicitly selected', async () => {
    const { localNodeId, restore } = useRemoteDefault();
    try {
      const cookie = await login(TEST_USERNAME, TEST_PASSWORD);
      const accepted = await request(app)
        .post(ROTATE_PATH)
        .set('Cookie', cookie)
        .set('x-node-id', String(localNodeId))
        .send({});
      expect(accepted.status).toBe(200);
      expect(currentSecret()).not.toBe(TEST_JWT_SECRET);
    } finally {
      restore();
    }
  });
});
