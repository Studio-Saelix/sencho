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

/** Percent-decode until nothing changes (bounded), so `%252F` reads as `/`. */
function decodeToFixedPoint(value: string): string {
  let current = value;
  for (let round = 0; round < 8; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/** The path's segments once fully decoded, empty ones dropped, case-folded. */
function decodedSegments(path: string): string[] {
  return decodeToFixedPoint(path).split('/').filter((segment) => segment !== '').map((segment) => segment.toLowerCase());
}

function isImportShape(segments: readonly string[]): boolean {
  return segments.length === 4
    && segments[0] === 'stacks'
    && segments[2] === 'blueprint-target-keys'
    && segments[3] === 'import';
}

/**
 * Whether a path (after the `/api` mount) could reach the node's key import
 * handler, `POST /api/stacks/:stackName/blueprint-target-keys/import`.
 *
 * The node routes without regard to case and takes one trailing slash, and the
 * stack name segment is a parameter that accepts any characters (an encoded
 * slash, a dot, a semicolon). Matching is deliberately wider than that, in
 * three readings, any of which refuses:
 * - the segments as written, empty ones dropped, the literals decoded and
 *   case-folded, any stack name;
 * - the path decoded to a fixed point (`%2573tacks` reads as `stacks`, an
 *   encoded slash splits a segment), so a hop that decodes cannot turn a
 *   spelling the guard passed into one that imports;
 * - any spelling that names the key literal and `import` beside an encoded
 *   slash or backslash, a dot segment or a `;` parameter, whatever a hop that
 *   resolves dots or drops parameters would make of it.
 * A wider match only refuses a request the node would not have routed to the
 * import anyway.
 */
export function isBlueprintKeyImportPath(path: string): boolean {
  if (isImportShape(path.split('/').filter((segment) => segment !== '').map(literalSegment))) return true;
  if (isImportShape(decodedSegments(path))) return true;
  const decoded = decodeToFixedPoint(path).toLowerCase();
  if (!decoded.includes('blueprint-target-keys') || !decoded.includes('import')) return false;
  const encodedSeparator = /%(?:25)*(?:2f|5c)/i.test(path);
  const dotOrParam = decoded.split('/').some((segment) => segment.includes(';') || segment === '.' || segment === '..');
  return encodedSeparator || dotOrParam;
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
