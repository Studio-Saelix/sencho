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
import { captureConsole, leakedFragment, oneCharacterOffKey } from './helpers/ageKeyLeak';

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

  it('refuses a key with one character wrong without echoing, logging or auditing it', async () => {
    const stackName = stack();
    const identity = await oneCharacterOffKey();
    // The parser this guards against quotes its input whole.
    const age = await import('age-encryption');
    await expect(age.identityToRecipient(identity)).rejects.toThrow(identity);
    const audit = vi.spyOn(DatabaseService.getInstance(), 'insertAuditLog');
    const consoleOut = captureConsole();
    try {
      const res = await request(app).post(`${base(stackName)}/import`).set('Cookie', adminCookie).send({ identity });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_age_identity');
      expect(res.body.error).toMatch(/not a valid age key/);
      expect(leakedFragment(JSON.stringify(res.body), identity)).toBeNull();
      expect(leakedFragment(consoleOut.text(), identity)).toBeNull();
      expect(leakedFragment(JSON.stringify(audit.mock.calls), identity)).toBeNull();
    } finally {
      consoleOut.restore();
      audit.mockRestore();
    }
    const listed = await request(app).get(base(stackName)).set('Cookie', adminCookie);
    expect(listed.body.identities).toEqual([]);
  });

  it('pins an import only on the hub service call, never from a browser or a request the hub forwarded', async () => {
    const pin = { hubInstanceId: 'hub-x', blueprintId: 4 };
    const fromBrowser = await request(app).post(`${base(stack())}/import`).set('Cookie', adminCookie)
      .send({ identity: await throwawayIdentity(), pin });
    expect(fromBrowser.status).toBe(400);
    const forwarded = await request(app).post(`${base(stack())}/import`)
      .set('Authorization', `Bearer ${machineToken()}`)
      .set('x-sencho-actor-role', 'admin')
      .send({ identity: await throwawayIdentity(), pin });
    expect(forwarded.status).toBe(400);

    const stackName = stack();
    const fromHub = await request(app).post(`${base(stackName)}/import`)
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ identity: await throwawayIdentity(), pin });
    expect(fromHub.status).toBe(201);
    expect(fromHub.body.pin).toEqual(pin);
    const listed = await request(app).get(base(stackName)).set('Cookie', adminCookie);
    expect(listed.body.identities.map((key: { pin: unknown }) => key.pin)).toEqual([pin]);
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

// Spellings of the import path, each with what this instance's own router does
// with it: 'import' reaches the import handler, 'name' reaches it with a stack
// name the handler then refuses (the router takes any characters there), and
// 'none' is not routed to it here. The guard must refuse every one: the last
// group because a hop that collapsed the slashes or decoded the path would
// route them.
const IMPORT_PATH_SPELLINGS: Array<[string, 'import' | 'name' | 'none']> = [
  ['/stacks/app/blueprint-target-keys/import', 'import'],
  ['/STACKS/app/blueprint-target-keys/import', 'import'],
  ['/Stacks/app/Blueprint-Target-Keys/IMPORT', 'import'],
  ['/stacks/app/blueprint-target-keys/import/', 'import'],
  ['/stacks/app/BLUEPRINT-TARGET-KEYS/Import/', 'import'],
  ['/stacks/app.v2/blueprint-target-keys/import', 'name'],
  ['/stacks/app;x=1/blueprint-target-keys/import', 'name'],
  ['/stacks/a%2Fb/blueprint-target-keys/import', 'name'],
  ['/stacks/%2e%2e/blueprint-target-keys/import', 'name'],
  ['//stacks/app/blueprint-target-keys/import', 'none'],
  ['/stacks//app/blueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys//import', 'none'],
  ['/%73tacks/app/blueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys/%49MPORT', 'none'],
  ['/./stacks/app/blueprint-target-keys/import', 'none'],
  ['/stacks;v=1/app/blueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys;v=1/import', 'none'],
  ['/stacks/app/blueprint-target-keys/import;v=1', 'none'],
  ['/stacks/app%2Fblueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys%2Fimport', 'none'],
  ['/stacks/app/blueprint-target-keys%252Fimport', 'none'],
  ['/stacks/x/%2e%2e/app/blueprint-target-keys/import', 'none'],
  ['/stacks/x/../app/blueprint-target-keys/import', 'none'],
  ['/stacks/app/./blueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys/%2e/import', 'none'],
  ['/stacks/app/x/%2E%2E/blueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys%5Cimport', 'none'],
  ['/%2573tacks/app/blueprint-target-keys/import', 'none'],
  ['/stacks/app/blueprint-target-keys/%2549mport', 'none'],
  ['//stacks/app/blueprint-target-keys/import%3F', 'none'],
  ['/stacks/app/blueprint-target-keys/import.', 'none'],
  ['/stacks/app/blueprint-target-keys/import%00', 'none'],
  ['/stacks/app/blueprint-target-keys/%%369mport', 'none'],
  ['/stacks/app/blueprint-target-keys/import%EF%BC%8F', 'none'],
  ['/stacks/app/blueprint-target-keys/%EF%BD%89mport', 'none'],
  ['/stacks/app/blueprint-target-keys%EF%BC%8Fimport', 'none'],
];

