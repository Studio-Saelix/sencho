/**
 * Slice A route authorization and confidentiality. The pin block is a hub
 * read-only rendering: a local user session with `node:manage` may read it, an
 * API token or machine credential may not, and only a remote Pilot node has a
 * block. A plain request is marked as not confidential.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import path from 'path';
import {
  setupTestDb,
  cleanupTestDb,
  loginAsTestAdmin,
  TEST_USERNAME,
  TEST_JWT_SECRET,
} from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import {
  OPERATOR_PIN_PLAIN_HTTP_WARNING,
  assessOperatorPinRequest,
  isLoopbackAddress,
} from '../helpers/operatorPinBlock';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let resetTrustedProxyBlockListCache: typeof import('../helpers/trustedProxyCidrs').resetTrustedProxyBlockListCache;
let adminCookie: string;
let apiToken: string;
let machineToken: string;
let viewerToken: string;
let remotePilotId: number;
let remoteProxyId: number;
let localNodeId: number;

const ORIGINAL_TRUSTED_PROXY = process.env.SENCHO_TRUSTED_PROXY_CIDRS;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ resetTrustedProxyBlockListCache } = await import('../helpers/trustedProxyCidrs'));
  const db = DatabaseService.getInstance();
  const admin = db.getUserByUsername(TEST_USERNAME)!;
  apiToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: admin.id });
  machineToken = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET);
  const bcrypt = (await import('bcrypt')).default;
  const viewerId = db.addUser({
    username: 'pin-route-viewer',
    password_hash: await bcrypt.hash('viewer-password', 1),
    role: 'viewer',
  });
  const viewer = db.getUser(viewerId)!;
  viewerToken = signTestSession(
    { username: viewer.username, role: viewer.role, tv: viewer.token_version },
    TEST_JWT_SECRET,
  );
  adminCookie = await loginAsTestAdmin(app);
  localNodeId = db.getNodes().find((node) => node.type === 'local')!.id;
  remotePilotId = db.addNode({
    name: 'pin-route-pilot',
    type: 'remote',
    mode: 'pilot_agent',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: '',
    api_token: '',
  });
  remoteProxyId = db.addNode({
    name: 'pin-route-proxy',
    type: 'remote',
    mode: 'proxy',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: 'https://proxy.example.invalid',
    api_token: 'proxy-token',
  });
});

afterAll(() => cleanupTestDb(tmpDir));

afterEach(() => {
  if (ORIGINAL_TRUSTED_PROXY === undefined) delete process.env.SENCHO_TRUSTED_PROXY_CIDRS;
  else process.env.SENCHO_TRUSTED_PROXY_CIDRS = ORIGINAL_TRUSTED_PROXY;
  resetTrustedProxyBlockListCache();
});

describe('pin block authorization', () => {
  it('refuses an unauthenticated request', async () => {
    const res = await request(app).get(`/api/nodes/${remotePilotId}/operator-pin`);
    expect(res.status).toBe(401);
  });

  it('refuses an API token', async () => {
    const res = await request(app)
      .get(`/api/nodes/${remotePilotId}/operator-pin`)
      .set('Authorization', `Bearer ${apiToken}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SCOPE_DENIED');
  });

  it('refuses a machine credential', async () => {
    const res = await request(app)
      .get(`/api/nodes/${remotePilotId}/operator-pin`)
      .set('Authorization', `Bearer ${machineToken}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('LOCAL_SESSION_REQUIRED');
  });

  it('refuses a local session without node:manage', async () => {
    const res = await request(app)
      .get(`/api/nodes/${remotePilotId}/operator-pin`)
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(res.status).toBe(403);
  });

  it('returns 404 for the local node', async () => {
    const res = await request(app)
      .get(`/api/nodes/${localNodeId}/operator-pin`)
      .set('Cookie', adminCookie);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NODE_PIN_NOT_PILOT');
    expect(res.body.reason).toBe('local_node');
  });

  it('returns 404 for a proxy node', async () => {
    const res = await request(app)
      .get(`/api/nodes/${remoteProxyId}/operator-pin`)
      .set('Cookie', adminCookie);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NODE_PIN_NOT_PILOT');
    expect(res.body.reason).toBe('proxy_node');
  });
});

describe('pin block confidentiality', () => {
  it('treats loopback as confidential even over plain HTTP', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(assessOperatorPinRequest({
      socketEncrypted: false,
      peerAddress: '127.0.0.1',
    })).toEqual({ confidentialRequest: true, warning: null });
  });

  it('warns on a plain request from another host', () => {
    const result = assessOperatorPinRequest({
      socketEncrypted: false,
      forwardedProto: 'http',
      peerAddress: '203.0.113.10',
    });
    expect(result.confidentialRequest).toBe(false);
    expect(result.warning).toBe(OPERATOR_PIN_PLAIN_HTTP_WARNING);
    expect(result.warning).toContain('plain HTTP hub page is not a trust anchor');
  });

  it('does not trust an https forwarded header from an unconfigured peer', () => {
    const result = assessOperatorPinRequest({
      socketEncrypted: false,
      forwardedProto: 'https',
      peerAddress: '203.0.113.10',
    });
    expect(result.confidentialRequest).toBe(false);
  });

  it('trusts https from a configured TLS proxy', () => {
    process.env.SENCHO_TRUSTED_PROXY_CIDRS = '10.0.0.0/8';
    resetTrustedProxyBlockListCache();
    const result = assessOperatorPinRequest({
      socketEncrypted: false,
      forwardedProto: 'https',
      peerAddress: '10.0.0.5',
    });
    expect(result).toEqual({ confidentialRequest: true, warning: null });
  });

  it('treats a direct TLS socket as confidential', () => {
    expect(assessOperatorPinRequest({
      socketEncrypted: true,
      peerAddress: '203.0.113.10',
    })).toEqual({ confidentialRequest: true, warning: null });
  });
});
