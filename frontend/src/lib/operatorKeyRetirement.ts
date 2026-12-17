/**
 * What the hub says about a retired hub operator key on each node.
 *
 * The hub derives one state per node and per retired key. `enforced` is the
 * only state that means the node refuses the key. Every other state, and any
 * value this module does not recognise, means the node may still accept it.
 */
export type RetirementState = 'enforced' | 'pending' | 'cannot_enforce' | 'unknown';

export interface RetirementNodeEntry {
    nodeId: number;
    name: string;
    state: RetirementState;
}

export interface HubKeyView {
    kid: string;
    fingerprint: string;
    retiredAt: number | null;
    active: boolean;
    nodes: RetirementNodeEntry[];
}

export interface RetiredKeyOnNode {
    kid: string;
    fingerprint: string;
    retiredAt: number | null;
    state: RetirementState;
}

const STATES: ReadonlySet<string> = new Set(['enforced', 'pending', 'cannot_enforce', 'unknown']);

/** An unrecognised state is never read as a pass. */
function parseState(value: unknown): RetirementState {
    return typeof value === 'string' && STATES.has(value) ? (value as RetirementState) : 'unknown';
}

function parseNodes(value: unknown): RetirementNodeEntry[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry): RetirementNodeEntry[] => {
        const item = entry as Partial<RetirementNodeEntry> | null;
        if (!item || typeof item !== 'object' || typeof item.nodeId !== 'number') return [];
        return [{
            nodeId: item.nodeId,
            name: typeof item.name === 'string' ? item.name : '',
            state: parseState(item.state),
        }];
    });
}

/** Read the key listing, or throw when the response is not a key listing at all. */
export function parseHubKeyListing(body: unknown): HubKeyView[] {
    const keys = (body as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(keys)) throw new Error('The hub returned an unreadable key listing.');
    return keys.flatMap((raw): HubKeyView[] => {
        const key = raw as Partial<HubKeyView> | null;
        if (!key || typeof key !== 'object' || typeof key.kid !== 'string') return [];
        return [{
            kid: key.kid,
            fingerprint: typeof key.fingerprint === 'string' ? key.fingerprint : '',
            retiredAt: typeof key.retiredAt === 'number' ? key.retiredAt : null,
            active: key.active === true,
            nodes: parseNodes(key.nodes),
        }];
    });
}

/**
 * Each retired key as it stands on one node. A node the hub did not list for a
 * retired key is `unknown`: silence is never evidence that the key is refused.
 */
export function retiredKeysOnNode(keys: readonly HubKeyView[], nodeId: number): RetiredKeyOnNode[] {
    return keys
        .filter((key) => key.retiredAt !== null)
        .map((key) => ({
            kid: key.kid,
            fingerprint: key.fingerprint,
            retiredAt: key.retiredAt,
            state: key.nodes.find((entry) => entry.nodeId === nodeId)?.state ?? 'unknown',
        }));
}

export const RETIREMENT_STATE_LABEL: Record<RetirementState, string> = {
    enforced: 'Refused by this node',
    pending: 'Waiting for the node',
    cannot_enforce: 'Cannot be enforced',
    unknown: 'Not reported',
};

/**
 * What each state means for this node, and what closes it. A proxy node has no
 * tunnel: the hub pushes the signed retirement to nodes running 0.100.0 or
 * later. An older proxy node cannot receive it, so updating it closes the gap;
 * removing the retired pin on the node itself closes it sooner.
 */
export function retirementStateLine(state: RetirementState, nodeMode?: string | null, kid?: string): string {
    switch (state) {
        case 'enforced':
            return 'This node reports that it no longer trusts this key.';
        case 'pending':
            if (nodeMode === 'proxy') {
                return 'The hub has not had a confirmation from this node yet. It sends the retirement again each time it reaches the node, and the node still trusts the key until then.';
            }
            return 'This node can enforce the retirement but still trusts the key. It stops at the next authenticated connect.';
        case 'cannot_enforce':
            return nodeMode === 'pilot_agent'
                ? 'This node cannot retire keys and still accepts this key. Update the node, then reconnect it.'
                : `This node runs a version that cannot receive a retirement from the hub, so it still accepts this key. Update the node to 0.100.0 or later and the hub sends it the retirement. Until then, remove the retired pin on the node itself with DELETE /api/operator-trust/trusted-hubs/${kid ?? '<kid>'}.`;
        case 'unknown':
            if (nodeMode === 'proxy') {
                return 'The hub has not been able to reach this node since the key was retired, so it cannot say whether the node still accepts this key.';
            }
            return 'The hub has no report from this node yet, so it cannot say whether the node still accepts this key.';
    }
}

/** An update is the remedy for any node that cannot enforce retirement, Pilot or proxy. */
export function updateClosesGap(keys: readonly RetiredKeyOnNode[]): boolean {
    return keys.some((key) => key.state === 'cannot_enforce');
}

export const RETIREMENT_STATE_BADGE: Record<RetirementState, 'success' | 'warning'> = {
    enforced: 'success',
    pending: 'warning',
    cannot_enforce: 'warning',
    unknown: 'warning',
};

/** How many retired keys this node may still accept. */
export function stillAcceptedCount(keys: readonly RetiredKeyOnNode[]): number {
    return keys.filter((key) => key.state !== 'enforced').length;
}
