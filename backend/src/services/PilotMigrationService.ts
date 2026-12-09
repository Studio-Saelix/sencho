import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import {
    DatabaseService,
    type Node,
    type PilotEnrollment,
    type PilotMigrationEvent,
    type PilotMigrationRow,
    type PilotMigrationState,
} from './DatabaseService';
import { pilotSecretFingerprint, SIGNING_SECRET_CHANGED_AT_KEY } from '../helpers/pilotSecretFingerprint';
import { sanitizeForLog, redactSensitiveText } from '../utils/safeLog';

/**
 * Workflow A: per-node assisted migration of a legacy Pilot credential.
 *
 * This is a risk-acceptance workflow, not a mitigation. For a node an operator
 * has explicitly armed, the hub accepts one legacy tunnel credential, hands
 * back a new-shape credential, and closes the connection so the agent can
 * reconnect with it. Whoever presents the old credential first receives the new
 * one; the real agent can be locked out. The operator attests that they have
 * out-of-band evidence the host is not compromised and a working recovery path,
 * and that the agent data directory is writable.
 *
 * The state is stored, never inferred: one row per node, one atomic transition
 * into `armed`, one atomic claim of the legacy handshake, a bounded window, and
 * a terminal `verified`/`failed` that never re-arms. Success is only a
 * reconnect carrying the new audience and the matching enrollment generation.
 */

/** A legitimate reconnect follows the agent's backoff (up to 60s); 2-3 minutes covers it. */
export const PILOT_MIGRATION_DEFAULT_WINDOW_SECONDS = 180;
export const PILOT_MIGRATION_MIN_WINDOW_SECONDS = 120;
export const PILOT_MIGRATION_MAX_WINDOW_SECONDS = 600;

/**
 * How far a legacy token's `iat` may sit from the enrollment row's `used_at`
 * before the token is treated as belonging to a different source.
 */
export const PILOT_MIGRATION_IAT_TOLERANCE_MS = 5 * 60 * 1000;

const NEW_CREDENTIAL_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const GENERATION_PREFIX_LENGTH = 8;

/**
 * A retrying holder can present a legacy credential repeatedly. The first
 * refusal is recorded; further attempts for the same node are folded into it
 * for a minute so neither the event table nor the audit log grows without
 * bound.
 */
const REFUSAL_RECORD_COOLDOWN_MS = 60_000;

/** Refusals of an armed-node legacy handshake. Public strings, no token or hint. */
export type PilotMigrationRefusal =
    | 'not_armed'
    | 'expired'
    | 'already_consumed'
    | 'failed'
    | 'not_legacy'
    | 'iat_mismatch'
    | 'signing_secret_changed'
    | 'server_error';

export type PilotMigrationFailureReason =
    | 'expired'
    | 'timeout'
    | 'source_changed'
    | 'signing_secret_changed'
    | 'delivery_failed';

export interface PilotMigrationEventView {
    at: number;
    actor: string;
    action: PilotMigrationEvent['action'];
    legacyFingerprintPrefix: string | null;
    generationPrefix: string | null;
    peerAddress: string | null;
    agentVersion: string | null;
    detail: string | null;
}

export interface PilotMigrationReading {
    applicable: boolean;
    state: PilotMigrationState | 'not_started';
    armedAt: number | null;
    expiresAt: number | null;
    windowSeconds: number | null;
    authorizedBy: string | null;
    attestation: string | null;
    legacyFingerprintPrefix: string | null;
    legacyIat: number | null;
    acceptedAt: number | null;
    acceptedPeer: string | null;
    acceptedAgentVersion: string | null;
    newGenerationPrefix: string | null;
    verifiedAt: number | null;
    verifiedPeer: string | null;
    verifiedAgentVersion: string | null;
    failedAt: number | null;
    failureReason: string | null;
    raceSignal: string | null;
    /** A reconnect with the minted credential after the window failed, if it happened. */
    lateVerifiedAt: number | null;
    lateVerifiedPeer: string | null;
    lateVerifiedAgentVersion: string | null;
    /** True only when a new row can be opened: legacy source, no row, no proof of a change. */
    canArm: boolean;
    /** Why arming is refused, or null when it is allowed. */
    armBlockedReason: string | null;
    events: PilotMigrationEventView[];
}

