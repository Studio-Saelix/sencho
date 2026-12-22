/**
 * Preflight readiness for a Git-managed Blueprint rollout's environment files.
 *
 * Runs during authorization handoff, beside registry readiness and before
 * anything is minted or changed, and answers per required target: can every
 * declared environment file be delivered there? A target that cannot is
 * refused with a reason that names the node, the file and the remedy, so a
 * rollout never starts services on compose defaults.
 *
 * Decryption placement follows the key: the hub's own target decrypts with the
 * source stack's identities, read from hub records only, and a remote target
 * decrypts with its own keys pinned to this hub and Blueprint. A plaintext file
 * goes to a remote target only over a hop the transport policy allows.
 */
import { DatabaseService } from '../DatabaseService';
import { NodeRegistry } from '../NodeRegistry';
import axios from 'axios';
import { BLUEPRINT_ENV_INPUTS_V1_CAPABILITY, BLUEPRINT_SOPS_TARGET_V1_CAPABILITY } from '../CapabilityRegistry';
import { safeAxiosTransport } from '../../utils/outboundTarget';
import { sanitizeForLog } from '../../utils/safeLog';
import { probeRemoteCapability } from '../../helpers/remoteCapabilities';
import { isResolvedTargetConfidential } from '../../helpers/registryDeliveryOutbound';
import { SopsIdentityStore } from './sops/identityStore';
import { missingRecipientsForInputs } from './sops/capability';
import { plaintextEnvTransport } from './envInputPolicy';
import { KEY_PROBE_BATCH, type DeliveryBundle, type BundleProblemKind } from './blueprintEnvInputs';
import type {
  EnvInputTargetReadiness,
  PreflightSecretTargetEvidence,
  PreflightSlotStatus,
} from './preflight';
import type { GitOpsApplicationRow } from './types';

export type CapabilityAnswer = 'supported' | 'unsupported' | 'unreachable';

export interface EnvInputReadinessDeps {
  probeCapability(nodeId: number, capability: string): Promise<CapabilityAnswer>;
  /** Whether the hop to this remote node is confidential (HTTPS, or a confidential Pilot tunnel). */
  transportConfidential(nodeId: number): boolean;
  /** Recipient ids the hub holds identities for, for its own target. */
  hubIdentityRecipients(): Set<string>;
  /**
   * Ask a node which of each file's recipients it holds its own keys for,
   * among keys pinned to this hub and Blueprint or not pinned yet. Null when
   * the node could not answer.
   */
  probeHeldRecipients(
    nodeId: number,
    request: { target: BlueprintKeyTarget; files: Array<{ path: string; recipients: string[] }> },
  ): Promise<Array<{ path: string; held: string[] }> | null>;
}

/** The Blueprint stack and pin a node's keys are probed for. */
export interface BlueprintKeyTarget {
  stackName: string;
  blueprintId: number;
  hubInstanceId: string;
}

export interface EnvInputReadiness {
  secretReadiness: PreflightSlotStatus;
  secretTargets: PreflightSecretTargetEvidence[];
}

/** Production dependencies. Identities come from hub records for the source stack only. */
export function defaultEnvInputReadinessDeps(app: Pick<GitOpsApplicationRow, 'id' | 'configured_source_stack_name'>): EnvInputReadinessDeps {
  return {
    probeCapability: async (nodeId, capability) => {
      const probe = await probeRemoteCapability(nodeId, capability);
      if (probe.kind === 'supported') return 'supported';
      if (probe.kind === 'unsupported') return 'unsupported';
      return 'unreachable';
    },
    transportConfidential: (nodeId) => {
      const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
      return target !== null && isResolvedTargetConfidential(nodeId, target);
    },
    hubIdentityRecipients: () => {
      const stackName = app.configured_source_stack_name;
      if (!stackName) return new Set<string>();
      return new Set(SopsIdentityStore.getInstance().getIdentityMap(app.id, stackName).keys());
    },
    probeHeldRecipients: probeNodeHeldRecipients,
  };
}

