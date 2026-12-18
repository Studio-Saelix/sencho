/**
 * A private key import is forwarded to a node only over a confidential hop.
 *
 * Creating a key on the node sends nothing secret; importing one sends the key
 * itself. The hub refuses to forward an import over a plain HTTP node URL or a
 * Pilot tunnel that is not confidential, whatever else is configured: the
 * trusted-network mark that lets plaintext environment files through never
 * applies to a key.
 */
import type { ProxyTarget } from '../services/NodeRegistry';
import { isResolvedTargetConfidential } from './registryDeliveryOutbound';

/** One path segment as a router could read it: percent-decoded when it decodes, and case-folded. */
function literalSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // A malformed escape is compared as written; it cannot spell a literal.
  }
  return decoded.toLowerCase();
}

/**
 * Whether a path (after the `/api` mount) could reach the node's key import
 * handler, `POST /api/stacks/:stackName/blueprint-target-keys/import`.
 *
 * The node routes without regard to case and takes one trailing slash, and the
 * stack name segment is a parameter that accepts any characters (an encoded
 * slash, a dot, a semicolon). Matching is deliberately wider than that: empty
 * segments are dropped and the literal segments are compared decoded, so a
 * hop that collapses repeated slashes or decodes the path cannot turn a
 * spelling the guard passed into one that imports. A wider match only refuses
 * a request the node would not have routed to the import anyway.
 */
export function isBlueprintKeyImportPath(path: string): boolean {
  const segments = path.split('/').filter((segment) => segment !== '');
  return segments.length === 4
    && literalSegment(segments[0]) === 'stacks'
    && literalSegment(segments[2]) === 'blueprint-target-keys'
    && literalSegment(segments[3]) === 'import';
}

/** The refusal message for this request, or null when it may be forwarded. */
export function blueprintKeyImportRefusal(
  req: { method: string; path: string },
  nodeId: number,
  target: ProxyTarget,
): string | null {
  if (req.method.toUpperCase() !== 'POST' || !isBlueprintKeyImportPath(req.path)) return null;
  if (isResolvedTargetConfidential(nodeId, target)) return null;
  return 'Importing a key to this node needs HTTPS or a Pilot tunnel that connects over HTTPS, because the key would cross the connection unencrypted. Create the key on the node instead, or connect the node over HTTPS.';
}
