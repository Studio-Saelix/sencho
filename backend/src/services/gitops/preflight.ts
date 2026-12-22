import { createHash } from 'crypto';
import path from 'path';
import { encodeGitOpsJson, isPreflightFingerprint } from './json';
import type { ArtifactQualification } from './types';

export type PreflightSlotStatus = 'unknown' | 'not_required' | 'ready' | 'blocked';

export type RegistryCredentialSourceClass = 'public' | 'node_local' | 'hub_ephemeral';

export type RegistryTargetReadinessClass =
  | 'not_required'
  | 'ready'
  | 'auth_missing'
  | 'auth_invalid'
  | 'auth_expired'
  | 'registry_unreachable'
  | 'tls_trust_failed'
  | 'capability_unsupported'
  | 'unknown';

/**
 * Redacted per-target registry readiness. Never credentials, tokens, or
 * usernames. Hostnames and class enums only.
 */
export type PreflightRegistryTargetEvidence = {
  nodeId: number;
  sourceClass: RegistryCredentialSourceClass;
  readiness: RegistryTargetReadinessClass;
  hosts: readonly string[];
  expired: boolean;
};

/**
 * Per-target readiness for a Git-managed Blueprint rollout's environment files.
 * Every class but `ready` blocks: the rollout either delivers a declared file
 * to the target or is refused before anything changes.
 */
export type EnvInputTargetReadiness =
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

/**
 * Redacted per-target environment-file readiness. Paths, encryption classes
 * and public age recipient ids only; never a value or key.
 */
export type PreflightSecretTargetEvidence = {
  nodeId: number;
  readiness: EnvInputTargetReadiness;
  inputs: ReadonlyArray<{ path: string; encryption: string }>;
  missingRecipients: readonly string[];
  /**
   * Present only when a plaintext file is sent over a hop that is not
   * confidential because an admin marked the node as on a trusted network.
   */
  plaintextTransport?: 'trusted_network';
};

/**
 * Redacted preflight evidence for a rollout authorization.
 *
 * Slot values plus optional per-target registry rows. Never credentials,
 * secret material, registry tokens, or source content.
 */
export type PreflightEvidenceBody = {
  capability: PreflightSlotStatus;
  secretReadiness: PreflightSlotStatus;
  registryReadiness: PreflightSlotStatus;
  connectivity: PreflightSlotStatus;
  /** Artifact set the evaluation was computed against. Null when not applicable. */
  artifactSetId: string | null;
  /** Sorted by nodeId. Included in the fingerprint. */
  targets: readonly PreflightRegistryTargetEvidence[];
  /**
   * Environment-file readiness per required target, sorted by nodeId. Empty
   * when the generation declares no environment files, and then left out of
   * the encoding so those applications keep their fingerprint exactly.
   */
  secretTargets: readonly PreflightSecretTargetEvidence[];
};

const ENV_INPUT_READINESS: ReadonlySet<EnvInputTargetReadiness> = new Set([
  'ready',
  'input_missing',
  'input_too_large',
  'invalid_path',
  'project_directory',
  'encryption_unsupported',
  'identity_missing',
  'identity_not_on_target',
  'transport_not_confidential',
  'capability_unsupported',
  'unreachable',
]);

function canonicalizeSecretTargets(
  targets: readonly PreflightSecretTargetEvidence[] | undefined,
): PreflightSecretTargetEvidence[] {
  if (!targets || targets.length === 0) return [];
  return [...targets]
    .map((t) => ({
      nodeId: t.nodeId,
      readiness: t.readiness,
      inputs: [...t.inputs]
        .map((i) => ({ path: i.path, encryption: i.encryption }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      missingRecipients: [...t.missingRecipients].sort((a, b) => a.localeCompare(b)),
      ...(t.plaintextTransport === 'trusted_network' ? { plaintextTransport: 'trusted_network' as const } : {}),
    }))
    .sort((a, b) => a.nodeId - b.nodeId);
}

function coerceSecretTarget(value: unknown): PreflightSecretTargetEvidence | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.nodeId !== 'number' || !Number.isFinite(row.nodeId)) return null;
  if (typeof row.readiness !== 'string' || !ENV_INPUT_READINESS.has(row.readiness as EnvInputTargetReadiness)) return null;
  if (!Array.isArray(row.inputs) || !Array.isArray(row.missingRecipients)) return null;
  const inputs: Array<{ path: string; encryption: string }> = [];
  for (const entry of row.inputs) {
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e.path !== 'string' || typeof e.encryption !== 'string') return null;
    inputs.push({ path: e.path, encryption: e.encryption });
  }
  if (!row.missingRecipients.every((r) => typeof r === 'string')) return null;
  return {
    nodeId: row.nodeId,
    readiness: row.readiness as EnvInputTargetReadiness,
    inputs,
    missingRecipients: row.missingRecipients as string[],
    ...(row.plaintextTransport === 'trusted_network' ? { plaintextTransport: 'trusted_network' as const } : {}),
  };
}

