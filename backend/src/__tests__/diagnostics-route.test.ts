/**
 * Route-level tests for GET /api/diagnostics: auth required, admin-only,
 * response shape, and no secret leakage in the payload.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { resetTrustedProxyBlockListCache } from '../helpers/trustedProxyCidrs';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let adminAuthHeader: string;
let viewerAuthHeader: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../index'));
    ({ DatabaseService } = await import('../services/DatabaseService'));

    adminAuthHeader = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;

    const viewerHash = await bcrypt.hash('viewerpass', 1);
    DatabaseService.getInstance().addUser({ username: 'diag-viewer', password_hash: viewerHash, role: 'viewer' });
    viewerAuthHeader = `Bearer ${signTestSession({ username: 'diag-viewer' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;
});

afterAll(() => {
    cleanupTestDb(tmpDir);
});

describe('GET /api/diagnostics', () => {
    it('requires authentication', async () => {
        const res = await request(app).get('/api/diagnostics');
        expect(res.status).toBe(401);
    });

    it('rejects a non-admin', async () => {
        const res = await request(app).get('/api/diagnostics').set('Authorization', viewerAuthHeader);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ADMIN_REQUIRED');
    });

    it('returns the diagnostics report for an admin', async () => {
        const res = await request(app).get('/api/diagnostics').set('Authorization', adminAuthHeader);
        expect(res.status).toBe(200);
        expect(res.body.database).toBeDefined();
        expect(res.body.encryptionKey).toBeDefined();
        expect(res.body.docker).toBeDefined();
        expect(res.body.auth.adminCount).toBeGreaterThanOrEqual(1);
        expect(Array.isArray(res.body.auth.ssoProviders)).toBe(true);
    });

    it('does not leak secret settings in the payload', async () => {
        // Use a non-auth secret so overwriting it cannot break token verification
        // (auth_jwt_secret is what the admin token is signed against).
        DatabaseService.getInstance().updateGlobalSetting('cloud_backup_secret_key', 'route-secret-value');
        const res = await request(app).get('/api/diagnostics').set('Authorization', adminAuthHeader);
        expect(res.status).toBe(200);
        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain('route-secret-value');
        expect(res.body.config.cloud_backup_secret_key).toBeUndefined();
    });
});

describe('GET /api/diagnostics/environment', () => {
    it('requires authentication', async () => {
        const res = await request(app).get('/api/diagnostics/environment');
        expect(res.status).toBe(401);
    });

    it('rejects a non-admin', async () => {
        const res = await request(app).get('/api/diagnostics/environment').set('Authorization', viewerAuthHeader);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ADMIN_REQUIRED');
    });

    it('returns the environment report for an admin', async () => {
        const res = await request(app).get('/api/diagnostics/environment').set('Authorization', adminAuthHeader);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body.checks)).toBe(true);
        const ids = (res.body.checks as Array<{ id: string }>).map(c => c.id);
        expect(ids).toEqual(['docker_socket', 'docker_compose', 'compose_dir', 'self_stack_location', 'path_mapping', 'tls', 'disk_space']);
        for (const c of res.body.checks as Array<{ status: string; detail: string }>) {
            expect(['pass', 'warn', 'fail']).toContain(c.status);
            expect(typeof c.detail).toBe('string');
        }
    });

    it('still returns 200 when discovery probe succeeds on a readable compose dir', async () => {
        const res = await request(app).get('/api/diagnostics/environment').set('Authorization', adminAuthHeader);
        expect(res.status).toBe(200);
        if (res.body.discovery) {
            expect(res.body.discovery).toMatchObject({
                composeDir: expect.any(String),
                stackCount: expect.any(Number),
                adoptCandidateCount: expect.any(Number),
                adoptCandidatesTruncated: expect.any(Boolean),
            });
        }
    });

    it('ignores a forwarded HTTPS scheme from an untrusted peer', async () => {
        const res = await request(app)
            .get('/api/diagnostics/environment')
            .set('Authorization', adminAuthHeader)
            .set('Host', 'sencho.example.com')
            .set('X-Forwarded-Proto', 'https');

        expect(res.status).toBe(200);
        const tls = (res.body.checks as Array<{ id: string; status: string }>).find(check => check.id === 'tls');
        expect(tls?.status).toBe('warn');
    });

    it('honors a forwarded HTTPS scheme from an allowlisted proxy peer', async () => {
        process.env.SENCHO_TRUSTED_PROXY_CIDRS = '127.0.0.0/8';
        resetTrustedProxyBlockListCache();
        try {
            const res = await request(app)
                .get('/api/diagnostics/environment')
                .set('Authorization', adminAuthHeader)
                .set('Host', 'sencho.example.com')
                .set('X-Forwarded-Proto', 'https');

            expect(res.status).toBe(200);
            const tls = (res.body.checks as Array<{ id: string; status: string }>).find(check => check.id === 'tls');
            expect(tls?.status).toBe('pass');
        } finally {
            delete process.env.SENCHO_TRUSTED_PROXY_CIDRS;
            resetTrustedProxyBlockListCache();
        }
    });
});
