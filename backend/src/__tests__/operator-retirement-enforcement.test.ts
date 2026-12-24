/**
 * Which nodes still accept a retired hub operator key.
 *
 * The hub records what each Pilot agent reports on its tunnel connect and
 * derives, per node and per retired key, whether retirement is enforced. The
 * retire route then refuses to retire a key silently while any node is not
 * known to refuse it. Everything here goes through the tunnel handshake and
 * the HTTP routes; the node rows are only read back through the route.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { WebSocket, WebSocketServer } from 'ws';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_USERNAME } from './helpers/setupTestDb';
import { attachUpgrade } from '../websocket/upgradeHandler';
import { decodeJsonFrame } from '../pilot/protocol';
import { PilotTunnelCapacityError, PilotTunnelManager } from '../services/PilotTunnelManager';
import { HubOperatorKeyService } from '../services/operatorAssertion/hubKey';
import { NodeOperatorKeyring, RETIRED_KEY_GRACE_MS } from '../services/operatorAssertion/nodeIdentity';
import { buildNodeKeyringReport, buildOperatorKeyringPayload, installOperatorKeyring } from '../services/operatorAssertion/distribution';
import { setRetirementTransportForTest } from '../services/operatorAssertion/retirementDelivery';
import { LegacyPilotKeyringV0986 } from './fixtures/legacyPilotKeyringV0986';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let adminCookie: string;
let server: http.Server;
let port: number;
let pilotTunnelWss: WebSocketServer;
let mainWss: WebSocketServer;
let tunnelNodeId: number;
const extraNodeIds: number[] = [];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  server = http.createServer();
  mainWss = new WebSocketServer({ noServer: true });
  pilotTunnelWss = new WebSocketServer({ noServer: true });
  attachUpgrade(server, { wss: mainWss, pilotTunnelWss });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as { port: number }).port;
  tunnelNodeId = addNode('retirement-tunnel', 'pilot_agent');
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(async () => {
  PilotTunnelManager.getInstance().closeTunnel(tunnelNodeId);
  PilotTunnelManager.getInstance().removeAllListeners('tunnel-up');
  PilotTunnelManager.getInstance().removeAllListeners('tunnel-down');
  pilotTunnelWss.close();
  mainWss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  HubOperatorKeyService.resetForTest();
  fs.rmSync(path.join(tmpDir, 'operator', 'hub-key.json'), { force: true });
  NodeOperatorKeyring.getInstance().clear();
});

afterEach(() => {
  setRetirementTransportForTest();
  PilotTunnelManager.getInstance().closeTunnel(tunnelNodeId);
  const db = DatabaseService.getInstance();
  for (const id of extraNodeIds.splice(0)) db.deleteNode(id);
  db.updateNode(tunnelNodeId, {
    operator_reported_key_ids: null,
    operator_reported_at: null,
    operator_reported_retired_key_ids: null,
  });
});

function addNode(name: string, mode: 'pilot_agent' | 'proxy'): number {
  return DatabaseService.getInstance().addNode({
    name,
    type: 'remote',
    mode,
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: '',
    api_token: '',
  });
}

/** A node that has reported a key set, as a Pilot agent would on connect. */
function pilotThatReported(name: string, trusted: string[], retired: string[] | null): number {
  const id = addNode(name, 'pilot_agent');
  extraNodeIds.push(id);
  DatabaseService.getInstance().updateNode(id, {
    operator_reported_key_ids: trusted.join(','),
    operator_reported_at: Date.now(),
    operator_reported_retired_key_ids: retired === null ? null : retired.join(','),
  });
  return id;
}

function mintEnrollToken(): string {
  const db = DatabaseService.getInstance();
  const secret = db.getGlobalSettings().auth_jwt_secret;
  if (!secret) throw new Error('test DB has no auth_jwt_secret');
  const token = jwt.sign(
    { scope: 'pilot_enroll', nodeId: tunnelNodeId, enrollNonce: crypto.randomUUID() },
    secret,
    { expiresIn: 900 },
  );
  db.createPilotEnrollment(tunnelNodeId, crypto.createHash('sha256').update(token).digest('hex'), Date.now() + 900_000);
  return token;
}

