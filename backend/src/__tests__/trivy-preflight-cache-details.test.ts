/**
 * Regression coverage for the pre-deploy gate false-block on cached large scans.
 *
 * A cache-hit preflight scan must copy the cached scan's FULL finding set, not a
 * truncated page. When the copy kept only the first 1000 detail rows but
 * preserved the full aggregate total, the persisted scan was internally
 * inconsistent (stored rows < total_vulnerabilities), and the deploy gate's
 * integrity check (evaluateImageRisk) failed closed on every KEV/fixable input,
 * blocking a deploy with no actual matching finding.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';

let tmpDir: string;
let TrivyService: typeof import('../services/TrivyService').default;

const DIGEST = 'sha256:cachedbig';
const TOTAL = 1100; // deliberately over the old 1000-row copy cap

beforeAll(async () => {
  tmpDir = await setupTestDb();
  TrivyService = (await import('../services/TrivyService')).default;
});

afterAll(() => cleanupTestDb(tmpDir));

function svc() {
  return TrivyService.getInstance();
}
function db() {
  return DatabaseService.getInstance();
}

/** Seed a consistent cached vuln scan: total_vulnerabilities matches its detail rows. */
function seedCachedScan(imageRef = 'big:1'): number {
  const scanId = db().createVulnerabilityScan({
    node_id: 1, image_ref: imageRef, image_digest: DIGEST, platform: 'linux/amd64', scanned_at: Date.now(),
    total_vulnerabilities: TOTAL, critical_count: TOTAL, high_count: 0, medium_count: 0, low_count: 0,
    unknown_count: 0, fixable_count: 0, secret_count: 0, misconfig_count: 0, scanners_used: 'vuln',
    highest_severity: 'CRITICAL', os_info: null, trivy_version: null, scan_duration_ms: null,
    triggered_by: 'manual', status: 'completed', error: null, stack_context: null,
    // The gate's preflight cache requires the row to come from the database
    // build Trivy holds now, so a hit for this test needs one recorded.
    vuln_db_updated_at: Date.UTC(2026, 0, 5),
  });
  const details = Array.from({ length: TOTAL }, (_, i) => ({
    vulnerability_id: `CVE-2024-${i}`, pkg_name: `pkg-${i}`, installed_version: '1', fixed_version: null,
    severity: 'CRITICAL' as const, title: null, description: null, primary_url: null,
  }));
  db().insertVulnerabilityDetails(scanId, details);
  return scanId;
}

beforeEach(() => {
  const raw = (db() as unknown as { db: { prepare: (s: string) => { run: () => void } } }).db;
  raw.prepare('DELETE FROM vulnerability_details').run();
  raw.prepare('DELETE FROM vulnerability_scans').run();
  (svc() as unknown as { scanningImages: Set<string> }).scanningImages.clear();
  // The cache-hit path returns before invoking the binary; a non-null path is
  // enough to pass the availability guard.
  (svc() as unknown as { binaryPath: string }).binaryPath = '/fake/trivy';
  // The database revision the row above was produced against.
  vi.spyOn(svc(), 'getVulnerabilityDbInfo').mockResolvedValue({
    updatedAt: Date.UTC(2026, 0, 5),
    nextUpdate: Date.now() + 24 * 60 * 60 * 1000,
    readAt: Date.now(),
  });
});

describe('TrivyService cache-hit detail copy', () => {
  it('copies every cached vulnerability detail, not a truncated page', async () => {
    seedCachedScan();
    const result = await svc().scanImage('big:1', 1, { useCache: true, digest: DIGEST, scanners: ['vuln'] });
    expect(result.totalVulnerabilities).toBe(TOTAL);
    expect(result.vulnerabilities).toHaveLength(TOTAL);
  });

  it('persists a preflight scan whose stored detail count matches its total (no false-block mismatch)', async () => {
    seedCachedScan();
    // scanImagePreflight resolves the digest and platform itself; the cache hit
    // then reuses the row for that child.
    vi.spyOn(svc(), 'getImageDigest').mockResolvedValue(DIGEST);
    vi.spyOn(svc(), 'getImagePlatform').mockResolvedValue('linux/amd64');

    const persisted = await svc().scanImagePreflight('big:1', 1, 'web');

    const storedDetailCount = db().getAllVulnerabilityDetails(persisted.id).length;
    expect(persisted.total_vulnerabilities).toBe(TOTAL);
    expect(storedDetailCount).toBe(persisted.total_vulnerabilities);
    // The severity aggregates must survive the cache round-trip too.
    expect(persisted.critical_count).toBe(TOTAL);
  });

  it('reuses a scan stored under the name of a service for that same name only', async () => {
    const name = '(hook image of service web in stack app)';
    const scanId = seedCachedScan(name);
    vi.spyOn(svc(), 'getImageDigest').mockResolvedValue(DIGEST);
    vi.spyOn(svc(), 'getImagePlatform').mockResolvedValue('linux/amd64');
    const options = { digest: DIGEST, platform: 'linux/amd64' };

    expect((await svc().scanImagePreflight('big:1', 1, 'app', { shownAs: name })).id).toBe(scanId);
    expect(await svc().findReusableScan('big:1', 1, { ...options, shownAs: '(hook image of service api in stack app)' })).toBeNull();
    expect(await svc().findReusableScan('big:1', 1, options)).toBeNull();
  });
});
