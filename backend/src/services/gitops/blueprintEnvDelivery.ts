/**
 * The hub's view of a Git-managed Blueprint's environment-file delivery, per
 * node, and the key actions the Blueprint sheet runs in place.
 *
 * Each node row carries what preflight last decided for it, whether a
 * plaintext file reaches it only because an admin marked it as on a trusted
 * network, and the node's own keys for this Blueprint stack, classified against
 * this hub and Blueprint. A node the Blueprint has left is listed too, so keys
 * it still holds for this Blueprint are visible and can be removed.
 *
 * Keys never pass through the hub except on an explicit import, which is sent
 * only over a confidential hop.
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { DatabaseService, type Blueprint, type Node } from '../DatabaseService';
import { NodeRegistry, type ProxyTarget } from '../NodeRegistry';
import { BlueprintReconciler } from '../BlueprintReconciler';
import { safeAxiosTransport } from '../../utils/outboundTarget';
import { redactAgeSecretKeys, sanitizeForLog } from '../../utils/safeLog';
import { getErrorMessage } from '../../utils/errors';
import { blueprintKeyImportRefusal } from '../../helpers/blueprintKeyImportGuard';
import { GitOpsStore } from './store';
import { decodePreflightEvidenceJson, preflightBlockReason, buildPreflightEvidence, type EnvInputTargetReadiness } from './preflight';
import { nodeNameFromRecords } from './envInputReadiness';
import { hubInstanceIdForBlueprintKeys } from './hubIdentity';
import { readAppliedDeliveryBundle } from './blueprintEnvInputs';
import { InvalidAgeIdentityError } from './sops/identityStore';

const KEY_CALL_TIMEOUT_MS = 15_000;

export type KeyPinState = 'this' | 'unpinned' | 'other';

export interface NodeKeyView {
  id: string;
  recipient: string;
  label: string | null;
  createdAt: number;
  pin: KeyPinState;
}

export interface NodeEnvDeliveryView {
  nodeId: number;
  nodeName: string;
  local: boolean;
  /** False for a node the Blueprint has left; its keys for this Blueprint are left behind. */
  placed: boolean;
  readiness: EnvInputTargetReadiness | null;
  /** The refusal the operator acts on for this node, when preflight blocked it. */
  reason: string | null;
  plaintextTransport: 'trusted_network' | null;
  keys: NodeKeyView[];
  /** Why the node's keys could not be listed, when they could not. */
  keysError: string | null;
}

export class BlueprintKeyActionError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'BlueprintKeyActionError';
  }
}

/**
 * The nodes this Blueprint runs on now, and the nodes it has left. Leaving is
 * read from withdrawn deployment rows; because a withdrawal can delete the row,
 * from the target rows of every application the Blueprint has had, live,
 * detached or deleted, which keep a node as a tombstone; and, because Retire
 * takes the application away, from the nodes the hub recorded as holding keys.
 */
function blueprintNodeSets(blueprint: Blueprint, allNodes: Node[]): { placedIds: Set<number>; leftIds: Set<number> } {
  const db = DatabaseService.getInstance();
  const placedIds = new Set(BlueprintReconciler.getInstance().listDesiredNodes(blueprint, allNodes).map((node) => node.id));
  const leftIds = new Set<number>();
  for (const dep of db.listDeployments(blueprint.id)) {
    if (dep.status === 'withdrawn') leftIds.add(dep.node_id);
    else placedIds.add(dep.node_id);
  }
  const store = GitOpsStore.getInstance();
  for (const appId of store.listApplicationIdsForBlueprint(blueprint.id)) {
    for (const target of store.listTargets(appId)) {
      if (!placedIds.has(target.node_id)) leftIds.add(target.node_id);
    }
  }
  for (const nodeId of db.listBlueprintKeyNodeIds(blueprint.id)) {
    if (!placedIds.has(nodeId)) leftIds.add(nodeId);
  }
  return { placedIds, leftIds };
}

/**
 * Record, before the request, that this node may hold a key for the Blueprint:
 * a node that acted on a request the hub never heard back from still shows up.
 */
function noteKeyNode(blueprintId: number, nodeId: number): void {
  DatabaseService.getInstance().recordBlueprintKeyNode(blueprintId, nodeId);
}