/** Connect the way an agent does, send nothing else, and disconnect. */
async function connectAs(headers: Record<string, string>, persisted: () => boolean): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
    headers: {
      Authorization: `Bearer ${mintEnrollToken()}`,
      'x-sencho-agent-version': 'retirement-test/1.0',
      ...headers,
    },
  });
  ws.on('message', (data, isBinary) => {
    // Drain frames so the socket never backs up; their content is not under test.
    if (!isBinary) decodeJsonFrame(data.toString());
  });
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await vi.waitFor(() => expect(PilotTunnelManager.getInstance().hasActiveTunnel(tunnelNodeId)).toBe(true), { timeout: 3000 });
  // The report is written before the tunnel registers.
  await vi.waitFor(() => expect(persisted()).toBe(true), { timeout: 3000 });
  ws.close();
  await closed;
  await vi.waitFor(() => expect(PilotTunnelManager.getInstance().hasActiveTunnel(tunnelNodeId)).toBe(false), { timeout: 3000 });
}

function reportedWith(kids: string): () => boolean {
  return () => DatabaseService.getInstance().getNode(tunnelNodeId)!.operator_reported_key_ids === kids;
}

async function listedNodes(kid: string): Promise<Array<{ nodeId: number; name: string; state: string }>> {
  const res = await request(app).get('/api/operator-trust/hub-keys').set('Cookie', adminCookie);
  expect(res.status).toBe(200);
  const key = (res.body.keys as Array<{ kid: string; nodes?: Array<{ nodeId: number; name: string; state: string }> }>)
    .find((entry) => entry.kid === kid);
  expect(key).toBeDefined();
  return key!.nodes ?? [];
}

function stateOf(nodes: Array<{ nodeId: number; state: string }>, nodeId: number): string | undefined {
  return nodes.find((node) => node.nodeId === nodeId)?.state;
}

/** Roll over so there is an older key to retire; returns [old, new] ids. */
function rolloverOnHub(): { oldKid: string; newKid: string } {
  const service = HubOperatorKeyService.getInstance();
  const oldKid = service.getActiveKeyId();
  const rotated = service.rotate();
  return { oldKid, newKid: rotated.kid };
}

function retire(kid: string, body: Record<string, unknown> = { confirm: true }) {
  return request(app)
    .post(`/api/operator-trust/hub-key/${kid}/retire`)
    .set('Cookie', adminCookie)
    .send(body);
}

describe('what a Pilot connect says about retirement', () => {
  it('records an agent that sends no retired header as unable to enforce, then pending, then enforced', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    HubOperatorKeyService.getInstance().retire(oldKid);

    // Shaped like a 0.98.6 agent: trusted ids only, no retired header.
    await connectAs({
      'x-sencho-supports-operator-assertion': '1',
      'x-sencho-keyring-kids': `${oldKid},${newKid}`,
    }, reportedWith(`${oldKid},${newKid}`));
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('cannot_enforce');

    // Shaped like a 0.98.7 agent that has not yet applied the retirement.
    await connectAs({
      'x-sencho-supports-operator-assertion': '1',
      'x-sencho-keyring-kids': `${oldKid},${newKid}`,
      'x-sencho-keyring-retired-kids': '',
    }, () => DatabaseService.getInstance().getNode(tunnelNodeId)!.operator_reported_retired_key_ids === '');
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('pending');

    // The same agent after it dropped the old key from its trusted set.
    await connectAs({
      'x-sencho-supports-operator-assertion': '1',
      'x-sencho-keyring-kids': newKid,
      'x-sencho-keyring-retired-kids': oldKid,
    }, reportedWith(newKid));
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('enforced');
  }, 20_000);

  it('reads a node that never reported as unknown, and a connect without the header clears the report', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    HubOperatorKeyService.getInstance().retire(oldKid);
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('unknown');

    await connectAs({
      'x-sencho-supports-operator-assertion': '1',
      'x-sencho-keyring-kids': newKid,
      'x-sencho-keyring-retired-kids': oldKid,
    }, reportedWith(newKid));
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('enforced');

    // A later connect from an agent that reports nothing erases the evidence
    // instead of leaving the earlier pass in place.
    const db = DatabaseService.getInstance();
    const before = db.getNode(tunnelNodeId)!.operator_reported_at;
    await connectAs({}, () => db.getNode(tunnelNodeId)!.operator_reported_key_ids === null);
    expect(db.getNode(tunnelNodeId)!.operator_reported_key_ids).toBeNull();
    expect(db.getNode(tunnelNodeId)!.operator_reported_retired_key_ids).toBeNull();
    expect(before).not.toBeNull();
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('unknown');
  }, 20_000);
});

