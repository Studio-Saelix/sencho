/**
 * In-process integration test for the pilot reverse-tunnel handshake.
 *
 * Layered unit tests already cover the protocol decoder, the bridge cap,
 * the manager, and the DB-layer enrollment lifecycle. None of them exercise
 * the *glue*: the WebSocket dispatch order, the agent-side connect path,
 * the actual hello / enroll_ack round-trip, the long-lived token swap. A
 * regression that breaks the dispatch order in upgradeHandler.ts (e.g. a
 * future refactor that puts /api/pilot/tunnel below the auth gate), or a
 * change that breaks the enroll_ack frame ordering, would not be caught by
 * any other test today.
 *
 * This test spins up a real http.Server with attachUpgrade wired up and a
 * real ws.WebSocket client. It intentionally does NOT mock the agent side
 * of the tunnel beyond the framing protocol; the goal is to confirm the
 * wires connect end-to-end.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { WebSocket, WebSocketServer } from 'ws';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { attachUpgrade } from '../websocket/upgradeHandler';
import { decodeJsonFrame, type JsonFrame, PROTOCOL_VERSION } from '../pilot/protocol';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { mintOperatorAssertion } from '../services/operatorAssertion/mint';
import { forwardedUrlFor } from '../services/operatorAssertion/binding';
import { HubOperatorKeyService } from '../services/operatorAssertion/hubKey';
import { buildNodeKeyringReport, installOperatorKeyring } from '../services/operatorAssertion/distribution';
import { NodeInstallationIdentity, NodeOperatorKeyring, RETIRED_KEY_GRACE_MS } from '../services/operatorAssertion/nodeIdentity';
import { signOperatorAssertion } from '../services/operatorAssertion/assertion';
import { verifyInboundOperatorAssertion } from '../services/operatorAssertion/verify';
import { OPERATOR_ASSERTION_HEADER, type OperatorAssertionClaims } from '../services/operatorAssertion/types';
import { resetTrustedProxyBlockListCache } from '../helpers/trustedProxyCidrs';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

let server: http.Server;
let port: number;
let pilotTunnelWss: WebSocketServer;
let mainWss: WebSocketServer;
let nodeId: number;

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ DatabaseService } = await import('../services/DatabaseService'));

    server = http.createServer();
    mainWss = new WebSocketServer({ noServer: true });
    pilotTunnelWss = new WebSocketServer({ noServer: true });
    attachUpgrade(server, { wss: mainWss, pilotTunnelWss });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
                reject(new Error('listen returned unexpected address'));
                return;
            }
            port = addr.port;
            resolve();
        });
    });

    nodeId = DatabaseService.getInstance().addNode({
        name: `pilot-integration-${Date.now()}`,
        type: 'remote',
        mode: 'pilot_agent',
        compose_dir: '/tmp/x',
        is_default: false,
        api_url: '',
        api_token: '',
    });
});

afterAll(async () => {
    const mgr = PilotTunnelManager.getInstance();
    mgr.closeTunnel(nodeId);
    // The manager is a process-singleton; any tunnel-up / tunnel-down
    // listeners attached during this file's run survive into other test
    // files in the same Vitest worker. Clear them so a sibling test that
    // asserts listener counts or counts emissions is not polluted.
    mgr.removeAllListeners('tunnel-up');
    mgr.removeAllListeners('tunnel-down');
    pilotTunnelWss.close();
    mainWss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupTestDb(tmpDir);
});

afterEach(() => {
    // Belt-and-braces: any test that left a tunnel open shouldn't leak into
    // the next one. closeTunnel is a no-op if nothing is registered.
    PilotTunnelManager.getInstance().closeTunnel(nodeId);
});

function mintEnrollToken(): string {
    const db = DatabaseService.getInstance();
    const jwtSecret = db.getGlobalSettings().auth_jwt_secret;
    if (!jwtSecret) throw new Error('test DB has no auth_jwt_secret');
    const ttlSeconds = 15 * 60;
    const token = jwt.sign(
        { scope: 'pilot_enroll', nodeId, enrollNonce: crypto.randomUUID() },
        jwtSecret,
        { expiresIn: ttlSeconds },
    );
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    db.createPilotEnrollment(nodeId, hash, Date.now() + ttlSeconds * 1000);
    return token;
}

/**
 * Open a real ws client to the test server's pilot tunnel endpoint and
 * return a reader that surfaces decoded JSON frames in arrival order.
 */
