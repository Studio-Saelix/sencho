/**
 * Environment-file delivery for a Git-managed Blueprint, per node, and the key
 * actions the Blueprint sheet runs in place. Hub-only, like the Blueprint
 * catalog.
 */
import { apiFetch } from '@/lib/api';

export type EnvInputReadiness =
  | 'ready'
  | 'input_missing'
  | 'input_too_large'
  | 'invalid_path'
  | 'project_directory'
  | 'encryption_unsupported'
  | 'identity_missing'
  | 'identity_not_on_target'
  | 'transport_not_confidential'
  | 'capability_unsupported'
  | 'unreachable';

export type KeyPinState = 'this' | 'unpinned' | 'other';

export interface NodeKey {
  id: string;
  recipient: string;
  label: string | null;
  createdAt: number;
  pin: KeyPinState;
}

export interface NodeEnvDelivery {
  nodeId: number;
  nodeName: string;
  local: boolean;
  placed: boolean;
  readiness: EnvInputReadiness | null;
  reason: string | null;
  plaintextTransport: 'trusted_network' | null;
  keys: NodeKey[];
  keysError: string | null;
}

export interface EncryptedEnvFile {
  path: string;
  recipients: string[];
}

export interface BlueprintEnvDelivery {
  nodes: NodeEnvDelivery[];
  encryptedFiles: EncryptedEnvFile[];
}

export interface CreatedKey {
  id: string;
  recipient: string;
}

async function errorFrom(res: Response, fallback: string): Promise<Error> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) return new Error(body.error);
  } catch {
    // A non-JSON error body carries nothing better than the fallback.
  }
  return new Error(fallback);
}

export async function getBlueprintEnvDelivery(blueprintId: number): Promise<BlueprintEnvDelivery> {
  const res = await apiFetch(`/blueprints/${blueprintId}/env-delivery`, { localOnly: true });
  if (!res.ok) throw await errorFrom(res, 'Failed to read environment files');
  return (await res.json()) as BlueprintEnvDelivery;
}

export async function createBlueprintKey(blueprintId: number, nodeId: number): Promise<CreatedKey> {
  const res = await apiFetch(`/blueprints/${blueprintId}/target-keys/${nodeId}`, {
    method: 'POST',
    body: JSON.stringify({}),
    localOnly: true,
  });
  if (!res.ok) throw await errorFrom(res, 'Failed to create the key');
  return (await res.json()) as CreatedKey;
}

export async function importBlueprintKey(blueprintId: number, nodeId: number, identity: string, label: string | null): Promise<CreatedKey> {
  const res = await apiFetch(`/blueprints/${blueprintId}/target-keys/${nodeId}/import`, {
    method: 'POST',
    body: JSON.stringify({ identity, label }),
    localOnly: true,
  });
  if (!res.ok) throw await errorFrom(res, 'Failed to import the key');
  return (await res.json()) as CreatedKey;
}

export async function removeBlueprintKey(blueprintId: number, nodeId: number, keyId: string): Promise<void> {
  const res = await apiFetch(`/blueprints/${blueprintId}/target-keys/${nodeId}/${encodeURIComponent(keyId)}`, {
    method: 'DELETE',
    localOnly: true,
  });
  if (!res.ok) throw await errorFrom(res, 'Failed to remove the key');
}

/** Move a key pinned to another Blueprint or hub so it opens this Blueprint's files instead. */
export async function pinBlueprintKeyHere(blueprintId: number, nodeId: number, keyId: string): Promise<void> {
  const res = await apiFetch(`/blueprints/${blueprintId}/target-keys/${nodeId}/${encodeURIComponent(keyId)}/pin`, {
    method: 'POST',
    body: JSON.stringify({}),
    localOnly: true,
  });
  if (!res.ok) throw await errorFrom(res, 'Failed to move the key');
}

/**
 * The encrypted files that no other key on the node opens once this key is
 * gone. Keys pinned to another Blueprint never open this Blueprint's files, so
 * they do not count.
 */
export function filesLosingDecryption(
  files: readonly EncryptedEnvFile[],
  nodeKeys: readonly NodeKey[],
  removed: NodeKey,
): string[] {
  const remaining = new Set(
    nodeKeys.filter((key) => key.id !== removed.id && key.pin !== 'other').map((key) => key.recipient),
  );
  return files
    .filter((file) => file.recipients.includes(removed.recipient) && !file.recipients.some((r) => remaining.has(r)))
    .map((file) => file.path);
}

/** Keys a node keeps for this Blueprint after the Blueprint leaves it. */
export function keysLeftBehind(delivery: BlueprintEnvDelivery | null, nodeId: number): NodeKey[] {
  return delivery?.nodes.find((node) => node.nodeId === nodeId)?.keys.filter((key) => key.pin === 'this') ?? [];
}

export async function setNodeTrustedNetwork(nodeId: number, trusted: boolean): Promise<boolean> {
  const res = await apiFetch(`/nodes/${nodeId}/env-trusted-network`, {
    method: 'PUT',
    body: JSON.stringify({ trusted }),
    localOnly: true,
  });
  if (!res.ok) throw await errorFrom(res, 'Failed to update the trusted network mark');
  return ((await res.json()) as { trusted: boolean }).trusted;
}
