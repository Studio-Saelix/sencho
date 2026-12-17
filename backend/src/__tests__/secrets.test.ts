/**
 * Tests for Fleet Secrets v1 MVP:
 *  - parseEnv / serializeEnv round-trip
 *  - applyOverlay / computeDiff
 *  - encrypt round-trip via CryptoService
 *  - DatabaseService secret + version + push CRUD
 *  - SecretsService versioning, readImportOverlay / previewImport / applyImport,
 *    executePush aggregation
 *  - Route guards (requireAdmin 403, requireUserSession 403, push lock 409)
 *  - Hub-only enforcement is covered in hub-only-guard.test.ts
 *  - developer_mode diagnostics gating (and that diagnostics never log the secret value)
 *  - getAuditSummary patterns for /secrets routes
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import fs from 'fs';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { getAuditSummary } from '../utils/audit-summaries';
import { parseEnv, serializeEnv, applyOverlay, computeDiff, SecretOpError } from '../services/SecretsService';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let SecretsService: typeof import('../services/SecretsService').SecretsService;
let CryptoService: typeof import('../services/CryptoService').CryptoService;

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

function clearSecretsTables(): void {
    const db = DatabaseService.getInstance().getDb();
    db.prepare('DELETE FROM secret_pushes').run();
    db.prepare('DELETE FROM secret_versions').run();
    db.prepare('DELETE FROM secrets').run();
}

// Shared by the admin-role and machine-credential matrices: one representative
// call per secrets endpoint. requireUserSession and requireAdmin both run before
// requireBody and param parsing, so a bodyless request still surfaces the guard.
const SECRET_ENDPOINTS: Array<[string, string]> = [
    ['get', '/api/secrets'],
    ['post', '/api/secrets'],
    ['get', '/api/secrets/1'],
    ['patch', '/api/secrets/1'],
    ['delete', '/api/secrets/1'],
    ['get', '/api/secrets/1/versions'],
    ['post', '/api/secrets/1/import-from-stack/preview'],
    ['post', '/api/secrets/1/import-from-stack'],
    ['post', '/api/secrets/1/reveal-grant'],
    ['post', '/api/secrets/1/reveal'],
    ['post', '/api/secrets/1/replace'],
    ['post', '/api/secrets/1/push/preview'],
    ['post', '/api/secrets/1/push'],
];

function callWithToken(method: string, p: string, token: string) {
    const agent = request(app);
    const r = method === 'get' ? agent.get(p)
        : method === 'post' ? agent.post(p)
        : method === 'patch' ? agent.patch(p)
        : method === 'put' ? agent.put(p)
        : agent.delete(p);
    return r.set('Authorization', `Bearer ${token}`);
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ DatabaseService } = await import('../services/DatabaseService'));
    ({ SecretsService } = await import('../services/SecretsService'));
    ({ CryptoService } = await import('../services/CryptoService'));

    ({ app } = await import('../index'));
});

afterAll(() => {
    vi.restoreAllMocks();
    cleanupTestDb(tmpDir);
});

beforeEach(() => {
    clearSecretsTables();
});

// ---- Pure functions ----

describe('parseEnv / serializeEnv', () => {
    it('parses simple key=value lines', () => {
        const kv = parseEnv('FOO=bar\nBAZ=qux\n');
        expect(kv).toEqual({ FOO: 'bar', BAZ: 'qux' });
    });

    it('drops blank lines and # comments', () => {
        const kv = parseEnv('# comment\n\nFOO=bar\n# another\n');
        expect(kv).toEqual({ FOO: 'bar' });
    });

    it('strips matching outer double quotes and decodes escapes', () => {
        const kv = parseEnv('FOO="hello world"\nBAR="multi\\nline"\n');
        expect(kv.FOO).toBe('hello world');
        expect(kv.BAR).toBe('multi\nline');
    });

    it('strips matching outer single quotes literally', () => {
        const kv = parseEnv("FOO='raw \\n value'\n");
        expect(kv.FOO).toBe('raw \\n value');
    });

    it('handles empty values', () => {
        const kv = parseEnv('EMPTY=\nNON_EMPTY=x\n');
        expect(kv.EMPTY).toBe('');
        expect(kv.NON_EMPTY).toBe('x');
    });

    it('strips trailing inline comments on bare values', () => {
        const kv = parseEnv('FOO=bar # trailing\n');
        expect(kv.FOO).toBe('bar');
    });

    it('drops malformed keys', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const kv = parseEnv('1BAD=oops\nGOOD=ok\n');
        expect(kv).toEqual({ GOOD: 'ok' });
        warnSpy.mockRestore();
    });

    it('round-trips serialize → parse', () => {
        const original = { FOO: 'simple', SPACED: 'two words', QUOTED: 'has "quote"', EMPTY: '' };
        const serialized = serializeEnv(original);
        const parsed = parseEnv(serialized);
        expect(parsed).toEqual(original);
    });

    it('returns empty string for empty map', () => {
        expect(serializeEnv({})).toBe('');
    });
});

describe('applyOverlay / computeDiff', () => {
    it('preserves keys absent from overlay (overlay merge)', () => {
        const merged = applyOverlay({ KEEP: 'x', REPLACE: 'old' }, { REPLACE: 'new', NEW: 'fresh' });
        expect(merged).toEqual({ KEEP: 'x', REPLACE: 'new', NEW: 'fresh' });
    });

    it('classifies all four diff statuses', () => {
        const diff = computeDiff(
            { KEEP: 'same', REPLACE: 'old', GONE: 'orphan' },
            { KEEP: 'same', REPLACE: 'new', NEW: 'fresh' },
        );
        const byKey = Object.fromEntries(diff.map(e => [e.key, e]));
        expect(byKey.KEEP.status).toBe('unchanged');
        expect(byKey.REPLACE.status).toBe('changed');
        expect(byKey.REPLACE.before).toBe('old');
        expect(byKey.REPLACE.after).toBe('new');
        expect(byKey.NEW.status).toBe('added');
        expect(byKey.GONE.status).toBe('removed');
        expect(byKey.GONE.before).toBe('orphan');
    });

    it('treats a key named like a prototype slot as added, not changed', () => {
        const diff = computeDiff({ KEEP: 'same' }, { KEEP: 'same', constructor: 'fresh' });
        const added = diff.find(e => e.key === 'constructor');
        expect(added?.status).toBe('added');
        expect(added?.after).toBe('fresh');
    });
});

// ---- Encryption round-trip ----

describe('encryption via CryptoService', () => {
    it('round-trips a JSON-encoded KV map', () => {
        const kv = { DB_URL: 'postgres://localhost/app', API_KEY: 'abc123' };
        const cipher = CryptoService.getInstance().encrypt(JSON.stringify(kv));
        expect(cipher.startsWith('enc:')).toBe(true);
        const plain = CryptoService.getInstance().decrypt(cipher);
        expect(JSON.parse(plain)).toEqual(kv);
    });
});

// ---- DatabaseService secret accessors ----

describe('DatabaseService secret accessors', () => {
    it('creates a secret with v1 and bumps to v2 on update', () => {
        const db = DatabaseService.getInstance();
        const created = db.createSecretWithVersion({
            name: 'creds',
            description: 'app creds',
            encryptedPayload: 'enc:dummy',
            keyCount: 2,
            createdBy: TEST_USERNAME,
            note: '',
        });
        expect(created.version).toBe(1);
        const row = db.getSecret(created.id)!;
        expect(row.current_version).toBe(1);

        const updated = db.updateSecretWithVersion({
            secretId: created.id,
            description: 'updated',
            encryptedPayload: 'enc:dummy2',
            keyCount: 3,
            createdBy: TEST_USERNAME,
            note: 'added DEBUG',
        });
        expect(updated.version).toBe(2);
        const refreshed = db.getSecret(created.id)!;
        expect(refreshed.current_version).toBe(2);
        expect(refreshed.description).toBe('updated');

        const versions = db.listSecretVersions(created.id);
        expect(versions.map(v => v.version)).toEqual([2, 1]);
    });

    it('cascades versions and pushes on delete', () => {
        const db = DatabaseService.getInstance();
        const created = db.createSecretWithVersion({
            name: 'to-delete',
            description: '',
            encryptedPayload: 'enc:x',
            keyCount: 1,
            createdBy: TEST_USERNAME,
            note: '',
        });
        db.insertSecretPushes([{
            secret_id: created.id,
            version: 1,
            push_id: 'push-1',
            node_id: 1,
            stack_name: 'demo',
            env_file_basename: '.env',
            status: 'ok',
            error: '',
            added_count: 1,
            changed_count: 0,
            unchanged_count: 0,
            pushed_by: TEST_USERNAME,
            pushed_at: Date.now(),
        }]);
        expect(db.deleteSecret(created.id)).toBe(true);
        expect(db.getSecret(created.id)).toBeUndefined();
        expect(db.listSecretVersions(created.id)).toEqual([]);
        expect(db.listSecretPushes(created.id)).toEqual([]);
    });
});

// ---- SecretsService versioning + decryption ----

describe('SecretsService', () => {
    it('encrypts on create and decrypts on read', () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({
            name: 'app-secrets',
            description: 'app',
            kv: { DB_URL: 'postgres://x', API_KEY: 'abc' },
            user: TEST_USERNAME,
        });
        const kv = svc.getDecryptedKv(id);
        expect(kv).toEqual({ DB_URL: 'postgres://x', API_KEY: 'abc' });
        // Stored payload must be encrypted, not plaintext.
        const versionRow = DatabaseService.getInstance().getCurrentSecretVersion(id)!;
        expect(versionRow.encrypted_payload.startsWith('enc:')).toBe(true);
        expect(versionRow.encrypted_payload).not.toContain('postgres://x');
    });

    it('rejects invalid env keys at create', () => {
        const svc = SecretsService.getInstance();
        expect(() => svc.create({
            name: 'bad-keys',
            kv: { '1BAD': 'value' },
            user: TEST_USERNAME,
        })).toThrow(SecretOpError);
        expect(() => svc.create({
            name: 'bad-keys',
            kv: { '1BAD': 'value' },
            user: TEST_USERNAME,
        })).toThrow(/Invalid env key/);
    });

    it('listVersions returns newest first', () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'v-list', kv: { A: '1' }, user: TEST_USERNAME });
        svc.applyPatch(id, {
            expectedVersion: 1,
            ops: [{ op: 'set', key: 'A', value: '2' }, { op: 'set', key: 'B', value: '3' }],
            user: TEST_USERNAME,
            note: 'add B',
        });
        svc.applyPatch(id, {
            expectedVersion: 2,
            ops: [{ op: 'set', key: 'A', value: '4' }, { op: 'remove', key: 'B' }],
            user: TEST_USERNAME,
        });
        const versions = svc.listVersions(id);
        expect(versions.map(v => v.version)).toEqual([3, 2, 1]);
        expect(versions[1].note).toBe('add B');
    });
});

// ---- readImportOverlay against the local node ----

describe('SecretsService.readImportOverlay (local node)', () => {
    beforeEach(() => {
        const composeDir = process.env.COMPOSE_DIR!;
        const stackDir = path.join(composeDir, 'demo');
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, '.env'), 'DB_URL=postgres://x\nAPI_KEY=abc\n');
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');
    });

    it('reads the local stack .env into a KV map server-side', async () => {
        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const overlay = await SecretsService.getInstance().readImportOverlay(localNode.id, 'demo', '.env');
        expect(overlay.kv).toEqual({ DB_URL: 'postgres://x', API_KEY: 'abc' });
        expect(overlay.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    });
});

// ---- executePush against the local node ----

/** The target list an apply must present, taken from the preview it sends. */
function expectedTargetsFor(targets: Array<{ nodeId: number; fingerprint: string | null }>): Array<{ nodeId: number; fingerprint: string | null }> {
    return targets.map(({ nodeId, fingerprint }) => ({ nodeId, fingerprint }));
}