const SLOT_STATUSES: ReadonlySet<PreflightSlotStatus> = new Set([
  'unknown',
  'not_required',
  'ready',
  'blocked',
]);

const SOURCE_CLASSES: ReadonlySet<RegistryCredentialSourceClass> = new Set([
  'public',
  'node_local',
  'hub_ephemeral',
]);

const READINESS_CLASSES: ReadonlySet<RegistryTargetReadinessClass> = new Set([
  'not_required',
  'ready',
  'auth_missing',
  'auth_invalid',
  'auth_expired',
  'registry_unreachable',
  'tls_trust_failed',
  'capability_unsupported',
  'unknown',
]);

const BLOCKING_TARGET_READINESS: ReadonlySet<RegistryTargetReadinessClass> = new Set([
  'unknown',
  'auth_missing',
  'auth_invalid',
  'auth_expired',
  'registry_unreachable',
  'tls_trust_failed',
  'capability_unsupported',
]);

function coerceSlot(value: unknown, fallback: PreflightSlotStatus): PreflightSlotStatus {
  if (typeof value === 'string' && SLOT_STATUSES.has(value as PreflightSlotStatus)) {
    return value as PreflightSlotStatus;
  }
  return fallback;
}

function coerceTarget(value: unknown): PreflightRegistryTargetEvidence | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.nodeId !== 'number' || !Number.isFinite(row.nodeId)) return null;
  if (typeof row.sourceClass !== 'string' || !SOURCE_CLASSES.has(row.sourceClass as RegistryCredentialSourceClass)) {
    return null;
  }
  if (typeof row.readiness !== 'string' || !READINESS_CLASSES.has(row.readiness as RegistryTargetReadinessClass)) {
    return null;
  }
  if (!Array.isArray(row.hosts) || !row.hosts.every((h) => typeof h === 'string')) return null;
  const expired = row.expired === true;
  return {
    nodeId: row.nodeId,
    sourceClass: row.sourceClass as RegistryCredentialSourceClass,
    readiness: row.readiness as RegistryTargetReadinessClass,
    hosts: [...row.hosts].sort((a, b) => a.localeCompare(b)),
    expired,
  };
}

function canonicalizeTargets(
  targets: readonly PreflightRegistryTargetEvidence[] | undefined,
): PreflightRegistryTargetEvidence[] {
  if (!targets || targets.length === 0) return [];
  return [...targets]
    .map((t) => ({
      nodeId: t.nodeId,
      sourceClass: t.sourceClass,
      readiness: t.readiness,
      hosts: [...t.hosts].sort((a, b) => a.localeCompare(b)),
      expired: t.expired === true,
    }))
    .sort((a, b) => a.nodeId - b.nodeId);
}

/** Collapse per-target readiness into the registry aggregate slot. */
export function aggregateRegistryReadiness(
  targets: readonly PreflightRegistryTargetEvidence[],
): PreflightSlotStatus {
  if (targets.length === 0) return 'unknown';
  if (targets.some((t) => BLOCKING_TARGET_READINESS.has(t.readiness))) return 'blocked';
  if (targets.every((t) => t.readiness === 'not_required')) return 'not_required';
  return 'ready';
}

