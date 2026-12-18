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

/**
 * Percent-decode every well-formed escape, leaving a malformed one as written,
 * until nothing changes (bounded). Tolerant on purpose: `%%369mport` decodes
 * `%36` to `6`, then `%69` to `i`, where a strict decode of the whole string
 * would give up at the stray `%`.
 */
function decodeLeniently(value: string): string {
  let current = value;
  for (let round = 0; round < 8; round += 1) {
    const next = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      const bytes = Buffer.from(run.replace(/%/g, ''), 'hex');
      const text = bytes.toString('utf8');
      // A run that is not valid UTF-8 is kept byte by byte as Latin-1, so its
      // letters still read as letters.
      return Buffer.from(text, 'utf8').equals(bytes) ? text : bytes.toString('latin1');
    });
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * The path as the most generous hop could read it: decoded to a fixed point,
 * NFKC-normalized (a fullwidth letter reads as the plain one), case-folded.
 * Separators need no reading of their own: the rule below looks for the two
 * names anywhere in the path, whatever stands between them.
 */
function readAsAnyHop(path: string): string {
  return decodeLeniently(path).normalize('NFKC').toLowerCase();
}

/**
 * The key routes a POST may take that carry no key, spelled exactly: create
 * (and its list) and re-pin. A stack name or key id that contains `import`
 * is still one of these.
 */
const KEYLESS_KEY_ROUTE = /^\/stacks\/[A-Za-z0-9_-]+\/blueprint-target-keys(?:\/[A-Za-z0-9_-]+\/pin)?\/?$/;

/**
 * Whether a path (after the `/api` mount) might reach the node's key import
 * handler, `POST /api/stacks/:stackName/blueprint-target-keys/import`, through
 * any hop.
 *
 * Rather than model each router and proxy, the guard refuses any path that,
 * read as generously as a hop could read it (decoded to a fixed point,
 * NFKC-normalized, any case), names both the key route and `import`, whatever
 * separates them: a slash, a backslash, an encoded or fullwidth slash, a dot
 * segment or a `;` parameter. Only the exact spellings of the key routes that carry no
 * key are let through. This is wider than any router: a wider match only
 * refuses, over a hop that is not confidential, a request the node would not
 * have routed to the import.
 */
export function isBlueprintKeyImportPath(path: string): boolean {
  if (KEYLESS_KEY_ROUTE.test(path)) return false;
  const read = readAsAnyHop(path);
  return read.includes('blueprint-target-keys') && read.includes('import');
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