describe('SecretsService.executePush (local node)', () => {
    beforeEach(() => {
        const composeDir = process.env.COMPOSE_DIR!;
        const stackDir = path.join(composeDir, 'targetstack');
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, '.env'), 'EXISTING=keep\nAPI_KEY=old\n');
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');
    });

    it('overlays bundle keys onto the existing .env and records audit rows', async () => {
        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const svc = SecretsService.getInstance();

        const { id } = svc.create({
            name: 'push-bundle',
            kv: { API_KEY: 'new', DEBUG: '1' },
            user: TEST_USERNAME,
        });

        const selector = { type: 'nodes' as const, ids: [localNode.id] };
        const plan = await svc.previewPushDiff(id, selector, 'targetstack', '.env');
        const result = await svc.executePush(id, {
            selector,
            stackName: 'targetstack',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        });

        expect(result.results).toHaveLength(1);
        expect(result.results[0].status).toBe('ok');
        expect(result.results[0].added).toBe(1); // DEBUG
        expect(result.results[0].changed).toBe(1); // API_KEY

        const composeDir = process.env.COMPOSE_DIR!;
        const envText = fs.readFileSync(path.join(composeDir, 'targetstack', '.env'), 'utf-8');
        const kv = parseEnv(envText);
        // Overlay: existing EXISTING preserved, API_KEY replaced, DEBUG added.
        expect(kv.EXISTING).toBe('keep');
        expect(kv.API_KEY).toBe('new');
        expect(kv.DEBUG).toBe('1');

        const pushes = db.listSecretPushes(id);
        expect(pushes).toHaveLength(1);
        expect(pushes[0].status).toBe('ok');
        expect(pushes[0].push_id).toBe(result.pushId);
    });

    it('refuses a push whose target stack changed even when the env contents are identical', async () => {
        const composeDir = process.env.COMPOSE_DIR!;
        const previewedStack = path.join(composeDir, 'binding-previewed');
        const otherStack = path.join(composeDir, 'binding-other');
        for (const stackDir of [previewedStack, otherStack]) {
            fs.mkdirSync(stackDir, { recursive: true });
            fs.writeFileSync(path.join(stackDir, '.env'), 'EXISTING=keep\n');
            fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');
        }

        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-stack-binding', kv: { EXISTING: 'new' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [localNode.id] };
        const plan = await svc.previewPushDiff(id, selector, 'binding-previewed', '.env');

        await expect(svc.executePush(id, {
            selector,
            stackName: 'binding-other',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        })).rejects.toMatchObject({
            name: 'PushTargetChangedError',
            reason: 'changed',
            message: expect.stringMatching(/env file changed since you previewed/),
        });

        expect(fs.readFileSync(path.join(otherStack, '.env'), 'utf-8')).toBe('EXISTING=keep\n');
        expect(db.listSecretPushes(id)).toHaveLength(0);
    });

    it('marks a node failed when the env file is not declared and continues', async () => {
        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-bad-file', kv: { X: '1' }, user: TEST_USERNAME });

        const selector = { type: 'nodes' as const, ids: [localNode.id] };
        const plan = await svc.previewPushDiff(id, selector, 'targetstack', 'nonexistent.env');
        const result = await svc.executePush(id, {
            selector,
            stackName: 'targetstack',
            envFileBasename: 'nonexistent.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        });

        expect(result.results[0].status).toBe('failed');
        expect(result.results[0].error).toMatch(/not found/);
    });
});