describe('a key the hub hands over on the connect that reported', () => {
  // The headers say what the agent held before the hub sent it the keyring on
  // the same connect, so the report alone never names the key just delivered.
  const oldAgent = (kids: string) => ({
    'x-sencho-supports-operator-assertion': '1',
    'x-sencho-keyring-kids': kids,
  });
  const currentAgent = (kids: string, retired = '') => ({
    ...oldAgent(kids),
    'x-sencho-keyring-retired-kids': retired,
  });

  beforeEach(() => {
    setRetirementTransportForTest({ probeCapability: async () => 'unsupported', push: async () => { throw new Error('unused'); } });
  });

  async function identity(): Promise<{ state: string; retiredKeys: Array<{ kid: string; state: string }> }> {
    const res = await request(app).get(`/api/nodes/${tunnelNodeId}/operator-identity`).set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    return res.body;
  }

  it.each([
    { agent: 'older than 0.98.7', headers: oldAgent, state: 'cannot_enforce' },
    { agent: '0.98.7 or later', headers: (kids: string) => currentAgent(kids), state: 'pending' },
  ])('counts it as still accepted on an agent $agent', async ({ headers, state }) => {
    const { oldKid, newKid: delivered } = rolloverOnHub();
    await connectAs(headers(oldKid), reportedWith(oldKid));
    HubOperatorKeyService.getInstance().rotate();

    // The gate names the node before the key is retired.
    const gate = await request(app).get(`/api/operator-trust/hub-key/${delivered}/enforcement`).set('Cookie', adminCookie);
    expect(gate.body.nodesNotEnforcing).toContainEqual(expect.objectContaining({ nodeId: tunnelNodeId, state }));
    const refused = await retire(delivered);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('UNENFORCED_NODES_NEED_ACKNOWLEDGEMENT');

    expect((await retire(delivered, { confirm: true, acknowledgeUnenforcedNodes: true })).status).toBe(200);
    expect(stateOf(await listedNodes(delivered), tunnelNodeId)).toBe(state);
    expect((await identity()).retiredKeys).toEqual([{ kid: delivered, state }]);
  }, 20_000);

  it('follows a mixed-version Pilot from an older agent through its upgrade', async () => {
    const service = HubOperatorKeyService.getInstance();
    const { oldKid, newKid } = rolloverOnHub();
    const old = service.listAllPublicKeys().find((key) => key.kid === oldKid)!;
    const agent = new LegacyPilotKeyringV0986();
    agent.pin({ kid: old.kid, publicKeyPem: old.publicKeyPem, hubInstanceId: old.instanceId });
    await connectAs(agent.connectHeaders(), reportedWith(oldKid));
    agent.receiveKeyringFrame(buildOperatorKeyringPayload());

    // Retired while the tunnel is up: the agent keeps accepting the key, now
    // and after every later connect.
    service.retire(oldKid);
    expect(agent.acceptsKey(oldKid)).toBe(true);
    expect(await identity()).toMatchObject({ retiredKeys: [{ kid: oldKid, state: 'cannot_enforce' }] });
    await connectAs(agent.connectHeaders(), reportedWith(`${oldKid},${newKid}`));
    agent.receiveKeyringFrame(buildOperatorKeyringPayload());
    expect(agent.acceptsKey(oldKid)).toBe(true);
    expect(await identity()).toMatchObject({ retiredKeys: [{ kid: oldKid, state: 'cannot_enforce' }] });

    // Upgraded: the first connect delivers the retirement, the next proves it.
    await connectAs(currentAgent(`${oldKid},${newKid}`), () => DatabaseService.getInstance().getNode(tunnelNodeId)!.operator_reported_retired_key_ids === '');
    expect(await identity()).toMatchObject({ retiredKeys: [{ kid: oldKid, state: 'pending' }] });
    await connectAs(currentAgent(newKid, oldKid), reportedWith(newKid));
    expect(await identity()).toMatchObject({ retiredKeys: [{ kid: oldKid, state: 'enforced' }] });
  }, 20_000);

  it('does not count a key that was already retired when the agent connected', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    HubOperatorKeyService.getInstance().retire(oldKid);
    await connectAs(oldAgent(newKid), reportedWith(newKid));
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('enforced');
  }, 20_000);

  it('keeps the node on its current key when the older key it reported is retired later', async () => {
    const { oldKid } = rolloverOnHub();
    DatabaseService.getInstance().bindNodeOperatorIdentity(tunnelNodeId, 'retirement-tunnel-installation');
    await connectAs(currentAgent(oldKid), reportedWith(oldKid));
    HubOperatorKeyService.getInstance().retire(oldKid);
    expect((await identity()).state).toBe('pinned');
  }, 20_000);

  it('asks for a re-pin when the current key was made after the node last connected', async () => {
    const service = HubOperatorKeyService.getInstance();
    const only = service.getActiveKeyId();
    await connectAs(currentAgent(only), reportedWith(only));
    service.rotate();
    service.retire(only);
    expect((await identity()).state).toBe('retired');
  }, 20_000);

  it.each([
    {
      why: 'the tunnel is refused',
      closes: 1013,
      fail: () => vi.spyOn(PilotTunnelManager.getInstance(), 'registerTunnel').mockRejectedValue(new PilotTunnelCapacityError(256)),
    },
    {
      why: 'the next frame cannot be built',
      closes: 1011,
      // Only the handshake, which follows the keyring, needs the signing key.
      fail: () => vi.spyOn(HubOperatorKeyService.getInstance(), 'getSigningMaterial').mockImplementation(() => { throw new Error('unreadable'); }),
    },
  ])('counts a key that was sent even when $why', async ({ closes, fail }) => {
    const { oldKid, newKid: delivered } = rolloverOnHub();
    const active = HubOperatorKeyService.getInstance().rotate().kid;
    const spy = fail();
    const sent: string[] = [];
    let closeCode: number;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
        headers: { Authorization: `Bearer ${mintEnrollToken()}`, ...currentAgent(`${oldKid},${active}`) },
      });
      ws.on('message', (data) => {
        const frame = decodeJsonFrame(data.toString());
        if (frame.t === 'ctrl') sent.push(frame.op);
      });
      closeCode = await new Promise<number>((resolve, reject) => {
        ws.once('close', resolve);
        ws.once('error', reject);
      });
    } finally {
      spy.mockRestore();
    }
    expect(closeCode).toBe(closes);
    expect(sent).toContain('operator_keyring');

    expect((await retire(delivered)).body).toMatchObject({
      code: 'UNENFORCED_NODES_NEED_ACKNOWLEDGEMENT',
      nodesNotEnforcing: [{ nodeId: tunnelNodeId, state: 'pending' }],
    });
  }, 20_000);

  it('counts a key retired at the very moment the agent connected', async () => {
    const service = HubOperatorKeyService.getInstance();
    const { oldKid, newKid: delivered } = rolloverOnHub();
    await connectAs(currentAgent(oldKid), reportedWith(oldKid));
    service.rotate();
    service.retire(delivered, DatabaseService.getInstance().getNode(tunnelNodeId)!.operator_reported_at!);
    expect(stateOf(await listedNodes(delivered), tunnelNodeId)).toBe('pending');
  }, 20_000);

  it('does not read a key made while the tunnel was registering as delivered', async () => {
    const service = HubOperatorKeyService.getInstance();
    const only = service.getActiveKeyId();
    const manager = PilotTunnelManager.getInstance();
    const register = manager.registerTunnel.bind(manager);
    const spy = vi.spyOn(manager, 'registerTunnel').mockImplementation(async (...args) => {
      // Past the frame build, before the tunnel is up.
      await new Promise((resolve) => setTimeout(resolve, 10));
      service.rotate();
      return register(...args);
    });
    try {
      await connectAs(currentAgent(only), reportedWith(only));
    } finally {
      spy.mockRestore();
    }
    service.retire(only);
    expect((await identity()).state).toBe('retired');
  }, 20_000);
});