/**
 * Build a redacted preflight body. Defaults are honest unknowns until
 * capability, secret, registry, and connectivity producers exist.
 * When `targets` is provided, `registryReadiness` is derived from them
 * unless an explicit override is also passed.
 */
export function buildPreflightEvidence(
  overrides?: Partial<PreflightEvidenceBody>,
): PreflightEvidenceBody {
  const targets = canonicalizeTargets(overrides?.targets);
  const derivedRegistry = targets.length > 0
    ? aggregateRegistryReadiness(targets)
    : undefined;
  return {
    capability: coerceSlot(overrides?.capability, 'unknown'),
    secretReadiness: coerceSlot(overrides?.secretReadiness, 'unknown'),
    registryReadiness: coerceSlot(
      overrides?.registryReadiness ?? derivedRegistry,
      'unknown',
    ),
    connectivity: coerceSlot(overrides?.connectivity, 'unknown'),
    artifactSetId: typeof overrides?.artifactSetId === 'string'
      ? overrides.artifactSetId
      : overrides?.artifactSetId === null
        ? null
        : null,
    targets,
    secretTargets: canonicalizeSecretTargets(overrides?.secretTargets),
  };
}

/**
 * Canonical JSON for fingerprinting. Fixed key order, no extra fields, so
 * two equal slot maps always hash the same.
 */
export function encodePreflightEvidenceJson(body: PreflightEvidenceBody): string {
  const secretTargets = canonicalizeSecretTargets(body.secretTargets);
  return encodeGitOpsJson({
    artifactSetId: body.artifactSetId,
    capability: body.capability,
    connectivity: body.connectivity,
    registryReadiness: body.registryReadiness,
    secretReadiness: body.secretReadiness,
    // Only when present: an application with no environment files must keep
    // the exact encoding, and so the exact fingerprint, it had before this
    // field existed, or every live authorization would re-mint on upgrade.
    ...(secretTargets.length > 0
      ? {
        secretTargets: secretTargets.map((t) => ({
          inputs: t.inputs,
          missingRecipients: t.missingRecipients,
          nodeId: t.nodeId,
          ...(t.plaintextTransport ? { plaintextTransport: t.plaintextTransport } : {}),
          readiness: t.readiness,
        })),
      }
      : {}),
    targets: canonicalizeTargets(body.targets).map((t) => ({
      expired: t.expired,
      hosts: t.hosts,
      nodeId: t.nodeId,
      readiness: t.readiness,
      sourceClass: t.sourceClass,
    })),
  });
}

export function decodePreflightEvidenceJson(raw: string): PreflightEvidenceBody {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return buildPreflightEvidence();
  }
  if (!decoded || typeof decoded !== 'object') return buildPreflightEvidence();
  const obj = decoded as Record<string, unknown>;
  const targetsRaw = Array.isArray(obj.targets) ? obj.targets : [];
  const targets = targetsRaw
    .map(coerceTarget)
    .filter((t): t is PreflightRegistryTargetEvidence => t !== null);
  const secretTargets = (Array.isArray(obj.secretTargets) ? obj.secretTargets : [])
    .map(coerceSecretTarget)
    .filter((t): t is PreflightSecretTargetEvidence => t !== null);
  return buildPreflightEvidence({
    secretTargets,
    capability: coerceSlot(obj.capability, 'unknown'),
    secretReadiness: coerceSlot(obj.secretReadiness, 'unknown'),
    registryReadiness: coerceSlot(obj.registryReadiness, 'unknown'),
    connectivity: coerceSlot(obj.connectivity, 'unknown'),
    artifactSetId: typeof obj.artifactSetId === 'string' ? obj.artifactSetId : null,
    targets,
  });
}

export function fingerprintPreflightEvidence(body: PreflightEvidenceBody): string {
  const digest = createHash('sha256').update(encodePreflightEvidenceJson(body)).digest('hex');
  if (!isPreflightFingerprint(digest)) {
    throw new Error('preflight fingerprint must be a 64-char hex digest');
  }
  return digest;
}

export function isPreflightBlocked(body: PreflightEvidenceBody): boolean {
  return body.capability === 'blocked'
    || body.secretReadiness === 'blocked'
    || body.registryReadiness === 'blocked'
    || body.registryReadiness === 'unknown'
    || body.connectivity === 'blocked';
}