describe('SecretsService.executePush (remote node)', () => {
    let server: http.Server;
    let remoteId: number;
    let remoteEnv = 'REMOTE_ONLY=old\n';
    let writes: string[] = [];
    let remoteReadFails = false;
    let afterWrite: (() => void) | null = null;
    /** The remote routes that answer as a node whose env directory a data restore is overwriting. */
    let remoteFenced = new Set<'envs' | 'env' | 'put'>();
    /** The remote env read answers a 409 that is not a data restore. */
    let remoteOther409 = false;
    const FENCE_MESSAGE = 'A data restore is overwriting the directory "/srv/app", and Sencho cannot prove this stays clear of it.';

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const route = req.method === 'PUT' ? 'put' : url.pathname.endsWith('/envs') ? 'envs' : 'env';
            if (remoteOther409 && route === 'env') {
                res.statusCode = 409;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: "app's env file path is a directory" }));
                return;
            }
            if (remoteFenced.has(route)) {
                res.statusCode = 409;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: FENCE_MESSAGE, code: 'data_restore' }));
                return;
            }
            if (req.method === 'GET' && url.pathname.endsWith('/envs')) {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ envFiles: ['/srv/app/.env'] }));
                return;
            }
            if (req.method === 'GET' && url.pathname.endsWith('/env')) {
                if (remoteReadFails) {
                    res.statusCode = 500;
                    res.end('read failed');
                    return;
                }
                res.setHeader('X-Env-Exists', 'true');
                res.end(remoteEnv);
                return;
            }
            if (req.method === 'PUT' && url.pathname.endsWith('/env')) {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', () => {
                    writes.push(body);
                    res.setHeader('Content-Type', 'application/json');
                    res.end('{"ok":true}');
                    const mutate = afterWrite;
                    afterWrite = null;
                    mutate?.();
                });
                return;
            }
            res.statusCode = 404;
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address() as AddressInfo;
        remoteId = DatabaseService.getInstance().addNode({
            name: 'secrets-remote',
            type: 'remote',
            mode: 'proxy',
            compose_dir: '/tmp/compose',
            is_default: false,
            api_url: `http://127.0.0.1:${address.port}`,
            api_token: 'remote-token',
        });
    });

    afterAll(async () => {
        DatabaseService.getInstance().deleteNode(remoteId);
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        remoteEnv = 'REMOTE_ONLY=old\n';
        writes = [];
        remoteReadFails = false;
        afterWrite = null;
        remoteFenced = new Set();
        remoteOther409 = false;
    });

    it('refuses an import from a remote node under a data restore the way a local one is refused', async () => {
        const svc = SecretsService.getInstance();
        const { SecretSourceRefusedError } = await import('../services/SecretsService');
        for (const route of ['envs', 'env'] as const) {
            remoteFenced = new Set([route]);
            const refused = svc.readImportOverlay(remoteId, 'app', '.env');
            await expect(refused, route).rejects.toBeInstanceOf(SecretSourceRefusedError);
            await expect(refused, route).rejects.toThrow(FENCE_MESSAGE);
        }
        const { id } = svc.create({ name: 'import-remote-fenced', kv: { X: '1' }, user: TEST_USERNAME });
        const preview = await request(app)
            .post(`/api/secrets/${id}/import-from-stack/preview`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ nodeId: remoteId, stackName: 'app', envFileBasename: '.env' });
        expect(preview.status).toBe(400);
        expect(preview.body).toMatchObject({ code: 'IMPORT_SOURCE_REFUSED', error: FENCE_MESSAGE });
    });

    it('keeps a remote 409 that is not a data restore a plain failure', async () => {
        const svc = SecretsService.getInstance();
        const { SecretSourceRefusedError } = await import('../services/SecretsService');
        remoteOther409 = true;
        const failed = svc.readImportOverlay(remoteId, 'app', '.env');
        await expect(failed).rejects.toThrow(/HTTP 409/);
        await expect(failed).rejects.not.toBeInstanceOf(SecretSourceRefusedError);
    });

    it('refuses a remote push under a data restore: as a whole when its preview read the target, per target when the write is refused', async () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-remote-fenced', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [remoteId] };
        const push = (plan: Awaited<ReturnType<typeof svc.previewPushDiff>>) => svc.executePush(id, {
            selector,
            stackName: 'app',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        });
        const plan = await svc.previewPushDiff(id, selector, 'app', '.env');
        remoteFenced = new Set(['env']);
        await expect(push(plan)).rejects.toMatchObject({ name: 'PushTargetChangedError', reason: 'unreachable' });
        expect(writes).toHaveLength(0);
        // The read still passes and the node's env editor refuses the write.
        remoteFenced = new Set(['put']);
        const result = await push(await svc.previewPushDiff(id, selector, 'app', '.env'));
        expect(result.results[0].status).toBe('failed');
        expect(result.results[0].error).toContain('data_restore');
        expect(writes).toHaveLength(0);
    });

    it('refuses a remote target whose env file changed after the preview', async () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-remote-drift', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [remoteId] };

        const plan = await svc.previewPushDiff(id, selector, 'app', '.env');
        expect(plan.targets[0].fingerprint).toMatch(/^[a-f0-9]{64}$/);

        remoteEnv = 'REMOTE_ONLY=old\nSNUCK_IN=two\n';
        await expect(svc.executePush(id, {
            selector,
            stackName: 'app',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        })).rejects.toMatchObject({
            name: 'PushTargetChangedError',
            reason: 'changed',
            message: expect.stringMatching(/env file changed since you previewed/),
        });
        expect(writes).toHaveLength(0);
    });

    it('writes a remote target that still matches the previewed digest', async () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-remote-ok', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [remoteId] };

        const plan = await svc.previewPushDiff(id, selector, 'app', '.env');
        const result = await svc.executePush(id, {
            selector,
            stackName: 'app',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        });

        expect(result.results[0].status).toBe('ok');
        expect(writes).toHaveLength(1);
        const content = (JSON.parse(writes[0]) as { content: string }).content;
        expect(parseEnv(content)).toEqual({ REMOTE_ONLY: 'new' });
    });

    it('refuses the push when a previewed target becomes unreadable before the apply', async () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-remote-unreadable', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [remoteId] };
        const plan = await svc.previewPushDiff(id, selector, 'app', '.env');

        remoteReadFails = true;
        await expect(svc.executePush(id, {
            selector,
            stackName: 'app',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        })).rejects.toMatchObject({
            name: 'PushTargetChangedError',
            reason: 'unreachable',
            message: expect.stringMatching(/could not be read since you previewed/),
        });
        expect(writes).toHaveLength(0);
    });

    it('fails only the target that changed while earlier targets were being written', async () => {
        const db = DatabaseService.getInstance();
        const address = server.address() as AddressInfo;
        const secondRemoteId = db.addNode({
            name: 'secrets-remote-2',
            type: 'remote',
            mode: 'proxy',
            compose_dir: '/tmp/compose',
            is_default: false,
            api_url: `http://127.0.0.1:${address.port}`,
            api_token: 'remote-token',
        });
        try {
            const svc = SecretsService.getInstance();
            const { id } = svc.create({ name: 'push-remote-race', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
            const selector = { type: 'nodes' as const, ids: [remoteId, secondRemoteId] };
            const plan = await svc.previewPushDiff(id, selector, 'app', '.env');
            afterWrite = () => { remoteEnv = 'REMOTE_ONLY=old\nCHANGED_DURING_PUSH=1\n'; };

            const result = await svc.executePush(id, {
                selector,
                stackName: 'app',
                envFileBasename: '.env',
                expectedVersion: plan.version,
                expectedTargets: expectedTargetsFor(plan.targets),
                user: TEST_USERNAME,
            });

            // The first node wrote its reviewed snapshot; the second was
            // re-read, found changed, and failed instead of writing stale data.
            expect(result.results.map(r => r.status)).toEqual(['ok', 'failed']);
            expect(result.results[1].error).toMatch(/changed during the push/);
            expect(writes).toHaveLength(1);
            expect(parseEnv((JSON.parse(writes[0]) as { content: string }).content)).toEqual({ REMOTE_ONLY: 'new' });
            expect(db.listSecretPushes(id)).toHaveLength(2);
        } finally {
            db.deleteNode(secondRemoteId);
        }
    });

    it('marks only the target that became unreadable during the push as failed', async () => {
        const db = DatabaseService.getInstance();
        const address = server.address() as AddressInfo;
        const secondRemoteId = db.addNode({
            name: 'secrets-remote-unreadable-midpush',
            type: 'remote',
            mode: 'proxy',
            compose_dir: '/tmp/compose',
            is_default: false,
            api_url: `http://127.0.0.1:${address.port}`,
            api_token: 'remote-token',
        });
        try {
            const svc = SecretsService.getInstance();
            const { id } = svc.create({ name: 'push-remote-unreadable-midpush', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
            const selector = { type: 'nodes' as const, ids: [remoteId, secondRemoteId] };
            const plan = await svc.previewPushDiff(id, selector, 'app', '.env');
            afterWrite = () => { remoteReadFails = true; };

            const result = await svc.executePush(id, {
                selector,
                stackName: 'app',
                envFileBasename: '.env',
                expectedVersion: plan.version,
                expectedTargets: expectedTargetsFor(plan.targets),
                user: TEST_USERNAME,
            });

            expect(result.results.map(r => r.status)).toEqual(['ok', 'failed']);
            expect(result.results[1].error).toMatch(/could not be read during the push/);
            expect(result.results[1].error).not.toMatch(/changed/);
            expect(writes).toHaveLength(1);
        } finally {
            db.deleteNode(secondRemoteId);
        }
    });

    it('refuses a pilot target whose env file changed after the preview', async () => {
        const db = DatabaseService.getInstance();
        const address = server.address() as AddressInfo;
        const pilotId = db.addNode({
            name: 'secrets-pilot',
            type: 'remote',
            mode: 'pilot_agent',
            compose_dir: '/tmp/compose',
            is_default: false,
            api_url: '',
            api_token: '',
        });
        const bridge = {
            getLoopbackUrl: () => `http://127.0.0.1:${address.port}`,
            close: () => undefined,
        };
        PilotTunnelManager.getInstance().injectBridgeForTest(pilotId, bridge as never, 'pilot');
        try {
            const svc = SecretsService.getInstance();
            const { id } = svc.create({ name: 'push-pilot-drift', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
            const selector = { type: 'nodes' as const, ids: [pilotId] };
            const plan = await svc.previewPushDiff(id, selector, 'app', '.env');
            expect(plan.targets[0].fingerprint).toMatch(/^[a-f0-9]{64}$/);

            remoteEnv = 'REMOTE_ONLY=old\nSNUCK_IN=two\n';
            await expect(svc.executePush(id, {
                selector,
                stackName: 'app',
                envFileBasename: '.env',
                expectedVersion: plan.version,
                expectedTargets: expectedTargetsFor(plan.targets),
                user: TEST_USERNAME,
            })).rejects.toMatchObject({
                name: 'PushTargetChangedError',
                reason: 'changed',
                message: expect.stringMatching(/env file changed since you previewed/),
            });
            expect(writes).toHaveLength(0);
        } finally {
            PilotTunnelManager.getInstance().closeTunnel(pilotId);
            db.deleteNode(pilotId);
        }
    });

    it('refuses a pilot target that becomes unreadable after the preview', async () => {
        const db = DatabaseService.getInstance();
        const address = server.address() as AddressInfo;
        const pilotId = db.addNode({
            name: 'secrets-pilot-unreadable',
            type: 'remote',
            mode: 'pilot_agent',
            compose_dir: '/tmp/compose',
            is_default: false,
            api_url: '',
            api_token: '',
        });
        const bridge = {
            getLoopbackUrl: () => `http://127.0.0.1:${address.port}`,
            close: () => undefined,
        };
        PilotTunnelManager.getInstance().injectBridgeForTest(pilotId, bridge as never, 'pilot');
        try {
            const svc = SecretsService.getInstance();
            const { id } = svc.create({ name: 'push-pilot-unreadable', kv: { REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
            const selector = { type: 'nodes' as const, ids: [pilotId] };
            const plan = await svc.previewPushDiff(id, selector, 'app', '.env');

            remoteReadFails = true;
            await expect(svc.executePush(id, {
                selector,
                stackName: 'app',
                envFileBasename: '.env',
                expectedVersion: plan.version,
                expectedTargets: expectedTargetsFor(plan.targets),
                user: TEST_USERNAME,
            })).rejects.toMatchObject({
                name: 'PushTargetChangedError',
                reason: 'unreachable',
                message: expect.stringMatching(/could not be read since you previewed/),
            });
            expect(writes).toHaveLength(0);
        } finally {
            PilotTunnelManager.getInstance().closeTunnel(pilotId);
            db.deleteNode(pilotId);
        }
    });

    it('refuses before writing any target when one of several moved after the preview', async () => {
        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const composeDir = process.env.COMPOSE_DIR!;
        const stackDir = path.join(composeDir, 'multi-target-push');
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, '.env'), 'LOCAL_ONLY=old\n');
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');

        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-multi-target', kv: { LOCAL_ONLY: 'new', REMOTE_ONLY: 'new' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [localNode.id, remoteId] };
        const plan = await svc.previewPushDiff(id, selector, 'multi-target-push', '.env');

        remoteEnv = 'REMOTE_ONLY=old\nSNUCK_IN=two\n';
        await expect(svc.executePush(id, {
            selector,
            stackName: 'multi-target-push',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        })).rejects.toMatchObject({
            name: 'PushTargetChangedError',
            reason: 'changed',
            message: expect.stringMatching(/env file changed since you previewed/),
        });

        expect(writes).toHaveLength(0);
        expect(fs.readFileSync(path.join(stackDir, '.env'), 'utf-8')).toBe('LOCAL_ONLY=old\n');
        expect(db.listSecretPushes(id)).toHaveLength(0);
    });
});

// ---- getAuditSummary patterns ----

describe('getAuditSummary for secrets routes', () => {
    it('resolves create / update / delete', () => {
        expect(getAuditSummary('POST', '/secrets')).toBe('Created secret');
        expect(getAuditSummary('PATCH', '/secrets/42')).toBe('Updated secret: 42');
        expect(getAuditSummary('DELETE', '/secrets/42')).toBe('Deleted secret: 42');
    });

    it('resolves push, import, and reveal wildcards', () => {
        expect(getAuditSummary('POST', '/secrets/42/import-from-stack/preview')).toBe('Previewed secret import: 42');
        expect(getAuditSummary('POST', '/secrets/42/import-from-stack')).toBe('Imported env into secret: 42');
        expect(getAuditSummary('POST', '/secrets/42/reveal-grant')).toBe('Authorized secret reveal: 42');
        expect(getAuditSummary('POST', '/secrets/42/reveal')).toBe('Revealed secret value: 42');
        expect(getAuditSummary('POST', '/secrets/42/replace')).toBe('Replaced secret payload: 42');
        expect(getAuditSummary('POST', '/secrets/42/push/preview')).toBe('Previewed secret push: 42');
        expect(getAuditSummary('POST', '/secrets/42/push')).toBe('Pushed secret: 42');
    });
});

// ---- Route guards via supertest ----

describe('Routes /api/secrets basic guards', () => {
    it('rejects unauthenticated requests', async () => {
        const res = await request(app).get('/api/secrets');
        expect(res.status).toBe(401);
    });

    it('rejects malformed body on POST /secrets', async () => {
        const res = await request(app)
            .post('/api/secrets')
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ name: 'x', kv: 'not-an-object' });
        expect(res.status).toBe(400);
    });

    it('answers 400, not 500, for an invalid env key on POST /secrets', async () => {
        const logSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            for (const kv of [{ '1BAD': 'value' }, { 'A-B': 'value' }]) {
                const res = await request(app)
                    .post('/api/secrets')
                    .set('Authorization', `Bearer ${adminToken()}`)
                    .send({ name: 'bad-key-bundle', kv });
                expect(res.status).toBe(400);
                expect(res.body.error).toMatch(/Invalid env key/);
            }
            expect(logSpy).not.toHaveBeenCalled();
        } finally {
            logSpy.mockRestore();
        }
    });
});

// ---- Community Admin happy path: Fleet Secrets is available without a paid license ----

describe('Routes /api/secrets Community Admin access', () => {
    it('lets a Community admin list bundles', async () => {
        const res = await request(app)
            .get('/api/secrets')
            .set('Authorization', `Bearer ${adminToken()}`);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
    });

    it('lets a Community admin create, read, update, and delete a bundle', async () => {
        // Create
        const create = await request(app)
            .post('/api/secrets')
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ name: 'community-test-bundle', kv: { KEY: 'val' } });
        expect(create.status).toBe(201);
        const id: number = create.body.id;
        // Read: metadata and key names only, never the value
        const get = await request(app)
            .get(`/api/secrets/${id}`)
            .set('Authorization', `Bearer ${adminToken()}`);
        expect(get.status).toBe(200);
        expect(get.body.kv).toBeUndefined();
        expect(get.body.keys).toEqual([{ key: 'KEY', masked: expect.any(String) }]);
        expect(JSON.stringify(get.body)).not.toContain('val');
        // Update: one key, with the version the client read
        const upd = await request(app)
            .patch(`/api/secrets/${id}`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ expectedVersion: 1, ops: [{ op: 'set', key: 'KEY', value: 'updated' }] });
        expect(upd.status).toBe(200);
        expect(upd.body.version).toBe(2);
        // Delete
        const del = await request(app)
            .delete(`/api/secrets/${id}`)
            .set('Authorization', `Bearer ${adminToken()}`);
        expect(del.status).toBe(200);
    });

    it('lets a Community admin list versions', async () => {
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'versions-community', kv: { X: '1' }, user: TEST_USERNAME });
        const res = await request(app)
            .get(`/api/secrets/${id}/versions`)
            .set('Authorization', `Bearer ${adminToken()}`);
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(1);
    });

    it('lets a Community admin preview and apply an import from a stack over HTTP', async () => {
        const composeDir = process.env.COMPOSE_DIR!;
        const stackDir = path.join(composeDir, 'importstack');
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, '.env'), 'IMPORT_KEY=hello\n');
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');

        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'import-http', kv: { X: '1' }, user: TEST_USERNAME });

        const preview = await request(app)
            .post(`/api/secrets/${id}/import-from-stack/preview`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ nodeId: localNode.id, stackName: 'importstack', envFileBasename: '.env' });
        expect(preview.status).toBe(200);
        expect(preview.body.added).toBe(1);
        expect(preview.body.keys).toEqual([{ key: 'IMPORT_KEY', status: 'added' }]);
        expect(JSON.stringify(preview.body)).not.toContain('hello');

        const apply = await request(app)
            .post(`/api/secrets/${id}/import-from-stack`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({
                nodeId: localNode.id,
                stackName: 'importstack',
                envFileBasename: '.env',
                expectedVersion: 1,
                expectedFingerprint: preview.body.fingerprint,
            });
        expect(apply.status).toBe(200);
        expect(apply.body).toEqual({ version: 2, added: 1, changed: 0, unchanged: 0 });
        expect(JSON.stringify(apply.body)).not.toContain('hello');

        expect(svc.getDecryptedKv(id)).toEqual({ X: '1', IMPORT_KEY: 'hello' });
    });

    it('lets a Community admin preview and execute a push over HTTP', async () => {
        const composeDir = process.env.COMPOSE_DIR!;
        const stackDir = path.join(composeDir, 'pushstack');
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, '.env'), 'EXISTING=keep\n');
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');

        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name: 'push-http', kv: { EXISTING: 'updated', NEWKEY: 'added' }, user: TEST_USERNAME });

        // Preview
        const preview = await request(app)
            .post(`/api/secrets/${id}/push/preview`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ selector: { type: 'nodes', ids: [localNode.id] }, stackName: 'pushstack', envFileBasename: '.env' });
        expect(preview.status).toBe(200);
        expect(typeof preview.body.version).toBe('number');
        expect(Array.isArray(preview.body.targets)).toBe(true);
        expect(preview.body.targets.length).toBeGreaterThanOrEqual(1);
        expect(preview.body.targets[0].reachable).toBe(true);
        expect(preview.body.targets[0].fingerprint).toMatch(/^[a-f0-9]{64}$/);

        // Execute push exactly as previewed
        const push = await request(app)
            .post(`/api/secrets/${id}/push`)
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({
                selector: { type: 'nodes', ids: [localNode.id] },
                stackName: 'pushstack',
                envFileBasename: '.env',
                expectedVersion: preview.body.version,
                expectedTargets: expectedTargetsFor(preview.body.targets),
            });
        expect(push.status).toBe(200);
        expect(push.body.pushId).toBeTruthy();
        expect(push.body.results).toHaveLength(1);
        expect(push.body.results[0].status).toBe('ok');

        // Verify the .env was actually written
        const envText = fs.readFileSync(path.join(composeDir, 'pushstack', '.env'), 'utf-8');
        const kv = parseEnv(envText);
        expect(kv.EXISTING).toBe('updated');
        expect(kv.NEWKEY).toBe('added');
    });
});