/** The options of every call this module makes to a node: a non-2xx answer is read, not thrown. */
function nodeRequestOptions(target: ProxyTarget): AxiosRequestConfig {
  return {
    ...safeAxiosTransport(target.trustedLoopback),
    headers: target.apiToken
      ? { Authorization: `Bearer ${target.apiToken}`, 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json' },
    timeout: KEY_CALL_TIMEOUT_MS,
    validateStatus: () => true,
  };
}

function keyUrl(target: ProxyTarget, stackName: string, suffix = ''): string {
  return `${target.apiUrl.replace(/\/$/, '')}/api/stacks/${encodeURIComponent(stackName)}/blueprint-target-keys${suffix}`;
}

async function listNodeKeys(node: Node, blueprint: Blueprint): Promise<{ keys: NodeKeyView[]; error: string | null }> {
  const target = NodeRegistry.getInstance().getProxyTarget(node.id);
  if (!target) return { keys: [], error: 'The node is not reachable.' };
  try {
    const res = await axios.get(keyUrl(target, blueprint.name), nodeRequestOptions(target));
    if (res.status === 404) return { keys: [], error: 'The node runs a Sencho version without Blueprint keys.' };
    const identities = (res.data as { identities?: unknown } | null)?.identities;
    if (res.status !== 200 || !Array.isArray(identities)) return { keys: [], error: 'The node did not list its keys.' };
    const hub = hubInstanceIdForBlueprintKeys();
    const keys = identities.flatMap((raw): NodeKeyView[] => {
      const key = raw as { id?: unknown; recipient?: unknown; label?: unknown; createdAt?: unknown; pin?: unknown } | null;
      if (!key || typeof key.id !== 'string' || typeof key.recipient !== 'string') return [];
      const pin = key.pin as { hubInstanceId?: unknown; blueprintId?: unknown } | null;
      let state: KeyPinState = 'other';
      if (!pin) state = 'unpinned';
      else if (pin.hubInstanceId === hub && pin.blueprintId === blueprint.id) state = 'this';
      return [{
        id: key.id,
        recipient: key.recipient,
        label: typeof key.label === 'string' ? key.label : null,
        createdAt: typeof key.createdAt === 'number' ? key.createdAt : 0,
        pin: state,
      }];
    });
    return { keys, error: null };
  } catch (err) {
    console.warn('[BlueprintEnvDelivery] Could not list keys on node %d: %s', node.id, sanitizeForLog(err instanceof Error ? err.message : String(err)));
    return { keys: [], error: 'The node did not answer.' };
  }
}

export interface EncryptedFileView {
  path: string;
  recipients: string[];
}

/** The age-encrypted env files the accepted generation delivers, so a key removal can name what stops decrypting. */
async function encryptedFilesFor(blueprintId: number): Promise<EncryptedFileView[]> {
  const store = GitOpsStore.getInstance();
  const app = store.getLiveBlueprintApplication(blueprintId);
  const generation = app?.accepted_generation_id ? store.getGeneration(app.accepted_generation_id) : undefined;
  if (!app || !generation) return [];
  try {
    const bundle = await readAppliedDeliveryBundle(app, generation);
    return bundle.envInputs
      .filter((input) => input.encryption === 'sops-age')
      .map((input) => ({ path: input.path, recipients: input.recipients }));
  } catch (err) {
    console.warn('[BlueprintEnvDelivery] Could not read the accepted generation of Blueprint %d: %s', blueprintId, sanitizeForLog(err instanceof Error ? err.message : String(err)));
    return [];
  }
}

export async function describeBlueprintEnvDelivery(
  blueprintId: number,
  canReadNode: (nodeId: number) => boolean = () => true,
): Promise<{ nodes: NodeEnvDeliveryView[]; encryptedFiles: EncryptedFileView[] } | null> {
  const db = DatabaseService.getInstance();
  const blueprint = db.getBlueprint(blueprintId);
  if (!blueprint) return null;
  // A Blueprint that is not Git-managed has keys only on nodes the hub
  // recorded while it was; with none recorded there is no node to ask.
  if (blueprint.content_origin !== 'git' && db.listBlueprintKeyNodeIds(blueprintId).length === 0) {
    return { nodes: [], encryptedFiles: [] };
  }
  const allNodes = db.getNodes();
  const { placedIds, leftIds } = blueprintNodeSets(blueprint, allNodes);

  const app = GitOpsStore.getInstance().getLiveBlueprintApplication(blueprintId);
  const evidence = app?.latest_preflight_evidence_json ? decodePreflightEvidenceJson(app.latest_preflight_evidence_json) : null;

  const relevant = allNodes.filter((node) => (placedIds.has(node.id) || leftIds.has(node.id)) && canReadNode(node.id));
  // Listed side by side, so one slow node does not hold the sheet for the others.
  const listings = await Promise.all(relevant.map((node) => (
    node.type === 'local' ? Promise.resolve({ keys: [] as NodeKeyView[], error: null }) : listNodeKeys(node, blueprint)
  )));
  const nodes: NodeEnvDeliveryView[] = [];
  for (const [index, node] of relevant.entries()) {
    const placed = placedIds.has(node.id);
    const row = evidence?.secretTargets.find((target) => target.nodeId === node.id) ?? null;
    const reason = row && row.readiness !== 'ready'
      ? preflightBlockReason(buildPreflightEvidence({ secretReadiness: 'blocked', secretTargets: [row] }), nodeNameFromRecords)
      : null;
    const local = node.type === 'local';
    const listed = listings[index];
    // A node the Blueprint has left shows only the keys pinned to it.
    const keys = placed ? listed.keys : listed.keys.filter((key) => key.pin === 'this');
    if (!placed && keys.length === 0) continue;
    nodes.push({
      nodeId: node.id,
      nodeName: node.name,
      local,
      placed,
      readiness: row?.readiness ?? null,
      reason,
      plaintextTransport: row?.plaintextTransport ?? null,
      keys,
      keysError: listed.error,
    });
  }
  return { nodes, encryptedFiles: await encryptedFilesFor(blueprintId) };
}

function remoteTarget(blueprintId: number, nodeId: number): { blueprint: Blueprint; node: Node; target: ProxyTarget } {
  const db = DatabaseService.getInstance();
  const blueprint = db.getBlueprint(blueprintId);
  if (!blueprint) throw new BlueprintKeyActionError('Blueprint not found', 404);
  const node = db.getNode(nodeId);
  if (!node) throw new BlueprintKeyActionError('Node not found', 404);
  if (node.type === 'local') {
    throw new BlueprintKeyActionError("This node uses the keys in the source's Repository secrets.", 400, 'hub_uses_source_keys');
  }
  // Keys are managed only where this Blueprint runs or once ran, so the
  // route cannot be used to place keys on an unrelated node.
  const { placedIds, leftIds } = blueprintNodeSets(blueprint, db.getNodes());
  if (!placedIds.has(nodeId) && !leftIds.has(nodeId)) {
    throw new BlueprintKeyActionError('This Blueprint has never been placed on that node.', 404);
  }
  const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
  if (!target) throw new BlueprintKeyActionError('The node is not reachable.', 502);
  return { blueprint, node, target };
}

function nodeAnswer(res: { status: number; data: unknown }, action: string): unknown {
  if (res.status >= 200 && res.status < 300) return res.data;
  const message = (res.data as { error?: unknown } | null)?.error;
  throw new BlueprintKeyActionError(
    typeof message === 'string' && message ? message : `The node could not ${action}.`,
    res.status === 404 ? 502 : res.status,
  );
}

/** Create a key on a node, pinned at creation to this hub and Blueprint. */
export async function createBlueprintTargetKey(blueprintId: number, nodeId: number, label: string | null): Promise<unknown> {
  const { blueprint, target } = remoteTarget(blueprintId, nodeId);
  noteKeyNode(blueprint.id, nodeId);
  const res = await axios.post(
    keyUrl(target, blueprint.name),
    { label, pin: { hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id } },
    nodeRequestOptions(target),
  );
  return nodeAnswer(res, 'create the key');
}

/**
 * Send an existing key to a node, pinned to this hub and Blueprint. Only over a
 * confidential hop; the trusted-network mark never applies to a key.
 */
export async function importBlueprintTargetKey(
  blueprintId: number,
  nodeId: number,
  identity: string,
  label: string | null,
): Promise<unknown> {
  const { blueprint, target } = remoteTarget(blueprintId, nodeId);
  const refusal = blueprintKeyImportRefusal(
    { method: 'POST', path: `/stacks/${blueprint.name}/blueprint-target-keys/import` },
    nodeId,
    target,
  );
  if (refusal) throw new BlueprintKeyActionError(refusal, 403, 'KEY_IMPORT_TLS_REQUIRED');
  noteKeyNode(blueprint.id, nodeId);
  // Pinned at import like a created key, so no other Blueprint can claim it by
  // decrypting first before this one's first rollout.
  const pin = { hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id };
  const res = await axios.post(keyUrl(target, blueprint.name, '/import'), { identity, label, pin }, nodeRequestOptions(target));
  if (res.status < 200 || res.status >= 300) throw importRefusal(res, identity);
  const imported = res.data as { id?: unknown; pin?: { hubInstanceId?: unknown; blueprintId?: unknown } | null } | null;
  if (imported?.pin?.hubInstanceId === pin.hubInstanceId && imported.pin.blueprintId === pin.blueprintId) return res.data;
  // A node that does not pin on import stores the key unpinned, which any
  // Blueprint of the same stack name could claim by decrypting first. The
  // import is undone rather than reported as done.
  throw await undoUnpinnedImport(target, blueprint.name, imported?.id);
}

/** The words for a node's refusal of an import. Never the node's own text, which an older node fills with the key. */
function importRefusal(res: { status: number; data: unknown }, identity: string): BlueprintKeyActionError {
  const body = (res.data ?? {}) as { error?: unknown; code?: unknown };
  const nodeText = typeof body.error === 'string' ? body.error : '';
  const trimmed = identity.trim();
  const scrubbed = redactAgeSecretKeys(trimmed ? nodeText.split(trimmed).join('[redacted]') : nodeText);
  if (res.status !== 400) {
    const relayed = nodeText && !nodeText.includes(trimmed) ? scrubbed : 'The node could not import the key.';
    return new BlueprintKeyActionError(relayed, res.status === 404 ? 502 : res.status);
  }
  console.warn('[BlueprintEnvDelivery] The node refused a key import (HTTP 400): %s', sanitizeForLog(scrubbed));
  // A node of this version names a bad key by code. One built before the code
  // existed says so only in a message that quotes the key: that message is
  // recognized, never relayed.
  if (body.code === 'invalid_age_identity' || (body.code === undefined && LEGACY_BAD_KEY.test(nodeText))) {
    return new BlueprintKeyActionError(new InvalidAgeIdentityError().message, 400, 'invalid_age_identity');
  }
  if (/pinned at creation/i.test(nodeText)) {
    return new BlueprintKeyActionError('The node refused to pin the key to this Blueprint, so it was not imported.', 400, 'pin_refused');
  }
  if (/^invalid (stack name|path)$/i.test(nodeText)) {
    return new BlueprintKeyActionError("The node refused this Blueprint's stack name, so the key was not imported.", 400, 'invalid_stack_name');
  }
  if (/identity is required/i.test(nodeText)) {
    return new BlueprintKeyActionError('The node received no key, so nothing was imported.', 400, 'identity_required');
  }
  return new BlueprintKeyActionError('The node refused the key import.', 400, 'import_refused');
}

/** A node's own wording for an unparseable key before it answered with a code. */
const LEGACY_BAD_KEY = /checksum|age identity|AGE-SECRET-KEY|bech32|invalid (character|string|separator)/i;

/** Remove a key the node stored unpinned, and say what happened. */
async function undoUnpinnedImport(target: ProxyTarget, stackName: string, id: unknown): Promise<BlueprintKeyActionError> {
  const reason = 'This node runs a Sencho version that does not pin an imported key';
  const remedy = 'Upgrade the node, or use Create key on, which pins the key it creates.';
  if (typeof id === 'string' && id) {
    try {
      const removed = await axios.delete(keyUrl(target, stackName, `/${encodeURIComponent(id)}`), nodeRequestOptions(target));
      if (removed.status >= 200 && removed.status < 300) {
        return new BlueprintKeyActionError(`${reason}, so the import was undone. ${remedy}`, 409, 'import_pin_unsupported');
      }
      console.warn('[BlueprintEnvDelivery] Could not remove an unpinned imported key (HTTP %d)', removed.status);
    } catch (err) {
      console.warn('[BlueprintEnvDelivery] Could not remove an unpinned imported key:', sanitizeForLog(getErrorMessage(err, 'unknown')));
    }
  }
  return new BlueprintKeyActionError(
    `${reason}, and the key it stored could not be removed: it is listed unpinned on the node. Remove it there or pin it with Use for this Blueprint. ${remedy}`,
    409,
    'import_pin_unsupported',
  );
}

/** Pin a node key to this hub and Blueprint. The hub names itself; the caller chooses neither. */
export async function repinBlueprintTargetKey(blueprintId: number, nodeId: number, keyId: string): Promise<unknown> {
  const { blueprint, target } = remoteTarget(blueprintId, nodeId);
  noteKeyNode(blueprint.id, nodeId);
  const res = await axios.post(
    keyUrl(target, blueprint.name, `/${encodeURIComponent(keyId)}/pin`),
    { hubInstanceId: hubInstanceIdForBlueprintKeys(), blueprintId: blueprint.id },
    nodeRequestOptions(target),
  );
  return nodeAnswer(res, 're-pin the key');
}

export async function deleteBlueprintTargetKey(blueprintId: number, nodeId: number, keyId: string): Promise<void> {
  const { blueprint, target } = remoteTarget(blueprintId, nodeId);
  const res = await axios.delete(keyUrl(target, blueprint.name, `/${encodeURIComponent(keyId)}`), nodeRequestOptions(target));
  nodeAnswer(res, 'remove the key');
}
