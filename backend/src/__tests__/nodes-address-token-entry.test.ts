/**
 * Editing a node: a new address is saved together with the API token entered
 * for it. Driven through the routes, with the outbound calls observed.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { DatabaseService, type Node } from '../services/DatabaseService';
import { signTestSession } from './helpers/sessionToken';

/** Runs while an edit is waiting for the address lookup, then clears itself. */
const duringLookup = vi.hoisted(() => ({ run: null as null | (() => void) }));

vi.mock('../utils/outboundTarget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/outboundTarget')>();
  return {
    ...actual,
    assertSafeOutboundUrl: async (raw: string) => {
      const run = duringLookup.run;
      duringLookup.run = null;
      run?.();
      return new URL(raw);
    },
  };
});

const CURRENT = 'http://node-a.example.invalid:1852';
const NEXT = 'http://node-b.example.invalid:1852';
const nodeToken = (id: string) => jwt.sign({ scope: 'node_proxy', id }, TEST_JWT_SECRET);
const SAVED_TOKEN = nodeToken('saved');
const ENTERED_TOKEN = nodeToken('entered');

let tmpDir: string;
let app: import('express').Express;
let admin: string;
let nodeId: number;

const stored = (id = nodeId): Node => DatabaseService.getInstance().getNode(id)!;
const save = (body: Record<string, unknown>, id = nodeId) =>
  request(app).put(`/api/nodes/${id}`).set('Authorization', admin).send(body);

/** Every address the connection test called, with the token it presented. */
async function connectionTestCalls(id = nodeId): Promise<Array<{ origin: string; authorization: unknown }>> {
  const get = vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: {} });
  await request(app).post(`/api/nodes/${id}/test`).set('Authorization', admin);
  return get.mock.calls.map(([url, config]) => ({
    origin: new URL(String(url)).origin,
    authorization: (config?.headers as Record<string, unknown> | undefined)?.Authorization,
  }));
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  admin = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
});

