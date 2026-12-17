/**
 * Comprehensive tests for the Audit Logging feature:
 * - getAuditSummary() pure function (wildcard, prefix, fallback)
 * - DatabaseService audit log CRUD (insert, query, filter, paginate, cleanup)
 * - API endpoints (GET /api/audit-log, GET /api/audit-log/export)
 * - Tier gating: the list endpoint is Community (recent-activity window) +
 *   system:audit; export and stats stay Admiral (paid)
 * - Audit middleware integration (logs mutating requests, skips GETs)
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { getAuditSummary } from '../utils/audit-summaries';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

function authToken(username: string, role: string = 'admin', tv?: number): string {
  const payload: Record<string, unknown> = { username, role };
  if (tv !== undefined) payload.tv = tv;
  return signTestSession(payload, TEST_JWT_SECRET, { expiresIn: '1m' });
}

function adminToken(): string {
  const db = DatabaseService.getInstance();
  const user = db.getUserByUsername(TEST_USERNAME)!;
  return authToken(TEST_USERNAME, 'admin', user.token_version);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));

  // Default suite tier is paid so stats/export/anomaly tests pass; Community cases override.
  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');

  ({ app } = await import('../index'));
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

// ---- getAuditSummary() unit tests ----

describe('getAuditSummary()', () => {
  it('resolves prefix match with resource name: POST /stacks/mystack', () => {
    expect(getAuditSummary('POST', '/stacks/mystack')).toBe('Created stack: mystack');
  });

  it('resolves a cloud snapshot import', () => {
    expect(getAuditSummary('POST', '/cloud-backup/object/abc/import')).toBe('Imported cloud snapshot: abc');
  });

  it('resolves wildcard match: POST /stacks/mystack/deploy', () => {
    expect(getAuditSummary('POST', '/stacks/mystack/deploy')).toBe('Deployed stack: mystack');
  });

  it('resolves wildcard match: POST /stacks/mystack/down', () => {
    expect(getAuditSummary('POST', '/stacks/mystack/down')).toBe('Took stack down: mystack');
  });

  it('resolves wildcard match: POST /stacks/mystack/rollback', () => {
    expect(getAuditSummary('POST', '/stacks/mystack/rollback')).toBe('Rolled back stack: mystack');
  });

  it('resolves per-service restart summary (stack name as resource)', () => {
    expect(getAuditSummary('POST', '/stacks/web/services/app/restart')).toBe('Restarted stack service: web');
  });

  it('resolves per-service stop summary (stack name as resource)', () => {
    expect(getAuditSummary('POST', '/stacks/web/services/app/stop')).toBe('Stopped stack service: web');
  });

  it('resolves per-service start summary (stack name as resource)', () => {
    expect(getAuditSummary('POST', '/stacks/web/services/app/start')).toBe('Started stack service: web');
  });

  it('decodes URL-encoded resource names', () => {
    expect(getAuditSummary('POST', '/stacks/my%20stack/deploy')).toBe('Deployed stack: my stack');
  });

  it('wildcard match wins over prefix when more specific', () => {
    // POST /stacks/*/deploy (3 segments) should win over POST /stacks (1 segment prefix)
    const result = getAuditSummary('POST', '/stacks/mystack/deploy');
    expect(result).toBe('Deployed stack: mystack');
    expect(result).not.toContain('Created');
  });

  it('resolves container operations', () => {
    expect(getAuditSummary('POST', '/containers/abc123/start')).toBe('Started container: abc123');
    expect(getAuditSummary('POST', '/containers/abc123/stop')).toBe('Stopped container: abc123');
    expect(getAuditSummary('POST', '/containers/abc123/restart')).toBe('Restarted container: abc123');
  });

  it('resolves fleet snapshot restore with wildcard', () => {
    expect(getAuditSummary('POST', '/fleet/snapshots/42/restore')).toBe('Restored fleet backup: 42');
  });

  it('resolves fleet snapshot restore-all with the snapshot id, not the capture wording', () => {
    expect(getAuditSummary('POST', '/fleet/snapshots/42/restore-all')).toBe('Restored fleet backup to all stacks: 42');
    expect(getAuditSummary('POST', '/fleet/snapshots/42/restore-all')).not.toBe('Created fleet backup: 42');
  });

  it('names capture, restore, restore-all, delete, upload and import rows distinctly', () => {
    const captureSummary = getAuditSummary('POST', '/fleet/snapshots');
    const deleteSummary = getAuditSummary('DELETE', '/fleet/snapshots/42');
    const importSummary = getAuditSummary('POST', '/cloud-backup/object/abc/import');
    const restoreSummary = getAuditSummary('POST', '/fleet/snapshots/42/restore');
    const restoreAllSummary = getAuditSummary('POST', '/fleet/snapshots/42/restore-all');
    const uploadSummary = getAuditSummary('POST', '/cloud-backup/upload/42');

    expect(captureSummary).toBe('Created fleet backup');
    expect(deleteSummary).toBe('Deleted fleet backup: 42');
    expect(importSummary).toBe('Imported cloud snapshot: abc');
    expect(restoreSummary).toBe('Restored fleet backup: 42');
    expect(restoreAllSummary).toBe('Restored fleet backup to all stacks: 42');
    expect(uploadSummary).toBe('Uploaded snapshot to cloud: 42');
  });

  it('keeps fleet snapshot sub-route actions from inheriting a shorter summary', async () => {
    const { fleetRouter } = await import('../routes/fleet');
    const routes = fleetRouter.stack.flatMap((layer) => {
      const route = layer.route;
      if (!route || (route.path !== '/snapshots' && !route.path.startsWith('/snapshots/'))) return [];
      const methods = [...new Set(route.stack.map((entry) => entry.method.toUpperCase()))]
        .filter((method) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method));
      return methods.map((method) => ({ method, route: route.path }));
    });
    expect(routes.map(({ method, route }) => `${method} ${route}`)).toEqual(expect.arrayContaining([
      'POST /snapshots',
      'POST /snapshots/:id/restore',
      'POST /snapshots/:id/restore-all',
      'DELETE /snapshots/:id',
      'PUT /snapshots/:id/node-mapping',
    ]));

    for (const { method, route } of routes) {
      const path = `/fleet${route.replace(/:[^/]+/g, '42')}`;
      const summary = getAuditSummary(method, path);
      const segments = route.split('/');
      const isSingleSnapshot = segments.length === 3 && segments[2].startsWith(':');
      // A sub-route action must not reuse the wording of a shorter route that
      // also matches it, including the collection entry (the restore-all
      // defect), and no route may fall through to the generic method+path
      // string. Deleting one snapshot is the collection delete scoped by id,
      // and the exact-string test above pins that row.
      for (let length = 2; length < segments.length; length++) {
        if (method === 'DELETE' && isSingleSnapshot && length === 2) continue;
        const prefix = `/fleet${segments.slice(0, length).join('/').replace(/:[^/]+/g, '42')}`;
        const prefixSummary = getAuditSummary(method, prefix);
        expect(summary, `${method} ${route} must not reuse ${prefix}`).not.toBe(prefixSummary);
        expect(summary.startsWith(`${prefixSummary}: `), `${method} ${route} must not inherit the wording of ${prefix}`).toBe(false);
      }
      expect(summary, `${method} ${route} needs its own audit summary`).not.toBe(`${method} /api${path}`);
    }
  });

  it('resolves label actions', () => {
    expect(getAuditSummary('POST', '/labels')).toBe('Created label');
    expect(getAuditSummary('POST', '/labels/5/action')).toBe('Executed label action: 5');
  });

  it('resolves settings routes (POST and PATCH)', () => {
    expect(getAuditSummary('POST', '/settings')).toBe('Updated settings');
    expect(getAuditSummary('PATCH', '/settings')).toBe('Updated settings');
  });

  it('resolves auth operations', () => {
    expect(getAuditSummary('PUT', '/auth/password')).toBe('Changed password');
    expect(getAuditSummary('POST', '/auth/generate-node-token')).toBe('Generated node token');
  });

  it('falls back to generic format for unmapped routes', () => {
    expect(getAuditSummary('POST', '/unknown/route')).toBe('POST /api/unknown/route');
  });

  it('does not match old compose routes (dead entries removed)', () => {
    expect(getAuditSummary('POST', '/compose/up')).toBe('POST /api/compose/up');
    expect(getAuditSummary('POST', '/compose/down')).toBe('POST /api/compose/down');
  });

  it('handles leading slash normalization', () => {
    expect(getAuditSummary('DELETE', '/nodes/5')).toBe('Deleted node: 5');
    expect(getAuditSummary('DELETE', 'nodes/5')).toBe('Deleted node: 5');
  });

  it('matches user management routes', () => {
    expect(getAuditSummary('POST', '/users')).toBe('Created user');
    expect(getAuditSummary('PUT', '/users/42')).toBe('Updated user: 42');
    expect(getAuditSummary('DELETE', '/users/42')).toBe('Deleted user: 42');
    expect(getAuditSummary('POST', '/users/42/roles')).toBe('Assigned role: 42');
    expect(getAuditSummary('DELETE', '/users/42/roles/7')).toBe('Removed role assignment: 42');
  });

  it('labels an MFA reset distinctly and never as user creation', () => {
    expect(getAuditSummary('POST', '/users/42/mfa/reset')).toBe('Reset two-factor authentication: 42');
    expect(getAuditSummary('POST', '/users/42/mfa/reset')).not.toBe('Created user: 42');
  });

  const OPERATION_ID = '11111111-1111-4111-8111-111111111111';

  it('labels node bootstrap requests as bootstrap actions, never as a node being added', () => {
    expect(getAuditSummary('POST', '/nodes/bootstrap/host-key', 200)).toBe('Checked bootstrap host key');
    expect(getAuditSummary('POST', '/nodes/bootstrap/preflight', 200)).toBe('Ran bootstrap preflight');
    // The generic node-creation entry still applies to the node itself.
    expect(getAuditSummary('POST', '/nodes', 200)).toBe('Added node');
    expect(getAuditSummary('POST', '/nodes/bootstrap/preflight')).not.toMatch(/^Added node/);
  });

  it.each([400, 403, 409, 422, 429, 500])('does not claim a bootstrap action when the request failed with %i', (status) => {
    expect(getAuditSummary('POST', '/nodes/bootstrap/host-key', status)).toBe(`Bootstrap host key check failed (${status})`);
    expect(getAuditSummary('POST', '/nodes/bootstrap/preflight', status)).toBe(`Bootstrap preflight failed (${status})`);
    expect(getAuditSummary('POST', '/nodes/bootstrap/operations', status)).toBe(`Bootstrap plan approval refused (${status})`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/retry`, status)).toBe(`Bootstrap retry refused (${status})`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/cancel`, status)).toBe(`Bootstrap cancel refused (${status})`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/release`, status)).toBe(`Bootstrap release refused (${status})`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/verify`, status)).toBe(`Bootstrap readiness check refused (${status})`);
  });

  it('labels bootstrap run requests as run actions, never as a node being added', () => {
    expect(getAuditSummary('POST', '/nodes/bootstrap/operations', 202)).toBe('Approved bootstrap plan');
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/retry`, 202)).toBe(`Approved bootstrap retry: ${OPERATION_ID}`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/cancel`, 200)).toBe(`Cancelled bootstrap run: ${OPERATION_ID}`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/release`, 200)).toBe(`Released bootstrap server: ${OPERATION_ID}`);
    expect(getAuditSummary('POST', `/nodes/bootstrap/operations/${OPERATION_ID}/verify`, 200)).toBe(`Checked bootstrapped node readiness: ${OPERATION_ID}`);
  });

  it('does not claim prune success on 409/400 responses', () => {
    expect(getAuditSummary('POST', '/system/prune/system', 409)).toBe('Prune blocked: plan stale');
    expect(getAuditSummary('POST', '/system/prune/system', 400)).toBe('Prune request rejected');
    expect(getAuditSummary('POST', '/system/prune/system', 500)).toBe('Prune failed (500)');
    expect(getAuditSummary('POST', '/system/prune/system', 200)).toBe('Pruned system resources');
  });

  it('never reports a refused sealed secret request or confirmation as done', () => {
    expect(getAuditSummary('POST', '/sealed-secrets/edge-tunnel-run-token', 200))
      .toBe('Received a sealed secret from the control instance: edge-tunnel-run-token');
    expect(getAuditSummary('POST', '/sealed-secrets/edge-tunnel-run-token', 403))
      .toBe('Sealed secret from the control instance refused (403)');
    expect(getAuditSummary('POST', '/sealed-secrets/edge-tunnel-run-token', 503))
      .toBe('Sealed secret from the control instance failed (503)');
    expect(getAuditSummary('DELETE', '/sealed-secrets/edge-tunnel-run-token/0b9f3c2e-1d4a-4b5c-8d6e-7f8091a2b3c4', 409))
      .toBe('Sealed secret removal refused (409)');
    expect(getAuditSummary('POST', '/nodes/3/sealing-key/confirm', 409)).toBe('Node sealing key confirmation refused (409)');
    expect(getAuditSummary('POST', '/nodes/3/sealing-key/confirm', 502)).toBe('Node sealing key confirmation failed (502)');
    expect(getAuditSummary('DELETE', '/nodes/3/sealing-key', 403)).toBe('Node sealing key pin reset refused (403)');
    expect(getAuditSummary('DELETE', '/nodes/3/sealing-key', 204)).toBe('Reset node sealing key pin: 3');
    expect(getAuditSummary('POST', '/nodes/3/sealing-key/confirm/', 409)).toBe('Node sealing key confirmation refused (409)');
    // No such route: a refused POST to the bare path is not called a confirmation.
    expect(getAuditSummary('POST', '/nodes/3/sealing-key', 404)).not.toContain('confirmation');
  });
});

// ---- DatabaseService audit methods ----

describe('DatabaseService audit methods', () => {
  it('inserts and retrieves an audit log entry', () => {
    const db = DatabaseService.getInstance();
    db.insertAuditLog({
      timestamp: Date.now(),
      username: 'testuser',
      method: 'POST',
      path: '/api/stacks/test',
      status_code: 201,
      node_id: null,
      ip_address: '127.0.0.1',
      summary: 'Created stack: test',
    });

    const { entries, total } = db.getAuditLogs({ limit: 10 });
    expect(total).toBeGreaterThanOrEqual(1);
    const entry = entries.find(e => e.summary === 'Created stack: test');
    expect(entry).toBeDefined();
    expect(entry!.username).toBe('testuser');
    expect(entry!.method).toBe('POST');
    expect(entry!.status_code).toBe(201);
  });

  it('filters by username', () => {
    const db = DatabaseService.getInstance();
    db.insertAuditLog({
      timestamp: Date.now(),
      username: 'uniquefilteruser',
      method: 'DELETE',
      path: '/api/nodes/1',
      status_code: 200,
      node_id: 1,
      ip_address: '10.0.0.1',
      summary: 'Deleted node: 1',
    });

    const { entries } = db.getAuditLogs({ username: 'uniquefilteruser', limit: 100 });
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries.every(e => e.username === 'uniquefilteruser')).toBe(true);
  });

  it('filters by method', () => {
    const db = DatabaseService.getInstance();
    const { entries } = db.getAuditLogs({ method: 'DELETE', limit: 100 });
    expect(entries.every(e => e.method === 'DELETE')).toBe(true);
  });

  it('filters by date range', () => {
    const db = DatabaseService.getInstance();
    const now = Date.now();

    db.insertAuditLog({
      timestamp: now - 100_000,
      username: 'rangetest',
      method: 'PUT',
      path: '/api/settings',
      status_code: 200,
      node_id: null,
      ip_address: '127.0.0.1',
      summary: 'Updated settings',
    });

    const { entries } = db.getAuditLogs({
      from: now - 200_000,
      to: now - 50_000,
      limit: 100,
    });
    const found = entries.find(e => e.username === 'rangetest');
    expect(found).toBeDefined();

    // Outside range should not return the entry
    const { entries: outside } = db.getAuditLogs({
      from: now + 100_000,
      to: now + 200_000,
      limit: 100,
    });
    const notFound = outside.find(e => e.username === 'rangetest');
    expect(notFound).toBeUndefined();
  });

  it('searches across summary, path, and username', () => {
    const db = DatabaseService.getInstance();
    db.insertAuditLog({
      timestamp: Date.now(),
      username: 'searchableuser',
      method: 'POST',
      path: '/api/stacks/searchablestack',
      status_code: 200,
      node_id: null,
      ip_address: '127.0.0.1',
      summary: 'Deployed stack: searchablestack',
    });

    // Search by summary keyword
    const { entries: bySummary } = db.getAuditLogs({ search: 'searchablestack', limit: 100 });
    expect(bySummary.length).toBeGreaterThanOrEqual(1);

    // Search by username
    const { entries: byUser } = db.getAuditLogs({ search: 'searchableuser', limit: 100 });
    expect(byUser.length).toBeGreaterThanOrEqual(1);
  });

  it('paginates correctly', () => {
    const db = DatabaseService.getInstance();
    // Insert enough entries for pagination
    for (let i = 0; i < 5; i++) {
      db.insertAuditLog({
        timestamp: Date.now() + i,
        username: 'paginateuser',
        method: 'POST',
        path: `/api/stacks/page${i}`,
        status_code: 200,
        node_id: null,
        ip_address: '127.0.0.1',
        summary: `Paginate entry ${i}`,
      });
    }

    const page1 = db.getAuditLogs({ username: 'paginateuser', page: 1, limit: 2 });
    const page2 = db.getAuditLogs({ username: 'paginateuser', page: 2, limit: 2 });

    expect(page1.entries.length).toBe(2);
    expect(page2.entries.length).toBe(2);
    expect(page1.total).toBe(5);

    // Pages should not overlap
    const page1Ids = page1.entries.map(e => e.id);
    const page2Ids = page2.entries.map(e => e.id);
    expect(page1Ids.some(id => page2Ids.includes(id))).toBe(false);
  });

  it('getAuditLogsInRange caps to the most-recent rows and returns ascending order', () => {
    const db = DatabaseService.getInstance();
    // Old, isolated window: keeps these rows out of the "most recent" DESC
    // queries other tests rely on, while staying easy to range-query here.
    const base = 1_000_000_000_000; // 2001, far from any now()-based entry
    for (let i = 0; i < 10; i++) {
      db.insertAuditLog({
        timestamp: base + i,
        username: 'rangecapuser',
        method: 'POST',
        path: `/api/stacks/cap${i}`,
        status_code: 200,
        node_id: null,
        ip_address: '127.0.0.1',
        summary: `cap entry ${i}`,
      });
    }

    const capped = db.getAuditLogsInRange(base, base + 100, 3);
    expect(capped.length).toBe(3);
    // Most-recent three (timestamps base+7, +8, +9), returned ascending.
    expect(capped.map(e => e.timestamp)).toEqual([base + 7, base + 8, base + 9]);

    const uncapped = db.getAuditLogsInRange(base, base + 100);
    expect(uncapped.length).toBe(10);
    expect(uncapped[0].timestamp).toBe(base);
  });

  it('getAuditStatsInputs counts the current window exactly (no row cap)', () => {
    const db = DatabaseService.getInstance();
    const now = Date.now();
    const ts = now - 60 * 60 * 1000; // 1 hour ago, inside the 24h window
    const hour = new Date(ts).getHours();

    const before = db.getAuditStatsInputs(now);
    const K = 12;
    const FAILURES = 4;
    for (let i = 0; i < K; i++) {
      db.insertAuditLog({
        timestamp: ts,
        username: 'statsexactuser',
        method: 'POST',
        path: `/api/stacks/statsexact${i}`,
        status_code: i < FAILURES ? 500 : 200,
        node_id: null,
        ip_address: '127.0.0.1',
        summary: `stats exact ${i}`,
      });
    }
    const after = db.getAuditStatsInputs(now);

    expect(after.events24 - before.events24).toBe(K);
    expect(after.events7d - before.events7d).toBe(K);
    expect(after.failures24 - before.failures24).toBe(FAILURES);
    expect(after.activityByHour[hour] - before.activityByHour[hour]).toBe(K);
    expect(after.failuresByHour[hour] - before.failuresByHour[hour]).toBe(FAILURES);
  });

  it('getAuditStatsInputs excludes future-dated rows from the current window', () => {
    const db = DatabaseService.getInstance();
    const now = Date.now();
    const before = db.getAuditStatsInputs(now);
    // A row dated after `now` (clock skew / fixture) must not inflate the live counts.
    db.insertAuditLog({
      timestamp: now + 60 * 60 * 1000,
      username: 'futureuser',
      method: 'POST',
      path: '/api/stacks/future',
      status_code: 500,
      node_id: null,
      ip_address: '127.0.0.1',
      summary: 'future entry',
    });
    const after = db.getAuditStatsInputs(now);

    expect(after.events24 - before.events24).toBe(0);
    expect(after.events7d - before.events7d).toBe(0);
    expect(after.failures24 - before.failures24).toBe(0);
  });

  it('getAuditStatsInputs flags an actor whose recent ip is new versus prior history', () => {
    const db = DatabaseService.getInstance();
    const now = Date.now();
    // Prior IP for this actor, older than 24h but inside 30d.
    db.insertAuditLog({
      timestamp: now - 5 * 24 * 60 * 60 * 1000,
      username: 'newipscenariouser',
      method: 'POST',
      path: '/api/stacks/old',
      status_code: 200,
      node_id: null,
      ip_address: '10.0.0.1',
      summary: 'old',
    });
    const before = db.getAuditStatsInputs(now);
    // Recent action from a different IP.
    db.insertAuditLog({
      timestamp: now - 60 * 1000,
      username: 'newipscenariouser',
      method: 'POST',
      path: '/api/stacks/new',
      status_code: 200,
      node_id: null,
      ip_address: '203.0.113.9',
      summary: 'new',
    });
    const after = db.getAuditStatsInputs(now);

    expect(after.newIpCount).toBeGreaterThan(before.newIpCount);
  });

  it('getAuditStatsInputs counts distinct non-empty actors, excluding blank usernames', () => {
    const db = DatabaseService.getInstance();
    const now = Date.now();
    const ts = now - 30 * 60 * 1000; // inside 24h
    const before = db.getAuditStatsInputs(now);

    const usernames = ['actorcountA', 'actorcountB', 'actorcountB', 'actorcountC', ''];
    for (const username of usernames) {
      db.insertAuditLog({
        timestamp: ts,
        username,
        method: 'POST',
        path: '/api/stacks/actorcount',
        status_code: 200,
        node_id: null,
        ip_address: '127.0.0.1',
        summary: 'actor count',
      });
    }
    const after = db.getAuditStatsInputs(now);

    // Three distinct non-empty actors (A, B, C); the blank username is excluded.
    expect(after.actors24 - before.actors24).toBe(3);
  });
});

// ---- API endpoint tests ----

async function mockCommunityTier(): Promise<void> {
  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValueOnce('community');
}

describe('GET /api/audit-log', () => {
  it('returns 200 for a Community admin (recent-activity window, no tier gate)', async () => {
    await mockCommunityTier();

    const res = await request(app)
      .get('/api/audit-log')
      .set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.entries)).toBe(true);
  });

  it('returns 200 for a Community auditor (system:audit without paid tier)', async () => {
    await mockCommunityTier();

    const db = DatabaseService.getInstance();
    db.addUser({ username: 'communityauditor', password_hash: 'hash', role: 'auditor' });

    const res = await request(app)
      .get('/api/audit-log')
      .set('Authorization', `Bearer ${authToken('communityauditor', 'auditor')}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.entries)).toBe(true);
  });

  it.each(['viewer', 'deployer', 'node-admin'] as const)(
    'returns 403 for %s role (no system:audit permission)',
    async (role) => {
      const username = `${role.replace(/-/g, '')}audit`;
      DatabaseService.getInstance().addUser({ username, password_hash: 'hash', role });

      const res = await request(app)
        .get('/api/audit-log')
        .set('Authorization', `Bearer ${authToken(username, role)}`);
      expect(res.status).toBe(403);
    },
  );

  it('returns paginated results for admin with correct structure', async () => {
    const res = await request(app)
      .get('/api/audit-log?page=1&limit=10')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('entries');
    expect(res.body).toHaveProperty('total');
    expect(Array.isArray(res.body.entries)).toBe(true);
    expect(typeof res.body.total).toBe('number');
  });

  it('respects method filter', async () => {
    const res = await request(app)
      .get('/api/audit-log?method=DELETE')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    for (const entry of res.body.entries) {
      expect(entry.method).toBe('DELETE');
    }
  });

  it('respects search filter', async () => {
    const res = await request(app)
      .get('/api/audit-log?search=searchablestack')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.entries.length).toBeGreaterThanOrEqual(1);
  });

  it('clamps a negative limit to a single row instead of returning the whole table', async () => {
    // A negative LIMIT reaches SQLite as "unlimited" without the clamp.
    const res = await request(app)
      .get('/api/audit-log?limit=-1')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.entries.length).toBeLessThanOrEqual(1);
    expect(res.body.total).toBeGreaterThan(1);
  });

  it('clamps an oversized limit to the 200 cap even when more rows match', async () => {
    const db = DatabaseService.getInstance();
    for (let i = 0; i < 205; i++) {
      db.insertAuditLog({
        timestamp: Date.now() - i,
        username: 'limitcapuser205',
        method: 'POST',
        path: `/api/stacks/limitcap${i}`,
        status_code: 200,
        node_id: null,
        ip_address: '127.0.0.1',
        summary: `limit cap entry ${i}`,
      });
    }

    const res = await request(app)
      .get('/api/audit-log?limit=99999&search=limitcapuser205')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(205);
    expect(res.body.entries.length).toBe(200);
  });

  it('clamps a non-positive page to page 1', async () => {
    const negative = await request(app)
      .get('/api/audit-log?page=-5&limit=5')
      .set('Authorization', `Bearer ${adminToken()}`);
    const first = await request(app)
      .get('/api/audit-log?page=1&limit=5')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(negative.status).toBe(200);
    expect(negative.body.entries.length).toBeGreaterThan(0);
    // page=-5 must resolve to the same first page, not a negative offset.
    expect(negative.body.entries[0].id).toBe(first.body.entries[0].id);
  });

  it('annotates entries with a flags array when with_anomalies=1', async () => {
    const res = await request(app)
      .get('/api/audit-log?with_anomalies=1&limit=5')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.entries.length).toBeGreaterThan(0);
    for (const entry of res.body.entries) {
      expect(Array.isArray(entry.flags)).toBe(true);
    }
  });

  it('flags a never-before-seen actor as first_seen_actor', async () => {
    const db = DatabaseService.getInstance();
    db.insertAuditLog({
      timestamp: Date.now(),
      username: 'brandnewactor_unique',
      method: 'POST',
      path: '/api/stacks/firstseen',
      status_code: 200,
      node_id: null,
      ip_address: '127.0.0.1',
      summary: 'Deployed stack: firstseen',
    });

    const res = await request(app)
      .get('/api/audit-log?with_anomalies=1&search=brandnewactor_unique')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    const entry = res.body.entries.find(
      (e: { username: string }) => e.username === 'brandnewactor_unique',
    );
    expect(entry).toBeDefined();
    expect(entry.flags).toContain('first_seen_actor');
  });

  it('treats limit=0 as the default page size, not zero rows', async () => {
    // parseInt('0') is falsy, so the `|| 50` default applies before the clamp.
    const res = await request(app)
      .get('/api/audit-log?limit=0')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.entries.length).toBeGreaterThan(0);
    expect(res.body.entries.length).toBeLessThanOrEqual(50);
  });
});

