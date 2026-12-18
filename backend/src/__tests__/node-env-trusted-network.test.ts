/**
 * A plaintext environment file reaches a node over a hop that is not
 * confidential only after an admin marks that node as on a trusted network.
 * The mark is off by default, set through its own audited route with the
 * permission that edits a node, recorded in the rollout evidence when it is
 * what allowed a file through, and never widens anything else.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import type { DeliveryBundle } from '../services/gitops/blueprintEnvInputs';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let viewerCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let readiness: typeof import('../services/gitops/envInputReadiness');
let policy: typeof import('../services/gitops/envInputPolicy');
let counter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  readiness = await import('../services/gitops/envInputReadiness');
  policy = await import('../services/gitops/envInputPolicy');
  adminCookie = await loginAsTestAdmin(app);
  DatabaseService.getInstance().addUser({
    username: 'trusted-net-viewer',
    password_hash: await bcrypt.hash('viewerpass', 1),
    role: 'viewer',
  });
  const login = await request(app).post('/api/auth/login').send({ username: 'trusted-net-viewer', password: 'viewerpass' });
  const cookies = login.headers['set-cookie'] as string | string[];
  viewerCookie = Array.isArray(cookies) ? cookies[0] : cookies;
});

afterAll(() => cleanupTestDb(tmpDir));

function remoteNode(): number {
  counter += 1;
  return DatabaseService.getInstance().getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
     VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', 'http://lan-node.example:1852', 'tok', ?)`,
  ).run(`lan-node-${counter}`, Date.now()).lastInsertRowid as number;
}

const bundle: DeliveryBundle = {
  composeContent: 'services: {}\n',
  envInputs: [{ path: '.env', encryption: 'none', recipients: [], contentBase64: 'QT0xCg==', sha256: 'a'.repeat(64) }],
  otherInputs: [],
  otherInputsTruncated: false,
  problems: [],
};

const plainHop = {
  probeCapability: async () => 'supported' as const,
  transportConfidential: () => false,
  hubIdentityRecipients: () => new Set<string>(),
  probeHeldRecipients: async () => null,
};

describe('trusted network mark', () => {
  it('is off for a new node', () => {
    const nodeId = remoteNode();
    expect(DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network).toBe(false);
  });

  it('refuses plaintext over a plain hop to an unmarked node, naming both remedies', async () => {
    const nodeId = remoteNode();
    const result = await readiness.evaluateEnvInputReadiness({ bundle, requiredNodeIds: [nodeId] }, plainHop);
    expect(result?.secretTargets[0].readiness).toBe('transport_not_confidential');
    const { buildPreflightEvidence, preflightBlockReason } = await import('../services/gitops/preflight');
    const reason = preflightBlockReason(
      buildPreflightEvidence({ secretReadiness: 'blocked', secretTargets: result!.secretTargets }),
      readiness.nodeNameFromRecords,
    );
    expect(reason).toMatch(/HTTPS/);
    expect(reason).toMatch(/trusted network/);
  });

  it('lets an admin mark a node, audits the change, and then allows plaintext with evidence', async () => {
    const nodeId = remoteNode();
    const res = await request(app)
      .put(`/api/nodes/${nodeId}/env-trusted-network`)
      .set('Cookie', adminCookie)
      .send({ trusted: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ trusted: true });
    expect(DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network).toBe(true);

    const audit = DatabaseService.getInstance().getAuditLogs({ limit: 20 }).entries
      .find((entry) => entry.path === `/api/nodes/${nodeId}/env-trusted-network`);
    expect(audit?.summary).toMatch(/trusted network/i);

    const result = await readiness.evaluateEnvInputReadiness({ bundle, requiredNodeIds: [nodeId] }, plainHop);
    expect(result?.secretTargets[0]).toMatchObject({ readiness: 'ready', plaintextTransport: 'trusted_network' });
  });

  it('refuses a viewer', async () => {
    const nodeId = remoteNode();
    const res = await request(app)
      .put(`/api/nodes/${nodeId}/env-trusted-network`)
      .set('Cookie', viewerCookie)
      .send({ trusted: true });
    expect(res.status).toBe(403);
    expect(DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network).toBe(false);
  });

  it('refuses a body that is not a boolean', async () => {
    const nodeId = remoteNode();
    const res = await request(app)
      .put(`/api/nodes/${nodeId}/env-trusted-network`)
      .set('Cookie', adminCookie)
      .send({ trusted: 'yes' });
    expect(res.status).toBe(400);
  });

  it('cannot be set through the ordinary node edit', async () => {
    const nodeId = remoteNode();
    await request(app).put(`/api/nodes/${nodeId}`).set('Cookie', adminCookie).send({ env_trusted_network: true });
    expect(DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network).toBe(false);
  });

  it('is cleared when the node moves to another address or mode, and kept through a rename', () => {
    const db = DatabaseService.getInstance();
    const moved = remoteNode();
    db.setNodeEnvTrustedNetwork(moved, true);
    db.updateNode(moved, { name: `renamed-${moved}` });
    expect(db.getNode(moved)?.env_trusted_network).toBe(true);
    db.updateNode(moved, { api_url: 'http://lan-node.example:1852' });
    expect(db.getNode(moved)?.env_trusted_network).toBe(true);
    db.updateNode(moved, { api_url: 'http://other-node.example:1852' });
    expect(db.getNode(moved)?.env_trusted_network).toBe(false);

    const remoded = remoteNode();
    db.setNodeEnvTrustedNetwork(remoded, true);
    db.updateNode(remoded, { mode: 'pilot_agent' });
    expect(db.getNode(remoded)?.env_trusted_network).toBe(false);
  });

  it('records in the audit log that a node edit cleared the mark', async () => {
    const nodeId = remoteNode();
    DatabaseService.getInstance().setNodeEnvTrustedNetwork(nodeId, true);

    const res = await request(app).put(`/api/nodes/${nodeId}`).set('Cookie', adminCookie)
      .send({ api_url: 'https://moved-node.example.com:1852' });

    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network).toBe(false);
    const entry = DatabaseService.getInstance().getAuditLogs({ limit: 50 }).entries
      .find((row) => row.summary.includes('trusted network mark was cleared'));
    expect(entry?.summary).toContain(`lan-node-${counter}`);
  });

  it('leaves the node edit audit entry alone when the mark is not changed', async () => {
    const nodeId = remoteNode();
    DatabaseService.getInstance().setNodeEnvTrustedNetwork(nodeId, true);

    const res = await request(app).put(`/api/nodes/${nodeId}`).set('Cookie', adminCookie).send({ name: `renamed-node-${nodeId}` });

    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network).toBe(true);
    const mentions = DatabaseService.getInstance().getAuditLogs({ limit: 50 }).entries
      .filter((row) => row.summary.includes(`renamed-node-${nodeId}`) || row.summary.includes(`lan-node-${counter}`));
    expect(mentions.some((row) => row.summary.includes('trusted network mark was cleared'))).toBe(false);
  });

  it('is the only thing besides a confidential hop the policy accepts', () => {
    expect(policy.plaintextEnvTransport({ confidential: true, trustedNetwork: false })).toBe('confidential');
    expect(policy.plaintextEnvTransport({ confidential: false, trustedNetwork: true })).toBe('trusted_network');
    expect(policy.plaintextEnvTransport({ confidential: false, trustedNetwork: false })).toBeNull();
  });
});