const TRANSIENT_REGISTRY_TARGET_READINESS: ReadonlySet<RegistryTargetReadinessClass> = new Set([
  'registry_unreachable',
  'unknown',
]);

/** True when a blocked evaluation is likely to clear on retry (reachability, timeout). */
export function isRegistryPreflightTransient(body: PreflightEvidenceBody): boolean {
  if (body.targets.some((t) => TRANSIENT_REGISTRY_TARGET_READINESS.has(t.readiness))) {
    return true;
  }
  if (body.registryReadiness === 'unknown') {
    return true;
  }
  return false;
}

/** Operator-facing reason when derive has no stored preflight evidence or live authorization. */
export const REGISTRY_PREFLIGHT_UNEVALUATED_REASON =
  'Registry readiness has not been evaluated yet.';

/**
 * Operator-facing reason when the accepted generation has no executable
 * artifact evidence yet.
 *
 * Registry readiness is not the question until an artifact set exists to probe:
 * every target would report unknown for the same missing-input reason, so a
 * registry-worded refusal would blame the registry for the model's own gap.
 */
export const EXECUTABLE_ARTIFACT_UNRESOLVED_REASON =
  'Executable artifact identity is not resolved for this generation, so the rollout cannot be authorized.';

/**
 * The refusal reason for an accepted artifact set that cannot authorize a
 * rollout, or null when the qualification can (or no row was read). One
 * predicate so the route refusal and the placement facet cannot drift apart.
 */
export function executableArtifactRefusalReason(
  qualification: ArtifactQualification | null | undefined,
): string | null {
  if (qualification !== 'unresolved' && qualification !== 'unavailable') return null;
  return EXECUTABLE_ARTIFACT_UNRESOLVED_REASON;
}

/**
 * Operator-facing reason for a blocked preflight: an environment-file cause
 * first, because it names one file and one node and the remedy is in place,
 * then the registry cause. Never secrets.
 */
export function preflightBlockReason(
  body: PreflightEvidenceBody,
  nodeName: (nodeId: number) => string = defaultNodeName,
): string {
  return envInputBlockReason(body, nodeName) ?? registryPreflightBlockReason(body);
}

function defaultNodeName(nodeId: number): string {
  return `node ${nodeId}`;
}

/**
 * A generation-level env-file problem in one sentence with its remedy. The
 * same for every node, so preflight and dispatch say it the same way. A path
 * that cannot be delivered names the cause its spelling shows; one that is
 * spelled plainly is a link, a directory, or the name of a file Sencho writes
 * itself.
 */
export function envInputProblemSentence(kind: 'input_missing' | 'input_too_large' | 'invalid_path' | 'project_directory', file: string): string {
  const shown = file.replace(/\0/g, '\\0');
  switch (kind) {
    case 'input_missing':
      if (file !== file.trim()) {
        return `The generation declares "${shown}" but holds no file by that name: whitespace at the start or end of an env_file path is part of the name, as Compose reads it. Remove it from the entry, or commit a file by that exact name, then retry.`;
      }
      return `The generation declares "${shown}" but does not hold it, so the rollout cannot deliver it. Commit it to the repository, or mark the env_file entry required: false, then retry.`;
    case 'input_too_large':
      return `"${shown}" is larger than a rollout carries (64 KiB per file, 128 KiB in all). Make it smaller in the repository, then retry.`;
    case 'invalid_path':
      if (file.includes('\0')) {
        return `"${shown}" holds a NUL character, which no file name can hold, so the rollout cannot deliver it. Remove it from the env_file entry, then retry.`;
      }
      if (path.posix.normalize(file.replace(/\\/g, '/')).startsWith('../')) {
        return `"${shown}" leads out of the folder Compose runs in on a node, so the rollout cannot deliver the repository's file there, and Compose would start the service without it because the entry is optional. Put the file in the compose file's folder, name it in env_file by its path from there, and clear the source's Project directory if one is set; or, if every node has its own copy, remove required: false so Compose stops when the copy is missing. Then retry.`;
      }
      if (file.includes('\\')) {
        return `"${shown}" has a backslash, which Compose on Linux reads as part of one file name, so the rollout cannot deliver it. Write the path with forward slashes, then retry.`;
      }
      if (/^[./]*$/.test(file.trim())) {
        return `"${shown}" names the stack directory, not a file. Point the env_file entry at a file, then retry.`;
      }
      return `"${shown}" is not a file the rollout can deliver: it is a link or a directory in the repository, or has the name of a file Sencho writes itself (compose.yaml, .blueprint.json, .candidate-complete). Replace it with a regular file, renamed if it has one of those names, then retry.`;
    case 'project_directory': {
      const sync = path.posix.basename(file) === '.env' ? ' To send the .env next to the compose file, also turn on "Also sync sibling .env file" on the source.' : '';
      return `"${shown}" is in the repository under the source's Project directory, but a node runs Compose in the stack folder, without that setting, and would not read the file there. Put the file in the compose file's folder and clear the source's Project directory.${sync} Then pull and retry.`;
    }
  }
}

