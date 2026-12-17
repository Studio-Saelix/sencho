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

const KEY_IMPORT_PATH = /^\/stacks\/[^/]+\/blueprint-target-keys\/import\/?$/;

/** The refusal message for this request, or null when it may be forwarded. */
export function blueprintKeyImportRefusal(
  req: { method: string; path: string },
  nodeId: number,
  target: ProxyTarget,
): string | null {
  if (req.method !== 'POST' || !KEY_IMPORT_PATH.test(req.path)) return null;
  if (isResolvedTargetConfidential(nodeId, target)) return null;
  return 'Importing a key to this node needs HTTPS or a Pilot tunnel that connects over HTTPS, because the key would cross the connection unencrypted. Create the key on the node instead, or connect the node over HTTPS.';
}