async function openTunnel(token: string, extraHeaders: Record<string, string> = {}): Promise<{
    ws: WebSocket;
    nextJsonFrame: () => Promise<JsonFrame>;
    closed: Promise<void>;
}> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
        headers: {
            Authorization: `Bearer ${token}`,
            'x-sencho-agent-version': 'integration-test/1.0',
            ...extraHeaders,
        },
    });

    const queue: JsonFrame[] = [];
    const waiters: Array<(frame: JsonFrame) => void> = [];
    ws.on('message', (data, isBinary) => {
        if (isBinary) return; // binary frames not exercised by this test
        try {
            const frame = decodeJsonFrame(data.toString());
            const waiter = waiters.shift();
            if (waiter) waiter(frame);
            else queue.push(frame);
        } catch {
            // ignore malformed frames in tests
        }
    });

    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));

    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });

    return {
        ws,
        nextJsonFrame: () =>
            new Promise<JsonFrame>((resolve, reject) => {
                if (queue.length) { resolve(queue.shift()!); return; }
                const t = setTimeout(() => reject(new Error('timed out waiting for frame')), 5000);
                waiters.push((f) => { clearTimeout(t); resolve(f); });
            }),
        closed,
    };
}

function pinHubKey(key: {
    kid: string;
    publicKeyPem: string;
    instanceId: string;
    activatedAt: number;
}): void {
    NodeOperatorKeyring.getInstance().trust({
        kid: key.kid,
        publicKeyPem: key.publicKeyPem,
        hubInstanceId: key.instanceId,
        activatedAt: key.activatedAt - 1_000,
        retiredAt: null,
    });
}

function signedOperatorAssertion(privateKeyPem: string, kid: string, nowMs: number): string {
    const iat = Math.floor(nowMs / 1000);
    const claims: OperatorAssertionClaims = {
        iss: HubOperatorKeyService.getInstance().getInstanceId(),
        kid,
        aud: NodeInstallationIdentity.getInstance().getInstallationId(),
        sub: '1',
        username: 'retirement-test',
        role: 'admin',
        stack_evidence: [],
        node_evidence: [],
        htm: 'GET',
        htu: '/api/build-info',
        body_rule: 'none',
        body_sha256: null,
        idem: null,
        jti: crypto.randomUUID(),
        iat,
        exp: iat + 60,
        corr: crypto.randomUUID(),
    };
    return signOperatorAssertion(claims, privateKeyPem);
}

function operatorVerificationRequest(): import('express').Request {
    return {
        method: 'GET',
        headers: { [OPERATOR_ASSERTION_HEADER]: 'token' },
        originalUrl: '/api/build-info',
        path: '/api/build-info',
    } as unknown as import('express').Request;
}

/**
 * Run a connect as a confidential transport, the same way a loopback trusted
 * proxy presents `X-Forwarded-Proto: https`. The env and its memoized policy
 * are restored afterwards.
 */
async function onConfidentialTransport<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.SENCHO_TRUSTED_PROXY_CIDRS;
    process.env.SENCHO_TRUSTED_PROXY_CIDRS = '127.0.0.1/32';
    resetTrustedProxyBlockListCache();
    try {
        return await run();
    } finally {
        if (previous === undefined) delete process.env.SENCHO_TRUSTED_PROXY_CIDRS;
        else process.env.SENCHO_TRUSTED_PROXY_CIDRS = previous;
        resetTrustedProxyBlockListCache();
    }
}

