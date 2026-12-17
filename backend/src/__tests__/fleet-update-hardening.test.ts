/**
 * Hardening coverage for the fleet node self-update flow:
 *   - GET /api/fleet/update-status terminal resolution: hard timeout, early-fail,
 *     the version-change and process-restart completion signals, and the tightened
 *     offline-then-online rule (a bounce on the same version with an unchanged,
 *     known process start time must NOT be reported as completed).
 *   - The failure-class terminal transitions emit an operator-visible WARN.
 *   - POST /api/fleet/nodes/:id/update concurrency guard (409).
 *   - Unreachable nodes: a proxy node with no target or a failed poll reports
 *     online=false and no update available, an in-flight update stays visible, and
 *     a failed poll of the local row leaves it online with its version.
 *   - Authorization: both DELETE clear routes require admin.
 *   - The forced-recheck throttle on DELETE /update-status?recheck=true.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { RemoteMeta } from '../services/CapabilityRegistry';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { CacheService } from '../services/CacheService';
import * as versionCheck from '../utils/version-check';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let adminAuth: string;
let viewerAuth: string;
let proxyNodeId: number;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let FleetUpdateTrackerService: typeof import('../services/FleetUpdateTrackerService').FleetUpdateTrackerService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let SelfUpdateService: typeof import('../services/SelfUpdateService').default;
let UPDATE_TIMEOUT_MS: number;
let localNodeId: number;

// Recent enough to clear neither the early-fail (3 min) nor the timeout (5 min).
const RECENT_MS = 30_000;
// Past the early-fail heuristic but inside the hard timeout window.
const EARLY_FAIL_ELAPSED_MS = 240_000;

const ONLINE = (over: Partial<RemoteMeta> = {}): RemoteMeta => ({
  version: '0.83.0',
  capabilities: ['stacks', 'self-update'],
  startedAt: 1,
  updateError: null,
  online: true,
  imagePinKind: null,
  updateBlocked: false,
  imageChannel: null,
  ...over,
});

function mockMeta(meta: RemoteMeta) {
  vi.spyOn(NodeRegistry.getInstance(), 'fetchMetaForNode').mockResolvedValue(meta);
}

function mockTarget() {
  vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockImplementation((id: number) =>
    id === proxyNodeId ? { apiUrl: 'http://192.168.1.99:1852', apiToken: 'proxy-token', trustedLoopback: false } : null,
  );
}

// getCompareTarget hits GitHub; pin it to a version above the node's so the
// node reads as outdated and never trips signal 4 unintentionally.
function mockCompareTargetFetch() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify({ tag_name: 'v0.99.0' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

function setTracker(over: Partial<import('../services/FleetUpdateTrackerService').UpdateTracker>, nodeId = proxyNodeId) {
  FleetUpdateTrackerService.getInstance().set(nodeId, {
    status: 'updating',
    startedAt: Date.now() - RECENT_MS,
    previousVersion: '0.83.0',
    previousProcessStart: 1,
    wasOffline: false,
    operationKind: 'update',
    ...over,
  });
}

async function getStatus(nodeId = proxyNodeId): Promise<number | null | undefined> {
  const res = await request(app).get('/api/fleet/update-status').set('Authorization', adminAuth);
  expect(res.status).toBe(200);
  return res.body.nodes.find((n: { nodeId: number }) => n.nodeId === nodeId)?.updateStatus;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  const trackerMod = await import('../services/FleetUpdateTrackerService');
  FleetUpdateTrackerService = trackerMod.FleetUpdateTrackerService;
  UPDATE_TIMEOUT_MS = trackerMod.UPDATE_TIMEOUT_MS;
  ({ DatabaseService } = await import('../services/DatabaseService'));
  SelfUpdateService = (await import('../services/SelfUpdateService')).default;

  const db = DatabaseService.getInstance();
  localNodeId = db.getNodes().find(n => n.type === 'local')!.id;
  proxyNodeId = db.addNode({
    name: 'proxy-hardening-test',
    type: 'remote',
    mode: 'proxy',
    compose_dir: '/tmp',
    is_default: false,
    api_url: 'http://192.168.1.99:1852',
    api_token: 'proxy-token',
  });
  db.addUser({ username: 'viewer-hardening-test', password_hash: 'unused', role: 'viewer' });

  adminAuth = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;
  viewerAuth = `Bearer ${signTestSession({ username: 'viewer-hardening-test' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;
});

afterAll(() => cleanupTestDb(tmpDir));

afterEach(() => {
  vi.restoreAllMocks();
  const tracker = FleetUpdateTrackerService.getInstance();
  for (const [id] of tracker.entries()) tracker.delete(id);
});

describe('GET /api/fleet/update-status terminal resolution', () => {
  it('times out an in-flight tracker past the hard ceiling and warns', async () => {
    mockTarget();
    mockCompareTargetFetch();
    mockMeta(ONLINE());
    const warnSpy = vi.spyOn(console, 'warn');
    setTracker({ startedAt: Date.now() - (UPDATE_TIMEOUT_MS + 1_000) });

    expect(await getStatus()).toBe('timeout');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Node update timeout'));
  });

  it('fails via the early-fail heuristic when the node stays online and unchanged, and warns', async () => {
    mockTarget();
    mockCompareTargetFetch();
    mockMeta(ONLINE()); // version unchanged, startedAt unchanged
    const warnSpy = vi.spyOn(console, 'warn');
    setTracker({ startedAt: Date.now() - EARLY_FAIL_ELAPSED_MS });

    expect(await getStatus()).toBe('failed');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Node update failed'));
  });

  it('completes via signal 1 when the remote version changed, without warning', async () => {
    mockTarget();
    mockCompareTargetFetch();
    mockMeta(ONLINE({ version: '0.99.0', startedAt: 1 }));
    const warnSpy = vi.spyOn(console, 'warn');
    setTracker({ previousVersion: '0.83.0' });

    expect(await getStatus()).toBe('completed');
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Node update'));
  });

  it('completes via signal 2 when the remote process restarted (startedAt changed)', async () => {
    mockTarget();
    mockCompareTargetFetch();
    mockMeta(ONLINE({ version: '0.83.0', startedAt: 2 })); // same version, new process start
    setTracker({ previousProcessStart: 1 });

    expect(await getStatus()).toBe('completed');
  });

  it('does NOT complete a same-version bounce when the process start time is unchanged', async () => {
    mockTarget();
    mockCompareTargetFetch();
    // Bounced offline then back, but same version AND same (known) process start:
    // the process never actually restarted, so this is a blip, not a completed update.
    mockMeta(ONLINE({ version: '0.83.0', startedAt: 1 }));
    setTracker({ wasOffline: true, previousProcessStart: 1 });

    expect(await getStatus()).toBe('updating');
  });

  it('does NOT complete when the remote version is momentarily unavailable (null) on an unchanged process', async () => {
    mockTarget();
    mockCompareTargetFetch();
    // /api/meta briefly omits or mangles the version (online, but version null)
    // with no process restart: this is not a version change and must not complete.
    mockMeta(ONLINE({ version: null, startedAt: 1 }));
    setTracker({ previousVersion: '0.83.0', previousProcessStart: 1, wasOffline: false });

    expect(await getStatus()).toBe('updating');
  });

  it('completes an offline->online bounce when the process start time is unavailable', async () => {
    mockTarget();
    mockCompareTargetFetch();
    // No startedAt reported by the remote: offline->online is the only restart
    // evidence available, so signal 3 remains a valid completion fallback.
    mockMeta(ONLINE({ version: '0.83.0', startedAt: null }));
    setTracker({ wasOffline: true, previousProcessStart: null });

    expect(await getStatus()).toBe('completed');
  });

  it('fails a local-node update via the early-fail heuristic and warns', async () => {
    // The local node reads its own version, never fetchMetaForNode; with no
    // recorded self-update error it resolves through the early-fail heuristic.
    mockCompareTargetFetch();
    vi.spyOn(SelfUpdateService.getInstance(), 'getLastError').mockReturnValue(null);
    const warnSpy = vi.spyOn(console, 'warn');
    setTracker({ startedAt: Date.now() - EARLY_FAIL_ELAPSED_MS }, localNodeId);

    expect(await getStatus(localNodeId)).toBe('failed');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Node update failed'));
  });
});

describe('GET /api/fleet/update-status unreachable nodes', () => {
  async function getRows(): Promise<Array<Record<string, unknown>>> {
    const res = await request(app).get('/api/fleet/update-status').set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    return res.body.nodes;
  }

  it('reports a proxy node with no reachable target as offline with no update claimed', async () => {
    mockCompareTargetFetch();
    // fetchMetaForNode stays real: with no proxy target it returns OFFLINE_META.
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue(null);

    const rows = await getRows();
    const row = rows.find(n => n.nodeId === proxyNodeId)!;
    expect(row.online).toBe(false);
    expect(row.updateAvailable).toBe(false);
    expect(row.version).toBeNull();
    expect(rows.find(n => n.nodeId === localNodeId)!.online).toBe(true);
  });

  it('keeps a failed poll as an offline row with no update claimed, and still returns the other nodes', async () => {
    mockCompareTargetFetch();
    vi.spyOn(NodeRegistry.getInstance(), 'fetchMetaForNode').mockRejectedValue(new Error('probe blew up'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const rows = await getRows();
    const row = rows.find(n => n.nodeId === proxyNodeId)!;
    expect(row.online).toBe(false);
    expect(row.updateAvailable).toBe(false);
    expect(row.updateStatus).toBeNull();
    expect(rows.find(n => n.nodeId === localNodeId)!.online).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Update-status poll failed'), expect.any(Error));
  });

  it('keeps the local row online with its version and update result when only its own poll fails', async () => {
    // Pin the compare target above the gateway so the update result is a real
    // comparison, not the gateway-versus-itself fallback.
    vi.spyOn(versionCheck, 'getLatestVersion').mockResolvedValue('99.0.0');
    mockMeta(ONLINE());
    const baseline = (await getRows()).find(n => n.nodeId === localNodeId)!;
    expect(baseline.online).toBe(true);
    expect(baseline.updateAvailable).toBe(true);

    // The gateway is serving this request, so a throw while reading its pin
    // state must not turn the local row into a node that is offline or unread.
    vi.spyOn(SelfUpdateService.getInstance(), 'getPinInfo').mockRejectedValue(new Error('pin read failed'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const rows = await getRows();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Update-status poll failed for node'), expect.any(Error));
    const local = rows.find(n => n.nodeId === localNodeId)!;
    expect(local.online).toBe(true);
    expect(local.version).not.toBeNull();
    expect(local.version).toBe(baseline.version);
    expect(local.updateAvailable).toBe(true);
    expect(rows.find(n => n.nodeId === proxyNodeId)!.online).toBe(true);
  });

  it('keeps a skipped version skipped on the local row when only its own poll fails', async () => {
    vi.spyOn(versionCheck, 'getLatestVersion').mockResolvedValue('99.0.0');
    mockMeta(ONLINE());
    const db = DatabaseService.getInstance();
    db.setNodeUpdateSkip(localNodeId, '99.0.0', TEST_USERNAME);
    try {
      const baseline = (await getRows()).find(n => n.nodeId === localNodeId)!;
      expect(baseline.skipActive).toBe(true);
      expect(baseline.updateAvailable).toBe(false);

      vi.spyOn(SelfUpdateService.getInstance(), 'getPinInfo').mockRejectedValue(new Error('pin read failed'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const local = (await getRows()).find(n => n.nodeId === localNodeId)!;
      expect(local.online).toBe(true);
      expect(local.skipActive).toBe(true);
      expect(local.skippedVersion).toBe('99.0.0');
      expect(local.updateAvailable).toBe(false);
    } finally {
      db.deleteNodeUpdateSkip(localNodeId);
    }
  });

  it('keeps an in-flight update visible while the node is unreachable', async () => {
    mockTarget();
    mockCompareTargetFetch();
    // The node restarts mid-update, so its meta is unreachable: the tracker
    // keeps reporting the update, and no update is claimed for the unreachable node.
    mockMeta({ ...ONLINE(), version: null, startedAt: null, capabilities: [], online: false });
    setTracker({ startedAt: Date.now() - RECENT_MS });

    const row = (await getRows()).find(n => n.nodeId === proxyNodeId)!;
    expect(row.updateStatus).toBe('updating');
    expect(row.online).toBe(false);
    expect(row.updateAvailable).toBe(false);
  });
});

describe('POST /api/fleet/nodes/:id/update concurrency', () => {
  it('returns 409 when an update is already in progress for the node', async () => {
    setTracker({ startedAt: Date.now() - RECENT_MS });

    const res = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/update`)
      .set('Authorization', adminAuth);

    expect(res.status).toBe(409);
    expect(res.body?.error).toMatch(/already in progress/i);
  });

  it('preserves a typed remote update failure in the response and tracker', async () => {
    mockTarget();
    mockMeta(ONLINE());
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      try {
        if (new URL(String(input)).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch {
        // Non-URL fetch inputs fall through to the remote-update mock.
      }
      return new Response(JSON.stringify({
        error: 'Hardened Build updates require a signed-in admin on that node.',
        code: 'HARDENED_REMOTE_UPDATE_UNSUPPORTED',
      }), { status: 403 });
    });

    const res = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/update`)
      .set('Authorization', adminAuth);

    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      error: 'Hardened Build updates require a signed-in admin on that node.',
      code: 'HARDENED_REMOTE_UPDATE_UNSUPPORTED',
    });
    expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)?.code)
      .toBe('HARDENED_REMOTE_UPDATE_UNSUPPORTED');
  });
});


describe('POST /api/fleet/nodes/:id/update hardened digest pin', () => {
  it('still POSTs when updateBlocked and imageChannel is hardened', async () => {
    mockTarget();
    mockMeta(ONLINE({ updateBlocked: true, imageChannel: 'hardened', imagePinKind: 'digest' }));
    let remoteUpdateCalled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      try {
        if (new URL(String(input)).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch {
        // Non-URL fetch inputs fall through to the remote-update mock.
      }
      remoteUpdateCalled = true;
      return new Response(JSON.stringify({
        error: 'Hardened Build updates require a signed-in admin on that node.',
        code: 'HARDENED_REMOTE_UPDATE_UNSUPPORTED',
      }), { status: 403 });
    });

    const res = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/update`)
      .set('Authorization', adminAuth);

    expect(remoteUpdateCalled).toBe(true);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      error: 'Hardened Build updates require a signed-in admin on that node.',
      code: 'HARDENED_REMOTE_UPDATE_UNSUPPORTED',
    });
    expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)?.code)
      .toBe('HARDENED_REMOTE_UPDATE_UNSUPPORTED');
  });
});

describe('a remote whose cached pin classification says the update is blocked', () => {
  // The Fleet UI hides Update on the same flag, so the hub must refuse it too:
  // the two stay in step, and a Recheck is what refreshes the flag.
  const staleBlocked = () =>
    mockMeta(ONLINE({ updateBlocked: true, imagePinKind: 'digest', imageChannel: 'community' }));
  const updateRemote = () => request(app).post(`/api/fleet/nodes/${proxyNodeId}/update`).set('Authorization', adminAuth);
  const updateAll = () => request(app).post('/api/fleet/update-all').set('Authorization', adminAuth);

  function spyOnRemoteUpdateCalls(): () => number {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      try {
        if (new URL(String(input)).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch { /* a non-URL input is not the release lookup */ }
      return new Response(JSON.stringify({ message: 'ok' }), { status: 202 });
    });
    return () => fetchSpy.mock.calls.filter(call => String(call[0]).endsWith('/api/system/update')).length;
  }

  it('is refused by a single Update with the pin reason, without calling the node', async () => {
    mockTarget();
    staleBlocked();
    const updateCalls = spyOnRemoteUpdateCalls();

    const res = await updateRemote();

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.stringContaining('pins its Sencho image to a digest'), code: 'update_blocked' });
    expect(updateCalls()).toBe(0);
  });

  it('is skipped by update-all, without calling the node', async () => {
    mockTarget();
    staleBlocked();
    const updateCalls = spyOnRemoteUpdateCalls();

    const res = await updateAll();

    expect(res.body).toEqual({ updating: [], skipped: ['proxy-hardening-test'], failed: [] });
    expect(updateCalls()).toBe(0);
  });

  it('keeps a hardened peer reachable, so its own typed refusal comes back', async () => {
    mockTarget();
    mockMeta(ONLINE({ updateBlocked: true, imagePinKind: 'digest', imageChannel: 'hardened' }));
    const updateCalls = spyOnRemoteUpdateCalls();

    const res = await updateAll();

    expect(res.body.skipped).toEqual([]);
    expect(updateCalls()).toBe(1);
  });

  it('records a node refusal for any other reason as a failure, on a single Update and on update-all', async () => {
    mockTarget();
    mockMeta(ONLINE({ updateBlocked: false, imagePinKind: 'semver', imageChannel: 'community' }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      try {
        if (new URL(String(input)).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch { /* a non-URL input is not the release lookup */ }
      return new Response(JSON.stringify({ error: 'Could not read the Sencho compose file.', code: 'update_blocked' }), { status: 409 });
    });

    const single = await updateRemote();
    expect(single.status).toBe(502);
    expect(single.body).toEqual({ error: 'Could not read the Sencho compose file.', code: 'update_blocked' });
    expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)?.status).toBe('failed');

    FleetUpdateTrackerService.getInstance().delete(proxyNodeId);
    const all = await updateAll();
    expect(all.body.failed).toEqual([expect.objectContaining({ nodeId: proxyNodeId, code: 'update_blocked' })]);
    expect(all.body.skipped).toEqual([]);
  });
});