const KEY_PROBE_TIMEOUT_MS = 10_000;

/** Ask in batches the node's probe accepts, so a long list is never refused for its length. */
async function probeNodeHeldRecipients(
  nodeId: number,
  request: { target: BlueprintKeyTarget; files: Array<{ path: string; recipients: string[] }> },
): Promise<Array<{ path: string; held: string[] }> | null> {
  const answers: Array<{ path: string; held: string[] }> = [];
  for (let start = 0; start < request.files.length; start += KEY_PROBE_BATCH) {
    const batch = await probeNodeHeldRecipientsOnce(nodeId, {
      target: request.target,
      files: request.files.slice(start, start + KEY_PROBE_BATCH),
    });
    if (batch === null) return null;
    answers.push(...batch);
  }
  return answers;
}

async function probeNodeHeldRecipientsOnce(
  nodeId: number,
  request: { target: BlueprintKeyTarget; files: Array<{ path: string; recipients: string[] }> },
): Promise<Array<{ path: string; held: string[] }> | null> {
  const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
  if (!target) return null;
  try {
    const res = await axios.post(
      `${target.apiUrl.replace(/\/$/, '')}/api/blueprints/sops-readiness`,
      { ...request.target, files: request.files },
      {
        ...safeAxiosTransport(target.trustedLoopback),
        headers: target.apiToken ? { Authorization: `Bearer ${target.apiToken}` } : {},
        timeout: KEY_PROBE_TIMEOUT_MS,
        validateStatus: () => true,
      },
    );
    const files = (res.data as { files?: unknown } | null)?.files;
    if (res.status !== 200 || !Array.isArray(files)) {
      console.warn('[envInputReadiness] Key probe for node %d answered %d without a file list', nodeId, res.status);
      return null;
    }
    return files.flatMap((entry) => {
      const file = entry as { path?: unknown; held?: unknown } | null;
      if (!file || typeof file.path !== 'string' || !Array.isArray(file.held)) return [];
      return [{ path: file.path, held: file.held.filter((r): r is string => typeof r === 'string') }];
    });
  } catch (err) {
    console.warn('[envInputReadiness] Key probe failed for node %d: %s', nodeId, sanitizeForLog(err instanceof Error ? err.message : String(err)));
    return null;
  }
}

/** The node's display name for an operator-facing reason. */
export function nodeNameFromRecords(nodeId: number): string {
  return DatabaseService.getInstance().getNode(nodeId)?.name ?? `node ${nodeId}`;
}

const PROBLEM_READINESS: Record<BundleProblemKind, EnvInputTargetReadiness> = {
  input_missing: 'input_missing',
  input_too_large: 'input_too_large',
  invalid_path: 'invalid_path',
  project_directory: 'project_directory',
};

/**
 * Evaluate every required target. Null when the generation declares no
 * environment files, so the evidence of such an application is unchanged.
 */
export async function evaluateEnvInputReadiness(
  input: { bundle: DeliveryBundle; requiredNodeIds: readonly number[]; target?: BlueprintKeyTarget },
  deps: EnvInputReadinessDeps,
): Promise<EnvInputReadiness | null> {
  const { bundle } = input;
  if (bundle.envInputs.length === 0 && bundle.problems.length === 0) return null;
  const files = bundle.envInputs.map((file) => ({ path: file.path, encryption: file.encryption }));
  const nodeIds = [...new Set(input.requiredNodeIds)].sort((a, b) => a - b);
  const secretTargets: PreflightSecretTargetEvidence[] = [];
  for (const nodeId of nodeIds) {
    secretTargets.push(await evaluateTarget(nodeId, bundle, files, deps, input.target));
  }
  return {
    secretReadiness: secretTargets.every((t) => t.readiness === 'ready') ? 'ready' : 'blocked',
    secretTargets,
  };
}

