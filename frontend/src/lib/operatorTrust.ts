import {
    ArrowUpCircle,
    KeyRound,
    ShieldCheck,
    ShieldQuestion,
    ShieldX,
} from 'lucide-react';
import type { StatusPathAnswer } from '@/components/ui/status-path';
import type { StatusTone } from '@/lib/statusTone';
import type { RetiredKeyOnNode } from '@/lib/operatorKeyRetirement';
import { formatVersion } from '@/lib/version';

/** The advisory pin state the hub derives from the key ids a node last reported. */
export type OperatorPinState = 'pinned' | 'unpinned' | 'retired' | 'foreign' | 'identity_unbound';

/**
 * The state the panel shows. `pending` outranks the derived pin state and
 * `too_old` outranks both. `unknown` and `unavailable` are for a proxy node,
 * whose truth is the capability probe rather than a key-id report.
 */
export type OperatorTrustStateId = OperatorPinState | 'pending' | 'too_old' | 'unknown' | 'unavailable';

export interface OperatorIdentityView {
    bound: string | null;
    boundAt: number | null;
    pending: string | null;
    pendingAt: number | null;
    reportedKeyIds: string[];
    reportedAt: number | null;
    activeKid: string;
    activeFingerprint: string;
    retiredKids: string[];
    state: OperatorPinState;
    /** Each key this hub has retired and whether this node still accepts it. */
    retiredKeys: RetiredKeyOnNode[];
}

export interface OperatorPinView {
    instanceId: string;
    kid: string;
    fingerprint: string;
    activatedAt: number;
    confidentialRequest: boolean;
    warning: string | null;
    state: string;
    stateAsOf: number | null;
    publicKeyPem?: string;
    environment?: Record<string, string>;
    yamlLines?: string[];
    authority?: string;
}

/** A node too old to advertise remote administration. The docs name 0.98.6 as the first release. */
export const MIN_OPERATOR_ADMIN_VERSION = '0.98.6';
export const OPERATOR_SESSIONS_CAPABILITY = 'operator-sessions-v1';
/** A node advertises this only while it holds a trusted hub pin. Minting uses it as the gate. */
export const OPERATOR_ASSERTION_CAPABILITY = 'operator-assertion-v1';

export const OPERATOR_TRUST_LABEL: Record<OperatorTrustStateId, string> = {
    pinned: 'Admin ready',
    unpinned: 'Key not pinned',
    identity_unbound: 'Identity unbound',
    pending: 'Identity pending',
    retired: 'Key retired',
    foreign: 'Foreign key',
    too_old: 'Upgrade needed',
    unknown: 'Trust unknown',
    unavailable: 'Admin unavailable',
};

export const OPERATOR_TRUST_TONE: Record<OperatorTrustStateId, Extract<StatusTone, 'success' | 'warning' | 'destructive'>> = {
    pinned: 'success',
    unpinned: 'warning',
    identity_unbound: 'warning',
    pending: 'warning',
    retired: 'warning',
    foreign: 'destructive',
    too_old: 'warning',
    unknown: 'warning',
    unavailable: 'warning',
};

export type OperatorTrustBadgeVariant = 'success' | 'warning' | 'destructive';

export const OPERATOR_TRUST_BADGE_VARIANT: Record<OperatorTrustStateId, OperatorTrustBadgeVariant> = {
    pinned: 'success',
    unpinned: 'warning',
    identity_unbound: 'warning',
    pending: 'warning',
    retired: 'warning',
    foreign: 'destructive',
    too_old: 'warning',
    unknown: 'warning',
    unavailable: 'warning',
};

type Semver = readonly [number, number, number];

function parseSemver(value: string | null | undefined): Semver | null {
    if (!value) return null;
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: Semver, b: Semver): number {
    for (let index = 0; index < 3; index += 1) {
        if (a[index] !== b[index]) return a[index] - b[index];
    }
    return 0;
}

/**
 * Whether a node is too old to advertise remote administration.
 *
 * The node's own capability list is the strongest answer when it is known. A
 * version at or above the first release that advertises the capability is the
 * fallback, because an older node reports no capability list that mentions it.
 * A missing version and a missing capability list stay unknown: they never
 * become an unpinned or offline state by assumption.
 */
export function operatorNodeTooOld(input: {
    version?: string | null;
    capabilities?: readonly string[] | null;
}): boolean {
    const capabilities = input.capabilities;
    if (capabilities && capabilities.length > 0) {
        return !capabilities.includes(OPERATOR_SESSIONS_CAPABILITY);
    }
    const version = parseSemver(input.version);
    if (!version) return false;
    return compareSemver(version, parseSemver(MIN_OPERATOR_ADMIN_VERSION)!) < 0;
}

/**
 * Resolve a proxy node from the capability probe, not from reported key ids.
 *
 * A proxy has no tunnel, so its key-id report is always empty and can never
 * prove a pin. The fact the hub actually holds is whether the node advertises
 * `operator-assertion-v1`, which `/api/meta` withholds until the node holds a
 * trusted pin. Minting uses that same fact. A missing capability report stays
 * unknown: it is not evidence that the pin is missing.
 */