describe('POST /api/fleet/update-all typed failures', () => {
  it('reports remote rejections as failed instead of skipped', async () => {
    mockTarget();
    mockMeta(ONLINE());
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      try {
        if (new URL(String(input)).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch {
        // Non-URL fetch inputs fall through to the remote-update mock.
      }
      return new Response(JSON.stringify({
        error: 'Hardened Build updates require a signed-in admin on that node.',
        code: 'HARDENED_REMOTE_UPDATE_UNSUPPORTED',
      }), { status: 403 });
    });

    const res = await request(app)
      .post('/api/fleet/update-all')
      .set('Authorization', adminAuth);

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      updating: [],
      skipped: [],
      failed: [{
        nodeId: proxyNodeId,
        name: 'proxy-hardening-test',
        code: 'HARDENED_REMOTE_UPDATE_UNSUPPORTED',
        error: 'Hardened Build updates require a signed-in admin on that node.',
      }],
    });
  });
});

describe('clear-route authorization', () => {
  it('rejects DELETE /nodes/:id/update-status for a non-admin', async () => {
    const res = await request(app)
      .delete(`/api/fleet/nodes/${proxyNodeId}/update-status`)
      .set('Authorization', viewerAuth);
    expect(res.status).toBe(403);
  });

  it('rejects DELETE /update-status for a non-admin', async () => {
    const res = await request(app)
      .delete('/api/fleet/update-status?recheck=true')
      .set('Authorization', viewerAuth);
    expect(res.status).toBe(403);
  });

  it('allows DELETE /nodes/:id/update-status for an admin and clears the tracker', async () => {
    setTracker({ status: 'failed', error: 'boom', startedAt: Date.now() - RECENT_MS });
    const res = await request(app)
      .delete(`/api/fleet/nodes/${proxyNodeId}/update-status`)
      .set('Authorization', adminAuth);
    expect(res.status).toBe(204);
    expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)).toBeUndefined();
  });
});

