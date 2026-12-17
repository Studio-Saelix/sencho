/**
 * The node routes that manage its own age keys for a Blueprint stack: no Git
 * source needed, ordinary per-stack permissions, never a key in a response,
 * pins set only by the hub hop or the explicit re-pin, and an import refused
 * by the hub when the hop to the node is not confidential.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let viewerCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let counter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  adminCookie = await loginAsTestAdmin(app);
  DatabaseService.getInstance().addUser({ username: 'keys-viewer', password_hash: await bcrypt.hash('viewerpass', 1), role: 'viewer' });
  const login = await request(app).post('/api/auth/login').send({ username: 'keys-viewer', password: 'viewerpass' });
  const cookies = login.headers['set-cookie'] as string | string[];
  viewerCookie = Array.isArray(cookies) ? cookies[0] : cookies;
});

afterAll(() => cleanupTestDb(tmpDir));

const stack = (): string => {
  counter += 1;
  return `keys-stack-${counter}`;
};
const machineToken = (): string => jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
const base = (stackName: string) => `/api/stacks/${stackName}/blueprint-target-keys`;

async function throwawayIdentity(): Promise<string> {
  const age = await import('age-encryption');
  return age.generateIdentity();
}

describe('Blueprint target key routes', () => {
  it('creates a key for a stack that is not on the node yet and never returns key material', async () => {
    const stackName = stack();
    const created = await request(app).post(base(stackName)).set('Cookie', adminCookie).send({ label: 'node a' });
    expect(created.status).toBe(201);
    expect(created.body.recipient).toMatch(/^age1/);
    expect(created.body.pin).toBeNull();

    const listed = await request(app).get(base(stackName)).set('Cookie', viewerCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.identities).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toMatch(/AGE-SECRET-KEY/);
  });

  it('pins at creation only on a hub service call, never on a user request the hub forwarded', async () => {
    const forwarded = await request(app)
      .post(base(stack()))
      .set('Authorization', `Bearer ${machineToken()}`)
      .set('x-sencho-actor-role', 'admin')
      .send({ pin: { hubInstanceId: 'hub-x', blueprintId: 3 } });
    expect(forwarded.status).toBe(400);
  });

  it('pins at creation only on the hub-to-node hop', async () => {
    const stackName = stack();
    const pin = { hubInstanceId: 'hub-x', blueprintId: 3 };
    const fromBrowser = await request(app).post(base(stackName)).set('Cookie', adminCookie).send({ pin });
    expect(fromBrowser.status).toBe(400);

    const fromHub = await request(app).post(base(stackName)).set('Authorization', `Bearer ${machineToken()}`).send({ pin });
    expect(fromHub.status).toBe(201);
    expect(fromHub.body.pin).toEqual(pin);
  });

  it('imports a key without echoing it', async () => {
    const stackName = stack();
    const identity = await throwawayIdentity();
    const res = await request(app).post(`${base(stackName)}/import`).set('Cookie', adminCookie).send({ identity });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain(identity);
  });

  it('refuses a viewer who tries to create a key', async () => {
    const res = await request(app).post(base(stack())).set('Cookie', viewerCookie).send({});
    expect(res.status).toBe(403);
  });

  it('re-pins only on the hub service call, with an audit summary, and deletes', async () => {
    const stackName = stack();
    const created = await request(app).post(base(stackName)).set('Cookie', adminCookie).send({});
    const pinUrl = `${base(stackName)}/${created.body.id}/pin`;

    // A person, directly or through the hub's proxy, cannot point a key at a
    // hub or Blueprint of their choosing.
    const fromBrowser = await request(app).post(pinUrl).set('Cookie', adminCookie).send({ hubInstanceId: 'hub-y', blueprintId: 9 });
    expect(fromBrowser.status).toBe(403);
    const forwarded = await request(app).post(pinUrl)
      .set('Authorization', `Bearer ${machineToken()}`)
      .set('x-sencho-actor-role', 'admin')
      .send({ hubInstanceId: 'hub-y', blueprintId: 9 });
    expect(forwarded.status).toBe(403);

    const repin = await request(app).post(pinUrl)
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ hubInstanceId: 'hub-y', blueprintId: 9 });
    expect(repin.status).toBe(200);
    expect(repin.body.pin).toEqual({ hubInstanceId: 'hub-y', blueprintId: 9 });
    const audit = DatabaseService.getInstance().getAuditLogs({ limit: 50 }).entries
      .find((entry) => entry.path === pinUrl);
    expect(audit?.summary).toMatch(/Blueprint 9/);

    const deleted = await request(app).delete(`${base(stackName)}/${created.body.id}`).set('Cookie', adminCookie);
    expect(deleted.status).toBe(204);
    const listed = await request(app).get(base(stackName)).set('Cookie', adminCookie);
    expect(listed.body.identities).toEqual([]);
  });

  it('refuses a key for a stack on the node that no Blueprint manages', async () => {
    const stackName = stack();
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR!, stackName), { recursive: true });
    fs.writeFileSync(path.join(process.env.COMPOSE_DIR!, stackName, 'compose.yaml'), 'services: {}\n');
    const res = await request(app).post(base(stackName)).set('Cookie', adminCookie).send({});
    expect(res.status).toBe(409);
  });

  it('answers an error, and attaches no key, when the node cannot look for the stack marker', async () => {
    const stackName = stack();
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR!, stackName), { recursive: true });
    const realAccess = fs.promises.access.bind(fs.promises);
    const access = vi.spyOn(fs.promises, 'access').mockImplementation(async (target, mode) => {
      if (String(target).endsWith('.blueprint.json')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return realAccess(target, mode);
    });
    try {
      const res = await request(app).post(base(stackName)).set('Cookie', adminCookie).send({});
      expect(res.status).toBe(500);
    } finally {
      access.mockRestore();
    }
    const listed = await request(app).get(base(stackName)).set('Cookie', adminCookie);
    expect(listed.body.identities).toEqual([]);
  });

  it('answers an error, and attaches no key, when the node cannot look for the stack', async () => {
    const stackName = stack();
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const access = vi.spyOn(fs.promises, 'access').mockRejectedValue(denied);
    try {
      const res = await request(app).post(base(stackName)).set('Cookie', adminCookie).send({});
      expect(res.status).toBe(500);
    } finally {
      access.mockRestore();
    }
    const listed = await request(app).get(base(stackName)).set('Cookie', adminCookie);
    expect(listed.body.identities).toEqual([]);
  });
});

describe('hub classification of the key routes', () => {
  it('maps each route to its exact stack permission', async () => {
    const { classifyStackApiPath } = await import('../helpers/stackRouteAuth');
    expect(classifyStackApiPath('GET', '/stacks/app/blueprint-target-keys')).toEqual({ kind: 'named-stack', stackName: 'app', action: 'stack:read' });
    expect(classifyStackApiPath('POST', '/stacks/app/blueprint-target-keys')).toEqual({ kind: 'named-stack', stackName: 'app', action: 'stack:edit' });
    expect(classifyStackApiPath('POST', '/stacks/app/blueprint-target-keys/import')).toEqual({ kind: 'named-stack', stackName: 'app', action: 'stack:edit' });
    expect(classifyStackApiPath('DELETE', '/stacks/app/blueprint-target-keys/k1')).toEqual({ kind: 'named-stack', stackName: 'app', action: 'stack:edit' });
    expect(classifyStackApiPath('POST', '/stacks/app/blueprint-target-keys/k1/pin')).toEqual({ kind: 'named-stack', stackName: 'app', action: 'stack:edit' });
  });
});

describe('a private key never crosses a plain hop', () => {
  it('refuses to forward an import unless the hop is confidential, whatever the trusted network mark', async () => {
    const { blueprintKeyImportRefusal } = await import('../helpers/blueprintKeyImportGuard');
    const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
    vi.spyOn(PilotTunnelManager.getInstance(), 'isTunnelConfidential').mockReturnValue(false);
    const importReq = { method: 'POST', path: '/stacks/app/blueprint-target-keys/import' };
    expect(blueprintKeyImportRefusal(importReq, 5, { apiUrl: 'http://lan:1852', apiToken: 't', trustedLoopback: false })).toMatch(/HTTPS/);
    expect(blueprintKeyImportRefusal(importReq, 5, { apiUrl: 'https://lan:1852', apiToken: 't', trustedLoopback: false })).toBeNull();
    expect(blueprintKeyImportRefusal(importReq, 5, { apiUrl: 'http://127.0.0.1:4000', apiToken: '', trustedLoopback: true })).toMatch(/HTTPS/);
    expect(blueprintKeyImportRefusal({ method: 'POST', path: '/stacks/app/blueprint-target-keys' }, 5,
      { apiUrl: 'http://lan:1852', apiToken: 't', trustedLoopback: false })).toBeNull();
    vi.spyOn(PilotTunnelManager.getInstance(), 'isTunnelConfidential').mockReturnValue(true);
    expect(blueprintKeyImportRefusal(importReq, 5, { apiUrl: 'http://127.0.0.1:4000', apiToken: '', trustedLoopback: true })).toBeNull();
    vi.restoreAllMocks();
  });
});

describe('the hub proxy never forwards a key import over a plain hop', () => {
  it('refuses a user import to a plain HTTP node before anything is sent', async () => {
    const db = DatabaseService.getInstance();
    const nodeId = db.getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
       VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', 'http://lan-node.example:1852', 'tok', ?)`,
    ).run(`plain-${Date.now()}`, Date.now()).lastInsertRowid as number;
    db.setNodeEnvTrustedNetwork(nodeId, true);
    const axiosMod = (await import('axios')).default;
    const outbound = vi.spyOn(axiosMod, 'request');
    const res = await request(app)
      .post('/api/stacks/app/blueprint-target-keys/import')
      .set('Cookie', adminCookie)
      .set('x-node-id', String(nodeId))
      .send({ identity: 'AGE-SECRET-KEY-1SYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYN' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('KEY_IMPORT_TLS_REQUIRED');
    expect(outbound).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