function resolveProxyTrustState(
    identity: OperatorIdentityView,
    capabilities: readonly string[] | null | undefined,
): OperatorTrustStateId {
    // A pending identity is a known change and must be confirmed even when the
    // capability report is missing.
    if (identity.pending) return 'pending';
    if (!Array.isArray(capabilities) || capabilities.length === 0) return 'unknown';
    if (!capabilities.includes(OPERATOR_ASSERTION_CAPABILITY)) return 'unavailable';
    // The capability says the node holds a trusted pin. The binding still
    // decides whether the hub may mint for it.
    if (!identity.bound) return 'identity_unbound';
    return 'pinned';
}

/**
 * Resolve the display state from the advisory identity plus the node's
 * version/capabilities. A proxy node ignores the pin state derived from key-id
 * reports, because it never has a tunnel to report them.
 */
export function resolveOperatorTrustState(
    identity: OperatorIdentityView,
    input: {
        version?: string | null;
        capabilities?: readonly string[] | null;
        mode?: string | null;
    } = {},
): OperatorTrustStateId {
    if (operatorNodeTooOld(input)) return 'too_old';
    if (input.mode === 'proxy') return resolveProxyTrustState(identity, input.capabilities);
    if (identity.pending) return 'pending';
    return identity.state;
}

export interface OperatorTrustAnswerInput {
    state: OperatorTrustStateId;
    version?: string | null;
}

export type OperatorTrustAnswer = Pick<StatusPathAnswer, 'tone' | 'title' | 'line' | 'status' | 'icon'>;

/** The one toned answer for each advisory state, in plain words. */
export function operatorTrustAnswer({ state, version }: OperatorTrustAnswerInput): OperatorTrustAnswer {
    switch (state) {
        case 'pinned':
            return {
                tone: 'success',
                status: 'pinned',
                icon: ShieldCheck,
                title: 'Administration available within your role',
                line: 'This node pins the hub operator key and its installation identity is bound. Actions on the node still follow your hub role.',
            };
        case 'unpinned':
            return {
                tone: 'warning',
                status: 'unpinned',
                icon: KeyRound,
                title: 'Hub key not pinned',
                line: 'This node has not reported a hub operator key, so it cannot verify delegated administration. Add the pin block to the existing sencho-agent compose and recreate the container.',
            };
        case 'identity_unbound':
            return {
                tone: 'warning',
                status: 'identity_unbound',
                icon: ShieldQuestion,
                title: 'Installation identity not bound',
                line: 'The node pins this hub key, but no installation identity is bound, so the hub has no audience for an administration assertion. Bind the identity below.',
            };
        case 'pending':
            return {
                tone: 'warning',
                status: 'pending',
                icon: ShieldQuestion,
                title: 'Identity change waiting for confirmation',
                line: 'This node last presented a different installation identity. Review the recorded value and confirm it only if it is the node you expect.',
            };
        case 'retired':
            return {
                tone: 'warning',
                status: 'retired',
                icon: KeyRound,
                title: 'Key retired, re-pin needed',
                line: 'The node pins only a key this hub has retired, so it cannot verify a new administration assertion. Re-pin the node with the active key.',
            };
        case 'foreign':
            return {
                tone: 'destructive',
                status: 'foreign',
                icon: ShieldX,
                title: 'The node trusts a different hub key',
                line: 'This node reports a key this hub does not know. Remove that pin on the node itself with its keyring tooling, then re-pin this hub key. The hub cannot remove it remotely.',
            };
        case 'too_old':
            return {
                tone: 'warning',
                status: 'too_old',
                icon: ArrowUpCircle,
                title: 'Node version too old, upgrade needed',
                line: version
                    ? `This node runs ${formatVersion(version)} and does not advertise remote administration. Upgrade it to ${MIN_OPERATOR_ADMIN_VERSION} or later, then reconnect.`
                    : `This node does not advertise remote administration. Upgrade it to ${MIN_OPERATOR_ADMIN_VERSION} or later, then reconnect.`,
            };
        case 'unknown':
            return {
                tone: 'warning',
                status: 'unknown',
                icon: ShieldQuestion,
                title: 'Administration state unknown',
                line: 'The hub has not read this node capability report, so it cannot tell whether delegated administration works. Read the node capabilities again.',
            };
        case 'unavailable':
            return {
                tone: 'warning',
                status: 'unavailable',
                icon: ShieldQuestion,
                title: 'Delegated administration unavailable',
                line: 'This node does not advertise operator-assertion-v1, so the hub cannot administer it. Pin this hub key on the node through its local operator trust API, then reconnect.',
            };
    }
}

/** The advisory freshness line the panel always prints. A missing report stays explicit, not zero. */
export function operatorTrustAsOf(reportedAt: number | null): string {
    if (reportedAt === null) {
        return 'As of the last connect · no authenticated connect has reported key ids yet';
    }
    return `As of the last connect · ${new Date(reportedAt).toLocaleString()}`;
}

/** The four environment lines in the exact shape an operator pastes into compose. */
export function operatorPinEnvironmentLines(environment: Record<string, string>): string {
    return Object.entries(environment).map(([key, value]) => `${key}=${value}`).join('\n');
}

/** Whether a pin response carries the copyable material, which only a confidential request gets. */
export function operatorPinIsCopyable(pin: OperatorPinView): boolean {
    return pin.confidentialRequest === true
        && !!pin.environment
        && Array.isArray(pin.yamlLines)
        && pin.yamlLines.length > 0;
}