// ---- Admin-role gating: every secrets route is admin-only, including the reveal pair ----

describe('Routes /api/secrets admin-role gating', () => {
    // authMiddleware resolves the role from the DB (not the JWT), so a real
    // non-admin user must exist for the gate to see a non-admin role.
    function viewerToken(): string {
        const db = DatabaseService.getInstance();
        let user = db.getUserByUsername('sec-viewer');
        if (!user) {
            db.addUser({ username: 'sec-viewer', password_hash: 'x', role: 'viewer' });
            user = db.getUserByUsername('sec-viewer')!;
        }
        return authToken('sec-viewer', 'viewer', user.token_version);
    }

    it.each(SECRET_ENDPOINTS)('403s a non-admin user on %s %s', async (method, p) => {
        const res = await callWithToken(method, p, viewerToken());
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ADMIN_REQUIRED');
    });

    it('lets an admin user list (200)', async () => {
        const res = await request(app)
            .get('/api/secrets')
            .set('Authorization', `Bearer ${adminToken()}`);
        expect(res.status).toBe(200);
    });

    it('403s a Community viewer on all endpoints', async () => {
        for (const [method, p] of SECRET_ENDPOINTS) {
            const res = await callWithToken(method, p, viewerToken());
            expect(res.status).toBe(403);
            expect(res.body.code).toBe('ADMIN_REQUIRED');
        }
    });
});