export interface ArmPilotMigrationInput {
    nodeId: number;
    actor: string;
    attestation: string;
    hostNotCompromised: boolean;
    recoveryPath: boolean;
    dataDirWritable: boolean;
    windowSeconds?: number;
    ip?: string;
    now?: number;
}

export type ArmPilotMigrationResult =
    | { ok: true; reading: PilotMigrationReading }
    | { ok: false; status: number; code: string; error: string };

export type ClaimLegacyHandshakeResult =
    | { ok: true; token: string; generation: string; generationPrefix: string }
    | { ok: false; reason: PilotMigrationRefusal };

function prefix(value: string | null | undefined, length = GENERATION_PREFIX_LENGTH): string | null {
    if (!value) return null;
    return value.slice(0, length);
}

function tokenFingerprint(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function eventView(event: PilotMigrationEvent): PilotMigrationEventView {
    return {
        at: event.at,
        actor: event.actor,
        action: event.action,
        legacyFingerprintPrefix: prefix(event.legacy_fingerprint, 12),
        generationPrefix: event.generation_prefix,
        peerAddress: event.peer_address,
        agentVersion: event.agent_version,
        detail: event.detail,
    };
}

/** Write one visible step to the migration record and the operator audit log. */
function recordEvent(input: {
    nodeId: number;
    now: number;
    actor: string;
    action: PilotMigrationEvent['action'];
    legacyFingerprint?: string | null;
    generationPrefix?: string | null;
    peerAddress?: string | null;
    agentVersion?: string | null;
    detail?: string | null;
    audit?: boolean;
}): void {
    const db = DatabaseService.getInstance();
    try {
        db.insertPilotMigrationEvent({
            nodeId: input.nodeId,
            at: input.now,
            actor: input.actor,
            action: input.action,
            legacyFingerprint: input.legacyFingerprint ?? null,
            generationPrefix: input.generationPrefix ?? null,
            peerAddress: input.peerAddress ?? null,
            agentVersion: input.agentVersion ?? null,
            detail: input.detail ?? null,
        });
    } catch (error) {
        console.warn('[PilotMigration] Event write failed:', sanitizeForLog(error instanceof Error ? error.message : 'unknown'));
    }
    if (input.audit === false) return;
    // The audit summary carries identifiers, a fingerprint prefix and the
    // action only. It never carries the credential itself.
    const parts = [
        `action=${input.action}`,
        `node=${input.nodeId}`,
        input.legacyFingerprint ? `legacy=${prefix(input.legacyFingerprint, 12)}` : null,
        input.generationPrefix ? `generation=${input.generationPrefix}` : null,
        input.peerAddress ? `peer=${input.peerAddress}` : null,
        input.agentVersion ? `agent=${input.agentVersion}` : null,
        input.detail ? `detail=${input.detail}` : null,
    ].filter((part): part is string => Boolean(part));
    try {
        db.insertAuditLog({
            timestamp: input.now,
            username: input.actor,
            method: 'MIGRATE',
            path: '/api/pilot/tunnel',
            status_code: 200,
            node_id: input.nodeId,
            ip_address: input.peerAddress ?? '',
            summary: `Pilot credential migration ${sanitizeForLog(redactSensitiveText(parts.join(' ')))}`,
        });
    } catch (error) {
        console.warn('[PilotMigration] Audit write failed:', sanitizeForLog(error instanceof Error ? error.message : 'unknown'));
    }
}

/** Record a refused legacy attempt at most once per cooldown for each node. */
function recordRefusalBounded(input: {
    nodeId: number;
    now: number;
    peerAddress: string | null;
    agentVersion: string | null;
    detail: string;
}): void {
    const db = DatabaseService.getInstance();
    const last = db.lastPilotMigrationRefusedAt(input.nodeId);
    if (last != null && input.now - last < REFUSAL_RECORD_COOLDOWN_MS) return;
    recordEvent({
        nodeId: input.nodeId,
        now: input.now,
        actor: 'pilot-agent',
        action: 'refused',
        peerAddress: input.peerAddress,
        agentVersion: input.agentVersion,
        detail: input.detail,
    });
}

function failMigration(nodeId: number, now: number, reason: PilotMigrationFailureReason, actor = 'system', raceSignal?: string): boolean {
    const db = DatabaseService.getInstance();
    const changed = db.failPilotMigration(nodeId, { now, reason, raceSignal: raceSignal ?? null });
    if (changed) {
        recordEvent({
            nodeId,
            now,
            actor,
            action: 'fail',
            detail: reason,
        });
    }
    return changed;
}

/**
 * Fail every armed or accepted window whose expiry has passed. Called on reads,
 * before any handshake claim and by the background sweep, so a node that never
 * reconnects is failed rather than left pending forever.
 */
export function enforceExpiredPilotMigrations(now: number = Date.now()): number {
    const db = DatabaseService.getInstance();
    let failed = 0;
    for (const row of db.listPilotMigrations()) {
        if ((row.state !== 'armed' && row.state !== 'accepted') || row.expires_at > now) continue;
        const reason: PilotMigrationFailureReason = row.state === 'accepted' ? 'timeout' : 'expired';
        if (failMigration(row.node_id, now, reason)) failed += 1;
    }
    return failed;
}

let expirySweep: ReturnType<typeof setInterval> | null = null;

/** Start the bounded-expiry sweep once. Unref'd so it never holds the process open. */
export function startPilotMigrationExpirySweep(): void {
    if (expirySweep) return;
    expirySweep = setInterval(() => {
        try {
            enforceExpiredPilotMigrations();
        } catch (error) {
            console.warn('[PilotMigration] Expiry sweep failed:', sanitizeForLog(error instanceof Error ? error.message : 'unknown'));
        }
    }, 15_000);
    if (typeof expirySweep.unref === 'function') expirySweep.unref();
}

function isPilotNode(node: Pick<Node, 'type' | 'mode'>): boolean {
    return node.type === 'remote' && node.mode === 'pilot_agent';
}

/** When this instance last wrote a different signing secret, or null if it never recorded one. */
function latestSigningSecretChange(db: DatabaseService): number | null {
    const raw = db.getSystemState(SIGNING_SECRET_CHANGED_AT_KEY);
    if (!raw) return null;
    const at = Number(raw);
    return Number.isFinite(at) ? at : null;
}

function armBlockedReason(
    node: Node,
    enrollment: PilotEnrollment | undefined,
    existing: PilotMigrationRow | undefined,
): string | null {
    if (!isPilotNode(node)) return 'This node is not a Pilot Agent node.';
    if (!enrollment || enrollment.used_at == null) {
        return 'This node has no used enrollment row, so there is no legacy credential to migrate.';
    }
    if (existing) {
        if (existing.state === 'verified') return 'This node has already completed assisted migration.';
        if (existing.state === 'failed') return 'This migration failed. It cannot re-arm; use workflow B.';
        return 'A migration window is already open for this node.';
    }
    // A node enrolled after 0.98.6 that consumed the enrollment but never
    // completed a connection is pending, not legacy. A verified current
    // credential, or a re-enrollment already asked for, is likewise not a
    // legacy target; arming one would only leave a permanent failed row.
    if (node.pilot_last_seen == null) {
        return 'This node has not completed a Pilot connection, so it has no legacy credential to migrate.';
    }
    if (node.pilot_credential_verified_at) {
        return 'This node already verified a current credential, so it is not a legacy target.';
    }
    if (node.pilot_reenrollment_requested_at) {
        return 'A re-enrollment is already in progress for this node, so it is not a legacy target.';
    }
    return null;
}

/** The machine-readable companion to armBlockedReason, in the same order. */
function armBlockedCode(
    node: Node,
    enrollment: PilotEnrollment | undefined,
    existing: PilotMigrationRow | undefined,
): string {
    if (!isPilotNode(node)) return 'NOT_A_PILOT_NODE';
    if (!enrollment || enrollment.used_at == null) return 'NOT_A_LEGACY_CREDENTIAL';
    if (existing?.state === 'failed') return 'MIGRATION_FAILED_NO_REARM';
    if (existing?.state === 'verified') return 'MIGRATION_ALREADY_VERIFIED';
    if (existing) return 'MIGRATION_ALREADY_ARMED';
    if (node.pilot_last_seen == null || node.pilot_credential_verified_at || node.pilot_reenrollment_requested_at) {
        return 'NOT_A_LEGACY_TARGET';
    }
    return 'MIGRATION_NOT_AVAILABLE';
}

/** Read the stored state for a node, enforcing expiry first. */
export function readPilotMigration(node: Node, now: number = Date.now()): PilotMigrationReading {
    const db = DatabaseService.getInstance();
    enforceExpiredPilotMigrations(now);
    const enrollment = db.getPilotEnrollment(node.id);
    const row = db.getPilotMigration(node.id);
    const events = db.listPilotMigrationEvents(node.id, 50).map(eventView);
    const blocked = armBlockedReason(node, enrollment, row);
    return {
        applicable: isPilotNode(node),
        state: row?.state ?? 'not_started',
        armedAt: row?.armed_at ?? null,
        expiresAt: row?.expires_at ?? null,
        windowSeconds: row?.window_seconds ?? null,
        authorizedBy: row?.authorized_by ?? null,
        attestation: row?.attestation ?? null,
        legacyFingerprintPrefix: prefix(row?.legacy_fingerprint, 12),
        legacyIat: row?.legacy_iat ?? null,
        acceptedAt: row?.accepted_at ?? null,
        acceptedPeer: row?.accepted_peer ?? null,
        acceptedAgentVersion: row?.accepted_agent_version ?? null,
        newGenerationPrefix: row?.new_generation_prefix ?? null,
        verifiedAt: row?.verified_at ?? null,
        verifiedPeer: row?.verified_peer ?? null,
        verifiedAgentVersion: row?.verified_agent_version ?? null,
        failedAt: row?.failed_at ?? null,
        failureReason: row?.failure_reason ?? null,
        raceSignal: row?.race_signal ?? null,
        lateVerifiedAt: row?.late_verified_at ?? null,
        lateVerifiedPeer: row?.late_verified_peer ?? null,
        lateVerifiedAgentVersion: row?.late_verified_agent_version ?? null,
        canArm: blocked == null,
        armBlockedReason: blocked,
        events,
    };
}

/**
 * Open one bounded window for one node. Everything that makes the action
 * meaningful is required here, server-side: the per-node attestation, the
 * writable-data attestation, the recovery path, an allowed window length, and
 * a signing secret that can still verify the legacy credential.
 */
export function armPilotMigration(input: ArmPilotMigrationInput): ArmPilotMigrationResult {
    const db = DatabaseService.getInstance();
    const now = input.now ?? Date.now();
    enforceExpiredPilotMigrations(now);

    const node = db.getNode(input.nodeId);
    if (!node) {
        return { ok: false, status: 404, code: 'NODE_NOT_FOUND', error: 'Node not found.' };
    }

    const enrollment = db.getPilotEnrollment(node.id);
    const existing = db.getPilotMigration(node.id);
    const blocked = armBlockedReason(node, enrollment, existing);
    if (blocked) {
        return { ok: false, status: 409, code: armBlockedCode(node, enrollment, existing), error: blocked };
    }

    if (!input.hostNotCompromised || !input.recoveryPath || !input.dataDirWritable) {
        return {
            ok: false,
            status: 400,
            code: 'ATTESTATION_REQUIRED',
            error: 'The operator must attest, for this node, that the host is not compromised, that a recovery path exists, and that the agent data directory is writable.',
        };
    }
    const attestation = typeof input.attestation === 'string' ? redactSensitiveText(input.attestation.trim()) : '';
    if (attestation.length < 10) {
        return {
            ok: false,
            status: 400,
            code: 'ATTESTATION_REQUIRED',
            error: 'Describe the out-of-band evidence and the recovery path for this node.',
        };
    }

    const windowSeconds = input.windowSeconds ?? PILOT_MIGRATION_DEFAULT_WINDOW_SECONDS;
    if (!Number.isInteger(windowSeconds)
        || windowSeconds < PILOT_MIGRATION_MIN_WINDOW_SECONDS
        || windowSeconds > PILOT_MIGRATION_MAX_WINDOW_SECONDS) {
        return {
            ok: false,
            status: 400,
            code: 'WINDOW_OUT_OF_RANGE',
            error: `The window must be between ${PILOT_MIGRATION_MIN_WINDOW_SECONDS} and ${PILOT_MIGRATION_MAX_WINDOW_SECONDS} seconds.`,
        };
    }

    const secret = db.getGlobalSettings().auth_jwt_secret;
    const currentFingerprint = pilotSecretFingerprint(secret);
    if (!currentFingerprint) {
        return {
            ok: false,
            status: 409,
            code: 'SIGNING_SECRET_UNVERIFIED',
            error: 'The instance signing secret is not configured, so the legacy credential cannot be verified. This node cannot be migrated here; use workflow B.',
        };
    }
    const storedFingerprint = enrollment!.secret_fingerprint ?? null;
    if (storedFingerprint) {
        if (storedFingerprint !== currentFingerprint) {
            return {
                ok: false,
                status: 409,
                code: 'SIGNING_SECRET_CHANGED',
                error: 'The instance signing secret has changed since this enrollment was issued, so the legacy credential can no longer verify. This node cannot be migrated here; use workflow B.',
            };
        }
    } else {
        // A row created before the fingerprint column cannot prove which secret
        // issued its legacy credential. If the instance recorded a secret
        // change after that enrollment, the old token can no longer verify, so
        // refuse instead of opening a window that can only fail. Otherwise
        // record the current fingerprint before arming so a later change is
        // detected and the window is not left unverifiable.
        const changedAt = latestSigningSecretChange(db);
        if (changedAt != null && changedAt > (enrollment!.used_at ?? 0)) {
            return {
                ok: false,
                status: 409,
                code: 'SIGNING_SECRET_CHANGED',
                error: 'The instance signing secret changed after this enrollment was issued, so the legacy credential can no longer verify. This node cannot be migrated here; use workflow B.',
            };
        }
        try {
            db.setPilotEnrollmentSecretFingerprint(node.id, currentFingerprint);
        } catch {
            return {
                ok: false,
                status: 500,
                code: 'MIGRATION_STATE_WRITE_FAILED',
                error: 'Failed to record the signing-secret fingerprint for this node.',
            };
        }
    }

    const armed = db.armPilotMigration({
        nodeId: node.id,
        now,
        expiresAt: now + windowSeconds * 1000,
        authorizedBy: input.actor,
        attestation,
        windowSeconds,
        sourceGeneration: enrollment!.token_hash,
        secretFingerprint: currentFingerprint,
    });
    if (!armed) {
        return {
            ok: false,
            status: 409,
            code: 'MIGRATION_ALREADY_STARTED',
            error: 'A migration row already exists for this node. It cannot be re-armed.',
        };
    }

    recordEvent({
        nodeId: node.id,
        now,
        actor: input.actor,
        action: 'arm',
        peerAddress: input.ip || null,
        detail: `window=${windowSeconds}s attestation=${attestation}`.slice(0, 1000),
        // The request audit middleware already writes the operator action; the
        // migration event carries the attestation and window once.
        audit: false,
    });
    return { ok: true, reading: readPilotMigration(node, now) };
}

/**
 * Claim the one legacy handshake an armed node may make. Runs before the
 * 0.98.6 purpose check in the tunnel upgrade and returns a new-shape credential
 * only when the node is armed, its enrollment row is used, and the presented
 * token's `iat` belongs to that row. Exactly one call can win the atomic claim.
 */
export function claimLegacyHandshake(input: {
    nodeId: number;
    token: string;
    iat: number | undefined;
    peerAddress: string | null;
    agentVersion: string | null;
    now?: number;
}): ClaimLegacyHandshakeResult {
    const db = DatabaseService.getInstance();
    const now = input.now ?? Date.now();
    enforceExpiredPilotMigrations(now);

    const row = db.getPilotMigration(input.nodeId);
    if (!row) return { ok: false, reason: 'not_armed' };
    if (row.state === 'verified' || row.state === 'accepted') {
        recordRefusalBounded({
            nodeId: input.nodeId,
            now,
            peerAddress: input.peerAddress,
            agentVersion: input.agentVersion,
            detail: 'a legacy credential was presented after the one accepted handshake',
        });
        return { ok: false, reason: 'already_consumed' };
    }
    if (row.state === 'failed') {
        recordRefusalBounded({
            nodeId: input.nodeId,
            now,
            peerAddress: input.peerAddress,
            agentVersion: input.agentVersion,
            detail: 'a legacy credential was presented after the migration failed',
        });
        return { ok: false, reason: 'failed' };
    }
    if (row.expires_at <= now) {
        failMigration(input.nodeId, now, 'expired', 'system');
        return { ok: false, reason: 'expired' };
    }

    const enrollment = db.getPilotEnrollment(input.nodeId);
    if (!enrollment || enrollment.used_at == null) {
        return { ok: false, reason: 'not_legacy' };
    }

    const iatMs = typeof input.iat === 'number' ? input.iat * 1000 : null;
    if (iatMs == null || Math.abs(iatMs - enrollment.used_at) > PILOT_MIGRATION_IAT_TOLERANCE_MS) {
        recordRefusalBounded({
            nodeId: input.nodeId,
            now,
            peerAddress: input.peerAddress,
            agentVersion: input.agentVersion,
            detail: 'legacy token iat did not match the enrollment used_at',
        });
        return { ok: false, reason: 'iat_mismatch' };
    }

    const secret = db.getGlobalSettings().auth_jwt_secret;
    if (!secret) return { ok: false, reason: 'server_error' };
    const currentFingerprint = pilotSecretFingerprint(secret);
    if (enrollment.secret_fingerprint && currentFingerprint && enrollment.secret_fingerprint !== currentFingerprint) {
        failMigration(input.nodeId, now, 'signing_secret_changed', 'system');
        return { ok: false, reason: 'signing_secret_changed' };
    }

    const generation = crypto.randomBytes(32).toString('hex');
    const newToken = jwt.sign(
        { scope: 'pilot_tunnel', nodeId: input.nodeId, enrollmentGeneration: generation },
        secret,
        { expiresIn: '365d', audience: 'pilot-tunnel' },
    );
    const legacyFingerprint = tokenFingerprint(input.token);
    const generationPrefix = prefix(generation);
    const claimed = db.claimPilotMigrationAcceptance({
        nodeId: input.nodeId,
        now,
        legacyFingerprint,
        legacyIat: iatMs,
        acceptedPeer: input.peerAddress,
        acceptedAgentVersion: input.agentVersion,
        newGeneration: generation,
        newGenerationPrefix: generationPrefix!,
        newExpiresAt: now + NEW_CREDENTIAL_TTL_MS,
    });
    if (!claimed) {
        const latest = db.getPilotMigration(input.nodeId);
        const reason: PilotMigrationRefusal = latest?.state === 'accepted'
            ? 'already_consumed'
            : latest?.state === 'failed'
                ? 'failed'
                : latest && latest.expires_at <= now ? 'expired' : 'already_consumed';
        return { ok: false, reason };
    }

    recordEvent({
        nodeId: input.nodeId,
        now,
        actor: 'pilot-agent',
        action: 'accept',
        legacyFingerprint,
        generationPrefix,
        peerAddress: input.peerAddress,
        agentVersion: input.agentVersion,
        detail: 'legacy credential accepted; new credential minted',
    });
    return { ok: true, token: newToken, generation, generationPrefix: generationPrefix! };
}

/** Record that the new credential was placed on the wire for the agent. */
export function noteMigrationCredentialSent(input: {
    nodeId: number;
    generationPrefix: string;
    peerAddress: string | null;
    agentVersion: string | null;
    now?: number;
}): void {
    recordEvent({
        nodeId: input.nodeId,
        now: input.now ?? Date.now(),
        actor: 'pilot-agent',
        action: 'send',
        generationPrefix: input.generationPrefix,
        peerAddress: input.peerAddress,
        agentVersion: input.agentVersion,
        detail: 'enroll_ack sent; connection closed so the agent reconnects',
    });
}

/**
 * The socket failed while the new credential was being delivered. The window
 * cannot produce a verified reconnect, so fail it now rather than leaving an
 * accepted row that only becomes a timeout later.
 */
export function noteMigrationDeliveryFailed(nodeId: number, now: number = Date.now()): void {
    const db = DatabaseService.getInstance();
    const row = db.getPilotMigration(nodeId);
    if (!row || row.state !== 'accepted') return;
    failMigration(nodeId, now, 'delivery_failed', 'system');
}

/**
 * A reconnect with a current-shape credential. Only an accepted row whose
 * minted generation matches becomes `verified`; a different generation is a
 * source replacement during the window and fails the migration visibly.
 */
export function noteMigrationVerified(input: {
    nodeId: number;
    generation: string;
    peerAddress: string | null;
    agentVersion: string | null;
    now?: number;
}): PilotMigrationState | 'none' {
    const db = DatabaseService.getInstance();
    const now = input.now ?? Date.now();
    const row = db.getPilotMigration(input.nodeId);
    if (!row) return 'none';
    if (row.state === 'verified') return 'verified';
    if (row.state === 'failed') {
        // The window is terminal, but a later reconnect with the credential
        // this migration minted is real evidence. Keep the row failed and
        // record the late exercise once so the credential and the migration
        // record do not disagree silently.
        if (row.new_generation && row.new_generation === input.generation
            && db.markPilotMigrationLateVerified(input.nodeId, {
                now,
                peer: input.peerAddress,
                agentVersion: input.agentVersion,
            })) {
            recordEvent({
                nodeId: input.nodeId,
                now,
                actor: 'pilot-agent',
                action: 'verify',
                generationPrefix: prefix(input.generation),
                peerAddress: input.peerAddress,
                agentVersion: input.agentVersion,
                detail: 'new credential exercised on a reconnect after the window failed; the migration stays failed',
            });
        }
        return 'failed';
    }

    if (row.state === 'armed') {
        if (row.source_generation !== input.generation) {
            failMigration(input.nodeId, now, 'source_changed', 'system', 'source_changed');
            recordEvent({
                nodeId: input.nodeId,
                now,
                actor: 'pilot-agent',
                action: 'replaced',
                generationPrefix: prefix(input.generation),
                peerAddress: input.peerAddress,
                agentVersion: input.agentVersion,
                detail: 'enrollment source changed while the window was armed',
            });
            return 'failed';
        }
        return 'armed';
    }

    // state === 'accepted'
    if (!row.new_generation || row.new_generation !== input.generation) {
        failMigration(input.nodeId, now, 'source_changed', 'system', 'source_changed');
        recordEvent({
            nodeId: input.nodeId,
            now,
            actor: 'pilot-agent',
            action: 'replaced',
            generationPrefix: prefix(input.generation),
            peerAddress: input.peerAddress,
            agentVersion: input.agentVersion,
            detail: 'the reconnect did not carry the generation this migration minted',
        });
        return 'failed';
    }
    if (!db.markPilotMigrationVerified(input.nodeId, {
        now,
        peer: input.peerAddress,
        agentVersion: input.agentVersion,
    })) {
        return db.getPilotMigration(input.nodeId)?.state ?? 'none';
    }
    recordEvent({
        nodeId: input.nodeId,
        now,
        actor: 'pilot-agent',
        action: 'verify',
        generationPrefix: prefix(input.generation),
        peerAddress: input.peerAddress,
        agentVersion: input.agentVersion,
        detail: 'new credential exercised on a reconnect',
    });
    return 'verified';
}

/**
 * A replacement of the node's enrollment row while a window is open is a race
 * signal: the credential source moved between acceptance and verification.
 * Called by the enrollment minting path, never by the migration's own claim.
 */
export function noteEnrollmentReplaced(nodeId: number, actor = 'operator', now: number = Date.now()): void {
    const db = DatabaseService.getInstance();
    const row = db.getPilotMigration(nodeId);
    if (!row || (row.state !== 'armed' && row.state !== 'accepted')) return;
    if (!failMigration(nodeId, now, 'source_changed', actor, 'source_changed')) return;
    recordEvent({
        nodeId,
        now,
        actor,
        action: 'replaced',
        detail: 'enrollment regenerated while a migration window was open',
    });
}

/**
 * A legacy-shaped credential reached the hub but did not verify. If the signing
 * secret has changed since the window was armed, the old credential cannot
 * verify again and the window can never succeed: fail it with that reason so
 * the operator sees the cause instead of waiting out a window that only appears
 * to run. A secret that still matches changes nothing, so a forged credential
 * cannot use this path to fail an armed node.
 */
export function noteUnverifiableLegacyCredential(nodeId: number, now: number = Date.now()): void {
    const db = DatabaseService.getInstance();
    const row = db.getPilotMigration(nodeId);
    if (!row || (row.state !== 'armed' && row.state !== 'accepted')) return;
    const current = pilotSecretFingerprint(db.getGlobalSettings().auth_jwt_secret);
    if (!row.secret_fingerprint || !current || row.secret_fingerprint === current) return;
    failMigration(nodeId, now, 'signing_secret_changed', 'system');
}