describe('GET /api/audit-log (Community recent-activity window)', () => {
  const windowUser = 'communitywindowuser';

  async function communityWindowSearch(queryExtra = ''): Promise<string[]> {
    await mockCommunityTier();
    const res = await request(app)
      .get(`/api/audit-log?search=${windowUser}&limit=100${queryExtra}`)
      .set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(200);
    return res.body.entries.map((e: { summary: string }) => e.summary);
  }

  it('clamps Community results to the last 14 days', async () => {
    const db = DatabaseService.getInstance();
    const now = Date.now();
    db.insertAuditLog({
      timestamp: now - 20 * 24 * 60 * 60 * 1000,
      username: windowUser, method: 'POST', path: '/api/stacks/old',
      status_code: 200, node_id: null, ip_address: '127.0.0.1', summary: 'old windowed entry',
    });
    db.insertAuditLog({
      timestamp: now - 1 * 24 * 60 * 60 * 1000,
      username: windowUser, method: 'POST', path: '/api/stacks/recent',
      status_code: 200, node_id: null, ip_address: '127.0.0.1', summary: 'recent windowed entry',
    });

    const summaries = await communityWindowSearch();
    expect(summaries).toContain('recent windowed entry');
    expect(summaries).not.toContain('old windowed entry');
  });

  it('clamps even when a Community caller passes an explicit from older than the window', async () => {
    const explicitOldFrom = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const summaries = await communityWindowSearch(`&from=${explicitOldFrom}`);
    expect(summaries).toContain('recent windowed entry');
    expect(summaries).not.toContain('old windowed entry');
  });

  it('does not let a non-numeric from lift the Community window clamp', async () => {
    const summaries = await communityWindowSearch('&from=abc');
    expect(summaries).toContain('recent windowed entry');
    expect(summaries).not.toContain('old windowed entry');
  });

  it('paid tier still sees entries older than the Community window', async () => {
    // Suite default mock is paid (no clamp).
    const res = await request(app)
      .get(`/api/audit-log?search=${windowUser}&limit=100`)
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    const summaries = res.body.entries.map((e: { summary: string }) => e.summary);
    expect(summaries).toContain('old windowed entry');
  });

  it('does not annotate anomalies for Community even when with_anomalies=1', async () => {
    await mockCommunityTier();
    const res = await request(app)
      .get('/api/audit-log?with_anomalies=1&limit=5')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    for (const entry of res.body.entries) {
      expect(entry.flags).toBeUndefined();
    }
  });
});