describe('pilot tunnel handshake (in-process integration)', () => {
    it('completes the enroll-ack token swap and registers the tunnel', async () => {
        const enrollToken = mintEnrollToken();

        const tunnel = await openTunnel(enrollToken);

        // First frame: hello from primary.
        const hello = await tunnel.nextJsonFrame();
        expect(hello.t).toBe('hello');
        if (hello.t !== 'hello') throw new Error('narrowing');
        expect(hello.version).toBe(PROTOCOL_VERSION);
        expect(hello.role).toBe('primary');

        // Second frame: ctrl enroll_ack carrying the long-lived tunnel token.
        const ack = await tunnel.nextJsonFrame();
        expect(ack.t).toBe('ctrl');
        if (ack.t !== 'ctrl') throw new Error('narrowing');
        expect(ack.op).toBe('enroll_ack');
        expect(ack.payload?.token).toBeTypeOf('string');
        expect(ack.payload?.nodeId).toBe(nodeId);

        // The manager records the tunnel as active.
        // registerTunnel awaits bridge.start() before returning, so by the
        // time we have the enroll_ack frame the registration has landed.
        expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(true);

        tunnel.ws.close();
        await tunnel.closed;
    }, 10_000);

    it('does not send an unverifiable handshake to an unpinned agent on a non-confidential tunnel', async () => {
        const enrollToken = mintEnrollToken();
        const tunnel = await openTunnel(enrollToken, {
            'x-sencho-supports-operator-assertion': '1',
        });

        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack
        const keyring = await tunnel.nextJsonFrame();
        expect(keyring.t).toBe('ctrl');
        if (keyring.t !== 'ctrl') throw new Error('narrowing');
        expect(keyring.op).toBe('operator_keyring');

        // The agent has no pin, so a proof would fail with unknown_key and the
        // real agent would close the tunnel. Nothing must arrive here.
        const surprise = Promise.race([
            tunnel.nextJsonFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        await expect(surprise).resolves.toBeNull();

        // The node stays reachable and simply advertises no assertion
        // capability; it is not driven offline.
        await vi.waitFor(
            () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(true),
            { timeout: 2000 },
        );
        tunnel.ws.close();
        await tunnel.closed;
    }, 10_000);

    it('warns once when a node reports an operator key id the hub does not know', async () => {
        // Make sure the store exists so the reported id is unknown rather than
        // the store being absent.
        HubOperatorKeyService.getInstance().getActiveKeyId();
        const unknownKid = `hk_${'c'.repeat(32)}`;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const enrollToken = mintEnrollToken();
            const tunnel = await openTunnel(enrollToken, {
                'x-sencho-supports-operator-assertion': '1',
                'x-sencho-keyring-kids': unknownKid,
            });

            await tunnel.nextJsonFrame(); // hello
            await tunnel.nextJsonFrame(); // enroll_ack
            await vi.waitFor(
                () => expect(
                    warn.mock.calls.some((call) => String(call[0]).includes('HUB_OPERATOR_KEY_UNKNOWN')),
                ).toBe(true),
                { timeout: 2000 },
            );

            const lines = warn.mock.calls
                .map((call) => String(call[0]))
                .filter((line) => line.includes('HUB_OPERATOR_KEY_UNKNOWN'));
            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain(`node ${nodeId}`);
            expect(lines[0]).toContain(unknownKid);
            expect(lines[0]).not.toMatch(/PRIVATE KEY|privateKeyEnc|privateKeyPem|enc:[0-9a-f]{16,}/);

            tunnel.ws.close();
            await tunnel.closed;
        } finally {
            warn.mockRestore();
        }
    }, 10_000);

    it('sends the hub handshake proof to an agent that already pins the active key', async () => {
        const enrollToken = mintEnrollToken();
        const activeKid = HubOperatorKeyService.getInstance().getActiveKeyId();
        const tunnel = await openTunnel(enrollToken, {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': activeKid,
        });

        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack
        const proof = await tunnel.nextJsonFrame();
        expect(proof.t).toBe('ctrl');
        if (proof.t !== 'ctrl') throw new Error('narrowing');
        // A keyring is skipped because the node already reports the active key.
        expect(proof.op).toBe('operator_handshake');
        expect(proof.payload?.kid).toBe(activeKid);
        tunnel.ws.close();
        await tunnel.closed;
    }, 10_000);

    it('rejects a second connect with the now-consumed enrollment token', async () => {
        const enrollToken = mintEnrollToken();

        // First connect succeeds and consumes the row.
        const first = await openTunnel(enrollToken);
        await first.nextJsonFrame(); // hello
        await first.nextJsonFrame(); // enroll_ack
        first.ws.close();
        await first.closed;
        // Poll for the manager to actually drop the tunnel rather than
        // sleeping a fixed window. The chain (ws close -> bridge
        // onTunnelClose -> bridge.close -> 'closed' event -> manager
        // delete) hops through several event-loop ticks.
        await vi.waitFor(
            () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(false),
            { timeout: 2000 },
        );

        // Second connect with the same enrollment token must fail at the
        // upgrade handshake (HTTP 401 is sent before the WS upgrade).
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
            headers: {
                Authorization: `Bearer ${enrollToken}`,
                'x-sencho-agent-version': 'integration-test/1.0',
            },
        });
        const result = await new Promise<{ kind: 'error' | 'open'; status?: number; error?: Error }>((resolve) => {
            ws.on('unexpected-response', (_req, res) => {
                resolve({ kind: 'error', status: res.statusCode });
                res.destroy();
            });
            ws.on('open', () => resolve({ kind: 'open' }));
            ws.on('error', (err) => {
                // Reject-path triggers both 'unexpected-response' and 'error'
                // ("Unexpected server response: 401"). We resolve from the
                // unexpected-response handler; only escalate here if the
                // message shape does not match the expected reject path,
                // which would indicate a different failure (ECONNREFUSED, etc.).
                if (!/Unexpected server response/.test(err.message)) {
                    resolve({ kind: 'error', error: err });
                }
            });
        });

        expect(result.kind).toBe('error');
        expect(result.status).toBe(401);
    }, 10_000);

    it('accepts a reconnect with the long-lived pilot_tunnel token', async () => {
        // First flow: enroll and capture the long-lived token.
        const enrollToken = mintEnrollToken();
        const first = await openTunnel(enrollToken);
        await first.nextJsonFrame(); // hello
        const ack = await first.nextJsonFrame();
        if (ack.t !== 'ctrl' || ack.op !== 'enroll_ack' || typeof ack.payload?.token !== 'string') {
            throw new Error('expected enroll_ack with token');
        }
        const longLivedToken = ack.payload.token;
        first.ws.close();
        await first.closed;
        await vi.waitFor(
            () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(false),
            { timeout: 2000 },
        );

        // Reconnect with the long-lived token: no enrollment row needed,
        // the upgrade handler accepts the pilot_tunnel scope directly.
        const second = await openTunnel(longLivedToken);
        const hello = await second.nextJsonFrame();
        expect(hello.t).toBe('hello');

        // No enroll_ack on a pilot_tunnel reconnect. Wait briefly to confirm
        // no surprise frame arrives, then assert the tunnel is registered.
        const surprise = Promise.race([
            second.nextJsonFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
        ]);
        await expect(surprise).resolves.toBeNull();

        expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(true);

        second.ws.close();
        await second.closed;
    }, 10_000);

    it('signs the path the node receives, not the Pilot bridge secret base path', async () => {
        const enrollToken = mintEnrollToken();
        const tunnel = await openTunnel(enrollToken);
        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack
        const loopback = PilotTunnelManager.getInstance().getLoopbackUrl(nodeId);
        expect(loopback).toBeTruthy();
        // The loopback URL carries the per-boot bridge secret as its first
        // path segment; the agent strips it before the node sees the request.
        const req = {
            url: '/settings?limit=2',
            path: '/settings',
            headers: {},
            proxyTarget: { apiUrl: loopback!, apiToken: '', trustedLoopback: true },
        } as unknown as import('express').Request;
        expect(forwardedUrlFor(req)).toBe('/api/settings?limit=2');
        tunnel.ws.close();
        await tunnel.closed;
    }, 10_000);

    it('stops minting for a changed installation identity across reconnects and binds only after confirmation', async () => {
        const db = DatabaseService.getInstance();
        const boundIdentity = crypto.randomUUID();
        const changedIdentity = crypto.randomUUID();
        expect(db.bindNodeOperatorIdentity(nodeId, boundIdentity).ok).toBe(true);

        const attempt = (identity: string): Promise<number> => {
            const token = mintEnrollToken();
            const ws = new WebSocket(`ws://127.0.0.1:${port}/api/pilot/tunnel`, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'x-sencho-agent-version': 'integration-test/1.0',
                    'x-sencho-installation-id': identity,
                },
            });
            return new Promise<number>((resolve, reject) => {
                ws.on('unexpected-response', (_req, res) => {
                    resolve(res.statusCode ?? 0);
                    res.destroy();
                });
                ws.on('open', () => {
                    ws.close();
                    reject(new Error('a changed identity must not be accepted'));
                });
                ws.on('error', (err) => {
                    if (!/Unexpected server response/.test(err.message)) reject(err);
                });
            });
        };

        // First reconnect with a changed value: 409, old binding kept, new value
        // recorded as pending.
        expect(await attempt(changedIdentity)).toBe(409);
        expect(db.getNode(nodeId)?.operator_installation_id).toBe(boundIdentity);
        expect(db.getNode(nodeId)?.operator_pending_installation_id).toBe(changedIdentity);

        // A second reconnect with the same changed value must not auto-bind it.
        expect(await attempt(changedIdentity)).toBe(409);
        expect(db.getNode(nodeId)?.operator_installation_id).toBe(boundIdentity);
        expect(db.getNode(nodeId)?.operator_pending_installation_id).toBe(changedIdentity);

        const admin = db.getUsers().find((user) => user.role === 'admin')!;
        const req = {
            authKind: 'session-cookie',
            cookies: { sencho_token: 'cookie' },
            headers: {},
            user: { username: admin.username, role: admin.role, userId: admin.id },
            nodeId,
            proxyOperatorAssertion: true,
        } as unknown as import('express').Request;
        expect(mintOperatorAssertion(req, { method: 'GET', forwardedUrl: '/api/build-info', bodyRule: 'none' })).toBeNull();

        // Explicit confirmation of the recorded value, not a fresh probe.
        expect(db.confirmNodeOperatorIdentity(nodeId, changedIdentity).ok).toBe(true);
        expect(db.getNode(nodeId)?.operator_installation_id).toBe(changedIdentity);
        expect(db.getNode(nodeId)?.operator_pending_installation_id).toBeNull();
        expect(mintOperatorAssertion(req, { method: 'GET', forwardedUrl: '/api/build-info', bodyRule: 'none' })).not.toBeNull();
    }, 15_000);

    it('sends the keyring before any handshake to an old-pinned node and proves the new key on the next connect', async () => {
        const oldKid = HubOperatorKeyService.getInstance().getActiveKeyId();
        const rotated = HubOperatorKeyService.getInstance().rotate();

        // First connect reports only the old key id. The keyring arrives first,
        // and on this non-confidential transport no unverifiable proof follows.
        const first = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': oldKid,
        });
        await first.nextJsonFrame(); // hello
        await first.nextJsonFrame(); // enroll_ack
        const keyring = await first.nextJsonFrame();
        expect(keyring.t).toBe('ctrl');
        if (keyring.t !== 'ctrl') throw new Error('narrowing');
        expect(keyring.op).toBe('operator_keyring');
        const kids = (keyring.payload?.keys as Array<{ kid: string }>).map((key) => key.kid);
        expect(kids).toEqual(expect.arrayContaining([oldKid, rotated.kid]));
        const surprise = Promise.race([
            first.nextJsonFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        await expect(surprise).resolves.toBeNull();
        first.ws.close();
        await first.closed;

        // The node installed the new key on first use. On its next connect it
        // reports the still-trusted old id and the new id, which is exactly the
        // hub's trusted set, so it receives the proof signed by the new key and
        // no repeated keyring.
        const second = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': `${oldKid},${rotated.kid}`,
        });
        await second.nextJsonFrame(); // hello
        await second.nextJsonFrame(); // enroll_ack
        const proof = await second.nextJsonFrame();
        expect(proof.t).toBe('ctrl');
        if (proof.t !== 'ctrl') throw new Error('narrowing');
        expect(proof.op).toBe('operator_handshake');
        expect(proof.payload?.kid).toBe(rotated.kid);
        second.ws.close();
        await second.closed;
    }, 15_000);

    it('keeps a node whose only pin is retired reachable and sends it no unverifiable handshake', async () => {
        const retiredKid = HubOperatorKeyService.getInstance().getActiveKeyId();
        HubOperatorKeyService.getInstance().rotate();
        HubOperatorKeyService.getInstance().retire(retiredKid);

        const tunnel = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': retiredKid,
        });
        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack
        const keyring = await tunnel.nextJsonFrame();
        expect(keyring.t).toBe('ctrl');
        if (keyring.t !== 'ctrl') throw new Error('narrowing');
        expect(keyring.op).toBe('operator_keyring');
        const surprise = Promise.race([
            tunnel.nextJsonFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        await expect(surprise).resolves.toBeNull();

        // The node stays reachable rather than being driven offline by a proof
        // it cannot verify.
        await vi.waitFor(
            () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(true),
            { timeout: 2000 },
        );
        tunnel.ws.close();
        await tunnel.closed;
    }, 15_000);

    it('persists the key ids a node reports, keeps them after disconnect, and clears them when a later connect reports none', async () => {
        const db = DatabaseService.getInstance();
        const activeKid = HubOperatorKeyService.getInstance().getActiveKeyId();
        const startedAt = Date.now();

        const first = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': activeKid,
        });
        await first.nextJsonFrame(); // hello
        await first.nextJsonFrame(); // enroll_ack
        await vi.waitFor(
            () => expect(db.getNode(nodeId)?.operator_reported_key_ids).toBe(activeKid),
            { timeout: 2000 },
        );
        const reportedAt = db.getNode(nodeId)?.operator_reported_at;
        expect(typeof reportedAt).toBe('number');
        expect(reportedAt!).toBeGreaterThanOrEqual(startedAt);

        first.ws.close();
        await first.closed;
        await vi.waitFor(
            () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(false),
            { timeout: 2000 },
        );
        // Kept after disconnect, matching the existing pilot_last_seen semantics.
        expect(db.getNode(nodeId)?.operator_reported_key_ids).toBe(activeKid);

        // An older agent sends no header. This connect reports nothing, so the
        // stored display fields are cleared rather than left stale.
        const second = await openTunnel(mintEnrollToken());
        await second.nextJsonFrame(); // hello
        await second.nextJsonFrame(); // enroll_ack
        await vi.waitFor(
            () => expect(db.getNode(nodeId)?.operator_reported_key_ids).toBeNull(),
            { timeout: 2000 },
        );
        expect(db.getNode(nodeId)?.operator_reported_at).toBeNull();
        second.ws.close();
        await second.closed;
    }, 15_000);

    it('never uses the persisted reported ids for the handshake decision', async () => {
        const db = DatabaseService.getInstance();
        const activeKid = HubOperatorKeyService.getInstance().getActiveKeyId();

        // A stale or forged row says the node pins the active key, but this
        // connect sends no live header. The hub must still send the keyring and
        // no proof, because the persisted value is display only.
        db.updateNode(nodeId, {
            operator_reported_key_ids: activeKid,
            operator_reported_at: Date.now(),
        });
        const first = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
        });
        await first.nextJsonFrame(); // hello
        await first.nextJsonFrame(); // enroll_ack
        const keyring = await first.nextJsonFrame();
        expect(keyring.t).toBe('ctrl');
        if (keyring.t !== 'ctrl') throw new Error('narrowing');
        expect(keyring.op).toBe('operator_keyring');
        const surprise = Promise.race([
            first.nextJsonFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        await expect(surprise).resolves.toBeNull();
        first.ws.close();
        await first.closed;

        // A forged foreign row must not suppress the proof either: this
        // connect's live header names exactly the trusted set, including the
        // active key.
        db.updateNode(nodeId, {
            operator_reported_key_ids: `hk_${'0'.repeat(32)}`,
            operator_reported_at: Date.now(),
        });
        const trustedKids = HubOperatorKeyService.getInstance().listPublicKeys().map((key) => key.kid);
        const second = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': trustedKids.join(','),
        });
        await second.nextJsonFrame(); // hello
        await second.nextJsonFrame(); // enroll_ack
        const proof = await second.nextJsonFrame();
        expect(proof.t).toBe('ctrl');
        if (proof.t !== 'ctrl') throw new Error('narrowing');
        expect(proof.op).toBe('operator_handshake');
        expect(proof.payload?.kid).toBe(activeKid);
        second.ws.close();
        await second.closed;
    }, 15_000);

    it('delivers the retirement notice to a healthy node that reports the active and retired ids, then refuses the retired key after the bound', async () => {
        const hub = HubOperatorKeyService.getInstance();
        const keyring = NodeOperatorKeyring.getInstance();
        const oldKey = hub.getActivePublicKey();
        const oldMaterial = hub.getSigningMaterial();
        const rotated = hub.rotate();

        keyring.clear();
        pinHubKey(oldKey);
        pinHubKey(rotated);
        const retiredAt = hub.retire(oldKey.kid).retiredAt as number;

        const tunnel = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            // A healthy rollover state on 0.98.7 before it has learned the
            // retirement: it holds and reports both ids.
            'x-sencho-keyring-kids': `${oldKey.kid},${rotated.kid}`,
        });
        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack

        // The base condition saw the active id in the report and sent nothing,
        // so this frame was the handshake. The fixed condition sends the
        // keyring, which is the only carrier of the retirement proof.
        const frame = await tunnel.nextJsonFrame();
        expect(frame.t).toBe('ctrl');
        if (frame.t !== 'ctrl') throw new Error('narrowing');
        expect(frame.op).toBe('operator_keyring');
        const notices = (frame.payload?.retired ?? []) as Array<{ kid: string; retiredAt: number }>;
        const notice = notices.find((entry) => entry.kid === oldKey.kid);
        expect(notice).toBeDefined();
        expect(notice!.retiredAt).toBe(retiredAt);

        // The node applies the notice it received.
        expect(installOperatorKeyring(frame.payload).ok).toBe(true);
        expect(keyring.getPinState(oldKey.kid, retiredAt + RETIRED_KEY_GRACE_MS)).toBe('ok');
        expect(keyring.getPinState(oldKey.kid, retiredAt + RETIRED_KEY_GRACE_MS + 1)).toBe('retired');

        // Keyring before handshake, and the active key makes the proof
        // verifiable in the same connect.
        const proof = await tunnel.nextJsonFrame();
        expect(proof.t).toBe('ctrl');
        if (proof.t !== 'ctrl') throw new Error('narrowing');
        expect(proof.op).toBe('operator_handshake');
        expect(proof.payload?.kid).toBe(rotated.kid);

        // A freshly signed assertion from the retired key is refused after the
        // 60 plus 30 second bound.
        const afterBound = retiredAt + RETIRED_KEY_GRACE_MS + 1;
        const token = signedOperatorAssertion(oldMaterial.privateKeyPem, oldKey.kid, afterBound);
        const outcome = verifyInboundOperatorAssertion(operatorVerificationRequest(), token, afterBound);
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.reason).toBe('retired_key');

        tunnel.ws.close();
        await tunnel.closed;
        keyring.clear();
    }, 15_000);

    it('sends no keyring when the node reports exactly the trusted key set in a different order', async () => {
        const trusted = HubOperatorKeyService.getInstance().listPublicKeys().map((key) => key.kid);
        expect(trusted.length).toBeGreaterThan(0);

        const tunnel = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': [...trusted].reverse().join(','),
        });
        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack
        const proof = await tunnel.nextJsonFrame();
        expect(proof.t).toBe('ctrl');
        if (proof.t !== 'ctrl') throw new Error('narrowing');
        expect(proof.op).toBe('operator_handshake');

        // An up-to-date node gets nothing else.
        const surprise = Promise.race([
            tunnel.nextJsonFrame(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        await expect(surprise).resolves.toBeNull();

        tunnel.ws.close();
        await tunnel.closed;
    }, 15_000);

    it('still sends the keyring when the node does not report the active key', async () => {
        const hub = HubOperatorKeyService.getInstance();
        const activeKid = hub.getActiveKeyId();
        let reported = hub.listAllPublicKeys().find((key) => key.kid !== activeKid)?.kid;
        if (!reported) {
            hub.rotate();
            reported = hub.listAllPublicKeys().find((key) => key.kid !== hub.getActiveKeyId())!.kid;
        }

        const tunnel = await openTunnel(mintEnrollToken(), {
            'x-sencho-supports-operator-assertion': '1',
            'x-sencho-keyring-kids': reported,
        });
        await tunnel.nextJsonFrame(); // hello
        await tunnel.nextJsonFrame(); // enroll_ack
        const keyring = await tunnel.nextJsonFrame();
        expect(keyring.t).toBe('ctrl');
        if (keyring.t !== 'ctrl') throw new Error('narrowing');
        expect(keyring.op).toBe('operator_keyring');

        tunnel.ws.close();
        await tunnel.closed;
    }, 15_000);

    it('still sends the first-use handshake to a truly pinless agent on a confidential transport', async () => {
        NodeOperatorKeyring.getInstance().clear();
        const report = buildNodeKeyringReport();
        expect(report.trustedKids).toEqual([]);
        expect(report.retiredKids).toEqual([]);

        await onConfidentialTransport(async () => {
            const tunnel = await openTunnel(mintEnrollToken(), {
                'x-sencho-supports-operator-assertion': '1',
                'x-sencho-keyring-kids': report.trustedKids.join(','),
                'x-sencho-keyring-retired-kids': report.retiredKids.join(','),
                'x-forwarded-proto': 'https',
            });
            await tunnel.nextJsonFrame(); // hello
            await tunnel.nextJsonFrame(); // enroll_ack
            const keyring = await tunnel.nextJsonFrame();
            expect(keyring.t).toBe('ctrl');
            if (keyring.t !== 'ctrl') throw new Error('narrowing');
            expect(keyring.op).toBe('operator_keyring');
            const proof = await tunnel.nextJsonFrame();
            expect(proof.t).toBe('ctrl');
            if (proof.t !== 'ctrl') throw new Error('narrowing');
            expect(proof.op).toBe('operator_handshake');
            tunnel.ws.close();
            await tunnel.closed;
        });
    }, 15_000);

    it('keeps a retired-only filtered agent report on a confidential transport connected with no handshake', async () => {
        const hub = HubOperatorKeyService.getInstance();
        const keyring = NodeOperatorKeyring.getInstance();
        const oldKey = hub.getActivePublicKey();

        keyring.clear();
        pinHubKey(oldKey);
        hub.rotate();
        const retired = hub.retire(oldKey.kid);
        const retiredAt = retired.retiredAt as number;
        // The real agent report after it has applied the retirement proof: the
        // trusted report is empty and the retired disclosure names the pin.
        keyring.markRetired(oldKey.kid, retiredAt);
        const report = buildNodeKeyringReport();
        expect(report.trustedKids).toEqual([]);
        expect(report.retiredKids).toEqual([oldKey.kid]);

        await onConfidentialTransport(async () => {
            const tunnel = await openTunnel(mintEnrollToken(), {
                'x-sencho-supports-operator-assertion': '1',
                'x-sencho-keyring-kids': report.trustedKids.join(','),
                'x-sencho-keyring-retired-kids': report.retiredKids.join(','),
                'x-forwarded-proto': 'https',
            });
            await tunnel.nextJsonFrame(); // hello
            await tunnel.nextJsonFrame(); // enroll_ack
            const frame = await tunnel.nextJsonFrame();
            expect(frame.t).toBe('ctrl');
            if (frame.t !== 'ctrl') throw new Error('narrowing');
            expect(frame.op).toBe('operator_keyring');
            const notices = (frame.payload?.retired ?? []) as Array<{ kid: string; retiredAt: number }>;
            expect(notices.find((entry) => entry.kid === oldKey.kid)?.retiredAt).toBe(retiredAt);

            // Never a handshake the retired-only node cannot verify, even on a
            // confidential transport where an empty trusted report used to be
            // treated as first use.
            const surprise = Promise.race([
                tunnel.nextJsonFrame(),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
            ]);
            await expect(surprise).resolves.toBeNull();

            await vi.waitFor(
                () => expect(PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)).toBe(true),
                { timeout: 2000 },
            );
            tunnel.ws.close();
            await tunnel.closed;
        });
        keyring.clear();
    }, 15_000);
});
