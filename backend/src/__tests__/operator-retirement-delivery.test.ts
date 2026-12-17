/**
 * Delivering a retired hub operator key to proxy nodes.
 *
 * A proxy node has no tunnel, so the hub pushes the signed retirement notice to
 * the node's retirement route and stores the node's answer. These tests drive
 * the retire route and the delivery sweep, and read the result back through the
 * hub-keys route, with a stub in place of the network. The node side is its own
 * contract: `{ results: [{ kid, result }] }`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'path';
import fs from 'fs';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { HubOperatorKeyService, type HubKeyRetirementNotice } from '../services/operatorAssertion/hubKey';
import { NodeOperatorKeyring } from '../services/operatorAssertion/nodeIdentity';
import {
  deliverRetirementsToAllProxyNodes,
  deliverRetirementsToNode,
  RETIREMENT_REFRESH_INTERVAL_MS,
  setRetirementTransportForTest,
  type CapabilityAnswer,
  type PushOutcome,
  type RetirementTransport,
} from '../services/operatorAssertion/retirementDelivery';
import { operatorRetirementBytes } from '../services/operatorAssertion/crypto';
import { verifyEd25519, base64UrlDecode } from '../services/operatorAssertion/crypto';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let adminCookie: string;
const extraNodeIds: number[] = [];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => {
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  HubOperatorKeyService.resetForTest();
  fs.rmSync(path.join(tmpDir, 'operator', 'hub-key.json'), { force: true });
  NodeOperatorKeyring.getInstance().clear();
});

afterEach(() => {
  setRetirementTransportForTest();
  const db = DatabaseService.getInstance();
  for (const id of extraNodeIds.splice(0)) db.deleteNode(id);
});

interface PushRecord {
  apiUrl: string;
  body: { instanceId: string; notices: HubKeyRetirementNotice[] };
}

/** A stub network. `capability` and `push` are per api_url so two nodes can differ. */
function stubNetwork(options: {
  capability?: (apiUrl: string) => CapabilityAnswer;
  push?: (apiUrl: string, attempt: number, notices: HubKeyRetirementNotice[]) => PushOutcome;
} = {}) {
  const pushes: PushRecord[] = [];
  const probes: string[] = [];
  const attempts = new Map<string, number>();
  const transport: RetirementTransport = {
    async probeCapability(_node, target) {
      probes.push(target.apiUrl);
      return options.capability ? options.capability(target.apiUrl) : 'supported';
    },
    async push(target, body) {
      pushes.push({ apiUrl: target.apiUrl, body });
      const attempt = (attempts.get(target.apiUrl) ?? 0) + 1;
      attempts.set(target.apiUrl, attempt);
      if (options.push) return options.push(target.apiUrl, attempt, body.notices);
      return { kind: 'answered', results: body.notices.map((notice) => ({ kid: notice.kid, result: 'marked' })) };
    },
  };
  setRetirementTransportForTest(transport);
  return { pushes, probes, transport };
}

function addProxy(name: string): { id: number; apiUrl: string } {
  const apiUrl = `https://${name}.example.test`;
  const id = DatabaseService.getInstance().addNode({
    name,
    type: 'remote',
    mode: 'proxy',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: apiUrl,
    api_token: 'node-credential',
  });
  extraNodeIds.push(id);
  return { id, apiUrl };
}

function addPilot(name: string, trusted: string[], retired: string[] | null): number {
  const id = DatabaseService.getInstance().addNode({
    name,
    type: 'remote',
    mode: 'pilot_agent',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: '',
    api_token: '',
  });
  extraNodeIds.push(id);
  DatabaseService.getInstance().updateNode(id, {
    operator_reported_key_ids: trusted.join(','),
    operator_reported_at: Date.now(),
    operator_reported_retired_key_ids: retired === null ? null : retired.join(','),
  });
  return id;
}

function rolloverOnHub(): { oldKid: string; newKid: string } {
  const service = HubOperatorKeyService.getInstance();
  const oldKid = service.getActiveKeyId();
  return { oldKid, newKid: service.rotate().kid };
}

function retire(kid: string, body: Record<string, unknown> = { confirm: true, acknowledgeUnenforcedNodes: true }) {
  return request(app).post(`/api/operator-trust/hub-key/${kid}/retire`).set('Cookie', adminCookie).send(body);
}

async function stateOf(kid: string, nodeId: number): Promise<string | undefined> {
  const res = await request(app).get('/api/operator-trust/hub-keys').set('Cookie', adminCookie);
  const key = (res.body.keys as Array<{ kid: string; nodes?: Array<{ nodeId: number; state: string }> }>)
    .find((entry) => entry.kid === kid);
  return key?.nodes?.find((node) => node.nodeId === nodeId)?.state;
}

