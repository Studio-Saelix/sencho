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
