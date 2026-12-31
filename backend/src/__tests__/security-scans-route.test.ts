/**
 * Route wiring for GET /api/security/scans: auth, legacy imageRefLike,
 * additive imageIdentityLike, exact imageDigest, node isolation, and
 * cappedIdentities response shape.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let adminCookie: string;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
  ({ app } = await import('../index'));
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

function seedScan(overrides: {
  node_id?: number;
  image_ref?: string;
  image_digest?: string | null;
  scanned_at?: number;
} = {}): number {
  const db = DatabaseService.getInstance();
  return db.createVulnerabilityScan({
    node_id: overrides.node_id ?? 1,
    image_ref: overrides.image_ref ?? 'alpine:3.19',
    image_digest: overrides.image_digest === undefined
      ? `sha256:${Math.random().toString(16).slice(2)}`
      : overrides.image_digest,
    scanned_at: overrides.scanned_at ?? Date.now(),
    total_vulnerabilities: 0,
    critical_count: 0,
    high_count: 0,
    medium_count: 0,
    low_count: 0,
    unknown_count: 0,
    fixable_count: 0,
    secret_count: 0,
    misconfig_count: 0,
    scanners_used: 'vuln',
    highest_severity: null,
    os_info: null,
    trivy_version: null,
    scan_duration_ms: null,
    triggered_by: 'manual',
    status: 'completed',
    error: null,
    stack_context: null,
  });
}

beforeEach(() => {
  DatabaseService.getInstance().getDb().prepare('DELETE FROM vulnerability_scans').run();
});

describe('GET /api/security/scans query wiring', () => {
  it('requires authentication', async () => {
    const res = await request(app).get('/api/security/scans');
    expect(res.status).toBe(401);
  });

  it('forwards legacy imageRefLike as reference-only', async () => {
    seedScan({ image_ref: 'alpine:3.19', image_digest: 'sha256:aaa', scanned_at: 1 });
    seedScan({ image_ref: 'nginx:1', image_digest: 'sha256:alpinezzz', scanned_at: 2 });

    const res = await request(app)
      .get('/api/security/scans?imageRefLike=alpine&status=completed')
      .set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].image_ref).toBe('alpine:3.19');
    expect(Array.isArray(res.body.cappedIdentities)).toBe(true);
  });

  it('forwards imageIdentityLike matching ref or digest', async () => {
    seedScan({ image_ref: 'nginx:1', image_digest: 'sha256:deadbeef99', scanned_at: 1 });
    seedScan({ image_ref: 'redis:7', image_digest: 'sha256:other', scanned_at: 2 });

    const byDigest = await request(app)
      .get('/api/security/scans?imageIdentityLike=deadbeef&status=completed')
      .set('Cookie', adminCookie);
    expect(byDigest.status).toBe(200);
    expect(byDigest.body.total).toBe(1);
    expect(byDigest.body.items[0].image_ref).toBe('nginx:1');

    const byRef = await request(app)
      .get('/api/security/scans?imageIdentityLike=redis&status=completed')
      .set('Cookie', adminCookie);
    expect(byRef.body.total).toBe(1);
    expect(byRef.body.items[0].image_ref).toBe('redis:7');
  });

  it('forwards exact imageDigest', async () => {
    const digest = 'sha256:exactroute01';
    seedScan({ image_ref: 'a:1', image_digest: digest, scanned_at: 1 });
    seedScan({ image_ref: 'a:2', image_digest: 'sha256:other', scanned_at: 2 });

    const res = await request(app)
      .get(`/api/security/scans?imageDigest=${encodeURIComponent(digest)}&status=completed`)
      .set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].image_digest).toBe(digest);
  });

  it('scopes listing and cappedIdentities to the request node', async () => {
    const db = DatabaseService.getInstance();
    db.updateGlobalSetting('scan_history_per_image_limit', '2');
    db.getDb()
      .prepare(`INSERT OR IGNORE INTO nodes (id, name, type, compose_dir, is_default, status, created_at)
                VALUES (2, 'Peer', 'remote', '/tmp', 0, 'online', ?)`)
      .run(Date.now());
    const digest = 'sha256:noderoute00';
    for (let i = 0; i < 4; i++) {
      seedScan({ node_id: 1, image_ref: 'a:1', image_digest: digest, scanned_at: 1000 + i });
    }
    for (let i = 0; i < 4; i++) {
      seedScan({ node_id: 2, image_ref: 'a:1', image_digest: digest, scanned_at: 2000 + i });
    }

    const res = await request(app)
      .get('/api/security/scans?status=completed&limit=50')
      .set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items.every((s: { node_id: number }) => s.node_id === 1)).toBe(true);
    expect(res.body.cappedIdentities).toEqual([
      { key: digest, kind: 'digest', displayRef: 'a:1' },
    ]);
  });
});

describe('POST /api/security/scan hold refs', () => {
  it('rejects Sencho rollback-hold image refs with 400 before starting a scan', async () => {
    const { default: TrivyService } = await import('../services/TrivyService');
    vi.spyOn(TrivyService.getInstance(), 'isTrivyAvailable').mockReturnValue(true);
    const begin = vi.spyOn(TrivyService.getInstance(), 'beginScan');

    const res = await request(app)
      .post('/api/security/scan')
      .set('Cookie', adminCookie)
      .send({ imageRef: 'sencho-rb/aaaaaaaaaaaa/web:hold' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/rollback-hold/i);
    expect(begin).not.toHaveBeenCalled();
  });
});

describe('a stored scan that names a service', () => {
  it.each(['scan', 'sbom'])('is refused by /%s with what to do instead', async (route) => {
    const { default: TrivyService } = await import('../services/TrivyService');
    vi.spyOn(TrivyService.getInstance(), 'isTrivyAvailable').mockReturnValue(true);
    const res = await request(app)
      .post(`/api/security/${route}`)
      .set('Cookie', adminCookie)
      .send({ imageRef: '(image of service web in stack app)', format: 'cyclonedx' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('This scan names a service, not an image. Open the image under Resources and scan it there.');
  });
});

describe('POST /api/security/scan cache reuse', () => {
  it('answers with the stored row id and opens no placeholder when the cache answers', async () => {
    const { default: TrivyService } = await import('../services/TrivyService');
    const svc = TrivyService.getInstance();
    const available = vi.spyOn(svc, 'isTrivyAvailable').mockReturnValue(true);
    const id = seedScan({ image_ref: 'alpine:3.19', image_digest: 'sha256:reuse01' });
    const row = DatabaseService.getInstance().getVulnerabilityScan(id)!;
    const find = vi.spyOn(svc, 'findReusableScan').mockResolvedValue(row);
    const begin = vi.spyOn(svc, 'beginScan');
    try {
      const res = await request(app)
        .post('/api/security/scan')
        .set('Cookie', adminCookie)
        .send({ imageRef: 'alpine:3.19', scanners: ['vuln'] });

      expect(res.status).toBe(202);
      expect(res.body.scanId).toBe(id);
      expect(find).toHaveBeenCalledWith(
        'alpine:3.19',
        1,
        expect.objectContaining({ useCache: true, scanners: ['vuln'] }),
      );
      expect(begin).not.toHaveBeenCalled();
    } finally {
      begin.mockRestore();
      find.mockRestore();
      available.mockRestore();
    }
  });

  it('starts a fresh scan with cache lookup disabled after the pre-check misses', async () => {
    const { default: TrivyService } = await import('../services/TrivyService');
    const svc = TrivyService.getInstance();
    const available = vi.spyOn(svc, 'isTrivyAvailable').mockReturnValue(true);
    const find = vi.spyOn(svc, 'findReusableScan').mockResolvedValue(null);
    const begin = vi.spyOn(svc, 'beginScan').mockReturnValue(43);
    const finish = vi.spyOn(svc, 'finishScan').mockResolvedValue({} as never);
    try {
      const res = await request(app)
        .post('/api/security/scan')
        .set('Cookie', adminCookie)
        .send({ imageRef: 'alpine:3.19', scanners: ['vuln'] });

      expect(res.status).toBe(202);
      expect(res.body.scanId).toBe(43);
      expect(begin).toHaveBeenCalledTimes(1);
      // The id the client polls must survive: the scan may not discover a
      // cache row that appeared after the pre-check and delete the placeholder.
      expect(finish).toHaveBeenCalledWith(
        43,
        'alpine:3.19',
        expect.any(Number),
        expect.objectContaining({ useCache: false }),
      );
    } finally {
      finish.mockRestore();
      begin.mockRestore();
      find.mockRestore();
      available.mockRestore();
    }
  });

  it('refuses when another request started the scan while the cache check awaited', async () => {
    const { default: TrivyService } = await import('../services/TrivyService');
    const svc = TrivyService.getInstance();
    const available = vi.spyOn(svc, 'isTrivyAvailable').mockReturnValue(true);
    const find = vi.spyOn(svc, 'findReusableScan').mockResolvedValue(null);
    const scanning = vi.spyOn(svc, 'isScanning')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const begin = vi.spyOn(svc, 'beginScan');
    try {
      const res = await request(app)
        .post('/api/security/scan')
        .set('Cookie', adminCookie)
        .send({ imageRef: 'alpine:3.19', scanners: ['vuln'] });

      expect(res.status).toBe(409);
      expect(begin).not.toHaveBeenCalled();
    } finally {
      begin.mockRestore();
      scanning.mockRestore();
      find.mockRestore();
      available.mockRestore();
    }
  });

  it('opens a scan row when force bypasses the cache', async () => {
    const { default: TrivyService } = await import('../services/TrivyService');
    const svc = TrivyService.getInstance();
    const available = vi.spyOn(svc, 'isTrivyAvailable').mockReturnValue(true);
    const find = vi.spyOn(svc, 'findReusableScan');
    const begin = vi.spyOn(svc, 'beginScan').mockReturnValue(42);
    const finish = vi.spyOn(svc, 'finishScan').mockResolvedValue({} as never);
    try {
      const res = await request(app)
        .post('/api/security/scan')
        .set('Cookie', adminCookie)
        .send({ imageRef: 'alpine:3.19', force: true, scanners: ['vuln'] });

      expect(res.status).toBe(202);
      expect(res.body.scanId).toBe(42);
      expect(find).not.toHaveBeenCalled();
      expect(begin).toHaveBeenCalledWith('alpine:3.19', 1, 'manual', null, ['vuln']);
      // A forced scan must run the scan it opened the row for. If it consulted
      // the cache it could hit a row that appeared after the placeholder was
      // created and delete the id the client is polling.
      expect(finish).toHaveBeenCalledWith(
        42,
        'alpine:3.19',
        1,
        expect.objectContaining({ useCache: false, scanners: ['vuln'] }),
      );
    } finally {
      finish.mockRestore();
      begin.mockRestore();
      find.mockRestore();
      available.mockRestore();
    }
  });
});