async function waitForPushes(pushes: PushRecord[], count: number): Promise<void> {
  
  await vi.waitFor(() => expect(pushes.length).toBeGreaterThanOrEqual(count), { timeout: 3000 });
}

async function settled(kid: string, nodeId: number, state: string): Promise<void> {
  
  await vi.waitFor(async () => expect(await stateOf(kid, nodeId)).toBe(state), { timeout: 3000 });
}

describe('retiring a key with a Pilot agent and a proxy node attached', () => {
  it('pushes the signed notice to the proxy node once, stores its answer and reads it as enforced', async () => {
    const { oldKid, newKid } = rolloverOnHub();
    const pilot = addPilot('delivery-pilot', [newKid], [oldKid]);
    const proxy = addProxy('delivery-proxy');
    const net = stubNetwork();

    const res = await retire(oldKid);
    expect(res.status).toBe(200);
    // The retire response is the state before delivery: the proxy node still accepted the key.
    expect((res.body.nodesNotEnforcing as Array<{ nodeId: number; state: string }>)
      .find((node) => node.nodeId === proxy.id)?.state).toBe('pending');

    await waitForPushes(net.pushes, 1);
    await settled(oldKid, proxy.id, 'enforced');
    expect(net.pushes).toHaveLength(1);
    expect(net.pushes[0].apiUrl).toBe(proxy.apiUrl);
    // Nothing is pushed to a Pilot agent: its keyring frame carries the proof.
    expect(net.pushes.some((push) => push.apiUrl === '')).toBe(false);
    expect(await stateOf(oldKid, pilot)).toBe('enforced');

    // The body is the stored notice and nothing else: the proof verifies against the hub key.
    const body = net.pushes[0].body;
    const service = HubOperatorKeyService.getInstance();
    expect(body.instanceId).toBe(service.getInstanceId());
    expect(Object.keys(body).sort()).toEqual(['instanceId', 'notices']);
    expect(body.notices).toHaveLength(1);
    const notice = body.notices[0];
    expect(Object.keys(notice).sort()).toEqual(['kid', 'retiredAt', 'signature']);
    const oldKey = service.listAllPublicKeys().find((key) => key.kid === oldKid)!;
    expect(verifyEd25519(
      operatorRetirementBytes(body.instanceId, notice.kid, notice.retiredAt),
      base64UrlDecode(notice.signature),
      oldKey.publicKeyPem,
    )).toBe(true);

    // An answered node is not contacted again by later sweeps.
    await deliverRetirementsToAllProxyNodes();
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(1);
  });

  it('keeps a failed push pending and retries it from the stored state on the next contact', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-flaky');
    const net = stubNetwork({
      push: (_url, attempt, notices) => attempt === 1
        ? { kind: 'failed' }
        : { kind: 'answered', results: notices.map((notice) => ({ kid: notice.kid, result: 'marked' })) },
    });

    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, proxy.id, 'pending');

    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
    expect(await stateOf(oldKid, proxy.id)).toBe('enforced');
  });

  it('reads an invalid proof as pending and an already retired key as enforced', async () => {
    const { oldKid } = rolloverOnHub();
    const rejecting = addProxy('delivery-invalid');
    const settledNode = addProxy('delivery-replay');
    const net = stubNetwork({
      push: (url, _attempt, notices) => ({
        kind: 'answered',
        results: notices.map((notice) => ({
          kid: notice.kid,
          result: url === rejecting.apiUrl ? 'invalid_proof' : 'already_retired',
        })),
      }),
    });
    await retire(oldKid);
    await waitForPushes(net.pushes, 2);
    await settled(oldKid, settledNode.id, 'enforced');
    expect(await stateOf(oldKid, rejecting.id)).toBe('pending');
    // The rejected node is tried again; the settled one is not.
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes.filter((push) => push.apiUrl === rejecting.apiUrl)).toHaveLength(2);
    expect(net.pushes.filter((push) => push.apiUrl === settledNode.apiUrl)).toHaveLength(1);
  });

  it('reads a node that holds no pin for the key as enforced, since it does not accept it', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-unpinned');
    const net = stubNetwork({
      push: (_url, _attempt, notices) => ({
        kind: 'answered',
        results: notices.map((notice) => ({ kid: notice.kid, result: 'unknown_pin' })),
      }),
    });
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, proxy.id, 'enforced');
  });

  it('keeps a pin bound to another hub instance pending, and retries it', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-other-instance');
    const net = stubNetwork({
      push: (_url, _attempt, notices) => ({
        kind: 'answered',
        results: notices.map((notice) => ({ kid: notice.kid, result: 'other_instance' })),
      }),
    });
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, proxy.id, 'pending');
    const stored = DatabaseService.getInstance().getOperatorKeyRetirementAcks().find((row) => row.node_id === proxy.id);
    expect(stored).toMatchObject({ result: 'other_instance', acked_at: null });
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
    expect(await stateOf(oldKid, proxy.id)).toBe('pending');
  });

  it('logs the answer string of an unrecognised result and keeps the node pending', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-unrecognised');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const net = stubNetwork({
        push: (_url, _attempt, notices) => ({
          kind: 'answered',
          results: notices.map((notice) => ({ kid: notice.kid, result: 'brand_new_result' })),
        }),
      });
      await retire(oldKid);
      await waitForPushes(net.pushes, 1);
      await settled(oldKid, proxy.id, 'pending');
      expect(warn.mock.calls.some((call) => String(call[0]).includes('unrecognised result "brand_new_result"'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores an answer that omits the key or carries an unrecognised result', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-odd-answer');
    const net = stubNetwork({
      push: () => ({ kind: 'answered', results: [{ kid: `hk_${'9'.repeat(32)}`, result: 'marked' }] }),
    });
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, proxy.id, 'pending');
  });
});

