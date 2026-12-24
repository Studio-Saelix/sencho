/**
 * Which Pilot rows the Fleet overview should count as needing action.
 *
 * The hub owns the facts: eligibility, credential state and the derived pin
 * state all arrive in one `/nodes/pilot/credentials` response. This module
 * only decides what those facts mean for the one Fleet line, so a local node,
 * an API proxy, or a node whose credential is current and whose key is pinned
 * never enters the count.
 */
export type PilotCredentialState =
    | 'legacy'
    | 'pending'
    | 'verified'
    | 'failed'
    | 'offline'
    | 'not_applicable';

export type PilotPinState = 'pinned' | 'unpinned' | 'retired' | 'foreign' | 'identity_unbound';

export interface PilotAttentionRow {
    nodeId: number;
    name: string;
    type: 'local' | 'remote';
    mode: string;
    status: 'online' | 'offline' | 'unknown';
    credential: {
        eligible: boolean;
        state: PilotCredentialState;
    };
    /**
     * Null exactly when the node is not an eligible Pilot. Optional so a
     * frontend on this version reads an older hub's payload as no pin fact
     * rather than inventing one.
     */
    operatorPin?: {
        state: PilotPinState;
        reportedAt: number | null;
    } | null;
}

/**
 * A credential the operator still has to replace or finish applying. A
 * verified credential that is temporarily offline is not one: the credential
 * is current, and re-enrolling it would disconnect a node for no reason.
 */
const CREDENTIAL_NEEDS_REENROLMENT: ReadonlySet<PilotCredentialState> = new Set([
    'legacy',
    'pending',
    'failed',
]);

/**
 * Pin states whose remedy is on the node: no key reported, a retired key, or
 * a key this hub does not know. `identity_unbound` is excluded because the
 * node does hold a trusted key; the missing piece there is the installation
 * identity, not the pin.
 */
const PIN_NEEDS_ACTION: ReadonlySet<PilotPinState> = new Set([
    'unpinned',
    'retired',
    'foreign',
]);

export function pilotNeedsAction(row: PilotAttentionRow): boolean {
    if (!row.credential.eligible) return false;
    if (CREDENTIAL_NEEDS_REENROLMENT.has(row.credential.state)) return true;
    return row.operatorPin != null && PIN_NEEDS_ACTION.has(row.operatorPin.state);
}

/** Rows needing attention, each once even when both a credential and a pin are wrong. */
export function nodesNeedingPilotAction(rows: readonly PilotAttentionRow[]): PilotAttentionRow[] {
    return rows.filter(pilotNeedsAction);
}

/**
 * Changes when a Pilot connects or drops, or when the operator asks for a new
 * read. A node can only report a different pin on a new connect, so a trust
 * state read before one is out of date after it.
 */
export function trustReadKey(node: { pilot_last_seen?: number | null }, requested: number): string {
    return `${node.pilot_last_seen ?? ''}:${requested}`;
}

/** The same signal for a whole fleet. Empty until a Pilot has been listed. */
export function pilotConnectKey(
    nodes: ReadonlyArray<{ id: number; mode?: string; pilot_last_seen?: number | null }>,
): string {
    return nodes
        .filter((node) => node.mode === 'pilot_agent')
        .map((node) => `${node.id}:${node.pilot_last_seen ?? 'never'}`)
        .join(',');
}
