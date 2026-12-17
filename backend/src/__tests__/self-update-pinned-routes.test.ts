/**
 * Route coverage for pinned-compose self-update: targetVersion validation,
 * synchronous preflight (409 before 202), and the safe public /api/meta pin
 * subset (imagePinKind + updateBlocked, never composeImageRef).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { buildTargetImageRef } from '../helpers/selfUpdateCompose';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { MonitorService } from '../services/MonitorService';
import SelfIdentityService from '../services/SelfIdentityService';
import { SELF_UPDATE_UNAVAILABLE_CODES, type SelfUpdateUnavailableCode } from '../helpers/selfUpdateEligibility';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;

/** Seed a dev-build availability digest recorded against `recordedImageId`
 * (defaults to the running image, which is what MonitorService writes on detection). */
function markDevBuildAvailable(db: { setSystemState(key: string, value: string): void }, recordedImageId = 'img-running') {
  vi.spyOn(SelfIdentityService.getInstance(), 'getIdentity').mockReturnValue({
    containerId: null, containerName: null, composeProjectName: null,
    imageId: 'img-running', networkNames: [], volumeNames: [],
  });
  db.setSystemState(MonitorService.SENCHO_DEV_BUILD_AVAILABLE_KEY, 'sha256:aaaa');
  db.setSystemState(MonitorService.SENCHO_DEV_BUILD_AVAILABLE_IMAGE_KEY, recordedImageId);
}

let app: import('express').Express;
let adminAuth: string;
let localNodeId: number;
let SelfUpdateService: typeof import('../services/SelfUpdateService').default;
let FleetUpdateTrackerService: typeof import('../services/FleetUpdateTrackerService').FleetUpdateTrackerService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

function mockSelfUpdateAvailable(over: {
  pinInfo?: { pinKind: 'semver' | 'floating' | 'digest' | 'unknown'; composeImageRef: string; filePath: string } | null;
  preflight?: { ok: true } | { ok: false; reason: string };
  available?: boolean;
  unavailableCode?: SelfUpdateUnavailableCode | null;
} = {}) {
  const svc = SelfUpdateService.getInstance();
  vi.spyOn(svc, 'isAvailable').mockReturnValue(over.available ?? true);
  vi.spyOn(svc, 'getUnavailableCode').mockReturnValue(over.available === false ? (over.unavailableCode ?? 'detecting') : null);
  vi.spyOn(svc, 'getPinInfo').mockResolvedValue(over.pinInfo ?? null);
  vi.spyOn(svc, 'canSelfUpdateTarget').mockResolvedValue(over.preflight ?? { ok: true });
  vi.spyOn(svc, 'triggerUpdate').mockResolvedValue(undefined);
  vi.spyOn(svc, 'getLastError').mockReturnValue(null);
}

function mockCompareTargetFetch() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify({ tag_name: 'v0.99.0' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  SelfUpdateService = (await import('../services/SelfUpdateService')).default;
  ({ FleetUpdateTrackerService } = await import('../services/FleetUpdateTrackerService'));
  ({ DatabaseService } = await import('../services/DatabaseService'));

  localNodeId = DatabaseService.getInstance().getNodes().find(n => n.type === 'local')!.id;
  adminAuth = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;
});

afterAll(() => cleanupTestDb(tmpDir));

afterEach(() => {
  vi.restoreAllMocks();
  const tracker = FleetUpdateTrackerService.getInstance();
  for (const [id] of tracker.entries()) tracker.delete(id);
});