describe('a node the hub cannot reach, or that cannot take the notice', () => {
  it('keeps an offline node pending once it is known to take retirements, and delivers on return', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-offline');
    let online = true;
    const net = stubNetwork({
      capability: () => (online ? 'supported' : 'unreachable'),
      push: (_url, _attempt, notices) => online
        ? { kind: 'answered', results: notices.map((notice) => ({ kid: notice.kid, result: 'marked' })) }
        : { kind: 'failed' },
    });
    // The hub learns the capability while the node is reachable; no key is retired yet.
    const read = await request(app).get(`/api/operator-trust/hub-key/${oldKid}/enforcement`).set('Cookie', adminCookie);
    expect(read.status).toBe(200);
    expect(net.pushes).toHaveLength(0);

    // The node goes away, the cached answer is lost with a restart, and the key is retired.
    online = false;
    setRetirementTransportForTest(net.transport);
    await retire(oldKid);
    await deliverRetirementsToAllProxyNodes();
    expect(await stateOf(oldKid, proxy.id)).toBe('pending');
    expect(net.pushes.every((push) => push.apiUrl === proxy.apiUrl)).toBe(true);

    online = true;
    const before = net.pushes.length;
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes.length).toBe(before + 1);
    expect(await stateOf(oldKid, proxy.id)).toBe('enforced');
  });

  it('never reads a node it has not been able to reach as anything but unknown', async () => {
    const { oldKid } = rolloverOnHub();
    const proxy = addProxy('delivery-never-reached');
    const net = stubNetwork({ capability: () => 'unreachable' });
    await retire(oldKid);
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(0);
    expect(await stateOf(oldKid, proxy.id)).toBe('unknown');
  });

  it('leaves a node without the capability unable to enforce, sends it nothing, and the retire gate still lists it', async () => {
    const { oldKid } = rolloverOnHub();
    const legacy = addProxy('delivery-legacy');
    const net = stubNetwork({ capability: () => 'unsupported' });

    const refused = await retire(oldKid, { confirm: true });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('UNENFORCED_NODES_NEED_ACKNOWLEDGEMENT');
    expect((refused.body.nodesNotEnforcing as Array<{ nodeId: number; state: string }>)
      .find((node) => node.nodeId === legacy.id)?.state).toBe('cannot_enforce');

    const ok = await retire(oldKid);
    expect(ok.status).toBe(200);
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(0);
    expect(await stateOf(oldKid, legacy.id)).toBe('cannot_enforce');
  });

  it('moves a node from cannot enforce to enforced after it is upgraded', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-upgraded');
    let upgraded = false;
    stubNetwork({ capability: () => (upgraded ? 'supported' : 'unsupported') });
    await retire(oldKid);
    await deliverRetirementsToAllProxyNodes();
    expect(await stateOf(oldKid, node.id)).toBe('cannot_enforce');

    upgraded = true;
    // A restart forgets the cached answer; the stored notice is still there.
    const net = stubNetwork({ capability: () => 'supported' });
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(1);
    expect(await stateOf(oldKid, node.id)).toBe('enforced');
  });
});

