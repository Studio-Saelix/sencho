import fs from 'fs';
import path from 'path';
import { ServiceUpdateRecoveryService } from './ServiceUpdateRecoveryService';
import { StackUpdateRecoveryService } from './StackUpdateRecoveryService';

/**
 * The old provider image from every unresolved Docker endpoint replacement.
 * The snapshot is written before the provider is replaced, so it is a durable
 * hold. A missing directory means no replacement is pending. An unreadable or
 * malformed snapshot is `unknown`, which makes the caller hold every image.
 */
function readEndpointProviderHolds():
  | { unknown: true }
  | { unknown: false; isHeld: (imageId: string) => boolean } {
  const providerDir = path.join(process.env.DATA_DIR || '/app/data', 'endpoint-provider');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(providerDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { unknown: false, isHeld: () => false };
    }
    console.warn('[RecoveryHeldImages] Could not list provider holds:', (error as Error).message);
    return { unknown: true };
  }
  const held = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const snapshotFile = path.join(providerDir, entry.name, 'rollback.json');
    let raw: string;
    try {
      raw = fs.readFileSync(snapshotFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      console.warn('[RecoveryHeldImages] Could not read a provider snapshot:', (error as Error).message);
      return { unknown: true };
    }
    try {
      const snapshot = JSON.parse(raw) as { Image?: unknown };
      if (typeof snapshot?.Image !== 'string' || !snapshot.Image) {
        throw new Error('snapshot has no image id');
      }
      held.add(snapshot.Image);
    } catch (error) {
      console.warn('[RecoveryHeldImages] Could not parse a provider snapshot:', (error as Error).message);
      return { unknown: true };
    }
  }
  return { unknown: false, isHeld: (imageId: string) => held.has(imageId) };
}

/**
 * One snapshot of service-scoped, full-stack and provider-replacement holds.
 * When `unknown`, reclaimable figures must claim 0; subtracting unique bytes
 * of every unused image leaves shared-layer residue.
 */
export function readHeldImageLookup(nodeId: number):
  | { unknown: true }
  | { unknown: false; isHeld: (imageId: string) => boolean } {
  const serviceHeld = ServiceUpdateRecoveryService.getInstance().getHeldImageIds(nodeId);
  const stackHeld = StackUpdateRecoveryService.getInstance().getHeldImageIds(nodeId);
  const providerHeld = readEndpointProviderHolds();
  if (serviceHeld === null || stackHeld === null || providerHeld.unknown) {
    return { unknown: true };
  }
  return {
    unknown: false,
    isHeld: (imageId: string) =>
      serviceHeld.has(imageId) || stackHeld.has(imageId) || providerHeld.isHeld(imageId),
  };
}

/**
 * Unified held-image predicate: service-scoped + full-stack rollback holds.
 * Lives in its own module (rather than on either service) so both can be
 * imported here statically without a cycle. ServiceUpdateRecoveryService
 * and StackUpdateRecoveryService intentionally do not import each other.
 * Fails closed (protects every image) when either lookup fails.
 */
export function buildUnifiedHeldImagePredicate(nodeId: number): (imageId: string) => boolean {
  const held = readHeldImageLookup(nodeId);
  if (held.unknown) {
    return () => true;
  }
  return held.isHeld;
}