describe('the key import guard reads the path as the node routes it', () => {
  it('matches every spelling the node routes to the import handler, and the wider hop forms', async () => {
    const { isBlueprintKeyImportPath } = await import('../helpers/blueprintKeyImportGuard');
    for (const [spelling] of IMPORT_PATH_SPELLINGS) {
      expect(isBlueprintKeyImportPath(spelling), spelling).toBe(true);
    }
    // The POSTs that carry no key, spelled exactly, pass whatever their names.
    for (const other of [
      '/stacks/app/blueprint-target-keys',
      '/stacks/app/blueprint-target-keys/',
      '/stacks/import/blueprint-target-keys',
      '/stacks/import-svc/blueprint-target-keys',
      '/stacks/app/blueprint-target-keys/k1/pin',
      '/stacks/app/blueprint-target-keys/import/pin',
      '/stacks/import/blueprint-target-keys/3f2a9c1e-import/pin',
      '/stacks/app/git-source/sops-identities/import',
      '/stacks/import/deploy',
      '/stacks/app/update',
      '/blueprints/4/target-keys/2/import',
      '/fleet-snapshots/import',
    ]) {
      expect(isBlueprintKeyImportPath(other), other).toBe(false);
    }
    // Wider than any router on purpose: anything else naming both is refused.
    for (const wider of ['/stacks/app/blueprint-target-keys/importx', '/stacks/app/files/blueprint-target-keys.import.txt']) {
      expect(isBlueprintKeyImportPath(wider), wider).toBe(true);
    }
  });

  it('agrees with this instance\'s router on which spellings reach the import handler', async () => {
    const { isBlueprintKeyImportPath } = await import('../helpers/blueprintKeyImportGuard');
    for (const [spelling, routed] of IMPORT_PATH_SPELLINGS) {
      // With no identity the import handler, and only it, answers this.
      const res = await request(app).post(`/api${spelling}`).set('Cookie', adminCookie).send({});
      let answer: 'import' | 'name' | 'none' = 'none';
      if (res.status === 400 && res.body?.error === 'identity is required') answer = 'import';
      else if (res.status === 400 && res.body?.error === 'Invalid stack name') answer = 'name';
      expect(answer, spelling).toBe(routed);
      expect(isBlueprintKeyImportPath(spelling), spelling).toBe(true);
    }
  });
});