describe('forced-recheck throttle', () => {
  it('forces the latest-version refresh once, then throttles within the cooldown', async () => {
    // Reset the module-scope throttle clock so this assertion does not depend on
    // whether an earlier test happened to force a recheck first.
    const { _resetForcedRecheckThrottleForTests } = await import('../routes/fleet');
    _resetForcedRecheckThrottleForTests();
    mockCompareTargetFetch();
    const invalidateSpy = vi.spyOn(CacheService.getInstance(), 'invalidate');

    const first = await request(app)
      .delete('/api/fleet/update-status?recheck=true')
      .set('Authorization', adminAuth);
    expect(first.status).toBe(200);
    expect(first.body.rechecked).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith('latest-version-info');

    invalidateSpy.mockClear();

    // A terminal tracker set before the throttled call must still be cleared:
    // the cooldown gates only the upstream version refresh, not tracker cleanup.
    FleetUpdateTrackerService.getInstance().set(proxyNodeId, {
      status: 'failed', startedAt: Date.now(), previousVersion: null,
      previousProcessStart: null, wasOffline: false, resolvedAt: Date.now(), error: 'boom',
      operationKind: 'update',
    });

    const second = await request(app)
      .delete('/api/fleet/update-status?recheck=true')
      .set('Authorization', adminAuth);
    expect(second.status).toBe(200);
    expect(second.body.rechecked).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalledWith('latest-version');
    expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)).toBeUndefined();
  });

  it('re-reads the local Compose image pin once per cooldown window', async () => {
    const { _resetForcedRecheckThrottleForTests } = await import('../routes/fleet');
    _resetForcedRecheckThrottleForTests();
    mockCompareTargetFetch();
    const pinSpy = vi.spyOn(SelfUpdateService.getInstance(), 'getPinInfo').mockResolvedValue(null);

    const first = await request(app).delete('/api/fleet/update-status?recheck=true').set('Authorization', adminAuth);
    expect(first.body.rechecked).toBe(true);
    expect(pinSpy).toHaveBeenCalledTimes(1);
    expect(pinSpy).toHaveBeenCalledWith({ fresh: true });

    const second = await request(app).delete('/api/fleet/update-status?recheck=true').set('Authorization', adminAuth);
    expect(second.body.rechecked).toBe(false);
    expect(pinSpy).toHaveBeenCalledTimes(1);

    const plain = await request(app).delete('/api/fleet/update-status').set('Authorization', adminAuth);
    expect(plain.status).toBe(200);
    expect(pinSpy).toHaveBeenCalledTimes(1);
  });

  it('still answers 200 rechecked when the pin read fails', async () => {
    const { _resetForcedRecheckThrottleForTests } = await import('../routes/fleet');
    _resetForcedRecheckThrottleForTests();
    mockCompareTargetFetch();
    vi.spyOn(SelfUpdateService.getInstance(), 'getPinInfo').mockRejectedValue(new Error('pin read failed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await request(app).delete('/api/fleet/update-status?recheck=true').set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rechecked: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Compose image pin'), expect.stringContaining('pin read failed'));
  });
});