// ---- Machine-credential rejection: secrets need a real signed-in user session ----

describe('Routes /api/secrets machine-credential rejection', () => {
    // A full-admin API token resolves to role 'admin' and would otherwise pass
    // requireAdmin and reach the reveal endpoints, which are the only routes
    // that hand out a value. requireUserSession runs first and blocks it. Mint
    // the token through the real endpoint so the test exercises the production
    // creation path and carries no hashing of its own.
    let fullAdminToken: string;
    beforeAll(async () => {
        const res = await request(app)
            .post('/api/api-tokens')
            .set('Authorization', `Bearer ${adminToken()}`)
            .send({ name: `secrets-rejection-${Date.now()}`, scope: 'full-admin' });
        fullAdminToken = res.body.token as string;
    });

    // node_proxy JWTs are signed with this instance's secret and map to a
    // userId-0 machine principal that requireUserSession refuses. A pilot_tunnel
    // JWT never authenticates an HTTP request at all.
    function machineJwt(scope: 'node_proxy' | 'pilot_tunnel'): string {
        return jwt.sign({ scope }, TEST_JWT_SECRET, { expiresIn: '1m' });
    }

    it.each(SECRET_ENDPOINTS)('403s a full-admin API token on %s %s with LOCAL_SESSION_REQUIRED', async (method, p) => {
        const res = await callWithToken(method, p, fullAdminToken);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('LOCAL_SESSION_REQUIRED');
    });

    it.each([
        ['node_proxy', '/api/secrets'],
        ['node_proxy', '/api/secrets/1'],
    ] as const)('403s a %s JWT on %s with LOCAL_SESSION_REQUIRED', async (scope, p) => {
        const res = await request(app)
            .get(p)
            .set('Authorization', `Bearer ${machineJwt(scope)}`);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('LOCAL_SESSION_REQUIRED');
    });

    it('401s a pilot_tunnel JWT on /api/secrets/1 because it is not an HTTP credential', async () => {
        const res = await request(app)
            .get('/api/secrets/1')
            .set('Authorization', `Bearer ${machineJwt('pilot_tunnel')}`);
        expect(res.status).toBe(401);
    });
});