describe('raw spellings a client would normalize away', () => {
  it('refuses backslash spellings sent byte for byte through the hub to a plain node', async () => {
    const http = await import('http');
    const net = await import('net');
    let received = 0;
    const node = http.createServer((_req, res) => { received += 1; res.writeHead(201); res.end('{}'); });
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
    const nodePort = (node.address() as import('net').AddressInfo).port;
    const hub = http.createServer(app);
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
    const hubPort = (hub.address() as import('net').AddressInfo).port;
    const nodeId = DatabaseService.getInstance().getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
       VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', ?, 'tok', ?)`,
    ).run(`plain-raw-${Date.now()}`, `http://127.0.0.1:${nodePort}`, Date.now()).lastInsertRowid as number;
    const send = (rawPath: string) => new Promise<string>((resolve) => {
      const body = JSON.stringify({ identity: 'AGE-SECRET-KEY-1SYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYN' });
      const sock = net.connect(hubPort, '127.0.0.1', () => sock.write(
        `POST ${rawPath} HTTP/1.1\r\nHost: x\r\nCookie: ${adminCookie.split(';')[0]}\r\nx-node-id: ${nodeId}\r\n`
        + `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      ));
      let out = '';
      sock.on('data', (chunk) => { out += chunk; });
      sock.on('end', () => resolve(out));
      sock.on('error', () => resolve(out));
    });
    try {
      for (const rawPath of [
        '/api/stacks\\app\\blueprint-target-keys\\import',
        '/API/STACKS\\app\\Blueprint-Target-Keys\\IMPORT',
        '/api/stacks/app\\blueprint-target-keys\\import',
      ]) {
        const answer = await send(rawPath);
        expect(answer.split('\r\n')[0], rawPath).not.toMatch(/ 2\d\d /);
        if (/ 403 /.test(answer.split('\r\n')[0])) expect(answer, rawPath).toContain('KEY_IMPORT_TLS_REQUIRED');
      }
      expect(received).toBe(0);
    } finally {
      await new Promise<void>((resolve) => hub.close(() => resolve()));
      await new Promise<void>((resolve) => node.close(() => resolve()));
    }
  });
});

describe('a confidential hop forwards every key route', () => {
  it('lets each spelling through to an HTTPS node, and refuses only POST imports to a plain one', async () => {
    const { blueprintKeyImportRefusal } = await import('../helpers/blueprintKeyImportGuard');
    const https = { apiUrl: 'https://node.example:1852', apiToken: 't', trustedLoopback: false as const };
    const plain = { apiUrl: 'http://node.example:1852', apiToken: 't', trustedLoopback: false as const };
    for (const [spelling] of IMPORT_PATH_SPELLINGS) {
      expect(blueprintKeyImportRefusal({ method: 'POST', path: spelling }, 5, https), spelling).toBeNull();
      expect(blueprintKeyImportRefusal({ method: 'POST', path: spelling }, 5, plain), spelling).toMatch(/HTTPS/);
      expect(blueprintKeyImportRefusal({ method: 'GET', path: spelling }, 5, plain), spelling).toBeNull();
    }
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

  it('refuses every spelling of the import path, so none reaches a plain HTTP node', async () => {
    const http = await import('http');
    let received = 0;
    const node = http.createServer((_req, res) => {
      received += 1;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
    const port = (node.address() as import('net').AddressInfo).port;
    const db = DatabaseService.getInstance();
    const nodeId = db.getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
       VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', ?, 'tok', ?)`,
    ).run(`plain-spellings-${Date.now()}`, `http://127.0.0.1:${port}`, Date.now()).lastInsertRowid as number;
    try {
      for (const [spelling] of IMPORT_PATH_SPELLINGS) {
        const res = await request(app)
          .post(`/api${spelling}`)
          .set('Cookie', adminCookie)
          .set('x-node-id', String(nodeId))
          .send({ identity: 'AGE-SECRET-KEY-1SYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYN' });
        expect(res.status, spelling).toBe(403);
        expect(res.body.code, spelling).toBe('KEY_IMPORT_TLS_REQUIRED');
      }
      expect(received).toBe(0);
    } finally {
      await new Promise<void>((resolve) => node.close(() => resolve()));
    }
  });
});