it('keeps the key report a node made when the node is edited', async () => {
  const { oldKid, newKid } = rolloverOnHub();
  const id = pilotThatReported('retire-edited', [oldKid, newKid], null);
  const before = DatabaseService.getInstance().getNode(id)!;
  const res = await request(app).put(`/api/nodes/${id}`).set('Cookie', adminCookie).send({
    name: 'retire-edited-renamed',
    operator_reported_key_ids: newKid,
    operator_reported_at: 1,
    operator_reported_retired_key_ids: oldKid,
  });
  expect(res.status).toBe(200);
  expect(DatabaseService.getInstance().getNode(id)).toMatchObject({
    name: 'retire-edited-renamed',
    operator_reported_key_ids: before.operator_reported_key_ids,
    operator_reported_at: before.operator_reported_at,
    operator_reported_retired_key_ids: null,
  });
});

describe('retiring a key while nodes may still accept it', () => {
  beforeEach(() => {
    // No node here advertises retirement delivery, and none is ever pushed to.
    setRetirementTransportForTest({
      probeCapability: async () => 'unsupported',
      push: async () => { throw new Error('a node without the capability is never pushed to'); },
    });
  });

  it('lists the nodes that are not enforced and keeps the key until the request acknowledges them', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    const pending = pilotThatReported('retire-pending', [oldKid, newKid], []);
    const enforced = pilotThatReported('retire-enforced', [newKid], [oldKid]);
    const legacy = pilotThatReported('retire-legacy', [oldKid, newKid], null);
    const proxy = addNode('retire-proxy', 'proxy');
    extraNodeIds.push(proxy);
    // A proxy node that does not advertise retirement delivery cannot enforce it.
    DatabaseService.getInstance().updateNode(proxy, { api_url: 'https://legacy-node.example.test', api_token: 'node-credential' });
    // tunnelNodeId has never reported.

    const refused = await retire(oldKid);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('UNENFORCED_NODES_NEED_ACKNOWLEDGEMENT');
    const listed = refused.body.nodesNotEnforcing as Array<{ nodeId: number; name: string; state: string }>;
    expect(Object.fromEntries(listed.map((node) => [node.nodeId, node.state]))).toEqual({
      [pending]: 'pending',
      [legacy]: 'cannot_enforce',
      [proxy]: 'cannot_enforce',
      [tunnelNodeId]: 'unknown',
    });
    expect(listed.find((node) => node.nodeId === pending)?.name).toBe('retire-pending');
    expect(listed.some((node) => node.nodeId === enforced)).toBe(false);
    expect(HubOperatorKeyService.getInstance().listPublicKeys().map((key) => key.kid)).toContain(oldKid);

    // A false or missing acknowledgement never skips the check.
    const notAcknowledged = await retire(oldKid, { confirm: true, acknowledgeUnenforcedNodes: false });
    expect(notAcknowledged.status).toBe(409);
    expect(HubOperatorKeyService.getInstance().listPublicKeys().map((key) => key.kid)).toContain(oldKid);

    // The read endpoint says the same thing without changing anything.
    const read = await request(app).get(`/api/operator-trust/hub-key/${oldKid}/enforcement`).set('Cookie', adminCookie);
    expect(read.status).toBe(200);
    expect(read.body.nodesNotEnforcing).toEqual(listed);

    const ok = await retire(oldKid, { confirm: true, acknowledgeUnenforcedNodes: true });
    expect(ok.status).toBe(200);
    expect(ok.body.kid).toBe(oldKid);
    expect(ok.body.nodesNotEnforcing).toEqual(listed);
    expect(HubOperatorKeyService.getInstance().listPublicKeys().map((key) => key.kid)).not.toContain(oldKid);
    const afterNodes = await listedNodes(oldKid);
    expect(stateOf(afterNodes, enforced)).toBe('enforced');
    expect(stateOf(afterNodes, pending)).toBe('pending');
  });

  it('records the actor, the key id and the count of nodes that were not enforced', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    pilotThatReported('audit-pending', [oldKid, newKid], []);
    pilotThatReported('audit-legacy', [oldKid, newKid], null);
    await retire(oldKid, { confirm: true, acknowledgeUnenforcedNodes: true });

    const entries = DatabaseService.getInstance().getAuditLogs({ search: 'operator_key.retire' }).entries;
    const row = entries.find((entry) => entry.summary?.includes(oldKid));
    expect(row).toBeDefined();
    expect(row!.username).toBe(TEST_USERNAME);
    expect(row!.summary).toContain('nodes_not_enforcing=3');
    expect(row!.summary).toContain('acknowledged=true');
    expect(row!.summary).not.toMatch(/PRIVATE KEY|publicKeyPem/);
  });

  it('retires without an acknowledgement when every node already enforces it', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    pilotThatReported('all-enforced', [newKid], [oldKid]);
    DatabaseService.getInstance().updateNode(tunnelNodeId, {
      operator_reported_key_ids: newKid,
      operator_reported_at: Date.now(),
      operator_reported_retired_key_ids: oldKid,
    });

    const res = await retire(oldKid);
    expect(res.status).toBe(200);
    expect(res.body.nodesNotEnforcing).toEqual([]);
    const row = DatabaseService.getInstance()
      .getAuditLogs({ search: 'operator_key.retire' }).entries.find((entry) => entry.summary?.includes(oldKid));
    expect(row!.summary).toContain('nodes_not_enforcing=0');
    expect(row!.summary).not.toContain('acknowledged');
  });

  it('keeps the existing refusals ahead of the acknowledgement check', async () => {
    const { newKid } = rolloverOnHub();
    pilotThatReported('refusal-order', [newKid], null);
    const active = await retire(newKid);
    expect(active.status).toBe(409);
    expect(active.body.code).toBe('ACTIVE_HUB_KEY_CANNOT_BE_RETIRED');
    const unknown = await retire(`hk_${'0'.repeat(32)}`);
    expect(unknown.status).toBe(404);
    const unconfirmed = await retire(newKid, {});
    expect(unconfirmed.status).toBe(400);
  });

  it('lists nodes only on retired keys and answers 404 for an unknown key', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    const res = await request(app).get('/api/operator-trust/hub-keys').set('Cookie', adminCookie);
    const keys = res.body.keys as Array<{ kid: string; nodes?: unknown }>;
    expect(keys.find((key) => key.kid === oldKid)?.nodes).toBeUndefined();
    expect(keys.find((key) => key.kid === newKid)?.nodes).toBeUndefined();
    const unknown = await request(app)
      .get(`/api/operator-trust/hub-key/hk_${'1'.repeat(32)}/enforcement`)
      .set('Cookie', adminCookie);
    expect(unknown.status).toBe(404);
  });
});