describe('a pin that comes back after the node answered', () => {
  function ageAck(nodeId: number, ms: number): void {
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE operator_key_retirement_acks SET acked_at = acked_at - ? WHERE node_id = ?').run(ms, nodeId);
  }

  it('asks an answered node again after the refresh interval and marks a pin that was re-added', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-refresh');
    let nodeAnswer = 'marked';
    const net = stubNetwork({
      push: (_url, _attempt, notices) => ({
        kind: 'answered',
        results: notices.map((notice) => ({ kid: notice.kid, result: nodeAnswer })),
      }),
    });
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, node.id, 'enforced');

    // Fresh answer: later sweeps stay quiet.
    ageAck(node.id, RETIREMENT_REFRESH_INTERVAL_MS - 60_000);
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(1);

    // Past the interval the node is asked again. Its pin was re-added as not
    // retired, so it marks it again, and the answer refreshes the evidence.
    ageAck(node.id, 120_000);
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
    expect(net.pushes[1].body.notices.map((notice) => notice.kid)).toEqual([oldKid]);
    expect(await stateOf(oldKid, node.id)).toBe('enforced');
    nodeAnswer = 'already_retired';
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
  });

  it('asks a node again at once when it is added or edited, whatever it answered before', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-forced');
    const net = stubNetwork();
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, node.id, 'enforced');

    await deliverRetirementsToNode(node.id);
    expect(net.pushes).toHaveLength(1);
    await deliverRetirementsToNode(node.id, { force: true });
    expect(net.pushes).toHaveLength(2);
  });

  it('keeps the earlier answer when a refresh cannot reach the node', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-refresh-offline');
    let online = true;
    const net = stubNetwork({
      push: (_url, _attempt, notices) => online
        ? { kind: 'answered', results: notices.map((notice) => ({ kid: notice.kid, result: 'marked' })) }
        : { kind: 'failed' },
    });
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, node.id, 'enforced');
    ageAck(node.id, RETIREMENT_REFRESH_INTERVAL_MS + 1000);
    online = false;
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
    expect(await stateOf(oldKid, node.id)).toBe('enforced');
  });
});

describe('restart and identity', () => {
  it('keeps a pending retirement across a restart and an ack across a restart', async () => {
    const { oldKid } = rolloverOnHub();
    const failing = addProxy('delivery-restart-pending');
    const answered = addProxy('delivery-restart-acked');
    stubNetwork({
      push: (url, _attempt, notices) => url === failing.apiUrl
        ? { kind: 'failed' }
        : { kind: 'answered', results: notices.map((notice) => ({ kid: notice.kid, result: 'marked' })) },
    });
    await retire(oldKid);
    await settled(oldKid, answered.id, 'enforced');
    await settled(oldKid, failing.id, 'pending');

    // Restart: in-memory state is gone, the hub key store and the database are not.
    HubOperatorKeyService.resetForTest();
    const net = stubNetwork();
    expect(await stateOf(oldKid, answered.id)).toBe('enforced');
    expect(await stateOf(oldKid, failing.id)).toBe('pending');
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes.map((push) => push.apiUrl)).toEqual([failing.apiUrl]);
    expect(await stateOf(oldKid, failing.id)).toBe('enforced');
  });

  it('does not count an answer taken under another installation identity as a pass', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-replaced');
    const db = DatabaseService.getInstance();
    db.updateNode(node.id, { operator_installation_id: 'inst-before' });
    const net = stubNetwork();
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, node.id, 'enforced');

    // A replaced or restored node binds a different identity: the old answer is not about it.
    db.getDb().prepare('UPDATE nodes SET operator_installation_id = ? WHERE id = ?').run('inst-after', node.id);
    expect(await stateOf(oldKid, node.id)).toBe('pending');
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
    expect(await stateOf(oldKid, node.id)).toBe('enforced');
  });

  it('does not carry a confirmation to a node row that now points at another target', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-repointed');
    const net = stubNetwork();
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, node.id, 'enforced');

    DatabaseService.getInstance().updateNode(node.id, { api_url: 'https://other-instance.example.test' });
    expect(await stateOf(oldKid, node.id)).toBe('unknown');
    await deliverRetirementsToAllProxyNodes();
    expect(net.pushes).toHaveLength(2);
    expect(net.pushes[1].apiUrl).toBe('https://other-instance.example.test');
    expect(await stateOf(oldKid, node.id)).toBe('enforced');
  });

  it('removes a node\'s delivery records when the node is deleted', async () => {
    const { oldKid } = rolloverOnHub();
    const node = addProxy('delivery-deleted');
    const net = stubNetwork();
    await retire(oldKid);
    await waitForPushes(net.pushes, 1);
    await settled(oldKid, node.id, 'enforced');
    const db = DatabaseService.getInstance();
    expect(db.getOperatorKeyRetirementAcks().some((row) => row.node_id === node.id)).toBe(true);
    db.deleteNode(node.id);
    extraNodeIds.splice(extraNodeIds.indexOf(node.id), 1);
    expect(db.getOperatorKeyRetirementAcks().some((row) => row.node_id === node.id)).toBe(false);
    expect(db.getOperatorKeyRetirementCapabilities().some((row) => row.node_id === node.id)).toBe(false);
  });
});
