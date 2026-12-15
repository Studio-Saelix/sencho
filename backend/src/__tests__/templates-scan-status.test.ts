/**
 * GET /api/templates: a template image with no findings is only `clean` when the
 * scan read packages. No packages read, or a record that does not say, is
 * `unverified`; a config-only or unfinished newer scan never speaks for the image.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

const IMAGES = ['read:1', 'golang:1', 'scratch:1', 'legacy:1', 'vuln:1', 'never:1', 'cfg:1'];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
  const { templateService } = await import('../services/TemplateService');
  vi.spyOn(templateService, 'getTemplates').mockResolvedValue(
    IMAGES.map((image) => ({ title: image, description: 'probe', image })),
  );
  ({ app } = await import('../index'));
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

function seed(ref: string, opts: { os?: string | null; read?: number | null; total?: number; scanners?: string; status?: 'completed' | 'in_progress'; at?: number } = {}) {
  return DatabaseService.getInstance().createVulnerabilityScan({
    node_id: 1, image_ref: ref, image_digest: `sha256:${ref}`, scanned_at: opts.at ?? Date.now(),
    total_vulnerabilities: opts.total ?? 0, critical_count: 0, high_count: 0, medium_count: 0, low_count: 0,
    unknown_count: 0, fixable_count: 0, secret_count: 0, misconfig_count: 0, scanners_used: opts.scanners ?? 'vuln',
    highest_severity: null, os_info: opts.os ?? null, packages_read: opts.read, trivy_version: null,
    scan_duration_ms: null, triggered_by: 'manual', status: opts.status ?? 'completed', error: null, stack_context: null,
  });
}

describe('GET /api/templates scan_status', () => {
  beforeEach(() => {
    const raw = (DatabaseService.getInstance() as unknown as { db: { prepare: (s: string) => { run: () => void } } }).db;
    raw.prepare('DELETE FROM vulnerability_scans').run();
  });

  it('is clean only when packages were read, and unverified otherwise', async () => {
    seed('read:1', { os: 'alpine 3.20.3' });
    seed('golang:1', { read: 1 });
    seed('scratch:1', { read: 0 });
    seed('legacy:1');
    seed('vuln:1', { total: 3, os: 'debian 12' });
    const res = await request(app).get('/api/templates').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    const status = Object.fromEntries((res.body as Array<{ title: string; scan_status: string }>).map((t) => [t.title, t.scan_status]));
    expect(status).toMatchObject({
      'read:1': 'clean',
      'golang:1': 'clean',
      'scratch:1': 'unverified',
      'legacy:1': 'unverified',
      'vuln:1': 'vulnerable',
      'never:1': 'unscanned',
    });
  });

  it('ignores a newer config-only or unfinished scan when classifying the image', async () => {
    const now = Date.now();
    seed('cfg:1', { read: 0, at: now - 5000 });
    seed('cfg:1', { scanners: 'config', at: now, os: 'alpine 3.20.3' });
    seed('read:1', { os: 'alpine 3.20.3', at: now - 5000 });
    seed('read:1', { status: 'in_progress', at: now });
    const res = await request(app).get('/api/templates').set('Cookie', adminCookie);
    const status = Object.fromEntries((res.body as Array<{ title: string; scan_status: string }>).map((t) => [t.title, t.scan_status]));
    expect(status['cfg:1']).toBe('unverified');
    expect(status['read:1']).toBe('clean');
  });
});
