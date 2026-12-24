import crypto from 'crypto';

/**
 * Advisory pin state for one node, derived from the key ids it last reported.
 *
 * This is display only. It never gates minting: a capability probe on the node
 * is still the authority for whether the hub signs an assertion. The point of
 * the state is to tell an operator which recovery step applies without reading
 * agent logs.
 */

/** Identifies where a proxy node row points, so evidence about one target never speaks for another. */
export function retirementTargetFingerprint(apiUrl: string | null | undefined): string {
  return crypto.createHash('sha256').update(apiUrl ?? '').digest('hex').slice(0, 32);
}

export type OperatorPinStatus =
  | 'pinned'
  | 'unpinned'
  | 'retired'
  | 'foreign'
  | 'identity_unbound';

export interface OperatorPinKeyView {
  kid: string;
  activatedAt: number;
  retiredAt: number | null;
}

/**
 * Whether the hub trusted a key at a moment.
 *
 * A node reports the keys it holds in its connect headers, and the hub sends
 * its trusted keys on that same connect. The stored report therefore predates
 * the delivery: a key trusted at report time may be on the node even though the
 * report does not name it. A key made later, or retired earlier, was not sent.
 */
function trustedAt(key: OperatorPinKeyView, at: number): boolean {
  return key.activatedAt <= at && (key.retiredAt === null || key.retiredAt > at);
}

export interface DeriveOperatorPinStateInput {
  /** The key ids the node reported on its last authenticated connect. */
  reportedKeyIds: readonly string[];
  /** When the node reported them. Null when it never has. */
  reportedAt: number | null;
  /** Every key this hub holds, including retired ones. */
  keys: readonly OperatorPinKeyView[];
  /** Whether this hub has bound the node's installation identity. */
  identityBound: boolean;
}

/**
 * Derive the state from the multi-key store, not from a single-key view.
 *
 * - No reported ids: unpinned.
 * - At least one reported id this hub still trusts (active or older trusted):
 *   pinned, unless the installation identity is not bound.
 * - Only retired ids, but one of them was still trusted at that connect and a
 *   key this hub still trusts was sent then: also pinned. This is worked out
 *   from what the hub sent; the node has not confirmed it. Once every key trusted
 *   at that connect is retired, the state is retired.
 * - Only ids this hub has retired: retired, which reads as not pinned.
 * - No id this hub knows: foreign.
 */
export function deriveOperatorPinState(input: DeriveOperatorPinStateInput): OperatorPinStatus {
  const reported = [...new Set(input.reportedKeyIds.filter((kid) => kid.length > 0))];
  if (reported.length === 0) return 'unpinned';

  const keyById = new Map(input.keys.map((key) => [key.kid, key]));
  const known = reported.filter((kid) => keyById.has(kid));
  const trusted = known.filter((kid) => keyById.get(kid)!.retiredAt === null);
  const { reportedAt } = input;
  const receivedCurrentKey = reportedAt !== null
    && known.some((kid) => trustedAt(keyById.get(kid)!, reportedAt))
    && input.keys.some((key) => key.retiredAt === null && trustedAt(key, reportedAt));

  if (trusted.length === 0 && !receivedCurrentKey) {
    const unknown = reported.filter((kid) => !keyById.has(kid));
    if (unknown.length > 0) return 'foreign';
    return 'retired';
  }
  if (!input.identityBound) return 'identity_unbound';
  return 'pinned';
}

/**
 * Whether one node still accepts a hub key the hub has retired.
 *
 * - `enforced`: the node's reported trusted set does not hold the key, and the
 *   hub did not send the key on the connect that carried the report.
 * - `pending`: the agent can enforce retirement and still holds the key as
 *   trusted; it learns the retirement on its next authenticated connect.
 * - `cannot_enforce`: the node cannot enforce retirement and still holds the
 *   key, or may: a Pilot agent that predates retirement reports every pin as
 *   trusted, and a proxy node that does not advertise retirement delivery has
 *   no channel that delivers one. Upgrading the node is the way out.
 * - `unknown`: nothing is known: a Pilot agent that has not reported a key
 *   set, or a proxy node the hub has never reached.
 *
 * A proxy node is `enforced` only when it answered the hub's signed
 * retirement notice. One that advertises delivery and has not answered (offline,
 * a failed push, not yet attempted) is `pending`.
 *
 * Only `enforced` is a pass. `unknown` and `cannot_enforce` are never shown as
 * one, and the value is display and gating evidence only: it never decides
 * whether the hub mints or whether a node trusts a key.
 */
export type RetirementState = 'enforced' | 'pending' | 'cannot_enforce' | 'unknown';

export interface RetirementNodeView {
  id: number;
  name: string;
  type: 'local' | 'remote';
  mode: 'proxy' | 'pilot_agent';
  operator_installation_id?: string | null;
  api_url?: string | null;
  operator_reported_key_ids?: string | null;
  operator_reported_at?: number | null;
  operator_reported_retired_key_ids?: string | null;
}

