/**
 * Advisory pin state for one node, derived from the key ids it last reported.
 *
 * This is display only. It never gates minting: a capability probe on the node
 * is still the authority for whether the hub signs an assertion. The point of
 * the state is to tell an operator which recovery step applies without reading
 * agent logs.
 */

export type OperatorPinStatus =
  | 'pinned'
  | 'unpinned'
  | 'retired'
  | 'foreign'
  | 'identity_unbound';

export interface OperatorPinKeyView {
  kid: string;
  retiredAt: number | null;
}

export interface DeriveOperatorPinStateInput {
  /** The key ids the node reported on its last authenticated connect. */
  reportedKeyIds: readonly string[];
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
 * - Only ids this hub has retired: retired, which reads as not pinned.
 * - No id this hub knows: foreign.
 */
export function deriveOperatorPinState(input: DeriveOperatorPinStateInput): OperatorPinStatus {
  const reported = [...new Set(input.reportedKeyIds.filter((kid) => kid.length > 0))];
  if (reported.length === 0) return 'unpinned';

  const keyById = new Map(input.keys.map((key) => [key.kid, key]));
  const known = reported.filter((kid) => keyById.has(kid));
  const trusted = known.filter((kid) => keyById.get(kid)!.retiredAt === null);

  if (trusted.length === 0) {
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
 * - `enforced`: the agent can enforce retirement and its reported trusted set
 *   no longer holds the key.
 * - `pending`: the agent can enforce retirement and still reports the key as
 *   trusted; it learns the retirement on its next authenticated connect.
 * - `cannot_enforce`: the node cannot enforce retirement and still holds the
 *   key, or may: a Pilot agent that predates retirement reports every pin as
 *   trusted, and a proxy node has no channel that delivers a retirement.
 * - `unknown`: the node has not reported a key set, so nothing is known.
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
  operator_reported_key_ids?: string | null;
  operator_reported_retired_key_ids?: string | null;
}

function splitKeyIds(value: string): string[] {
  return value.split(',').map((kid) => kid.trim()).filter(Boolean);
}

/**
 * Derive one node's state for one retired key from what the node reported on
 * its last authenticated tunnel connect. Returns null for the local node: it
 * is the hub itself and takes no operator assertion from a hub key.
 */
export function deriveRetirementState(node: RetirementNodeView, kid: string): RetirementState | null {
  if (node.type === 'local') return null;
  // A proxy node never connects a tunnel, so it reports nothing and nothing
  // delivers a retirement to it. It is never shown as passed.
  if (node.mode !== 'pilot_agent') return 'cannot_enforce';
  const trusted = node.operator_reported_key_ids;
  if (trusted === null || trusted === undefined) return 'unknown';
  const holdsKey = splitKeyIds(trusted).includes(kid);
  const retiredReport = node.operator_reported_retired_key_ids;
  // The retired header exists only on agents that mark retirements. Without it
  // the agent keeps every pin it ever installed, so a key it reports is held.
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
  kid: string,
): NodeRetirementEntry[] {
  const entries: NodeRetirementEntry[] = [];
  for (const node of nodes) {
    const state = deriveRetirementState(node, kid);
    if (state !== null) entries.push({ nodeId: node.id, name: node.name, state });
  }
  return entries;
}

/** The entries that are not a pass. Empty means every node enforces the retirement. */
export function nodesNotEnforcing(entries: readonly NodeRetirementEntry[]): NodeNotEnforcing[] {
  return entries.filter((entry): entry is NodeNotEnforcing => entry.state !== 'enforced');
}
