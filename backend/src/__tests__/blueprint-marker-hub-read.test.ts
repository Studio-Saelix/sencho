/**
 * The one machine read the person-only stack file content route admits.
 *
 * The hub reads a stack's `.blueprint.json` marker on a remote node with the
 * node credential alone, to check stack ownership and drift before it updates
 * or repairs a Blueprint there. That read is admitted; everything around it
 * stays person-only:
 *   - only the node credential on a hub background call (no forwarded role, no
 *     operator assertion);
 *   - only the exact marker path, compared as sent;
 *   - only the stack-source root (no rootId);
 *   - only the content route, never download or bulk download.
 *
 * It also pins the route table: the content row keeps its classification, and
 * no other gated row is reachable by a hub background call.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import {
  SESSION_GATED_ADMIN_ROUTES,
  adminRouteFor,
} from '../services/operatorAssertion/sessionGatedAdminRoutes';
import { isHubBackgroundRoute } from '../helpers/hubBackgroundRoutes';
import { BLUEPRINT_MARKER_FILENAME } from '../helpers/blueprintMarker';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { admitsHubBlueprintMarkerRead, isHubBlueprintMarkerRequest } from '../helpers/hubBlueprintMarkerRead';

let tmpDir: string;
let app: import('express').Express;
let db: import('../services/DatabaseService').DatabaseService;
let adminUserId: number;
let machineAuth: string;
let fullAdminToken: string;
let grantedToken: string;
let grantedTokenId: number;
let installationId: string;

let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let resetOperatorJtiStoreForTest: () => void;
let OPERATOR_ASSERTION_HEADER: string;

const MARKER_TEXT = JSON.stringify({ blueprintId: 7, revision: 3, lastApplied: 1_700_000_000_000 });
const MARKER_URL = `/api/stacks/web/files/content?path=${encodeURIComponent(BLUEPRINT_MARKER_FILENAME)}`;

function content(query: string): request.Test {
  return request(app).get(`/api/stacks/web/files/content?${query}`);
}

function assertionFor(urlPath: string, overrides: Record<string, unknown> = {}): string {
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  const material = HubOperatorKeyService.getInstance().getSigningMaterial();
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: key.instanceId,
    kid: key.kid,
    aud: installationId,
    sub: String(adminUserId),
    username: TEST_USERNAME,
    role: 'admin',
    stack_evidence: [],
    node_evidence: [],
    htm: 'GET',
    htu: urlPath,
    body_rule: 'none',
    body_sha256: null,
    idem: null,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 60,
    corr: crypto.randomUUID(),
    ...overrides,
  };
  return signOperatorAssertion(
    claims as unknown as Parameters<typeof signOperatorAssertion>[0],
    material.privateKeyPem,
  );
}

function expectSessionRefusal(res: request.Response): void {
  expect(res.status).toBe(403);
  expect(res.body.code).toBe('SESSION_REQUIRED');
  expect(res.body.content).toBeUndefined();
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
  fs.mkdirSync(path.join(stackDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx:alpine\n');
  fs.writeFileSync(path.join(stackDir, BLUEPRINT_MARKER_FILENAME), MARKER_TEXT);
  // Readable look-alikes, so a refusal below is the guard and not a missing file.
  fs.writeFileSync(path.join(stackDir, 'sub', BLUEPRINT_MARKER_FILENAME), MARKER_TEXT);
  fs.writeFileSync(path.join(stackDir, '.BLUEPRINT.JSON'), MARKER_TEXT);
  fs.writeFileSync(path.join(stackDir, '.blueprint.json.bak'), MARKER_TEXT);
  // A marker planted as a link to a file outside the compose directory.
  const outside = path.join(tmpDir, 'outside-secret.txt');
  fs.writeFileSync(outside, 'host secret');
  const linkedDir = path.join(process.env.COMPOSE_DIR!, 'linked');
  fs.mkdirSync(linkedDir, { recursive: true });
  fs.writeFileSync(path.join(linkedDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx:alpine\n');
  fs.symlinkSync(outside, path.join(linkedDir, BLUEPRINT_MARKER_FILENAME));
  // A marker planted as a link to another file inside the same stack.
  const innerDir = path.join(process.env.COMPOSE_DIR!, 'inner-link');
  fs.mkdirSync(innerDir, { recursive: true });
  fs.writeFileSync(path.join(innerDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx:alpine\n');
  fs.writeFileSync(path.join(innerDir, 'notes.txt'), 'stack-local secret');
  fs.symlinkSync('notes.txt', path.join(innerDir, BLUEPRINT_MARKER_FILENAME));
  // A marker that is a dangling link, and one that is a directory.
  const danglingDir = path.join(process.env.COMPOSE_DIR!, 'dangling-link');
  fs.mkdirSync(danglingDir, { recursive: true });
  fs.writeFileSync(path.join(danglingDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx:alpine\n');
  fs.symlinkSync('gone.json', path.join(danglingDir, BLUEPRINT_MARKER_FILENAME));
  const dirMarker = path.join(process.env.COMPOSE_DIR!, 'dir-marker');
  fs.mkdirSync(path.join(dirMarker, BLUEPRINT_MARKER_FILENAME), { recursive: true });
  fs.writeFileSync(path.join(dirMarker, 'compose.yaml'), 'services:\n  app:\n    image: nginx:alpine\n');

  ({ app } = await import('../index'));
  const { DatabaseService } = await import('../services/DatabaseService');
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;
  ({ NodeOperatorKeyring, NodeInstallationIdentity } = await import('../services/operatorAssertion/nodeIdentity'));
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ resetOperatorJtiStoreForTest } = await import('../services/operatorAssertion/jtiStore'));
  ({ OPERATOR_ASSERTION_HEADER } = await import('../services/operatorAssertion/types'));

  db = DatabaseService.getInstance();
  adminUserId = db.getUserByUsername(TEST_USERNAME)!.id;
  installationId = NodeInstallationIdentity.getInstance().getInstallationId();
  machineAuth = `Bearer ${jwt.sign({ scope: 'node_proxy', nodeId: 1 }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;

  fullAdminToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: adminUserId, name: 'marker-read-plain' });
  grantedToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: adminUserId, name: 'marker-read-granted' });
  const grantedRow = db.getActiveApiTokenByNameAndUser('marker-read-granted', adminUserId)!;
  db.setApiTokenNodeAdministration(grantedRow.id, true);
  grantedTokenId = grantedRow.id;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  resetOperatorJtiStoreForTest();
  NodeOperatorKeyring.resetForTest();
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: Date.now() - 60_000,
  });
});

describe('the hub background read of the Blueprint marker', () => {
  it('admits the node credential with no forwarded role and returns the marker unchanged', async () => {
    const res = await request(app).get(MARKER_URL).set('Authorization', machineAuth);

    expect(res.status).toBe(200);
    expect(res.body.content).toBe(MARKER_TEXT);
    expect(res.body.binary).toBe(false);
  });

  it('admits the marker name when its characters arrive percent-encoded, because the decoded path is the same name', async () => {
    const res = await content('path=%2Eblueprint%2Ejson').set('Authorization', machineAuth);

    expect(res.status).toBe(200);
    expect(res.body.content).toBe(MARKER_TEXT);
  });

  it('admits the request as the Pilot agent forwards it, with its own node credential and the hub\'s headers', async () => {
    const { PilotAgent } = await import('../pilot/agent');
    const agent = new PilotAgent({
      primaryUrl: 'http://primary.invalid',
      loopbackPort: 1,
      initialToken: 'unused',
      enrollToken: null,
      enrolling: false,
    });
    const buildLoopbackHeaders = (agent as unknown as {
      buildLoopbackHeaders: (frame: Record<string, string>) => Record<string, string>;
    }).buildLoopbackHeaders.bind(agent);
    // The hub's background marker read carries the tier and deploy provenance
    // headers and no actor role; the hub's tunnel bridge drops its own empty
    // bearer, and the agent signs the loopback hop itself.
    const frame = { 'x-sencho-tier': 'community', 'x-sencho-deploy-source': 'blueprint' };

    const admitted = await request(app).get(MARKER_URL).set(buildLoopbackHeaders(frame));
    expect(admitted.status).toBe(200);
    expect(admitted.body.content).toBe(MARKER_TEXT);

    const relayed = await request(app).get(MARKER_URL).set(buildLoopbackHeaders({ ...frame, [PROXY_ROLE_HEADER]: 'admin' }));
    expectSessionRefusal(relayed);
  });

  it('answers NOT_FOUND for a stack with no marker, which the hub reads as an absent marker', async () => {
    const res = await request(app)
      .get(`/api/stacks/not-deployed-here/files/content?path=${BLUEPRINT_MARKER_FILENAME}`)
      .set('Authorization', machineAuth);

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });
});

describe('every other caller of the marker path still needs a person', () => {
  it.each(['admin', 'viewer', 'node-admin'])('refuses the node credential with a forwarded %s role', async (role) => {
    const res = await request(app).get(MARKER_URL).set('Authorization', machineAuth).set(PROXY_ROLE_HEADER, role);
    expectSessionRefusal(res);
  });

  it('refuses the node credential with an empty forwarded role header', async () => {
    const res = await request(app).get(MARKER_URL).set('Authorization', machineAuth).set(PROXY_ROLE_HEADER, '');
    expectSessionRefusal(res);
  });

  it.each([
    ['the stack-source root id', 'rootId=stack-source'],
    ['an empty root id', 'rootId='],
    ['another root id', 'rootId=svc-app-0'],
  ])('refuses the node credential with %s', async (_name, rootQuery) => {
    const res = await content(`path=${BLUEPRINT_MARKER_FILENAME}&${rootQuery}`).set('Authorization', machineAuth);
    expectSessionRefusal(res);
  });

  it('refuses an API token', async () => {
    const res = await request(app).get(MARKER_URL).set('Authorization', `Bearer ${fullAdminToken}`);
    expectSessionRefusal(res);
  });

  it('refuses a token enabled for node administration', async () => {
    const res = await request(app).get(MARKER_URL).set('Authorization', `Bearer ${grantedToken}`);
    expectSessionRefusal(res);
  });

  it('refuses a granted token that arrives as an operator assertion on the node credential', async () => {
    const res = await request(app)
      .get(MARKER_URL)
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor(MARKER_URL, { cred: 'api_token', token_id: String(grantedTokenId) }));

    expectSessionRefusal(res);
    expect(res.body.error).toMatch(/even one an administrator has enabled/i);
  });

  it('admits a person assertion as a person, not through the machine exception', async () => {
    // The assertion clears the machine scope and the background flag, so the
    // person-session guard is what admits this hop, as it did before.
    const res = await request(app)
      .get(MARKER_URL)
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor(MARKER_URL));

    expect(res.status).toBe(200);
    expect(res.body.content).toBe(MARKER_TEXT);
  });
});

describe('the node credential reads no other path', () => {
  it.each([
    ['another stack file', 'path=compose.yaml'],
    ['no path', ''],
    ['an empty path', 'path='],
    ['a leading dot segment', 'path=./.blueprint.json'],
    ['a parent segment back to the marker', 'path=sub/../.blueprint.json'],
    ['a trailing slash', 'path=.blueprint.json/'],
    ['a leading slash', 'path=/.blueprint.json'],
    ['an upper-case variant', 'path=.BLUEPRINT.JSON'],
    ['a mixed-case variant', 'path=.Blueprint.json'],
    ['a marker-named file in a subdirectory', 'path=sub/.blueprint.json'],
    ['a percent-encoded slash to a subdirectory marker', 'path=sub%2F.blueprint.json'],
    ['a double-encoded marker name', 'path=%252Eblueprint.json'],
    ['a NUL suffix', 'path=.blueprint.json%00'],
    ['a trailing space', 'path=.blueprint.json%20'],
    ['a sibling with the marker as prefix', 'path=.blueprint.json.bak'],
    ['the name without its leading dot', 'path=blueprint.json'],
    ['the path given twice', 'path=.blueprint.json&path=.blueprint.json'],
    ['the path as an array', 'path[]=.blueprint.json'],
  ])('refuses %s', async (_name, query) => {
    const res = await content(query).set('Authorization', machineAuth);
    expectSessionRefusal(res);
  });

  it('does not follow a marker planted as a link out of the stack', async () => {
    const res = await request(app)
      .get(`/api/stacks/linked/files/content?path=${BLUEPRINT_MARKER_FILENAME}`)
      .set('Authorization', machineAuth);

    expectSessionRefusal(res);
    expect(JSON.stringify(res.body)).not.toContain('host secret');
  });

  it('does not follow a marker planted as a link to another file in the same stack', async () => {
    const res = await request(app)
      .get(`/api/stacks/inner-link/files/content?path=${BLUEPRINT_MARKER_FILENAME}`)
      .set('Authorization', machineAuth);

    expectSessionRefusal(res);
    expect(JSON.stringify(res.body)).not.toContain('stack-local secret');
  });

  it.each([
    ['a dangling link', 'dangling-link'],
    ['a directory', 'dir-marker'],
  ])('refuses a marker that is %s, so the hub reports it unreadable rather than absent', async (_name, stack) => {
    const res = await request(app)
      .get(`/api/stacks/${stack}/files/content?path=${BLUEPRINT_MARKER_FILENAME}`)
      .set('Authorization', machineAuth);

    expectSessionRefusal(res);
  });

  it('refuses a stack name the stack routes do not accept', async () => {
    const res = await request(app)
      .get(`/api/stacks/bad%20name/files/content?path=${BLUEPRINT_MARKER_FILENAME}`)
      .set('Authorization', machineAuth);

    expect(res.status).toBe(400);
    expect(res.body.content).toBeUndefined();
  });

  it.each([
    ['download', `/api/stacks/web/files/download?path=${BLUEPRINT_MARKER_FILENAME}`],
    ['bulk download', `/api/stacks/web/files/bulk-download?path=${BLUEPRINT_MARKER_FILENAME}`],
  ])('refuses the marker through %s', async (_name, url) => {
    const res = await request(app).get(url).set('Authorization', machineAuth);
    expectSessionRefusal(res);
  });
});

describe('the marker-read predicate checks each condition on its own', () => {
  // The auth middleware makes some of these imply others today; the predicate
  // must not lean on that, so each is flipped alone on an otherwise admitted request.
  const admitted = () => ({
    machineAuthScope: 'node_proxy' as const,
    hubBackgroundCall: true,
    headers: {} as Record<string, string>,
    query: {} as Record<string, string>,
  });

  it('admits the hub background read of the marker', () => {
    expect(isHubBlueprintMarkerRequest(admitted(), BLUEPRINT_MARKER_FILENAME)).toBe(true);
  });

  it('refuses a background flag without the node credential scope', () => {
    expect(isHubBlueprintMarkerRequest({ ...admitted(), machineAuthScope: undefined }, BLUEPRINT_MARKER_FILENAME)).toBe(false);
  });

  it('refuses the node credential without the background flag', () => {
    expect(isHubBlueprintMarkerRequest({ ...admitted(), hubBackgroundCall: false }, BLUEPRINT_MARKER_FILENAME)).toBe(false);
  });

  it('refuses a background flag beside a forwarded role header', () => {
    expect(isHubBlueprintMarkerRequest({ ...admitted(), headers: { [PROXY_ROLE_HEADER]: 'admin' } }, BLUEPRINT_MARKER_FILENAME)).toBe(false);
  });

  it('refuses a rootId', () => {
    expect(isHubBlueprintMarkerRequest({ ...admitted(), query: { rootId: 'stack-source' } }, BLUEPRINT_MARKER_FILENAME)).toBe(false);
  });

  it('refuses any other path', () => {
    expect(isHubBlueprintMarkerRequest(admitted(), 'compose.yaml')).toBe(false);
  });

  it('refuses a stack name that resolves outside the compose directory before touching the disk', async () => {
    const base = process.env.COMPOSE_DIR!;
    await expect(admitsHubBlueprintMarkerRead(admitted(), BLUEPRINT_MARKER_FILENAME, base, '..')).resolves.toBe(false);
    await expect(admitsHubBlueprintMarkerRead(admitted(), BLUEPRINT_MARKER_FILENAME, base, 'web')).resolves.toBe(true);
  });
});

describe('the route table around the exception', () => {
  it('keeps the content row gated, person-only and classified as an export', () => {
    const row = adminRouteFor('GET', '/stacks/web/files/content');
    expect(row).toMatchObject({
      method: 'GET',
      path: '/stacks/:stackName/files/content',
      decision: 'gated',
      guard: 'user-session',
      credential: 'person-only',
      reason: 'exports-customer-data',
    });
    expect(row?.note).toMatch(/one machine exception/i);
    for (const download of ['/stacks/web/files/download', '/stacks/web/files/bulk-download']) {
      expect(adminRouteFor('GET', download)).toMatchObject({
        decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data',
      });
      expect(adminRouteFor('GET', download)?.note).not.toMatch(/exception/i);
    }
  });

  it('names the content route as the only gated row a hub background call can reach', () => {
    // A hub background call is the only role-free node-credential request that
    // is not downgraded to viewer, so any gated row it can reach is a row where
    // a person guard stands between a hub service and its work. A new overlap must be
    // a deliberate, reviewed exception, not a side effect of a regex.
    const concrete = (pattern: string): string => pattern.replace(/:[A-Za-z]+/g, 'x1');
    const overlaps = SESSION_GATED_ADMIN_ROUTES
      .filter((entry) => {
        const originalUrl = `/api${concrete(entry.path)}`;
        const methods = entry.method === 'GET' ? ['GET', 'HEAD'] : [entry.method];
        return methods.some((method) => isHubBackgroundRoute({ method, originalUrl }));
      })
      .map((entry) => `${entry.method} ${entry.path}`);

    expect(SESSION_GATED_ADMIN_ROUTES.length).toBeGreaterThan(40);
    expect(overlaps).toEqual(['GET /stacks/:stackName/files/content']);
  });
});
