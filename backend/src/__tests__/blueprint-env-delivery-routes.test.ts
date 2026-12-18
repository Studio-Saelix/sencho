/**
 * The hub's view of a Blueprint's environment-file delivery per node, and the
 * Keys actions the Blueprint sheet runs in place: create a key on a node
 * pinned to this hub and Blueprint, import one (never over a plain hop), and
 * remove one. Remote nodes are stubbed at the HTTP seam; keys are synthetic.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import axios from 'axios';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { captureConsole, leakedFragment, oneCharacterOffKey } from './helpers/ageKeyLeak';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let viewerCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let hubInstanceIdForBlueprintKeys: typeof import('../services/gitops/hubIdentity').hubInstanceIdForBlueprintKeys;
let GitOpsStore: typeof import('../services/gitops/store').GitOpsStore;
let directApplicationFixture: typeof import('./helpers/gitopsFixtures').directApplicationFixture;
let counter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  ({ hubInstanceIdForBlueprintKeys } = await import('../services/gitops/hubIdentity'));
  ({ GitOpsStore } = await import('../services/gitops/store'));
  ({ directApplicationFixture } = await import('./helpers/gitopsFixtures'));
  adminCookie = await loginAsTestAdmin(app);
  DatabaseService.getInstance().addUser({ username: 'env-viewer', password_hash: await bcrypt.hash('viewerpass', 1), role: 'viewer' });
  const login = await request(app).post('/api/auth/login').send({ username: 'env-viewer', password: 'viewerpass' });
  const cookies = login.headers['set-cookie'] as string | string[];
  viewerCookie = Array.isArray(cookies) ? cookies[0] : cookies;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
});

function seed(apiUrl = 'https://remote.example.com:1852', opts: { gitManaged?: boolean } = {}) {
  counter += 1;
  const db = DatabaseService.getInstance();
  const nodeId = db.getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
     VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', ?, 'tok', ?)`,
  ).run(`keys-node-${counter}`, apiUrl, Date.now()).lastInsertRowid as number;
  const blueprint = db.createBlueprint({
    name: `keys-bp-${counter}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: alpine\n',
    selector: { type: 'nodes', ids: [nodeId] },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  });
  vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue({ apiUrl, apiToken: 'tok', trustedLoopback: false });
  // Every Blueprint has a GitOps application row, Git-managed or not. A
  // detached one here, so a test that adds the live Git application does not
  // collide with it.
  GitOpsStore.getInstance().insertApplication({
    ...directApplicationFixture(`app-seed-${counter}`, `src-seed-${counter}`),
    target_mode: 'inline_blueprint',
    stack_name: null,
    configured_source_stack_name: null,
    configured_repo_url: null,
    blueprint_id: blueprint.id,
    lifecycle_status: 'detached',
  });
  if (opts.gitManaged !== false) db.updateBlueprintContentOrigin(blueprint.id, 'git', `app-seed-${counter}`);
  return { nodeId, blueprint };
}

describe('Blueprint env delivery view', () => {
  it('lists each placed node with its keys, classified against this hub and Blueprint', async () => {
    const { nodeId, blueprint } = seed();
    const hub = hubInstanceIdForBlueprintKeys();
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: {
        identities: [
          { id: 'k1', recipient: 'age1here', label: null, createdAt: 1, rotatedAt: null, pin: { hubInstanceId: hub, blueprintId: blueprint.id } },
          { id: 'k2', recipient: 'age1new', label: null, createdAt: 2, rotatedAt: null, pin: null },
          { id: 'k3', recipient: 'age1other', label: null, createdAt: 3, rotatedAt: null, pin: { hubInstanceId: hub, blueprintId: blueprint.id + 1000 } },
        ],
      },
    });

    const res = await request(app).get(`/api/blueprints/${blueprint.id}/env-delivery`).set('Cookie', viewerCookie);

    expect(res.status).toBe(200);
    const node = res.body.nodes.find((entry: { nodeId: number }) => entry.nodeId === nodeId);
    expect(node.placed).toBe(true);
    expect(node.keys.map((key: { id: string; pin: string }) => [key.id, key.pin])).toEqual([
      ['k1', 'this'],
      ['k2', 'unpinned'],
      ['k3', 'other'],
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/AGE-SECRET-KEY/);
    // No accepted generation here, so there are no encrypted files to name.
    expect(res.body.encryptedFiles).toEqual([]);
  });
});

describe('Blueprint key actions on a node', () => {
  it('creates a key pinned to this hub and Blueprint', async () => {
    const { nodeId, blueprint } = seed();
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 201,
      data: { id: 'k9', recipient: 'age1made', label: null, createdAt: 1, rotatedAt: null, pin: null },
    });

    const res = await request(app).post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}`).set('Cookie', adminCookie).send({});

    expect(res.status).toBe(201);
    expect(res.body.recipient).toBe('age1made');
    const [url, body] = post.mock.calls[0] as [string, { pin: unknown }];
    expect(url).toBe(`https://remote.example.com:1852/api/stacks/${blueprint.name}/blueprint-target-keys`);
    expect(body.pin).toEqual({ hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id });
  });

  it('refuses a viewer', async () => {
    const { nodeId, blueprint } = seed();
    const res = await request(app).post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}`).set('Cookie', viewerCookie).send({});
    expect(res.status).toBe(403);
  });

  it('refuses to send an imported key over plain HTTP, whatever the trusted network mark', async () => {
    const { nodeId, blueprint } = seed('http://lan-node.example:1852');
    DatabaseService.getInstance().setNodeEnvTrustedNetwork(nodeId, true);
    const post = vi.spyOn(axios, 'post');

    const res = await request(app)
      .post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/import`)
      .set('Cookie', adminCookie)
      .send({ identity: 'AGE-SECRET-KEY-1SYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYNTHETICSYN' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('KEY_IMPORT_TLS_REQUIRED');
    expect(post).not.toHaveBeenCalled();
  });

  it('answers a mistyped key in its own words, whatever the node said, and never logs it', async () => {
    const identity = await oneCharacterOffKey();
    // A node is this same app, reached over the hub's service call.
    const nodeToken = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    const forwardToNode = async (url: string, body: unknown) => {
      const answer = await request(app).post(new URL(url).pathname).set('Authorization', `Bearer ${nodeToken}`).send(body as object);
      return { status: answer.status, data: answer.body };
    };
    // An older node quotes the parser's message, which holds the whole key.
    const olderNode = async () => ({ status: 400, data: { error: `Invalid checksum in ${identity}` } });
    const olderNodeConflict = async () => ({ status: 409, data: { error: `Refused ${identity} here` } });
    for (const nodeAnswers of [forwardToNode, olderNode, olderNodeConflict]) {
      const { nodeId, blueprint } = seed();
      vi.spyOn(axios, 'post').mockImplementation(nodeAnswers as typeof axios.post);
      const audit = vi.spyOn(DatabaseService.getInstance(), 'insertAuditLog');
      const consoleOut = captureConsole();
      try {
        const res = await request(app)
          .post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/import`)
          .set('Cookie', adminCookie)
          .send({ identity });
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(leakedFragment(JSON.stringify(res.body), identity)).toBeNull();
        expect(leakedFragment(consoleOut.text(), identity)).toBeNull();
        expect(leakedFragment(JSON.stringify(audit.mock.calls), identity)).toBeNull();
        if (nodeAnswers !== olderNodeConflict) {
          expect(res.status).toBe(400);
          expect(res.body.code).toBe('invalid_age_identity');
          expect(res.body.error).toMatch(/not a valid age key/);
        }
      } finally {
        consoleOut.restore();
        audit.mockRestore();
        vi.restoreAllMocks();
      }
    }
  });

  it('pins an imported key to this hub and Blueprint at import, on the node', async () => {
    const { nodeId, blueprint } = seed();
    const age = await import('age-encryption');
    const identity = await age.generateIdentity();
    // The node is this same app, reached over the hub's service call.
    const nodeToken = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    vi.spyOn(axios, 'post').mockImplementation((async (url: string, body: unknown) => {
      const answer = await request(app).post(new URL(url).pathname).set('Authorization', `Bearer ${nodeToken}`).send(body as object);
      return { status: answer.status, data: answer.body };
    }) as typeof axios.post);

    const res = await request(app)
      .post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/import`)
      .set('Cookie', adminCookie)
      .send({ identity });

    expect(res.status).toBe(201);
    const pin = { hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id };
    expect(res.body.pin).toEqual(pin);
    const { SopsIdentityStore } = await import('../services/gitops/sops/identityStore');
    expect(SopsIdentityStore.getInstance().listBlueprintTarget(blueprint.name).map((key) => key.pin)).toEqual([pin]);
  });

  it('names each kind of node refusal of an import in its own fixed words, never the node\'s text', async () => {
    const identity = await oneCharacterOffKey();
    const cases: Array<[unknown, string, RegExp]> = [
      [{ error: 'That is not a valid age key.', code: 'invalid_age_identity' }, 'invalid_age_identity', /not a valid age key/],
      [{ error: 'Invalid stack name' }, 'invalid_stack_name', /stack name/],
      [{ error: 'Invalid path' }, 'invalid_stack_name', /stack name/],
      [{ error: 'A key is pinned at creation or import only by the hub' }, 'pin_refused', /refused to pin/],
      [{ error: 'identity is required' }, 'identity_required', /received no key/],
      [{ error: "the disk is full" }, "import_refused", /refused the key import/],
    ];
    for (const [nodeBody, code, words] of cases) {
      const { nodeId, blueprint } = seed();
      vi.spyOn(axios, 'post').mockResolvedValue({ status: 400, data: nodeBody });
      const consoleOut = captureConsole();
      try {
        const res = await request(app)
          .post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/import`)
          .set('Cookie', adminCookie)
          .send({ identity });
        expect(res.status, code).toBe(400);
        expect(res.body.code, code).toBe(code);
        expect(res.body.error, code).toMatch(words);
        expect(leakedFragment(JSON.stringify(res.body), identity)).toBeNull();
        // The node's own text is logged for the operator, scrubbed of the key.
        expect(consoleOut.text()).toMatch(/refused a key import/);
        expect(leakedFragment(consoleOut.text(), identity)).toBeNull();
      } finally {
        consoleOut.restore();
        vi.restoreAllMocks();
      }
    }
  });

  it('undoes an import a node stored unpinned, and says so', async () => {
    const age = await import('age-encryption');
    const identity = await age.generateIdentity();
    const unpinned = { id: 'k-old', recipient: 'age1old', label: null, createdAt: 1, rotatedAt: null, pin: null };

    const { nodeId, blueprint } = seed();
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 201, data: unpinned });
    const del = vi.spyOn(axios, 'delete').mockResolvedValue({ status: 204, data: '' });
    const res = await request(app)
      .post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/import`)
      .set('Cookie', adminCookie)
      .send({ identity });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('import_pin_unsupported');
    expect(res.body.error).toMatch(/import was undone/);
    expect(del.mock.calls[0][0]).toBe(`https://remote.example.com:1852/api/stacks/${blueprint.name}/blueprint-target-keys/k-old`);
    vi.restoreAllMocks();

    const second = seed();
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 201, data: { ...unpinned, pin: { hubInstanceId: 'another-hub', blueprintId: 1 } } });
    vi.spyOn(axios, 'delete').mockResolvedValue({ status: 500, data: { error: 'boom' } });
    const stuck = await request(app)
      .post(`/api/blueprints/${second.blueprint.id}/target-keys/${second.nodeId}/import`)
      .set('Cookie', adminCookie)
      .send({ identity });
    expect(stuck.status).toBe(409);
    expect(stuck.body.code).toBe('import_pin_unsupported');
    expect(stuck.body.error).toMatch(/could not be removed/);
  });

  it('removes a key on the node', async () => {
    const { nodeId, blueprint } = seed();
    const del = vi.spyOn(axios, 'delete').mockResolvedValue({ status: 204, data: '' });

    const res = await request(app).delete(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/k1`).set('Cookie', adminCookie);

    expect(res.status).toBe(204);
    expect(del.mock.calls[0][0]).toBe(`https://remote.example.com:1852/api/stacks/${blueprint.name}/blueprint-target-keys/k1`);
  });

  it('does not offer keys on the hub node, which uses the source keys', async () => {
    const { blueprint } = seed();
    const local = NodeRegistry.getInstance().getDefaultNodeId();
    const res = await request(app).post(`/api/blueprints/${blueprint.id}/target-keys/${local}`).set('Cookie', adminCookie).send({});
    expect(res.status).toBe(400);
  });
});

describe('key actions are authorized at the target node', () => {
  async function scopedCookie(blueprintName: string, nodeId: number): Promise<string> {
    counter += 1;
    const username = `scoped-${counter}`;
    const db = DatabaseService.getInstance();
    const userId = db.addUser({ username, password_hash: await bcrypt.hash('scopedpass', 1), role: 'viewer' });
    db.addRoleAssignment({ user_id: userId, role: 'node-admin', resource_type: 'stack', resource_id: blueprintName, node_id: nodeId });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'scopedpass' });
    const cookies = login.headers['set-cookie'] as string | string[];
    return Array.isArray(cookies) ? cookies[0] : cookies;
  }

  it('lets a grant on one node act there and not on another node', async () => {
    const first = seed();
    const db = DatabaseService.getInstance();
    const otherNode = db.getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
       VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', 'https://remote.example.com:1852', 'tok', ?)`,
    ).run(`keys-other-${counter}`, Date.now()).lastInsertRowid as number;
    db.updateBlueprint(first.blueprint.id, { selector: { type: 'nodes', ids: [first.nodeId, otherNode] } });
    const cookie = await scopedCookie(first.blueprint.name, first.nodeId);
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 201, data: { id: 'k', recipient: 'age1x', label: null, createdAt: 1, rotatedAt: null, pin: null } });

    const here = await request(app).post(`/api/blueprints/${first.blueprint.id}/target-keys/${first.nodeId}`).set('Cookie', cookie).send({});
    expect(here.status).toBe(201);
    const there = await request(app).post(`/api/blueprints/${first.blueprint.id}/target-keys/${otherNode}`).set('Cookie', cookie).send({});
    expect(there.status).toBe(403);
  });

  it('refuses a node this Blueprint was never placed on', async () => {
    const { blueprint } = seed();
    const stray = DatabaseService.getInstance().getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
       VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', 'https://remote.example.com:1852', 'tok', ?)`,
    ).run(`keys-stray-${counter}`, Date.now()).lastInsertRowid as number;
    const post = vi.spyOn(axios, 'post');
    const res = await request(app).post(`/api/blueprints/${blueprint.id}/target-keys/${stray}`).set('Cookie', adminCookie).send({});
    expect(res.status).toBe(404);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('a node the Blueprint has left', () => {
  async function withdrawnNode() {
    const { nodeId, blueprint } = seed();
    const { emptyTargetRow } = await import('../services/gitops/store');
    const store = GitOpsStore.getInstance();
    const appId = `app-left-${counter}`;
    store.insertApplication({
      ...directApplicationFixture(appId, `src-left-${counter}`),
      target_mode: 'blueprint',
      stack_name: null,
      configured_source_stack_name: `src-left-${counter}`,
      blueprint_id: blueprint.id,
    });
    // The withdrawal leaves a tombstoned target row; placement no longer names the node.
    store.upsertTarget({ ...emptyTargetRow(appId, nodeId, Date.now()), target_status: 'tombstoned' });
    DatabaseService.getInstance().updateBlueprint(blueprint.id, { selector: { type: 'nodes', ids: [] } });
    return { nodeId, blueprint };
  }

  it('lists the keys the node still holds for this Blueprint and lets them be removed', async () => {
    const { nodeId, blueprint } = await withdrawnNode();
    const hub = hubInstanceIdForBlueprintKeys();
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: { identities: [{ id: 'k1', recipient: 'age1left', label: null, createdAt: 1, rotatedAt: null, pin: { hubInstanceId: hub, blueprintId: blueprint.id } }] },
    });
    const view = await request(app).get(`/api/blueprints/${blueprint.id}/env-delivery`).set('Cookie', adminCookie);
    const left = view.body.nodes.find((n: { nodeId: number }) => n.nodeId === nodeId);
    expect(left?.placed).toBe(false);
    expect(left?.keys.map((k: { id: string }) => k.id)).toEqual(['k1']);

    vi.spyOn(axios, 'delete').mockResolvedValue({ status: 204, data: '' });
    const removed = await request(app).delete(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/k1`).set('Cookie', adminCookie);
    expect(removed.status).toBe(204);
  });
});

describe('keys left by a Blueprint whose application is no longer live', () => {
  it('still lists them once the application is detached', async () => {
    const { nodeId, blueprint } = seed();
    const { emptyTargetRow } = await import('../services/gitops/store');
    const store = GitOpsStore.getInstance();
    const appId = `app-gone-${counter}`;
    store.insertApplication({
      ...directApplicationFixture(appId, `src-gone-${counter}`),
      target_mode: 'blueprint',
      stack_name: null,
      configured_source_stack_name: `src-gone-${counter}`,
      blueprint_id: blueprint.id,
      lifecycle_status: 'detached',
    });
    store.upsertTarget({ ...emptyTargetRow(appId, nodeId, Date.now()), target_status: 'tombstoned' });
    DatabaseService.getInstance().updateBlueprint(blueprint.id, { selector: { type: 'nodes', ids: [] } });
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: { identities: [{ id: 'k1', recipient: 'age1gone', label: null, createdAt: 1, rotatedAt: null, pin: { hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id } }] },
    });

    const view = await request(app).get(`/api/blueprints/${blueprint.id}/env-delivery`).set('Cookie', adminCookie);

    const left = view.body.nodes.find((n: { nodeId: number }) => n.nodeId === nodeId);
    expect(left?.keys.map((k: { id: string }) => k.id)).toEqual(['k1']);
  });

  it('asks no node for keys when an Inline Blueprint never had any', async () => {
    const { blueprint } = seed(undefined, { gitManaged: false });
    const get = vi.spyOn(axios, 'get');

    const view = await request(app).get(`/api/blueprints/${blueprint.id}/env-delivery`).set('Cookie', adminCookie);

    expect(view.status).toBe(200);
    expect(view.body).toEqual({ nodes: [], encryptedFiles: [] });
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps listing the keys it created on a node after Retire clears the application', async () => {
    const { nodeId, blueprint } = seed();
    vi.spyOn(axios, 'post').mockResolvedValue({
      status: 201,
      data: { id: 'k1', recipient: 'age1kept', label: null, createdAt: 1, rotatedAt: null, pin: null },
    });
    await request(app).post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}`).set('Cookie', adminCookie).send({}).expect(201);
    // Retire: the Blueprint is Inline again, placed nowhere, and no application names it.
    const db = DatabaseService.getInstance();
    db.updateBlueprint(blueprint.id, { selector: { type: 'nodes', ids: [] } });
    db.updateBlueprintContentOrigin(blueprint.id, 'inline', null);
    db.getDb().prepare('DELETE FROM gitops_applications WHERE blueprint_id = ?').run(blueprint.id);
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: { identities: [{ id: 'k1', recipient: 'age1kept', label: null, createdAt: 1, rotatedAt: null, pin: { hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id } }] },
    });

    const view = await request(app).get(`/api/blueprints/${blueprint.id}/env-delivery`).set('Cookie', adminCookie);
    const left = view.body.nodes.find((n: { nodeId: number }) => n.nodeId === nodeId);
    expect(left?.placed).toBe(false);
    expect(left?.keys.map((k: { id: string }) => k.id)).toEqual(['k1']);

    vi.spyOn(axios, 'delete').mockResolvedValue({ status: 204, data: '' });
    const removed = await request(app).delete(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/k1`).set('Cookie', adminCookie);
    expect(removed.status).toBe(204);
  });

  it("keeps one node's listing failure out of the other nodes' keys", async () => {
    const first = seed();
    const db = DatabaseService.getInstance();
    const secondId = db.getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
       VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', 'https://second.example.com:1852', 'tok', ?)`,
    ).run(`keys-node-second-${counter}`, Date.now()).lastInsertRowid as number;
    db.updateBlueprint(first.blueprint.id, { selector: { type: 'nodes', ids: [first.nodeId, secondId] } });
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockImplementation((id: number) => (
      { apiUrl: id === secondId ? 'https://second.example.com:1852' : 'https://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false }
    ));
    vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
      if (new URL(url).host === 'second.example.com:1852') throw new Error('connect ECONNREFUSED');
      return { status: 200, data: { identities: [{ id: 'k1', recipient: 'age1ok', label: null, createdAt: 1, rotatedAt: null, pin: null }] } };
    });

    const view = await request(app).get(`/api/blueprints/${first.blueprint.id}/env-delivery`).set('Cookie', adminCookie);

    expect(view.status).toBe(200);
    const byId = new Map(view.body.nodes.map((n: { nodeId: number }) => [n.nodeId, n]));
    expect((byId.get(first.nodeId) as { keys: Array<{ id: string }> }).keys.map((k) => k.id)).toEqual(['k1']);
    expect((byId.get(secondId) as { keysError: string | null }).keysError).toBeTruthy();
  });
});

describe('re-pinning from the hub', () => {
  it('pins a node key to this hub and Blueprint only', async () => {
    const { nodeId, blueprint } = seed();
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'k5', recipient: 'age1x', label: null, createdAt: 1, rotatedAt: null, pin: null },
    });
    const res = await request(app)
      .post(`/api/blueprints/${blueprint.id}/target-keys/${nodeId}/k5/pin`)
      .set('Cookie', adminCookie)
      .send({ hubInstanceId: 'someone-else', blueprintId: 999 });

    expect(res.status).toBe(200);
    const [url, body] = post.mock.calls[0] as [string, unknown];
    expect(url).toBe(`https://remote.example.com:1852/api/stacks/${blueprint.name}/blueprint-target-keys/k5/pin`);
    expect(body).toEqual({ hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id });
  });
});

describe('who may see the delivery view', () => {
  it('requires the node read permission', async () => {
    const { blueprint } = seed();
    counter += 1;
    const db = DatabaseService.getInstance();
    const userId = db.addUser({ username: `no-read-${counter}`, password_hash: await bcrypt.hash('pass12345', 1), role: 'viewer' });
    db.getDb().prepare('UPDATE users SET role = ? WHERE id = ?').run('deployer', userId);
    const login = await request(app).post('/api/auth/login').send({ username: `no-read-${counter}`, password: 'pass12345' });
    const cookies = login.headers['set-cookie'] as string | string[];
    const cookie = Array.isArray(cookies) ? cookies[0] : cookies;
    const res = await request(app).get(`/api/blueprints/${blueprint.id}/env-delivery`).set('Cookie', cookie);
    // A deployer holds no node:read, so it does not see recipients and file paths.
    expect(res.status).toBe(403);
  });
});