// ---- developer_mode diagnostics gating ----

describe('SecretsService.executePush developer_mode diagnostics', () => {
    beforeEach(() => {
        const composeDir = process.env.COMPOSE_DIR!;
        const stackDir = path.join(composeDir, 'devmodestack');
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, '.env'), 'EXISTING=keep\n');
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');
    });

    afterEach(() => {
        DatabaseService.getInstance().updateGlobalSetting('developer_mode', '0');
    });

    async function runPush(name: string): Promise<void> {
        const db = DatabaseService.getInstance();
        const localNode = db.getNodes().find(n => n.type === 'local')!;
        const svc = SecretsService.getInstance();
        const { id } = svc.create({ name, kv: { TOKEN: 'supersecretvalue' }, user: TEST_USERNAME });
        const selector = { type: 'nodes' as const, ids: [localNode.id] };
        const plan = await svc.previewPushDiff(id, selector, 'devmodestack', '.env');
        await svc.executePush(id, {
            selector,
            stackName: 'devmodestack',
            envFileBasename: '.env',
            expectedVersion: plan.version,
            expectedTargets: expectedTargetsFor(plan.targets),
            user: TEST_USERNAME,
        });
    }

    it('emits [Secrets:diag] only when developer_mode is on, and never the secret value', async () => {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            DatabaseService.getInstance().updateGlobalSetting('developer_mode', '0');
            await runPush('devmode-off');
            const offLogs = logSpy.mock.calls.map(c => c.join(' '));
            expect(offLogs.some(l => l.includes('[Secrets:diag]'))).toBe(false);

            logSpy.mockClear();
            DatabaseService.getInstance().updateGlobalSetting('developer_mode', '1');
            await runPush('devmode-on');
            const onLogs = logSpy.mock.calls.map(c => c.join(' '));
            expect(onLogs.some(l => l.includes('[Secrets:diag]'))).toBe(true);

            // Diagnostics summarize counts only; the decrypted value must never appear.
            expect([...offLogs, ...onLogs].some(l => l.includes('supersecretvalue'))).toBe(false);
        } finally {
            logSpy.mockRestore();
        }
    });
});
