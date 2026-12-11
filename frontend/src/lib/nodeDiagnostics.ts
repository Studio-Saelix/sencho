import type { EnvironmentReport } from '@/components/settings/EnvironmentChecks';
import {
    MIN_OPERATOR_ADMIN_VERSION,
    OPERATOR_SESSIONS_CAPABILITY,
    operatorNodeTooOld,
    operatorTrustAnswer,
    resolveOperatorTrustState,
    type OperatorIdentityView,
    type OperatorTrustStateId,
} from '@/lib/operatorTrust';

/** The capability a node advertises only after it can verify a hub assertion. */
export const NODE_DIAGNOSTICS_CAPABILITY = 'operator-assertion-v1';

/** The report shape returned by GET /api/diagnostics. Mirrors the backend service. */
export interface NodeDiagnosticsReport {
    version: string | null;
    database: {
        ok: boolean;
        integrity: string;
        path: string;
        missingTables: string[];
    };
    encryptionKey: { present: boolean; valid: boolean };
    docker: { reachable: boolean; error?: string };
    auth: {
        adminCount: number;
        userCount: number;
        mfaEnrolledCount: number;
        ssoProviders: Array<{ provider: string; enabled: boolean }>;
    };
    config: Record<string, string>;
}

export type NodeDiagnosticsBlockerKind = 'not_admin' | 'legacy' | 'capability' | 'capability_unknown';

export interface NodeDiagnosticsBlocker {
    kind: NodeDiagnosticsBlockerKind | 'trust';
    /** The trust state when kind is `trust`. */
    state?: OperatorTrustStateId;
    title: string;
    line: string;
    /** Whether the surface can offer an actionable retry. */
    retry: boolean;
}

export interface NodeDiagnosticsGateInput {
    isAdmin: boolean;
    version?: string | null;
    capabilities?: readonly string[] | null;
    mode?: string | null;
    identity: OperatorIdentityView | null;
}

function hasCapability(capabilities: readonly string[] | null | undefined, capability: string): boolean {
    return Array.isArray(capabilities) && capabilities.includes(capability);
}

/**
 * Decide whether a remote node can answer delegated diagnostics before any
 * node-targeted request is sent.
 *
 * The checks are ordered by what the operator can change: role first, then the
 * node release, then the hub pin and binding. A missing capability report is
 * unknown, never a refusal, so the surface can read it again instead of
 * claiming the node is too old.
 */
export function nodeDiagnosticsBlocker({
    isAdmin,
    version,
    capabilities,
    mode,
    identity,
}: NodeDiagnosticsGateInput): NodeDiagnosticsBlocker | null {
    if (!isAdmin) {
        return {
            kind: 'not_admin',
            title: 'Administrator role required',
            line: 'Node diagnostics is admin-only. Your account can read this node, but it cannot read the node diagnostics report, and no request was sent.',
            retry: false,
        };
    }

    if (operatorNodeTooOld({ version, capabilities })) {
        return {
            kind: 'legacy',
            title: 'Node upgrade required',
            line: `This node does not advertise ${OPERATOR_SESSIONS_CAPABILITY}. Upgrade Sencho on the node to ${MIN_OPERATOR_ADMIN_VERSION} or later, then reconnect.`,
            retry: false,
        };
    }

    if (!Array.isArray(capabilities) || capabilities.length === 0) {
        return {
            kind: 'capability_unknown',
            title: 'Node capabilities not read',
            line: 'The hub has not read this node capability report yet, so it cannot choose a safe request. Read the capabilities again.',
            retry: true,
        };
    }

    if (!hasCapability(capabilities, NODE_DIAGNOSTICS_CAPABILITY)) {
        return {
            kind: 'capability',
            title: 'Node upgrade required',
            line: `This node does not advertise ${NODE_DIAGNOSTICS_CAPABILITY}, so it cannot verify delegated diagnostics. Upgrade Sencho on the node to ${MIN_OPERATOR_ADMIN_VERSION} or later, pin this hub operator key, then reconnect.`,
            retry: true,
        };
    }

    if (!identity) return null;

    const state = resolveOperatorTrustState(identity, { version, capabilities, mode });
    if (state === 'pinned') return null;

    const answer = operatorTrustAnswer({ state, version });
    return {
        kind: 'trust',
        state,
        title: answer.title,
        line: state === 'identity_unbound'
            ? 'Open Remote administration for this node, bind the installation identity, then retry.'
            : answer.line,
        // A retry only re-reads the capability report. It cannot bind, pin or
        // confirm anything, so a trust refusal points at the real action instead.
        retry: false,
    };
}

const SECRET_NAME = String.raw`auth_jwt_secret|encryption\.key|pilot\.jwt|SENCHO_HUB_OPERATOR_[A-Z0-9_]+|hub[._-]?operator[._-]?key`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`\b(?:${SECRET_NAME}|hub\s+operator\s+key)\b\s*[:=]\s*[^\s,;]+`, 'gi');
const SECRET_TOKEN = new RegExp(String.raw`\b(?:${SECRET_NAME})\b`, 'gi');

/** Remove secret names and assignment values from text that reaches the page. */
export function redactSecretsInText(value: string): string {
    return value
        .replace(SECRET_ASSIGNMENT, '[redacted]')
        .replace(SECRET_TOKEN, '[redacted]');
}