describe('the released v0.98.6 agent limit', () => {
  it('keeps accepting a retired key and is reported as unable to enforce', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    const service = HubOperatorKeyService.getInstance();
    const publicKeys = service.listAllPublicKeys();
    const old = publicKeys.find((key) => key.kid === oldKid)!;

    const legacy = new LegacyPilotKeyringV0986();
    legacy.pin({ kid: old.kid, publicKeyPem: old.publicKeyPem, hubInstanceId: old.instanceId });
    service.retire(oldKid);

    // The hub's keyring frame now carries the retirement notice. The legacy
    // agent installs the new key and ignores the notice.
    const payload = buildOperatorKeyringPayload() as unknown as { keys: Array<{ kid: string; publicKeyPem: string; hubInstanceId: string }>; retired?: unknown[] };
    expect(payload.retired?.length).toBe(1);
    legacy.receiveKeyringFrame(payload);
    expect(legacy.acceptsKey(newKid)).toBe(true);
    expect(legacy.acceptsKey(oldKid)).toBe(true);

    // The agent as released today would refuse the same key after the grace.
    for (const key of publicKeys) {
      NodeOperatorKeyring.getInstance().trust({
        kid: key.kid,
        publicKeyPem: key.publicKeyPem,
        hubInstanceId: key.instanceId,
        activatedAt: key.activatedAt - 1_000,
        retiredAt: null,
      });
    }
    const retiredAt = service.listAllPublicKeys().find((key) => key.kid === oldKid)!.retiredAt!;
    expect(installOperatorKeyring(payload, retiredAt + 1).ok).toBe(true);
    expect(NodeOperatorKeyring.getInstance().getPinState(oldKid, retiredAt + RETIRED_KEY_GRACE_MS + 1)).toBe('retired');
    const current = buildNodeKeyringReport();
    expect(current.retiredKids).toContain(oldKid);

    // The hub reads the legacy agent's connect as a node that cannot enforce.
    await connectAs(legacy.connectHeaders(), reportedWith(`${oldKid},${newKid}`));
    expect(stateOf(await listedNodes(oldKid), tunnelNodeId)).toBe('cannot_enforce');
  }, 20_000);
});