describe('forced-recheck of the remote nodes\' Compose image pins', () => {
  const REFRESH = 'image-pin-refresh-v1';
  const withRefresh = (over: Partial<RemoteMeta> = {}) =>
    ONLINE({ capabilities: ['stacks', 'self-update', REFRESH], ...over });
  const recheck = () => request(app).delete('/api/fleet/update-status?recheck=true').set('Authorization', adminAuth);

  type Refresh = { url: string; method?: string; body?: unknown; headers: Record<string, string> };
  /** Answers the release lookup and records each pin refresh the hub sends. */
  function spyOnRefreshes(answer: () => Response | Promise<Response> = () => new Response('{"refreshed":true}', { status: 200 })): Refresh[] {
    const refreshes: Refresh[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/system/image-pin-refresh')) {
        refreshes.push({ url, method: init?.method, body: init?.body, headers: (init?.headers ?? {}) as Record<string, string> });
        return answer();
      }
      return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
    });
    return refreshes;
  }

  beforeEach(async () => {
    const { _resetForcedRecheckThrottleForTests } = await import('../routes/fleet');
    _resetForcedRecheckThrottleForTests();
    vi.spyOn(SelfUpdateService.getInstance(), 'getPinInfo').mockResolvedValue(null);
  });

  it('asks a proxy node that advertises the capability to re-read its pin, once per cooldown window', async () => {
    mockTarget();
    mockMeta(withRefresh());
    const refreshes = spyOnRefreshes();

    const first = await recheck();
    expect(first.body.rechecked).toBe(true);
    expect(refreshes).toEqual([{
      url: 'http://192.168.1.99:1852/api/system/image-pin-refresh',
      method: 'POST',
      body: '{}',
      headers: expect.objectContaining({ Authorization: 'Bearer proxy-token' }),
    }]);

    const second = await recheck();
    expect(second.body.rechecked).toBe(false);
    expect(refreshes).toHaveLength(1);
  });

  it('waits longer for the node answer than an update does, since the node answers after its own read', async () => {
    mockTarget();
    mockMeta(withRefresh());
    spyOnRefreshes();
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await recheck();

    expect(timeout).toHaveBeenCalledWith(45_000);
  });

  it('asks every remote node, so one that is offline or throws does not keep another from being asked', async () => {
    const db = DatabaseService.getInstance();
    const addRemote = (name: string, host: number) => db.addNode({
      name, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
      api_url: `http://192.168.1.${host}:1852`, api_token: `token-${host}`,
    });
    const offlineId = addRemote('recheck-offline', 98);
    const throwingId = addRemote('recheck-throwing', 97);
    try {
      vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockImplementation((id: number) => {
        if (id === proxyNodeId) return { apiUrl: 'http://192.168.1.99:1852', apiToken: 'proxy-token', trustedLoopback: false };
        if (id === offlineId) return { apiUrl: 'http://192.168.1.98:1852', apiToken: 'token-98', trustedLoopback: false };
        if (id === throwingId) return { apiUrl: 'http://192.168.1.97:1852', apiToken: 'token-97', trustedLoopback: false };
        return null;
      });
      vi.spyOn(NodeRegistry.getInstance(), 'fetchMetaForNode').mockImplementation(async (id: number) =>
        id === offlineId ? withRefresh({ online: false }) : withRefresh());
      const asked: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (!url.endsWith('/api/system/image-pin-refresh')) return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        asked.push(url);
        if (url.includes('192.168.1.97')) throw new Error('socket hang up');
        return new Response('{"refreshed":true}', { status: 200 });
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const res = await recheck();

      expect(res.body).toEqual({ rechecked: true });
      expect(asked.sort()).toEqual([
        'http://192.168.1.97:1852/api/system/image-pin-refresh',
        'http://192.168.1.99:1852/api/system/image-pin-refresh',
      ]);
    } finally {
      db.deleteNode(offlineId);
      db.deleteNode(throwingId);
    }
  });

  it('asks a Pilot tunnel node the same way, without a bearer header', async () => {
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockImplementation((id: number) =>
      id === proxyNodeId ? { apiUrl: 'http://127.0.0.1:41000', apiToken: '', trustedLoopback: true } : null,
    );
    mockMeta(withRefresh());
    const refreshes = spyOnRefreshes();

    await recheck();

    expect(refreshes).toHaveLength(1);
    expect(refreshes[0].url).toBe('http://127.0.0.1:41000/api/system/image-pin-refresh');
    expect(refreshes[0].headers).not.toHaveProperty('Authorization');
  });

  it('leaves a node that does not advertise the capability alone', async () => {
    mockTarget();
    mockMeta(ONLINE());
    const refreshes = spyOnRefreshes();

    const res = await recheck();

    expect(res.body.rechecked).toBe(true);
    expect(refreshes).toHaveLength(0);
  });

  it('leaves an offline node and a node with no reachable target alone', async () => {
    mockTarget();
    mockMeta(withRefresh({ online: false }));
    const refreshes = spyOnRefreshes();
    await recheck();
    expect(refreshes).toHaveLength(0);

    const { _resetForcedRecheckThrottleForTests } = await import('../routes/fleet');
    _resetForcedRecheckThrottleForTests();
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue(null);
    mockMeta(withRefresh());
    await recheck();
    expect(refreshes).toHaveLength(0);
  });

  it('still answers 200 rechecked when the node refuses, and logs which node', async () => {
    mockTarget();
    mockMeta(withRefresh());
    spyOnRefreshes(() => new Response('{"error":"nope"}', { status: 500 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await recheck();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rechecked: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('proxy-hardening-test'));
  });

  it('still answers 200 rechecked when the request to the node throws', async () => {
    mockTarget();
    mockMeta(withRefresh());
    spyOnRefreshes(() => { throw new Error('socket hang up'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await recheck();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rechecked: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('proxy-hardening-test'), expect.stringContaining('socket hang up'));
  });

  it('shows the refreshed flag in the next status read, and the node can then be updated', async () => {
    mockTarget();
    let blocked = true;
    vi.spyOn(NodeRegistry.getInstance(), 'fetchMetaForNode').mockImplementation(async () =>
      withRefresh({ updateBlocked: blocked, imagePinKind: blocked ? 'digest' : 'semver', imageChannel: 'community' }));
    spyOnRefreshes(() => { blocked = false; return new Response('{"refreshed":true}', { status: 200 }); });
    const flag = async () => (await request(app).get('/api/fleet/update-status').set('Authorization', adminAuth))
      .body.nodes.find((n: { nodeId: number }) => n.nodeId === proxyNodeId)?.updateBlocked;

    const update = () => request(app).post(`/api/fleet/nodes/${proxyNodeId}/update`).set('Authorization', adminAuth);

    expect(await flag()).toBe(true);
    expect((await update()).status).toBe(409);
    await recheck();
    expect(await flag()).toBe(false);
    expect((await update()).status).toBe(202);
  });
});

describe('GET /api/fleet/update-status/release-notes', () => {
  // Each case uses ?recheck=true so getLatestRelease force-invalidates the cache
  // and fetches fresh, keeping the assertion independent of prior cache state.
  it('binds the returned notes to the release version (normalized tag_name)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({
        tag_name: 'v0.93.0',
        body: '## Notes for 0.93.0',
        html_url: 'https://github.com/studio-saelix/sencho/releases/tag/v0.93.0',
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const res = await request(app)
      .get('/api/fleet/update-status/release-notes?recheck=true')
      .set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.version).toBe('0.93.0');
    expect(res.body.releaseNotes).toBe('## Notes for 0.93.0');
    expect(res.body.htmlUrl).toContain('v0.93.0');
  });

  it('returns null fields when the upstream release lookup fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 500 }));
    const res = await request(app)
      .get('/api/fleet/update-status/release-notes?recheck=true')
      .set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.version).toBeNull();
    expect(res.body.releaseNotes).toBeNull();
    expect(res.body.htmlUrl).toBeNull();
  });

  it('serves the release for ?version= from that tag, not the latest', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({
        tag_name: 'v0.92.0',
        body: '### Highlights\n\nThe overview.',
        html_url: 'https://github.com/studio-saelix/sencho/releases/tag/v0.92.0',
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const res = await request(app)
      .get('/api/fleet/update-status/release-notes?version=0.92.0&recheck=true')
      .set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.version).toBe('0.92.0');
    expect(res.body.releaseNotes).toContain('The overview.');
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/releases\/tags\/v0\.92\.0$/);
  });

  it('rejects a non-canonical or repeated ?version= without calling GitHub', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const query of ['version=latest', 'version=v0.92.0', 'version=0.92.0&version=0.91.0', 'version=']) {
      const res = await request(app)
        .get(`/api/fleet/update-status/release-notes?${query}`)
        .set('Authorization', adminAuth);
      expect(res.status, query).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('answers 502, not an empty 200, when the named release cannot be loaded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    const res = await request(app)
      .get('/api/fleet/update-status/release-notes?version=0.92.0&recheck=true')
      .set('Authorization', adminAuth);
    expect(res.status).toBe(502);
    expect(res.body.releaseNotes).toBeUndefined();
  });
});