beforeEach(() => {
  nodeId = DatabaseService.getInstance().addNode({
    name: `address-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: 'remote',
    mode: 'proxy',
    compose_dir: '/app/compose',
    is_default: false,
    api_url: CURRENT,
    api_token: SAVED_TOKEN,
  });
});

afterEach(() => {
  duringLookup.run = null;
  vi.restoreAllMocks();
  DatabaseService.getInstance().deleteNode(nodeId);
});

afterAll(() => cleanupTestDb(tmpDir));

describe('PUT /api/nodes/:id with a new address', () => {
  it.each([
    ['no token', {}],
    ['an empty token', { api_token: '' }],
    ['a blank token', { api_token: '   ' }],
    ['a null token', { api_token: null }],
  ])('asks for the API token with %s and changes nothing', async (_label, token) => {
    const before = stored();
    const res = await save({ name: 'moved', compose_dir: '/srv/moved', is_default: true, api_url: NEXT, ...token });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NODE_TOKEN_REQUIRED');
    expect(res.body.error).toMatch(/API token/);
    expect(stored()).toEqual(before);
    const calls = await connectionTestCalls();
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls.map((call) => call.origin))).toEqual(new Set([CURRENT]));
  });

  it('uses the entered token at the new address', async () => {
    expect((await save({ api_url: NEXT, api_token: ENTERED_TOKEN })).status).toBe(200);
    expect(stored()).toMatchObject({ api_url: NEXT, api_token: ENTERED_TOKEN });
    const calls = await connectionTestCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toEqual({ origin: NEXT, authorization: `Bearer ${ENTERED_TOKEN}` });
  });

  it('accepts the same token when it is entered again', async () => {
    expect((await save({ api_url: NEXT, api_token: SAVED_TOKEN })).status).toBe(200);
    expect(stored()).toMatchObject({ api_url: NEXT, api_token: SAVED_TOKEN });
  });

  it.each([
    ['another scheme', 'https://node-a.example.invalid:1852'],
    ['another port', 'http://node-a.example.invalid:1853'],
    ['the default port', 'http://node-a.example.invalid'],
    ['another path', 'http://node-a.example.invalid:1852/other'],
    ['a user name', 'http://someone@node-a.example.invalid:1852'],
    ['the current address as a user name', 'http://node-a.example.invalid:1852@node-b.example.invalid'],
    ['a query', 'http://node-a.example.invalid:1852/?to=b'],
    ['a fragment', 'http://node-a.example.invalid:1852/#b'],
    ['a trailing dot on the host', 'http://node-a.example.invalid.:1852'],
    ['a subdomain', 'http://x.node-a.example.invalid:1852'],
  ])('treats %s as a new address', async (_label, api_url) => {
    const res = await save({ api_url });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NODE_TOKEN_REQUIRED');
    expect(stored().api_url).toBe(CURRENT);
  });

  it('refuses an address that is not text', async () => {
    const res = await save({ api_url: [NEXT] });
    expect(res.status).toBe(400);
    expect(stored().api_url).toBe(CURRENT);
  });

  it('decides on the node as it is when the edit is saved', async () => {
    const db = DatabaseService.getInstance();
    db.updateNode(nodeId, { api_url: NEXT, api_token: ENTERED_TOKEN });
    // The node returns to its first address, with that address's token, while
    // an edit that saw the other address is still being checked.
    duringLookup.run = () => db.updateNode(nodeId, { api_url: CURRENT, api_token: SAVED_TOKEN });

    const res = await save({ api_url: NEXT });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NODE_TOKEN_REQUIRED');
    expect(stored()).toMatchObject({ api_url: CURRENT, api_token: SAVED_TOKEN });
  });
});

describe('PUT /api/nodes/:id with the same address', () => {
  it('saves other fields without a token', async () => {
    expect((await save({ compose_dir: '/srv/stacks', api_url: CURRENT })).status).toBe(200);
    expect(stored()).toMatchObject({ compose_dir: '/srv/stacks', api_url: CURRENT, api_token: SAVED_TOKEN });
  });

  it.each([
    ['a trailing slash', `${CURRENT}/`],
    ['another letter case', 'HTTP://Node-A.Example.Invalid:1852'],
    ['spaces around it', `  ${CURRENT}  `],
  ])('needs no token for %s, and saves the plain form', async (_label, api_url) => {
    expect((await save({ api_url })).status).toBe(200);
    expect(stored()).toMatchObject({ api_url: CURRENT, api_token: SAVED_TOKEN });
  });

  it('needs no token when the default port is written out', async () => {
    DatabaseService.getInstance().updateNode(nodeId, { api_url: 'https://node-a.example.invalid' });
    expect((await save({ api_url: 'https://node-a.example.invalid:443/' })).status).toBe(200);
    expect(stored().api_url).toBe('https://node-a.example.invalid');
  });

  it('keeps an untouched address exactly as it was saved', async () => {
    const legacy = 'http://Node-A.example.invalid:1852/';
    DatabaseService.getInstance().updateNode(nodeId, { api_url: legacy });
    expect((await save({ name: `${stored().name}-renamed`, api_url: legacy })).status).toBe(200);
    expect(stored().api_url).toBe(legacy);
  });
});

describe('PUT /api/nodes/:id across modes and node types', () => {
  it('switches to Pilot Agent without a token, and needs one for an address afterwards', async () => {
    expect((await save({ mode: 'pilot_agent', api_url: '', compose_dir: '/opt/docker/sencho' })).status).toBe(200);
    expect(stored()).toMatchObject({ mode: 'pilot_agent', api_url: '' });

    const back = await save({ mode: 'proxy', api_url: NEXT });
    expect(back.status).toBe(400);
    expect(back.body.code).toBe('NODE_TOKEN_REQUIRED');
    expect(stored()).toMatchObject({ mode: 'pilot_agent', api_url: '' });

    expect((await save({ mode: 'proxy', api_url: NEXT, api_token: ENTERED_TOKEN })).status).toBe(200);
    expect(stored()).toMatchObject({ mode: 'proxy', api_url: NEXT, api_token: ENTERED_TOKEN });
  });

  it('needs the token for an address given while the node is in Pilot Agent mode', async () => {
    const res = await save({ mode: 'pilot_agent', api_url: NEXT, compose_dir: '/opt/docker/sencho' });
    expect(res.body.code).toBe('NODE_TOKEN_REQUIRED');
    expect(stored()).toMatchObject({ mode: 'proxy', api_url: CURRENT });
  });

  it('saves an ordinary edit of a Pilot node', async () => {
    const created = await request(app).post('/api/nodes').set('Authorization', admin)
      .send({ name: 'address-pilot', type: 'remote', mode: 'pilot_agent' });
    const id = created.body.id as number;
    const res = await save({
      name: 'address-pilot-renamed', type: 'remote', mode: 'pilot_agent', api_url: '',
      compose_dir: '/opt/docker/sencho', is_default: false,
    }, id);
    expect(res.status).toBe(200);
    expect(stored(id).name).toBe('address-pilot-renamed');
    DatabaseService.getInstance().deleteNode(id);
  });

  it('saves an ordinary edit of the local node', async () => {
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    const res = await save({
      name: local.name, type: 'local', mode: 'proxy', api_url: '',
      compose_dir: local.compose_dir, is_default: local.is_default,
    }, local.id);
    expect(res.status).toBe(200);
  });
});
