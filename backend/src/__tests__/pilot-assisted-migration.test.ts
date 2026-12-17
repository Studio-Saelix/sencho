import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'http';
import express from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { WebSocket } from 'ws';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { DatabaseService } from '../services/DatabaseService';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { decodeJsonFrame } from '../pilot/protocol';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { enforceExpiredPilotMigrations, PILOT_MIGRATION_IAT_TOLERANCE_MS } from '../services/PilotMigrationService';
import { pilotSecretFingerprint, SIGNING_SECRET_CHANGED_AT_KEY } from '../helpers/pilotSecretFingerprint';
import { nodesRouter } from '../routes/nodes';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let port: number;
let admin: string;
let apiToken: string;
let viewer: string;
const machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET);
let hubOperatorProbe: import('express').Express;

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app, server } = await import('../index'));
    const db = DatabaseService.getInstance();
    const user = db.getUserByUsername(TEST_USERNAME)!;
    admin = signTestSession({ username: user.username, tv: user.token_version }, TEST_JWT_SECRET);
    apiToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: user.id });
    const viewerName = `migration-viewer-${Date.now()}`;
    db.addUser({ username: viewerName, password_hash: 'unused', role: 'viewer' });
    viewer = signTestSession({ username: viewerName }, TEST_JWT_SECRET);

    hubOperatorProbe = express();
    hubOperatorProbe.use(express.json());
    hubOperatorProbe.use((req, _res, next) => {
        req.user = { username: 'hub-operator', role: 'admin', userId: 9001, principalType: 'hub_operator' };
        next();
    });
    hubOperatorProbe.use('/api/nodes', nodesRouter);

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as import('net').AddressInfo).port;
});

afterAll(async () => {
    for (const node of DatabaseService.getInstance().getNodes()) PilotTunnelManager.getInstance().closeTunnel(node.id);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    cleanupTestDb(tmpDir);
});

async function createPilot(): Promise<{ id: number; enrollmentToken: string }> {
    const created = await request(app).post('/api/nodes').auth(admin, { type: 'bearer' })
        .send({ name: `migrate-${crypto.randomUUID()}`, type: 'remote', mode: 'pilot_agent' });
    expect(created.status).toBe(200);
    expect(created.body.enrollment?.token).toBeTruthy();
    return { id: created.body.id, enrollmentToken: created.body.enrollment.token };
}

/**
 * Consume the enrollment token the way a pre-0.98.6 node did: the row gets a
 * used_at and the node holds a tunnel credential. Clearing the bookkeeping that
 * only newer builds write makes the node read as a genuine legacy credential.
 */
async function createLegacyNode(): Promise<{ id: number; legacyToken: string }> {
    const node = await createPilot();
    await consumeEnrollment(node.enrollmentToken);
    const db = DatabaseService.getInstance();
    db.updateNode(node.id, {
        pilot_reenrollment_requested_at: null,
        pilot_last_seen: Date.now() - 60_000,
        pilot_agent_version: '0.98.5',
    });
    return { id: node.id, legacyToken: signLegacy(node.id) };
}

function signLegacy(nodeId: number, iat?: number): string {
    const payload: Record<string, unknown> = { scope: 'pilot_tunnel', nodeId };
    if (iat != null) payload.iat = iat;
    return jwt.sign(payload, TEST_JWT_SECRET);
}

async function consumeEnrollment(enrollment: string): Promise<{ tunnelToken: string | null }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
        headers: { authorization: `Bearer ${enrollment}` },
    });
    const closed = new Promise<void>(resolve => ws.once('close', () => resolve()));
    const token = await new Promise<string | null>((resolve, reject) => {
        ws.once('error', reject);
        const timer = setTimeout(() => resolve(null), 2_000);
        ws.on('message', (data) => {
            const frame = decodeJsonFrame(data.toString());
            if (frame.t === 'ctrl' && frame.op === 'enroll_ack' && typeof frame.payload?.token === 'string') {
                clearTimeout(timer);
                resolve(frame.payload.token);
            }
        });
    });
    ws.close();
    await closed;
    return { tunnelToken: token };
}

async function openTunnel(token: string): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
        headers: { authorization: `Bearer ${token}` },
    });
    return new Promise<WebSocket>((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => resolve(ws));
    });
}

