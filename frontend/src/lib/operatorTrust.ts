import {
    ArrowUpCircle,
    KeyRound,
    ShieldCheck,
    ShieldQuestion,
    ShieldX,
} from 'lucide-react';
import type { StatusPathAnswer } from '@/components/ui/status-path';
import type { StatusTone } from '@/lib/statusTone';
import { formatVersion } from '@/lib/version';

/** The advisory pin state the hub derives from the key ids a node last reported. */
export type OperatorPinState = 'pinned' | 'unpinned' | 'retired' | 'foreign' | 'identity_unbound';

/** The state the panel shows. `pending` outranks the derived pin state and `too_old` outranks both. */
export type OperatorTrustStateId = OperatorPinState | 'pending' | 'too_old';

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

export const OPERATOR_TRUST_LABEL: Record<OperatorTrustStateId, string> = {
    pinned: 'Admin ready',
    unpinned: 'Key not pinned',
    identity_unbound: 'Identity unbound',
    pending: 'Identity pending',
    retired: 'Key retired',
    foreign: 'Foreign key',
    too_old: 'Upgrade needed',
};

export const OPERATOR_TRUST_TONE: Record<OperatorTrustStateId, Extract<StatusTone, 'success' | 'warning' | 'destructive'>> = {
    pinned: 'success',
    unpinned: 'warning',
    identity_unbound: 'warning',
    pending: 'warning',
    retired: 'warning',
    foreign: 'destructive',
    too_old: 'warning',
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

/** Resolve the seven display states from the advisory identity plus the node's version/capabilities. */
export function resolveOperatorTrustState(
    identity: OperatorIdentityView,
    input: { version?: string | null; capabilities?: readonly string[] | null } = {},
): OperatorTrustStateId {
    if (operatorNodeTooOld(input)) return 'too_old';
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
