/**
 * What the hub says about a retired hub operator key on each node.
 *
 * The hub derives one state per node and per retired key. `enforced` is the
 * only state that means the node refuses the key. Every other state, and any
 * value this module does not recognise, means the node may still accept it.
 */
export type RetirementState = 'enforced' | 'pending' | 'cannot_enforce' | 'unknown';

export interface RetiredKeyOnNode {
    kid: string;
    state: RetirementState;
}

/** The first Pilot release that stops accepting a retired hub key. */
export const MIN_PILOT_RETIREMENT_VERSION = '0.98.7';

const STATES: ReadonlySet<string> = new Set(['enforced', 'pending', 'cannot_enforce', 'unknown']);

/** An unrecognised state is never read as a pass. */
function parseState(value: unknown): RetirementState {
    return typeof value === 'string' && STATES.has(value) ? (value as RetirementState) : 'unknown';
}

/** Read the retired keys the hub lists for one node. */
export function parseRetiredKeys(value: readonly unknown[]): RetiredKeyOnNode[] {
    return value.flatMap((raw): RetiredKeyOnNode[] => {
        const key = raw as Partial<RetiredKeyOnNode> | null;
        if (!key || typeof key !== 'object' || typeof key.kid !== 'string') return [];
        return [{ kid: key.kid, state: parseState(key.state) }];
    });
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
                ? pilotCannotEnforceLine('this key')
                : `This node runs a version that cannot receive a retirement from the hub, so it still accepts this key. Update the node to 0.100.0 or later and the hub sends it the retirement. Until then, remove the retired pin on the node itself with DELETE /api/operator-trust/trusted-hubs/${kid ?? '<kid>'}.`;
        case 'unknown':
            if (nodeMode === 'proxy') {
                return 'The hub has not been able to reach this node since the key was retired, so it cannot say whether the node still accepts this key.';
            }
            return 'The hub has no report from this node yet, so it cannot say whether the node still accepts this key.';
    }
}

/** The Fleet card status for a Pilot that cannot stop accepting a retired hub key. */
export const PILOT_CANNOT_ENFORCE_LABEL = 'Key retirement cannot be enforced';

/** `accepted` names what the node still accepts: one key in the panel, a count on the card. */
export function pilotCannotEnforceLine(accepted: string): string {
    return `This node has not confirmed that it can retire keys, so it still accepts ${accepted}. Update it to ${MIN_PILOT_RETIREMENT_VERSION} or later if it is older, and reconnect it.`;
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