describe('compose reapply status and concurrency', () => {
  it('exposes canReapplyCompose for local when SelfUpdateService is available', async () => {
    vi.spyOn(SelfUpdateService.getInstance(), 'isAvailable').mockReturnValue(true);
    mockCompareTargetFetch();
    const res = await request(app).get('/api/fleet/update-status').set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    const local = res.body.nodes.find((n: { type: string }) => n.type === 'local');
    expect(local.canReapplyCompose).toBe(true);
  });

  it('sets canReapplyCompose false for a remote without self-update capability', async () => {
    mockMeta(ONLINE({ capabilities: ['stacks'] }));
    mockCompareTargetFetch();
    const res = await request(app).get('/api/fleet/update-status').set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    const remote = res.body.nodes.find((n: { nodeId: number }) => n.nodeId === proxyNodeId);
    expect(remote.canReapplyCompose).toBe(false);
  });

  it('resolves a reapply tracker via startedAt change without requiring a version bump', async () => {
    setTracker({
      operationKind: 'reapply_configuration',
      previousVersion: '0.83.0',
      previousProcessStart: 1,
      startedAt: Date.now() - RECENT_MS,
    });
    mockMeta(ONLINE({ version: '0.83.0', startedAt: 2 }));
    mockCompareTargetFetch();
    expect(await getStatus()).toBe('completed');
  });

  it('does not complete a reapply tracker via signal 4 when version is already current', async () => {
    setTracker({
      operationKind: 'reapply_configuration',
      previousVersion: '0.99.0',
      previousProcessStart: 1,
      startedAt: Date.now() - 20_000,
    });
    // Node already at compare target; signal 4 would false-complete an update,
    // but must not for reapply while startedAt is unchanged.
    mockMeta(ONLINE({ version: '0.99.0', startedAt: 1 }));
    mockCompareTargetFetch();
    expect(await getStatus()).toBe('updating');
  });

  it('returns 409 when reapply is requested while an update tracker is in flight', async () => {
    setTracker({ operationKind: 'update' });
    mockTarget();
    const res = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/reapply-compose`)
      .set('Authorization', adminAuth);
    expect(res.status).toBe(409);
    expect(res.body?.error).toMatch(/already in progress/i);
  });

  it('dispatches remote reapply to /api/system/reapply-compose without updateBlocked gating', async () => {
    mockTarget();
    mockMeta(ONLINE({ updateBlocked: true, imagePinKind: 'digest', imageChannel: 'community' }));
    let reapplyUrl: string | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      try {
        if (new URL(url).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch { /* fall through */ }
      reapplyUrl = url;
      return new Response(JSON.stringify({ message: 'ok' }), { status: 202 });
    });

    const res = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/reapply-compose`)
      .set('Authorization', adminAuth);

    expect(res.status).toBe(202);
    expect(reapplyUrl).toContain('/api/system/reapply-compose');
    expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)?.operationKind)
      .toBe('reapply_configuration');
  });

  it('reserves the tracker before remote dispatch so a concurrent reapply gets 409 without overwriting success', async () => {
    mockTarget();
    // Hold meta so the first request sits in the dispatch set before the
    // pollable tracker exists; the second must still 409 on that lock.
    let releaseMeta!: (value: RemoteMeta) => void;
    const metaHeld = new Promise<RemoteMeta>((resolve) => { releaseMeta = resolve; });
    vi.spyOn(NodeRegistry.getInstance(), 'fetchMetaForNode').mockImplementation(async () => metaHeld);

    let releaseRemote!: (value: Response) => void;
    const remoteHeld = new Promise<Response>((resolve) => { releaseRemote = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      try {
        if (new URL(url).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch { /* fall through */ }
      if (url.includes('/api/system/reapply-compose')) {
        return remoteHeld;
      }
      return new Response('{}', { status: 200 });
    });

    // Supertest is lazy until the thenable is consumed; start the request now.
    const firstPromise = request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/reapply-compose`)
      .set('Authorization', adminAuth)
      .then((res) => res);

    await vi.waitFor(() => {
      expect(NodeRegistry.getInstance().fetchMetaForNode).toHaveBeenCalled();
    });

    const secondDuringMeta = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/reapply-compose`)
      .set('Authorization', adminAuth);
    expect(secondDuringMeta.status).toBe(409);
    expect(secondDuringMeta.body?.error).toMatch(/already in progress/i);

    releaseMeta(ONLINE());

    await vi.waitFor(() => {
      expect(FleetUpdateTrackerService.getInstance().get(proxyNodeId)?.status).toBe('updating');
    });

    const secondDuringPost = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/reapply-compose`)
      .set('Authorization', adminAuth);
    expect(secondDuringPost.status).toBe(409);

    releaseRemote(new Response(JSON.stringify({ message: 'ok' }), { status: 202 }));
    const first = await firstPromise;
    expect(first.status).toBe(202);
    const tracker = FleetUpdateTrackerService.getInstance().get(proxyNodeId);
    expect(tracker?.status).toBe('updating');
    expect(tracker?.operationKind).toBe('reapply_configuration');
    expect(tracker?.previousVersion).toBe('0.83.0');
    expect(tracker?.previousProcessStart).toBe(1);
    expect(tracker?.error).toBeUndefined();
  });

  it('marks a reserved remote reapply as failed when the peer rejects, without leaving a false updating row for a second request', async () => {
    mockTarget();
    mockMeta(ONLINE());
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      try {
        if (new URL(url).hostname === 'api.github.com') {
          return new Response(JSON.stringify({ tag_name: 'v0.99.0' }), { status: 200 });
        }
      } catch { /* fall through */ }
      return new Response(JSON.stringify({
        error: 'An image operation is already in progress.',
        code: 'IMAGE_OPERATION_IN_FLIGHT',
      }), { status: 409 });
    });

    const res = await request(app)
      .post(`/api/fleet/nodes/${proxyNodeId}/reapply-compose`)
      .set('Authorization', adminAuth);
    expect(res.status).toBe(502);
    const tracker = FleetUpdateTrackerService.getInstance().get(proxyNodeId);
    expect(tracker?.status).toBe('failed');
    expect(tracker?.error).toMatch(/already in progress/i);
  });
});
