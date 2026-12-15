
/**
 * GET /api/security/image-summaries — route-level publicly_exposed + exposure context enrichment.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let LicenseService: typeof import('../services/LicenseService').LicenseService;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ LicenseService } = await import('../services/LicenseService'));
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
  ({ app } = await import('../index'));
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

function db() {
  return DatabaseService.getInstance();
}

function reset(): void {
  const raw = (db() as unknown as { db: { prepare: (s: string) => { run: () => void } } }).db;
  raw.prepare('DELETE FROM vulnerability_scans').run();
  raw.prepare('DELETE FROM stack_exposure').run();
  raw.prepare('DELETE FROM stack_exposure_intent').run();
}

function seedScan(ref: string, now = Date.now(), osInfo: string | null = null, packagesRead?: number | null): number {
  return db().createVulnerabilityScan({
    node_id: 1, image_ref: ref, image_digest: `sha256:${ref}`, scanned_at: now,
    total_vulnerabilities: 0, critical_count: 0, high_count: 0, medium_count: 0, low_count: 0,
    unknown_count: 0, fixable_count: 0, secret_count: 0, misconfig_count: 0, scanners_used: 'vuln',
    highest_severity: null, os_info: osInfo, packages_read: packagesRead, trivy_version: null, scan_duration_ms: null,
    triggered_by: 'manual', status: 'completed', error: null, stack_context: null,
  });
}

describe('GET /api/security/image-summaries', () => {
  beforeEach(() => reset());

  it('attaches publicly_exposed true/false/null without changing existing fields', async () => {
    const now = Date.now();
    for (const ref of ['pub:1', 'int:1', 'unknown:1']) seedScan(ref, now);
    db().upsertStackExposure(1, 'web', JSON.stringify({
      stack: 'web',
      computedAt: now,
      services: [
        { service: 'a', image: 'pub:1', publiclyExposed: true, reason: 'published-port', bindings: ['0.0.0.0:80/tcp'] },
        { service: 'b', image: 'int:1', publiclyExposed: false, reason: null, bindings: [] },
      ],
    }), now);

    const res = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body['pub:1']).toMatchObject({ image_ref: 'pub:1', publicly_exposed: true, scan_id: expect.any(Number) });
    expect(res.body['int:1']).toMatchObject({ image_ref: 'int:1', publicly_exposed: false });
    expect(res.body['int:1'].exposure_contexts).toBeUndefined();
    expect(res.body['unknown:1']).toMatchObject({ image_ref: 'unknown:1', publicly_exposed: null });
  });

  it('reports package coverage: read, read none, or unknown', async () => {
    seedScan('os:1', Date.now(), 'alpine 3.20.3');
    seedScan('golang:1', Date.now(), null, 1);
    seedScan('scratch:1', Date.now(), null, 0);
    seedScan('legacy:1');
    const res = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body['os:1']).toMatchObject({ os_info: 'alpine 3.20.3', packages_read: true });
    expect(res.body['golang:1']).toMatchObject({ os_info: null, packages_read: true });
    expect(res.body['scratch:1']).toMatchObject({ os_info: null, packages_read: false });
    // A row from before the field with no recognised OS: coverage is unknown, never read.
    expect(res.body['legacy:1']).toMatchObject({ os_info: null, packages_read: null });
  });

  it('attaches exposure contexts and summary for publicly exposed images', async () => {
    const now = Date.now();
    seedScan('pub:1', now);
    db().upsertStackExposure(1, 'web', JSON.stringify({
      stack: 'web',
      computedAt: now,
      services: [
        { service: 'api', image: 'pub:1', publiclyExposed: true, reason: 'published-port', bindings: ['0.0.0.0:80/tcp'] },
      ],
    }), now);
    db().setStackExposureIntent(1, 'web', '', 'public', 'admin');

    const res = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body['pub:1']).toMatchObject({
      publicly_exposed: true,
      exposure_context_count: 1,
      exposure_contexts_truncated: false,
      exposure_context_summary: {
        hasConflict: false,
        hasUnclassified: false,
        hasUnavailable: false,
        allKnownIntentional: true,
      },
    });
    expect(res.body['pub:1'].exposure_contexts[0]).toMatchObject({
      stackName: 'web',
      serviceName: 'api',
      intentStatus: 'set',
      exposureIntent: 'public',
    });
  });

  it('sets hasConflict from hidden truncated contexts', async () => {
    const now = Date.now();
    seedScan('many:1', now);
    const services = [];
    for (let i = 0; i < 20; i += 1) {
      services.push({
        service: `svc${i}`,
        image: 'many:1',
        publiclyExposed: true,
        reason: 'published-port',
        bindings: ['0.0.0.0:80/tcp'],
      });
    }
    services.push({
      service: 'bad',
      image: 'many:1',
      publiclyExposed: true,
      reason: 'published-port',
      bindings: ['0.0.0.0:81/tcp'],
    });
    db().upsertStackExposure(1, 'web', JSON.stringify({ stack: 'web', computedAt: now, services }), now);
    db().setStackExposureIntent(1, 'web', '', 'public', 'admin');
    db().setStackExposureIntent(1, 'web', 'bad', 'internal', 'admin');

    const res = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body['many:1'].exposure_contexts_truncated).toBe(true);
    expect(res.body['many:1'].exposure_context_count).toBe(21);
    expect(res.body['many:1'].exposure_context_summary.hasConflict).toBe(true);
    expect(res.body['many:1'].exposure_contexts[0].intentConflict).toBe(true);
  });

  it('does not 500 when a stack exposure descriptor is malformed', async () => {
    const now = Date.now();
    seedScan('ok:1', now);
    db().upsertStackExposure(1, 'bad', 'not-json{{{', now);

    const res = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body['ok:1']).toMatchObject({ image_ref: 'ok:1', publicly_exposed: null });
  });

  it('settles a cached tunnel reach with unverified routing against the stack intent', async () => {
    const now = Date.now();
    for (const ref of ['tun:1', 'tun-ns:1', 'tun-cf-ns:1']) seedScan(ref, now);
    const tunnel = (path: string, provider: 'cloudflared' | 'tailscale' = 'cloudflared') => ({
      connector: provider,
      provider,
      scope: provider === 'cloudflared' ? 'public-edge' : 'private-overlay',
      path,
    });
    db().upsertStackExposure(1, 'web', JSON.stringify({
      stack: 'web',
      computedAt: now,
      services: [
        { service: 'app', image: 'tun:1', publiclyExposed: true, reason: 'tunnel', bindings: [], tunnel: tunnel('shared-network') },
        { service: 'admin', image: 'tun-ns:1', publiclyExposed: true, reason: 'tunnel', bindings: [], tunnel: tunnel('shared-namespace', 'tailscale') },
        { service: 'cf-admin', image: 'tun-cf-ns:1', publiclyExposed: true, reason: 'tunnel', bindings: [], tunnel: tunnel('shared-namespace') },
      ],
    }), now);

    const unset = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(unset.body['tun:1']).toMatchObject({ publicly_exposed: true });

    db().setStackExposureIntent(1, 'web', '', 'internal', 'admin');
    const internal = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(internal.status).toBe(200);
    expect(internal.body['tun:1']).toMatchObject({ publicly_exposed: false });
    // A Tailscale namespace reach is certain; a cloudflared one only proves
    // local reachability, so the operator's internal intent settles it.
    expect(internal.body['tun-ns:1']).toMatchObject({ publicly_exposed: true });
    expect(internal.body['tun-cf-ns:1']).toMatchObject({ publicly_exposed: false });
  });

  it('settles the scan sheet badge the same way', async () => {
    const now = Date.now();
    const scanId = seedScan('tun:1', now);
    db().upsertStackExposure(1, 'web', JSON.stringify({
      stack: 'web',
      computedAt: now,
      services: [{
        service: 'app', image: 'tun:1', publiclyExposed: true, reason: 'tunnel', bindings: [],
        tunnel: { connector: 'cloudflared', provider: 'cloudflared', scope: 'public-edge', path: 'shared-network' },
      }],
    }), now);
    const before = await request(app).get(`/api/security/scans/${scanId}`).set('Cookie', adminCookie);
    expect(before.body.publicly_exposed).toBe(true);
    db().setStackExposureIntent(1, 'web', '', 'internal', 'admin');
    const after = await request(app).get(`/api/security/scans/${scanId}`).set('Cookie', adminCookie);
    expect(after.status).toBe(200);
    expect(after.body.publicly_exposed).toBe(false);
  });

  it('skips a cached descriptor with no services list instead of failing', async () => {
    const now = Date.now();
    seedScan('pub:1', now);
    db().upsertStackExposure(1, 'odd', JSON.stringify({ stack: 'odd' }), now);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await request(app).get('/api/security/image-summaries').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body['pub:1']).toMatchObject({ publicly_exposed: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Security] Skipped 1 unreadable cached exposure descriptor'));
    warn.mockRestore();
  });

  it('requires authentication', async () => {
    const res = await request(app).get('/api/security/image-summaries');
    expect(res.status).toBe(401);
  });
});