async function evaluateTarget(
  nodeId: number,
  bundle: DeliveryBundle,
  files: Array<{ path: string; encryption: string }>,
  deps: EnvInputReadinessDeps,
  keyTarget: BlueprintKeyTarget | undefined,
): Promise<PreflightSecretTargetEvidence> {
  const row = (readiness: EnvInputTargetReadiness, extra: Partial<PreflightSecretTargetEvidence> = {}) => ({
    nodeId,
    readiness,
    inputs: files,
    missingRecipients: [],
    ...extra,
  });
  const problem = bundle.problems[0];
  if (problem) {
    return row(PROBLEM_READINESS[problem.kind], { inputs: [{ path: problem.path, encryption: 'none' }] });
  }
  const unsupported = bundle.envInputs.find((file) => file.encryption === 'sops-unsupported');
  if (unsupported) {
    return row('encryption_unsupported', { inputs: [{ path: unsupported.path, encryption: unsupported.encryption }] });
  }
  const encrypted = bundle.envInputs.filter((file) => file.encryption === 'sops-age');
  const node = DatabaseService.getInstance().getNode(nodeId);
  if (!node) return row('unreachable');

  if (node.type === 'local') {
    if (encrypted.length === 0) return row('ready');
    const missing = missingRecipientsForInputs(
      encrypted.map((file) => ({
        role: 'env',
        encryption: file.encryption,
        recipientIds: file.recipients,
        sourcePath: file.path,
        materializedPath: file.path,
      })),
      deps.hubIdentityRecipients(),
    );
    if (missing.length > 0) {
      const first = encrypted.find((file) => file.recipients.some((r) => missing.includes(r))) ?? encrypted[0];
      return row('identity_missing', {
        inputs: [{ path: first.path, encryption: first.encryption }],
        missingRecipients: missing,
      });
    }
    return row('ready');
  }

  const capability = await deps.probeCapability(nodeId, BLUEPRINT_ENV_INPUTS_V1_CAPABILITY);
  if (capability === 'unsupported') return row('capability_unsupported');
  if (capability === 'unreachable') return row('unreachable');
  if (encrypted.length > 0) {
    // Ciphertext is decrypted on the node with a key it holds itself, pinned
    // to this hub and Blueprint. The node must be able to, and must say it
    // holds a key that opens every encrypted file.
    const keys = await deps.probeCapability(nodeId, BLUEPRINT_SOPS_TARGET_V1_CAPABILITY);
    if (keys === 'unsupported') return row('capability_unsupported');
    if (keys === 'unreachable' || !keyTarget) return row('unreachable');
    const answer = await deps.probeHeldRecipients(nodeId, {
      target: keyTarget,
      files: encrypted.map((file) => ({ path: file.path, recipients: file.recipients })),
    });
    if (!answer) return row('unreachable');
    const heldByPath = new Map(answer.map((entry) => [entry.path, new Set(entry.held)]));
    const unopened = encrypted.find((file) => !file.recipients.some((r) => heldByPath.get(file.path)?.has(r)));
    if (unopened) {
      return row('identity_not_on_target', {
        inputs: [{ path: unopened.path, encryption: unopened.encryption }],
        missingRecipients: unopened.recipients,
      });
    }
  }
  if (bundle.envInputs.every((file) => file.encryption !== 'none')) return row('ready');
  // Read again after the awaited probes above, so a mark a change of address
  // or connection mode cleared meanwhile is not reported as still standing.
  const transport = plaintextEnvTransport({
    confidential: deps.transportConfidential(nodeId),
    trustedNetwork: DatabaseService.getInstance().getNode(nodeId)?.env_trusted_network === true,
  });
  if (transport === null) {
    const first = bundle.envInputs.find((file) => file.encryption === 'none') ?? bundle.envInputs[0];
    return row('transport_not_confidential', { inputs: [{ path: first.path, encryption: first.encryption }] });
  }
  return transport === 'trusted_network' ? row('ready', { plaintextTransport: 'trusted_network' }) : row('ready');
}