/** A legacy handshake that expects acceptance: collect the ack, then wait for the deliberate close. */
async function legacyHandshake(token: string, installationId?: string): Promise<{ status: number; ackToken: string | null }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
        headers: {
            authorization: `Bearer ${token}`,
            'x-sencho-agent-version': '0.98.5',
            ...(installationId ? { 'x-sencho-installation-id': installationId } : {}),
        },
    });
    let ackToken: string | null = null;
    let opened = false;
    ws.on('message', (data) => {
        const frame = decodeJsonFrame(data.toString());
        if (frame.t === 'ctrl' && frame.op === 'enroll_ack' && typeof frame.payload?.token === 'string') {
            ackToken = frame.payload.token;
        }
    });
    const status = await new Promise<number>((resolve, reject) => {
        ws.on('unexpected-response', (_req, res) => { res.resume(); res.destroy(); resolve(res.statusCode!); });
        ws.on('error', error => { if (!/Unexpected server response/.test(error.message)) reject(error); });
        ws.on('open', () => { opened = true; resolve(101); });
    });
    if (opened) {
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } resolve(); }, 2_000);
            ws.once('close', () => { clearTimeout(timer); resolve(); });
        });
    }
    return { status, ackToken };
}

async function waitForTunnel(nodeId: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (!PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)) {
        if (Date.now() > deadline) throw new Error(`tunnel for node ${nodeId} did not register`);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

function arm(nodeId: number, overrides: Record<string, unknown> = {}) {
    return request(app)
        .post(`/api/nodes/${nodeId}/pilot/migrate/arm`)
        .auth(admin, { type: 'bearer' })
        .send({
            attestation: 'Out-of-band console confirms the host is not compromised; a recovery path is ready.',
            hostNotCompromised: true,
            recoveryPath: true,
            dataDirWritable: true,
            windowSeconds: 180,
            ...overrides,
        });
}

async function migration(nodeId: number) {
    const res = await request(app).get(`/api/nodes/${nodeId}/pilot/migrate`).auth(admin, { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return res.body.migration as {
        state: string;
        expiresAt: number | null;
        attestation: string | null;
        failureReason: string | null;
        raceSignal: string | null;
        newGenerationPrefix: string | null;
        lateVerifiedAt: number | null;
        events: Array<{ action: string; actor: string; detail: string | null; legacyFingerprintPrefix: string | null }>;
    };
}

describe('assisted legacy migration', () => {
    it('refuses a changed installation identity before the legacy claim and keeps the window armed', async () => {
        const node = await createLegacyNode();
        expect((await arm(node.id)).status).toBe(200);
        const db = DatabaseService.getInstance();
        const bound = crypto.randomUUID();
        const changed = crypto.randomUUID();
        expect(db.bindNodeOperatorIdentity(node.id, bound).ok).toBe(true);

        const refused = await legacyHandshake(node.legacyToken, changed);
        expect(refused.status).toBe(409);
        expect(refused.ackToken).toBeNull();
        // The claim and its one-use window were not reached.
        expect((await migration(node.id)).state).toBe('armed');
        expect(db.getNode(node.id)?.operator_pending_installation_id).toBe(changed);
    });

    it('still migrates an armed node that sends no installation identity', async () => {
        const node = await createLegacyNode();
        expect((await arm(node.id)).status).toBe(200);
        const accepted = await legacyHandshake(node.legacyToken);
        expect(accepted.status).toBe(101);
        expect(accepted.ackToken).toBeTruthy();
    });

    it('accepts exactly one legacy handshake and verifies only after the new-token reconnect', async () => {
        const node = await createLegacyNode();
        const armed = await arm(node.id);
        expect(armed.status).toBe(200);
        expect(armed.body.migration.state).toBe('armed');
        expect(armed.body.migration.attestation).toContain('a recovery path');
        expect(armed.body.migration.expiresAt).toBeGreaterThan(Date.now() + 150_000);

        const accepted = await legacyHandshake(node.legacyToken);
        expect(accepted.status).toBe(101);
        expect(accepted.ackToken).toBeTruthy();
        expect(accepted.ackToken).not.toBe(node.legacyToken);

        // Sending the new credential is not success.
        const afterSend = await migration(node.id);
        expect(afterSend.state).toBe('accepted');
        expect(afterSend.newGenerationPrefix).toHaveLength(8);
        expect(afterSend.events.map(event => event.action)).toEqual(expect.arrayContaining(['arm', 'accept', 'send']));

        // A second legacy credential is refused while the first is accepted.
        // Repeating it must not grow the event or audit table without bound:
        // three attempts inside the cooldown record one refusal.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            expect((await legacyHandshake(node.legacyToken)).status).toBe(401);
        }
        const db = DatabaseService.getInstance();
        const refusedEvents = db.listPilotMigrationEvents(node.id).filter(event => event.action === 'refused');
        expect(refusedEvents).toHaveLength(1);
        const refusedAudit = db.getAuditLogs({ search: 'action=refused', limit: 100 }).entries
            .filter(entry => entry.node_id === node.id);
        expect(refusedAudit).toHaveLength(1);

        const ws = await openTunnel(accepted.ackToken!);
        await waitForTunnel(node.id);
        const verified = await migration(node.id);
        expect(verified.state).toBe('verified');
        expect(verified.events.some(event => event.action === 'verify')).toBe(true);
        ws.close();
    });

    it('refuses a legacy credential on a node that was never armed', async () => {
        const node = await createLegacyNode();
        expect((await legacyHandshake(node.legacyToken)).status).toBe(401);
        const reading = await migration(node.id);
        expect(reading.state).toBe('not_started');
    });

    it('fails an expired window and never re-arms it', async () => {
        const node = await createLegacyNode();
        expect((await arm(node.id)).status).toBe(200);
        const db = DatabaseService.getInstance();
        const row = db.getPilotMigration(node.id)!;
        db.getDb().prepare('UPDATE pilot_migrations SET expires_at = ? WHERE node_id = ?').run(row.expires_at - 1, node.id);
        enforceExpiredPilotMigrations(row.expires_at + 1);

        expect((await legacyHandshake(node.legacyToken)).status).toBe(401);
        const failed = await migration(node.id);
        expect(failed.state).toBe('failed');
        expect(failed.failureReason).toBe('expired');

        const rearm = await arm(node.id);
        expect(rearm.status).toBe(409);
        expect(rearm.body.code).toBe('MIGRATION_FAILED_NO_REARM');
    });

    it('refuses a mismatched iat and a regenerated enrollment', async () => {
        const mismatch = await createLegacyNode();
        expect((await arm(mismatch.id)).status).toBe(200);
        const usedAt = DatabaseService.getInstance().getPilotEnrollment(mismatch.id)!.used_at!;
        const staleIat = Math.floor((usedAt - PILOT_MIGRATION_IAT_TOLERANCE_MS * 2) / 1000);
        expect((await legacyHandshake(signLegacy(mismatch.id, staleIat))).status).toBe(401);
        expect((await migration(mismatch.id)).state).toBe('armed');

        const replaced = await createLegacyNode();
        expect((await arm(replaced.id)).status).toBe(200);
        const bulk = await request(app).post('/api/nodes/pilot/re-enroll').auth(admin, { type: 'bearer' })
            .send({ nodeIds: [replaced.id], confirm: true });
        expect(bulk.status).toBe(200);
        const failed = await migration(replaced.id);
        expect(failed.state).toBe('failed');
        expect(failed.failureReason).toBe('source_changed');
        expect(failed.raceSignal).toBe('source_changed');
        expect(failed.events.some(event => event.action === 'replaced')).toBe(true);
        expect((await legacyHandshake(replaced.legacyToken)).status).toBe(401);
    });

    it('marks a window failed when the agent never reconnects', async () => {
        const node = await createLegacyNode();
        expect((await arm(node.id)).status).toBe(200);
        const accepted = await legacyHandshake(node.legacyToken);
        expect(accepted.status).toBe(101);
        expect(accepted.ackToken).toBeTruthy();
        expect((await migration(node.id)).state).toBe('accepted');

        const db = DatabaseService.getInstance();
        const row = db.getPilotMigration(node.id)!;
        db.getDb().prepare('UPDATE pilot_migrations SET expires_at = ? WHERE node_id = ?').run(row.expires_at - 1, node.id);
        enforceExpiredPilotMigrations(row.expires_at + 1);

        const failed = await migration(node.id);
        expect(failed.state).toBe('failed');
        expect(failed.failureReason).toBe('timeout');

        // The window is terminal, but a reconnect with the credential it
        // minted is real evidence and must not be silent. The record stays
        // failed and shows the late exercise.
        const ws = await openTunnel(accepted.ackToken!);
        await waitForTunnel(node.id);
        const late = await migration(node.id);
        expect(late.state).toBe('failed');
        expect(late.lateVerifiedAt).toBeTruthy();
        expect(late.events.some(event => event.action === 'verify' && /after the window failed/.test(event.detail ?? ''))).toBe(true);
        ws.close();
    });

    it('enforces the per-node attestation, writable-data and window rules server-side', async () => {
        const node = await createLegacyNode();
        for (const body of [
            { hostNotCompromised: false },
            { recoveryPath: false },
            { dataDirWritable: false },
            { attestation: 'short' },
        ]) {
            const res = await arm(node.id, body);
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('ATTESTATION_REQUIRED');
        }
        const tooShort = await arm(node.id, { windowSeconds: 60 });
        expect(tooShort.status).toBe(400);
        expect(tooShort.body.code).toBe('WINDOW_OUT_OF_RANGE');
        const tooLong = await arm(node.id, { windowSeconds: 601 });
        expect(tooLong.status).toBe(400);
        expect(tooLong.body.code).toBe('WINDOW_OUT_OF_RANGE');
        expect(DatabaseService.getInstance().getPilotMigration(node.id)).toBeUndefined();
    });

    it('refuses to arm after the signing secret changed', async () => {
        const node = await createLegacyNode();
        DatabaseService.getInstance().getDb()
            .prepare('UPDATE pilot_enrollments SET secret_fingerprint = ? WHERE node_id = ?')
            .run('f'.repeat(32), node.id);
        const res = await arm(node.id);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('SIGNING_SECRET_CHANGED');
        expect(res.body.error).toMatch(/re-enroll this node with a fresh token/i);
        expect(DatabaseService.getInstance().getPilotMigration(node.id)).toBeUndefined();
    });

    it('refuses a pre-column row after a recorded signing-secret change and records the fingerprint otherwise', async () => {
        const db = DatabaseService.getInstance();
        const changed = await createLegacyNode();
        db.getDb().prepare('UPDATE pilot_enrollments SET secret_fingerprint = NULL WHERE node_id = ?').run(changed.id);
        const rotated = 'b'.repeat(64);
        db.updateGlobalSetting('auth_jwt_secret', rotated);
        try {
            expect(db.getSystemState(SIGNING_SECRET_CHANGED_AT_KEY)).toBeTruthy();
            const cookie = await loginAsTestAdmin(app);
            const res = await request(app)
                .post(`/api/nodes/${changed.id}/pilot/migrate/arm`)
                .set('Cookie', cookie)
                .send({
                    attestation: 'Out-of-band evidence checked; a recovery path is ready.',
                    hostNotCompromised: true,
                    recoveryPath: true,
                    dataDirWritable: true,
                    windowSeconds: 180,
                });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('SIGNING_SECRET_CHANGED');
            expect(res.body.error).toMatch(/re-enroll this node with a fresh token/i);
            expect(db.getPilotMigration(changed.id)).toBeUndefined();
            // A refused arm does not invent a fingerprint for an unverifiable row.
            expect(db.getPilotEnrollment(changed.id)!.secret_fingerprint).toBeNull();
        } finally {
            db.updateGlobalSetting('auth_jwt_secret', TEST_JWT_SECRET);
        }

        // A pre-column row whose secret is unchanged records the current
        // fingerprint before arming, so a later rotation can be detected.
        const unchanged = await createLegacyNode();
        db.getDb().prepare('UPDATE pilot_enrollments SET secret_fingerprint = NULL WHERE node_id = ?').run(unchanged.id);
        const armed = await arm(unchanged.id);
        expect(armed.status).toBe(200);
        expect(armed.body.migration.state).toBe('armed');
        expect(db.getPilotEnrollment(unchanged.id)!.secret_fingerprint).toBe(pilotSecretFingerprint(TEST_JWT_SECRET));
    });

    it('fails a window visibly when the signing secret rotates before the handshake', async () => {
        const node = await createLegacyNode();
        expect((await arm(node.id)).status).toBe(200);
        const db = DatabaseService.getInstance();
        db.updateGlobalSetting('auth_jwt_secret', 'a'.repeat(64));
        try {
            expect((await legacyHandshake(node.legacyToken)).status).toBe(401);
            const row = db.getPilotMigration(node.id)!;
            expect(row.state).toBe('failed');
            expect(row.failure_reason).toBe('signing_secret_changed');
        } finally {
            db.updateGlobalSetting('auth_jwt_secret', TEST_JWT_SECRET);
        }
    });

    it('refuses a node that consumed its enrollment but never completed a Pilot connection', async () => {
        const node = await createPilot();
        await consumeEnrollment(node.enrollmentToken);
        // The enrollment is used, but no completed Pilot connection was ever
        // recorded. This node is pending, not a legacy target.
        DatabaseService.getInstance().updateNode(node.id, { pilot_last_seen: null });
        const res = await arm(node.id);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('NOT_A_LEGACY_TARGET');
        expect(DatabaseService.getInstance().getPilotMigration(node.id)).toBeUndefined();
    });

    it('has no bulk or automatic path', async () => {
        const node = await createPilot();
        const bulk = await request(app).post('/api/nodes/pilot/migrate/arm').auth(admin, { type: 'bearer' })
            .send({ nodeIds: [node.id], attestation: 'bulk attempt with enough characters' });
        expect(bulk.status).toBe(404);
        expect(DatabaseService.getInstance().getPilotMigration(node.id)).toBeUndefined();
        const reenroll = await request(app).post('/api/nodes/pilot/re-enroll').auth(admin, { type: 'bearer' })
            .send({ nodeIds: [node.id], confirm: true });
        expect(reenroll.status).toBe(200);
        expect(DatabaseService.getInstance().getPilotMigration(node.id)).toBeUndefined();
    });

    it('allows only a global admin session and refuses every machine or forwarded credential', async () => {
        const node = await createPilot();
        const path = `/api/nodes/${node.id}/pilot/migrate/arm`;

        const viewerRes = await request(app).post(path).auth(viewer, { type: 'bearer' }).send({});
        expect(viewerRes.status).toBe(403);
        expect(viewerRes.body.code).toBe('ADMIN_REQUIRED');

        const tokenRes = await request(app).post(path).auth(apiToken, { type: 'bearer' }).send({});
        expect(tokenRes.status).toBe(403);
        expect(tokenRes.body.code).toBe('SCOPE_DENIED');

        const machineRes = await request(app).post(path).auth(machine, { type: 'bearer' }).send({});
        expect(machineRes.status).toBe(403);
        expect(machineRes.body.code).toBe('LOCAL_SESSION_REQUIRED');

        const forwarded = await request(app).post(path).auth(machine, { type: 'bearer' })
            .set(PROXY_ROLE_HEADER, 'admin').send({});
        expect(forwarded.status).toBe(403);

        const hub = await request(hubOperatorProbe).post(path).send({});
        expect(hub.status).toBe(403);
        expect(hub.body.code).toBe('LOCAL_SESSION_REQUIRED');

        const readViewer = await request(app).get(`/api/nodes/${node.id}/pilot/migrate`).auth(viewer, { type: 'bearer' });
        expect(readViewer.status).toBe(403);
        const listToken = await request(app).get('/api/nodes/pilot/migrations').auth(apiToken, { type: 'bearer' });
        expect(listToken.status).toBe(403);
        const adminList = await request(app).get('/api/nodes/pilot/migrations').auth(admin, { type: 'bearer' });
        expect(adminList.status).toBe(200);
        expect(adminList.headers['cache-control']).toBe('no-store');

        expect(DatabaseService.getInstance().getPilotMigration(node.id)).toBeUndefined();
    });

    it('never writes a legacy or new credential to the audit, the events, a response or a log', async () => {
        const node = await createLegacyNode();
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // A pasted credential in the free-text attestation must not become
            // the permanent record either.
            const pasted = jwt.sign({ scope: 'pilot_tunnel', nodeId: node.id }, TEST_JWT_SECRET);
            const armed = await arm(node.id, {
                attestation: `Checked the host console out of band. A pasted value was ${pasted} and is not part of the evidence.`,
            });
            expect(armed.status).toBe(200);
            expect(armed.body.migration.attestation).not.toContain(pasted);
            expect(armed.body.migration.attestation).toContain('[redacted-jwt]');
            const accepted = await legacyHandshake(node.legacyToken);
            expect(accepted.ackToken).toBeTruthy();
            const statusRes = await request(app).get(`/api/nodes/${node.id}/pilot/migrate`).auth(admin, { type: 'bearer' });
            const statusText = JSON.stringify(statusRes.body);
            const db = DatabaseService.getInstance();
            const events = JSON.stringify(db.listPilotMigrationEvents(node.id));
            const audit = JSON.stringify(db.getAuditLogs({ limit: 300 }).entries);
            const logs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls].map(call => call.join(' ')).join('\n');

            for (const token of [node.legacyToken, accepted.ackToken!, pasted]) {
                expect(statusText).not.toContain(token);
                expect(events).not.toContain(token);
                expect(audit).not.toContain(token);
                expect(logs).not.toContain(token);
            }
            // The record names the legacy credential only by a fingerprint prefix.
            const row = db.getPilotMigration(node.id)!;
            expect(row.legacy_fingerprint).toHaveLength(64);
            expect(row.legacy_fingerprint).not.toBe(node.legacyToken);
            expect(row.new_generation).not.toBe(accepted.ackToken);
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });
});