/** Config keys the backend allowlists. A rendered report never widens this. */
const SAFE_CONFIG_KEYS = [
    'host_cpu_limit',
    'host_ram_limit',
    'host_disk_limit',
    'host_alerts_enabled',
    'host_alert_suppression_mins',
    'docker_janitor_gb',
    'global_crash',
    'developer_mode',
    'template_registry_url',
    'metrics_retention_hours',
    'log_retention_days',
    'audit_retention_days',
    'gitops_history_retention_days',
    'mesh_auto_recreate',
    'scan_history_per_image_limit',
    'cloud_backup_provider',
] as const;

function text(value: unknown, fallback = ''): string {
    return typeof value === 'string' ? redactSecretsInText(value) : fallback;
}

function count(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map(redactSecretsInText) : [];
}

/**
 * Rebuild the report from its known fields only.
 *
 * The backend already allowlists its config block, but the page does not rely
 * on that alone: an unexpected key or a secret-shaped value is dropped here
 * before it can be rendered.
 */
export function sanitizeDiagnosticsReport(value: unknown): NodeDiagnosticsReport {
    const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const database = (raw.database && typeof raw.database === 'object' ? raw.database : {}) as Record<string, unknown>;
    const encryptionKey = (raw.encryptionKey && typeof raw.encryptionKey === 'object' ? raw.encryptionKey : {}) as Record<string, unknown>;
    const docker = (raw.docker && typeof raw.docker === 'object' ? raw.docker : {}) as Record<string, unknown>;
    const auth = (raw.auth && typeof raw.auth === 'object' ? raw.auth : {}) as Record<string, unknown>;
    const config = (raw.config && typeof raw.config === 'object' ? raw.config : {}) as Record<string, unknown>;
    const ssoProviders = Array.isArray(auth.ssoProviders) ? auth.ssoProviders : [];

    const safeConfig: Record<string, string> = {};
    for (const key of SAFE_CONFIG_KEYS) {
        const value = config[key];
        if (typeof value === 'string') safeConfig[key] = redactSecretsInText(value);
    }

    return {
        version: typeof raw.version === 'string' ? redactSecretsInText(raw.version) : null,
        database: {
            ok: database.ok === true,
            integrity: text(database.integrity, 'unknown'),
            path: text(database.path),
            missingTables: strings(database.missingTables),
        },
        encryptionKey: {
            present: encryptionKey.present === true,
            valid: encryptionKey.valid === true,
        },
        docker: {
            reachable: docker.reachable === true,
            ...(typeof docker.error === 'string' ? { error: redactSecretsInText(docker.error) } : {}),
        },
        auth: {
            adminCount: count(auth.adminCount),
            userCount: count(auth.userCount),
            mfaEnrolledCount: count(auth.mfaEnrolledCount),
            ssoProviders: ssoProviders.flatMap((entry) => {
                if (!entry || typeof entry !== 'object') return [];
                const provider = (entry as Record<string, unknown>).provider;
                return typeof provider === 'string'
                    ? [{ provider: redactSecretsInText(provider), enabled: (entry as Record<string, unknown>).enabled === true }]
                    : [];
            }),
        },
        config: safeConfig,
    };
}

/** Rebuild the environment report through the same redaction before it renders. */
export function sanitizeEnvironmentReport(value: unknown): EnvironmentReport {
    const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const checks = Array.isArray(raw.checks) ? raw.checks : [];
    return {
        generatedAt: count(raw.generatedAt),
        checks: checks.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') return [];
            const check = entry as Record<string, unknown>;
            const id = typeof check.id === 'string' ? check.id : null;
            const status = check.status;
            if (id === null || (status !== 'pass' && status !== 'warn' && status !== 'fail')) return [];
            return [{
                id: id as EnvironmentReport['checks'][number]['id'],
                label: text(check.label, 'Check'),
                status,
                detail: text(check.detail),
                ...(typeof check.remediation === 'string' ? { remediation: redactSecretsInText(check.remediation) } : {}),
            }];
        }),
    };
}

/**
 * Turn a refusal code from the hub or node into words an operator can act on.
 * An unknown code keeps the server message rather than inventing a state.
 */
export function nodeDiagnosticsFailure(code: string | null, message: string | null, fallback: string): string {
    switch (code) {
        case 'SESSION_REQUIRED':
        case 'OPERATOR_SESSION_REQUIRED':
            return 'The node refused the delegated operator session. Its hub key pin or bound installation identity is missing or no longer valid. Check the node administration state, then retry.';
        case 'NODE_UPGRADE_REQUIRED':
            return `The node is too old for delegated diagnostics. Upgrade Sencho on the node to ${MIN_OPERATOR_ADMIN_VERSION} or later, then reconnect.`;
        case 'ADMIN_REQUIRED':
            return 'The node refused the request because the Admin role is required for diagnostics.';
        case 'OPERATOR_ASSERTION_TLS_REQUIRED':
            return 'Delegated diagnostics to this proxy node requires HTTPS or a Pilot tunnel.';
        case 'OPERATOR_KEY_RETIRED':
            return 'The node pins only a retired hub key. Re-pin it with the active hub operator key, then retry.';
        case 'OPERATOR_KEY_NOT_PINNED':
            return 'The node does not pin the hub key that signed this request. Re-pin it, then retry.';
        case 'REMOTE_UNREACHABLE':
        case 'remote_unreachable':
            return 'The node did not answer. Check that it is online, then retry.';
        case 'REMOTE_UNVERIFIED':
        case 'remote_unverified':
            return 'The hub could not verify this node capability answer. Check that it is online, then retry.';
        default:
            return message ? redactSecretsInText(message) : fallback;
    }
}