function splitKeyIds(value: string): string[] {
  return value.split(',').map((kid) => kid.trim()).filter(Boolean);
}

/** One proxy node's answer to a signed retirement notice, as the hub stored it. */
export interface RetirementAckView {
  nodeId: number;
  kid: string;
  /** Null while the node has not given an answer that proves it refuses the key. */
  ackedAt: number | null;
  /** The installation identity bound when the answer was taken. */
  installationId: string | null;
  /** Fingerprint of the node's URL when the answer was taken. */
  target: string;
}

/** What the hub has learned from delivering retirements to proxy nodes. */
export interface RetirementDeliveryEvidence {
  /** Proxy node id to whether it last advertised retirement delivery. Absent: never reached. */
  capable: ReadonlyMap<number, { capable: boolean; target: string }>;
  acks: readonly RetirementAckView[];
}

export const NO_DELIVERY_EVIDENCE: RetirementDeliveryEvidence = { capable: new Map(), acks: [] };

function deriveProxyRetirementState(
  node: RetirementNodeView,
  kid: string,
  delivery: RetirementDeliveryEvidence,
): RetirementState {
  const target = retirementTargetFingerprint(node.api_url);
  const ack = delivery.acks.find((entry) => entry.nodeId === node.id && entry.kid === kid);
  // An answer taken under another installation identity says nothing about the
  // node that is bound now (a restored or replaced node), so it is not a pass.
  if (ack && ack.ackedAt !== null && ack.installationId === (node.operator_installation_id ?? null)
    && ack.target === target) {
    return 'enforced';
  }
  const seen = delivery.capable.get(node.id);
  // A capability answer about another target says nothing about this one.
  if (seen === undefined || seen.target !== target) return 'unknown';
  return seen.capable ? 'pending' : 'cannot_enforce';
}

/**
 * Derive one node's state for one retired key from what the node reported on
 * its last authenticated tunnel connect and what the hub sent it then. Returns
 * null for the local node: it is the hub itself and takes no operator assertion
 * from a hub key.
 */
export function deriveRetirementState(
  node: RetirementNodeView,
  key: OperatorPinKeyView,
  delivery: RetirementDeliveryEvidence = NO_DELIVERY_EVIDENCE,
): RetirementState | null {
  if (node.type === 'local') return null;
  // A proxy node never connects a tunnel, so it reports no key set. What the
  // hub knows comes from its own delivery: the node's answer to a signed
  // notice, and whether the node advertises that route at all.
  if (node.mode !== 'pilot_agent') return deriveProxyRetirementState(node, key.kid, delivery);
  const trusted = node.operator_reported_key_ids;
  if (trusted === null || trusted === undefined) return 'unknown';
  const retiredReport = node.operator_reported_retired_key_ids;
  // Retirement is terminal on the node, so a key it says it retired stays that
  // way whatever the hub sent.
  if (retiredReport && splitKeyIds(retiredReport).includes(key.kid)) return 'enforced';
  const reportedAt = node.operator_reported_at ?? null;
  const holdsKey = splitKeyIds(trusted).includes(key.kid)
    // A key retired in the same millisecond may have been sent just before, so
    // it counts as held here. The pin state above keeps the strict reading.
    || (reportedAt !== null && (trustedAt(key, reportedAt) || key.retiredAt === reportedAt));
  // The retired header exists only on agents that mark retirements. Without it
  // the agent keeps every pin it ever installed, so a key it holds stays trusted.
  if (retiredReport === null || retiredReport === undefined) {
    return holdsKey ? 'cannot_enforce' : 'enforced';
  }
  return holdsKey ? 'pending' : 'enforced';
}

export interface NodeNotEnforcing {
  nodeId: number;
  name: string;
  state: Exclude<RetirementState, 'enforced'>;
}

export interface NodeRetirementEntry {
  nodeId: number;
  name: string;
  state: RetirementState;
}

/** Every node's state for one key, in node order. The local node is not listed. */
export function retirementStatesForKey(
  nodes: readonly RetirementNodeView[],
  key: OperatorPinKeyView,
  delivery: RetirementDeliveryEvidence = NO_DELIVERY_EVIDENCE,
): NodeRetirementEntry[] {
  const entries: NodeRetirementEntry[] = [];
  for (const node of nodes) {
    const state = deriveRetirementState(node, key, delivery);
    if (state !== null) entries.push({ nodeId: node.id, name: node.name, state });
  }
  return entries;
}

/** The entries that are not a pass. Empty means every node enforces the retirement. */
export function nodesNotEnforcing(entries: readonly NodeRetirementEntry[]): NodeNotEnforcing[] {
  return entries.filter((entry): entry is NodeNotEnforcing => entry.state !== 'enforced');
}