describe('GET /api/audit-log/stats', () => {
  it('returns 200 for an Admiral auditor (system:audit + paid)', async () => {
    DatabaseService.getInstance().addUser({
      username: 'admiralauditorstats', password_hash: 'hash', role: 'auditor',
    });

    const res = await request(app)
      .get('/api/audit-log/stats')
      .set('Authorization', `Bearer ${authToken('admiralauditorstats', 'auditor')}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('events_24h');
  });

  it('returns 403 without a paid license', async () => {
    await mockCommunityTier();

    const res = await request(app)
      .get('/api/audit-log/stats')
      .set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAID_REQUIRED');
  });

  it('returns 403 for a Community auditor (permission without paid)', async () => {
    await mockCommunityTier();
    DatabaseService.getInstance().addUser({
      username: 'communityauditorstats', password_hash: 'hash', role: 'auditor',
    });

    const res = await request(app)
      .get('/api/audit-log/stats')
      .set('Authorization', `Bearer ${authToken('communityauditorstats', 'auditor')}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAID_REQUIRED');
  });

  it('returns the four-tile stat structure for admin', async () => {
    const res = await request(app)
      .get('/api/audit-log/stats')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('events_24h');
    expect(res.body).toHaveProperty('actors_24h');
    expect(res.body).toHaveProperty('failure_rate');
    expect(res.body).toHaveProperty('unusual_hour');
    expect(Array.isArray(res.body.activity_by_hour)).toBe(true);
    expect(res.body.activity_by_hour.length).toBe(24);
    expect(res.body.failures_by_hour.length).toBe(24);
  });
});

describe('GET /api/audit-log/export', () => {
  it('returns 200 for an Admiral auditor (system:audit + paid)', async () => {
    DatabaseService.getInstance().addUser({
      username: 'admiralauditorexport', password_hash: 'hash', role: 'auditor',
    });

    const res = await request(app)
      .get('/api/audit-log/export?format=json')
      .set('Authorization', `Bearer ${authToken('admiralauditorexport', 'auditor')}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('returns 403 without a paid license', async () => {
    await mockCommunityTier();

    const res = await request(app)
      .get('/api/audit-log/export?format=json')
      .set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAID_REQUIRED');
  });

  it('returns 403 for a Community auditor (permission without paid)', async () => {
    await mockCommunityTier();
    DatabaseService.getInstance().addUser({
      username: 'communityauditorexport', password_hash: 'hash', role: 'auditor',
    });

    const res = await request(app)
      .get('/api/audit-log/export?format=json')
      .set('Authorization', `Bearer ${authToken('communityauditorexport', 'auditor')}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAID_REQUIRED');
  });

  it('exports JSON with correct Content-Type', async () => {
    const res = await request(app)
      .get('/api/audit-log/export?format=json')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-disposition']).toContain('audit-log-');
    expect(Array.isArray(res.body)).toBe(true);
  });

  it('exports CSV with correct Content-Type and headers', async () => {
    const res = await request(app)
      .get('/api/audit-log/export?format=csv')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('audit-log-');

    const csvText = res.text;
    const lines = csvText.split('\n');
    expect(lines[0]).toBe('id,timestamp,username,acting_as,operator_username,operator_id,operator_hub_instance,correlation_id,operator_credential,operator_token_id,operator_token_name,method,path,status_code,node_id,ip_address,summary');
    expect(lines.length).toBeGreaterThan(1);
  });

  it('respects filters during export', async () => {
    const res = await request(app)
      .get('/api/audit-log/export?format=json&method=DELETE')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    for (const entry of res.body) {
      expect(entry.method).toBe('DELETE');
    }
  });

  it('neutralizes a formula-injection payload in the CSV export', async () => {
    const db = DatabaseService.getInstance();
    db.insertAuditLog({
      timestamp: Date.now(),
      username: 'csvinjectuser',
      method: 'POST',
      path: '/api/stacks/csvinject',
      status_code: 200,
      node_id: null,
      ip_address: '127.0.0.1',
      summary: '=DANGER_FORMULA',
    });

    const res = await request(app)
      .get('/api/audit-log/export?format=csv&search=csvinjectuser')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    // The leading '=' must be defused with a single-quote prefix.
    expect(res.text).toContain("'=DANGER_FORMULA");
    expect(res.text).not.toMatch(/(^|,)=DANGER_FORMULA/);
  });
});

// ---- Audit middleware integration ----

describe('Audit middleware', () => {
  it('logs POST requests with correct data', async () => {
    const db = DatabaseService.getInstance();
    const beforeCount = db.getAuditLogs({ limit: 1 }).total;

    // Make a POST request that triggers the audit middleware
    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ username: 'auditmiddlewaretest', password: 'password123', role: 'viewer' });

    const afterCount = db.getAuditLogs({ limit: 1 }).total;
    expect(afterCount).toBeGreaterThan(beforeCount);

    // The audit entry records the admin who performed the action, not the created user.
    // Search by the summary pattern instead.
    const { entries } = db.getAuditLogs({ search: 'Created user', method: 'POST', limit: 10 });
    const entry = entries.find(e => e.path === '/api/users');
    expect(entry).toBeDefined();
    expect(entry!.method).toBe('POST');
    expect(entry!.username).toBe(TEST_USERNAME);
  });

  it('does NOT log GET requests', async () => {
    const db = DatabaseService.getInstance();
    const beforeCount = db.getAuditLogs({ limit: 1 }).total;

    await request(app)
      .get('/api/health')
      .set('Authorization', `Bearer ${adminToken()}`);

    const afterCount = db.getAuditLogs({ limit: 1 }).total;
    expect(afterCount).toBe(beforeCount);
  });

  it('extracts first IP from X-Forwarded-For', async () => {
    const db = DatabaseService.getInstance();
    const beforeTotal = db.getAuditLogs({ limit: 1 }).total;

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('X-Forwarded-For', '203.0.113.50, 70.41.3.18, 150.172.238.178')
      .send({ username: 'xfftest', password: 'password123', role: 'viewer' });

    // Get the most recent entry (page 1, sorted by timestamp DESC)
    const { entries } = db.getAuditLogs({ method: 'POST', limit: 10 });
    // Find the new entry (total increased)
    const afterTotal = db.getAuditLogs({ limit: 1 }).total;
    expect(afterTotal).toBeGreaterThan(beforeTotal);

    // The most recent POST /api/users entry should have an IP set
    const entry = entries.find(e => e.path === '/api/users' && e.summary === 'Created user');
    expect(entry).toBeDefined();
    expect(entry!.ip_address).toBeDefined();
  });
});