describe('POST /api/system/update', () => {
  it('rejects hardened updates from node-proxy credentials', async () => {
    mockSelfUpdateAvailable({
      pinInfo: {
        pinKind: 'digest',
        composeImageRef: 'ghcr.io/studio-saelix/sencho-hardened@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        filePath: '/opt/sencho/docker-compose.yml',
      },
    });
    const machineAuth = `Bearer ${jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;

    const res = await request(app)
      .post('/api/system/update')
      .set('Authorization', machineAuth);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HARDENED_REMOTE_UPDATE_UNSUPPORTED');
  });

  it('returns 400 for a supplied but invalid targetVersion', async () => {
    mockSelfUpdateAvailable();

    const res = await request(app)
      .post('/api/system/update')
      .set('Authorization', adminAuth)
      .send({ targetVersion: 'not-a-version' });

    expect(res.status).toBe(400);
    expect(res.body?.error).toMatch(/invalid target version/i);
  });

  it('returns 409 when preflight blocks a digest or unknown pin', async () => {
    mockSelfUpdateAvailable({
      preflight: { ok: false, reason: 'Cannot repin digest pin.' },
    });

    const res = await request(app)
      .post('/api/system/update')
      .set('Authorization', adminAuth)
      .send({ targetVersion: '0.99.0' });

    expect(res.status).toBe(409);
    expect(res.body?.code).toBe('update_blocked');
    expect(res.body?.error).toMatch(/cannot repin/i);
  });

  it('returns 202 and schedules the update when preflight passes', async () => {
    const triggerSpy = vi.spyOn(SelfUpdateService.getInstance(), 'triggerUpdate').mockResolvedValue(undefined);
    mockSelfUpdateAvailable({ preflight: { ok: true } });

    const res = await request(app)
      .post('/api/system/update')
      .set('Authorization', adminAuth)
      .send({ targetVersion: '0.99.0' });

    expect(res.status).toBe(202);
    expect(res.body?.message).toMatch(/restart/i);
    // The route schedules triggerUpdate 500ms after responding, so poll for it.
    await vi.waitFor(() => {
      expect(triggerSpy).toHaveBeenCalledWith(expect.objectContaining({
        targetVersion: '0.99.0',
        successMarkerFile: expect.stringMatching(/image-op-success-[\w-]+\.json$/),
        successMarkerContent: expect.stringMatching(/"operationId":"[\w-]+"/),
      }));
    }, { timeout: 5_000 });
  });
});

describe('POST /api/system/image-pin-refresh', () => {
  const machineAuth = () => `Bearer ${jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;
  const refresh = (auth: string) => request(app).post('/api/system/image-pin-refresh').set('Authorization', auth);

  it('re-reads the pin fresh for an admin or the hub\'s node-proxy credential, and changes nothing else', async () => {
    mockSelfUpdateAvailable({ pinInfo: { pinKind: 'semver', composeImageRef: 'saelix/sencho:0.99.0', filePath: '/opt/sencho/docker-compose.yml' } });
    const svc = SelfUpdateService.getInstance();

    for (const auth of [adminAuth, machineAuth()]) {
      const res = await refresh(auth);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ refreshed: true });
    }
    expect(svc.getPinInfo).toHaveBeenCalledTimes(2);
    expect(svc.getPinInfo).toHaveBeenCalledWith({ fresh: true });
    expect(svc.triggerUpdate).not.toHaveBeenCalled();
  });

  it('reports refreshed false when no pin could be classified', async () => {
    mockSelfUpdateAvailable({ pinInfo: null });

    const res = await refresh(adminAuth);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ refreshed: false });
  });

  it('answers a bounded 500 when the read throws', async () => {
    mockSelfUpdateAvailable();
    vi.spyOn(SelfUpdateService.getInstance(), 'getPinInfo').mockRejectedValue(new Error('/secret/path exploded'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await refresh(adminAuth);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('/secret/path');
  });

  it('requires authentication, and the license permission: a viewer is refused and nothing is read', async () => {
    mockSelfUpdateAvailable();
    DatabaseService.getInstance().addUser({ username: 'viewer-pin-refresh', password_hash: 'unused', role: 'viewer' });
    const viewer = `Bearer ${signTestSession({ username: 'viewer-pin-refresh' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;

    const anonymous = await request(app).post('/api/system/image-pin-refresh');
    const denied = await refresh(viewer);

    expect(anonymous.status).toBe(401);
    expect(denied.status).toBe(403);
    expect(SelfUpdateService.getInstance().getPinInfo).not.toHaveBeenCalled();
  });

  it('is advertised as a capability', async () => {
    const res = await request(app).get('/api/meta');
    expect(res.body.capabilities).toContain('image-pin-refresh-v1');
  });
});

describe('GET /api/meta pin subset', () => {
  it('does not expose a raw update error with a private image reference', async () => {
    mockSelfUpdateAvailable();
    vi.spyOn(SelfUpdateService.getInstance(), 'getLastError')
      .mockReturnValue('pull private.registry.example/internal/sencho:1.0 failed');

    const res = await request(app).get('/api/meta');

    expect(res.body.updateError).toBe('update_failed');
    expect(JSON.stringify(res.body)).not.toContain('private.registry.example');
  });

  it('exposes imagePinKind, updateBlocked, and imageChannel but never composeImageRef', async () => {
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'semver', composeImageRef: 'saelix/sencho:0.93.3', filePath: '/opt/sencho/docker-compose.yml' },
    });

    const res = await request(app).get('/api/meta');

    expect(res.status).toBe(200);
    expect(res.body.imagePinKind).toBe('semver');
    expect(res.body.updateBlocked).toBe(false);
    expect(res.body.imageChannel).toBe('community');
    expect(res.body).not.toHaveProperty('composeImageRef');
    expect(res.body).not.toHaveProperty('targetImageRef');
  });

  it('omits selfUpdateUnavailable while self-update is available', async () => {
    mockSelfUpdateAvailable();

    const res = await request(app).get('/api/meta');

    expect(res.body).not.toHaveProperty('selfUpdateUnavailable');
  });

  it('serializes only bounded eligibility codes', async () => {
    for (const code of SELF_UPDATE_UNAVAILABLE_CODES) {
      mockSelfUpdateAvailable({ available: false, unavailableCode: code });

      const res = await request(app).get('/api/meta');

      expect(res.body.selfUpdateUnavailable).toBe(code);
      expect(SELF_UPDATE_UNAVAILABLE_CODES).toContain(res.body.selfUpdateUnavailable);
    }
  });

  it('reports updateBlocked=true for a digest pin', async () => {
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'digest', composeImageRef: 'ghcr.io/studio-saelix/sencho-hardened@sha256:abc', filePath: '/opt/sencho/docker-compose.yml' },
    });

    const res = await request(app).get('/api/meta');

    expect(res.body.imagePinKind).toBe('digest');
    expect(res.body.updateBlocked).toBe(true);
    expect(res.body.imageChannel).toBe('hardened');
  });
});

describe('POST /api/fleet/nodes/:nodeId/update (local preflight)', () => {
  it('returns 409 before 202 when the local pin cannot be repinned', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      preflight: { ok: false, reason: 'Blocked by digest pin.' },
    });

    const res = await request(app)
      .post(`/api/fleet/nodes/${localNodeId}/update`)
      .set('Authorization', adminAuth)
      .send({ targetVersion: '0.99.0' });

    expect(res.status).toBe(409);
    expect(res.body?.code).toBe('update_blocked');
  });
});

describe('GET /api/fleet/update-status pin projection', () => {
  it('includes compose pin fields for the local node on the authenticated route', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'semver', composeImageRef: 'saelix/sencho:0.83.0', filePath: '/opt/sencho/docker-compose.yml' },
    });

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    expect(res.status).toBe(200);
    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.imagePinKind).toBe('semver');
    expect(local.composeImageRef).toBe('saelix/sencho:0.83.0');
    expect(local.targetImageRef).toBe(buildTargetImageRef(local.composeImageRef, local.latestVersion));
    expect(local.updateBlocked).toBe(false);
  });

  it('marks the local node updateBlocked when the pin is unknown', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'unknown', composeImageRef: 'saelix/sencho:${TAG}', filePath: '/opt/sencho/docker-compose.yml' },
    });

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.updateBlocked).toBe(true);
    expect(local.updateBlockedReason).toMatch(/cannot update automatically/i);
  });

  it('marks a :dev-pinned local node as a dev image and available when the digest key is set', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'floating', composeImageRef: 'ghcr.io/studio-saelix/sencho-dev:dev', filePath: '/opt/sencho/docker-compose.yml' },
    });
    markDevBuildAvailable(DatabaseService.getInstance());

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.isDevImage).toBe(true);
    expect(local.devBuildUpdateAvailable).toBe(true);
    expect(local.updateAvailable).toBe(false);
  });

  it('does not report a digest recorded against a previous image once the container is recreated', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'floating', composeImageRef: 'ghcr.io/studio-saelix/sencho-dev:dev', filePath: '/opt/sencho/docker-compose.yml' },
    });
    markDevBuildAvailable(DatabaseService.getInstance(), 'img-before-update');

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.isDevImage).toBe(true);
    expect(local.devBuildUpdateAvailable).toBe(false);
  });

  it('does not report availability when the running image id is unknown', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'floating', composeImageRef: 'ghcr.io/studio-saelix/sencho-dev:dev', filePath: '/opt/sencho/docker-compose.yml' },
    });
    vi.spyOn(SelfIdentityService.getInstance(), 'getIdentity').mockReturnValue({
      containerId: null, containerName: null, composeProjectName: null,
      imageId: null, networkNames: [], volumeNames: [],
    });
    DatabaseService.getInstance().setSystemState(MonitorService.SENCHO_DEV_BUILD_AVAILABLE_KEY, 'sha256:aaaa');

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.devBuildUpdateAvailable).toBe(false);
  });

  it('marks a :dev-pinned local node as a dev image but not available when no digest key is set', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'floating', composeImageRef: 'ghcr.io/studio-saelix/sencho-dev:dev', filePath: '/opt/sencho/docker-compose.yml' },
    });
    DatabaseService.getInstance().setSystemState(MonitorService.SENCHO_DEV_BUILD_AVAILABLE_KEY, '');

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.isDevImage).toBe(true);
    expect(local.devBuildUpdateAvailable).toBe(false);
  });

  it('marks an immutable dev-<sha> pin as a dev image but never eligible for the dev update action', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'floating', composeImageRef: 'ghcr.io/studio-saelix/sencho-dev:dev-a1b2c3d', filePath: '/opt/sencho/docker-compose.yml' },
    });
    markDevBuildAvailable(DatabaseService.getInstance());

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.isDevImage).toBe(true);
    expect(local.devBuildUpdateAvailable).toBe(false);
  });

  it('leaves a stable-pinned local node with both dev fields false', async () => {
    mockCompareTargetFetch();
    mockSelfUpdateAvailable({
      pinInfo: { pinKind: 'semver', composeImageRef: 'saelix/sencho:0.83.0', filePath: '/opt/sencho/docker-compose.yml' },
    });
    markDevBuildAvailable(DatabaseService.getInstance());

    const res = await request(app)
      .get('/api/fleet/update-status')
      .set('Authorization', adminAuth);

    const local = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === localNodeId);
    expect(local.isDevImage).toBe(false);
    expect(local.devBuildUpdateAvailable).toBe(false);
  });
});