function envInputBlockReason(body: PreflightEvidenceBody, nodeName: (nodeId: number) => string): string | null {
  const hit = body.secretTargets.find((t) => t.readiness !== 'ready');
  if (!hit) return null;
  const name = nodeName(hit.nodeId);
  const file = hit.inputs[0]?.path ?? '.env';
  switch (hit.readiness) {
    case 'input_missing':
    case 'input_too_large':
    case 'invalid_path':
    case 'project_directory':
      return envInputProblemSentence(hit.readiness, file);
    case 'encryption_unsupported':
      return `"${file}" is encrypted with a SOPS backend Sencho cannot decrypt. Encrypt it with age recipients, then retry.`;
    case 'identity_missing':
      return `No age key on ${name} opens "${file}" (recipients ${hit.missingRecipients.join(', ')}). Add the key in the source's Repository secrets, then retry.`;
    case 'identity_not_on_target':
      return `${name} holds no key that opens "${file}" (recipients ${hit.missingRecipients.join(', ')}). Create a key on ${name}, add its recipient to .sops.yaml, re-encrypt, then retry.`;
    case 'transport_not_confidential':
      return `${name} is reached over plain HTTP, so "${file}" is not sent. Connect it over HTTPS or a Pilot tunnel that connects over HTTPS, or mark the node as on a trusted network, then retry.`;
    case 'capability_unsupported':
      // Both a node that cannot receive environment files and one that cannot
      // decrypt an encrypted one with its own key land here; the sentence is
      // true of either.
      return `${name} runs a Sencho version that cannot take this rollout's environment files: it cannot receive them, or cannot decrypt an encrypted one with its own key. Upgrade it, then retry.`;
    case 'unreachable':
      return `Sencho could not confirm that ${name} can receive "${file}". Check that the node is online, then retry.`;
    default:
      return null;
  }
}

/** Operator-facing reason from the worst target class. Never secrets. */
export function registryPreflightBlockReason(body: PreflightEvidenceBody): string {
  const priority: RegistryTargetReadinessClass[] = [
    'capability_unsupported',
    'auth_missing',
    'auth_invalid',
    'auth_expired',
    'tls_trust_failed',
    'registry_unreachable',
    'unknown',
  ];
  for (const cls of priority) {
    const hit = body.targets.find((t) => t.readiness === cls);
    if (!hit) continue;
    switch (cls) {
      case 'capability_unsupported':
        return 'This node cannot accept hub registry credentials.';
      case 'auth_missing':
        return 'Registry credentials are missing for a required private image.';
      case 'auth_invalid':
        return 'Registry credentials are invalid for a required private image.';
      case 'auth_expired':
        return 'Registry credentials have expired for a required private image.';
      case 'tls_trust_failed':
        return 'Registry TLS or trust failed for a required private image.';
      case 'registry_unreachable':
        return 'A required private registry is unreachable.';
      default:
        return 'Private registry readiness could not be proven.';
    }
  }
  if (body.registryReadiness === 'blocked' || body.registryReadiness === 'unknown') {
    return 'Private registry readiness could not be proven.';
  }
  return 'One or more preflight slots are blocked.';
}
