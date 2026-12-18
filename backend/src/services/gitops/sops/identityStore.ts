import crypto from 'crypto';
import { DatabaseService } from '../../DatabaseService';
import { CryptoService } from '../../CryptoService';
import type { EncryptedSourcePolicy, PublicSopsIdentity, SopsIdentityImpact, SopsIdentityReadiness } from './types';
import { parseSecretCapabilityFromJson } from './capability';

export type SopsIdentityRow = {
  id: string;
  application_id: string;
  stack_name: string;
  recipient: string;
  encrypted_identity: string;
  label: string | null;
  created_at: number;
  rotated_at: number | null;
};

/**
 * The scope of a key a node holds for a Blueprint stack it runs. Every Direct
 * Git reader excludes it, so a key left by one stack never opens files for a
 * stack of the same name that a different source owns. The colon keeps it out
 * of reach of a stack name (`[a-zA-Z0-9_-]+`), which a Direct identity created
 * before its application existed uses as its placeholder application id.
 */
export const BLUEPRINT_TARGET_SCOPE = 'sencho:blueprint-target';

/** The hub and Blueprint a Blueprint target key may decrypt for. */
export interface BlueprintTargetPin {
  hubInstanceId: string;
  blueprintId: number;
}

export type PublicBlueprintTargetIdentity = PublicSopsIdentity & { pin: BlueprintTargetPin | null };

const NOT_BLUEPRINT_TARGET = `application_id != '${BLUEPRINT_TARGET_SCOPE}'`;

/**
 * A pasted key that is not a valid age secret key. Its message is fixed and
 * never quotes the input: a key with one character wrong is still the key.
 */
export class InvalidAgeIdentityError extends Error {
  constructor() {
    // Says "age secret key" in words: the literal prefix would be redacted,
    // with what follows it, wherever this message is logged.
    super('That is not a valid age key. Paste the whole age secret key, the line age-keygen printed.');
    this.name = 'InvalidAgeIdentityError';
  }
}

export class SopsIdentityStore {
  private static instance: SopsIdentityStore | null = null;

  static getInstance(): SopsIdentityStore {
    if (!this.instance) this.instance = new SopsIdentityStore();
    return this.instance;
  }

  static resetForTests(): void {
    SopsIdentityStore.instance = null;
  }

  private db() {
    return DatabaseService.getInstance().getDb();
  }

  listPublic(_applicationId: string, stackName: string): PublicSopsIdentity[] {
    const rows = this.db().prepare(
      `SELECT id, recipient, label, created_at, rotated_at
       FROM gitops_sops_identities
       WHERE stack_name = ? AND ${NOT_BLUEPRINT_TARGET}
       ORDER BY created_at ASC`,
    ).all(stackName) as Array<Pick<SopsIdentityRow, 'id' | 'recipient' | 'label' | 'created_at' | 'rotated_at'>>;
    return rows.map((row) => ({
      id: row.id,
      recipient: row.recipient,
      label: row.label,
      createdAt: row.created_at,
      rotatedAt: row.rotated_at,
    }));
  }

  getIdentityMap(_applicationId: string, stackName: string): Map<string, string> {
    const rows = this.db().prepare(
      `SELECT recipient, encrypted_identity FROM gitops_sops_identities
       WHERE stack_name = ? AND ${NOT_BLUEPRINT_TARGET}`,
    ).all(stackName) as Array<Pick<SopsIdentityRow, 'recipient' | 'encrypted_identity'>>;
    const cryptoSvc = CryptoService.getInstance();
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.recipient, cryptoSvc.decrypt(row.encrypted_identity));
    }
    return map;
  }

  async generateIdentity(args: {
    applicationId: string;
    stackName: string;
    label?: string | null;
    pin?: BlueprintTargetPin;
  }): Promise<PublicSopsIdentity> {
    const age = await import('age-encryption');
    const identity = await age.generateIdentity();
    const recipient = await age.identityToRecipient(identity);
    return this.insertIdentity({
      applicationId: args.applicationId,
      stackName: args.stackName,
      identity,
      recipient,
      label: args.label ?? null,
      pin: args.pin,
    });
  }

  async importIdentity(args: {
    applicationId: string;
    stackName: string;
    identity: string;
    label?: string | null;
    pin?: BlueprintTargetPin;
  }): Promise<PublicSopsIdentity> {
    const trimmed = args.identity.trim();
    if (!trimmed.startsWith('AGE-SECRET-KEY-1')) {
      throw new InvalidAgeIdentityError();
    }
    const age = await import('age-encryption');
    let recipient: string;
    try {
      recipient = await age.identityToRecipient(trimmed);
    } catch (err) {
      // The parser's message quotes the whole input, which for a key with one
      // character wrong is a key that its checksum can correct back to the
      // real one. It is dropped, not wrapped as a cause, so no log or response
      // can carry it. The error's class alone is logged, so a fault inside the
      // parser that is not a bad key still shows up. (Loading the module sits
      // outside this catch, so a failure there is thrown as it is.)
      console.warn('[SopsIdentityStore] A pasted age key did not parse (%s)', err instanceof Error ? err.name : typeof err);
      throw new InvalidAgeIdentityError();
    }
    return this.insertIdentity({
      applicationId: args.applicationId,
      stackName: args.stackName,
      identity: trimmed,
      recipient,
      label: args.label ?? null,
      pin: args.pin,
    });
  }

  private insertIdentity(args: {
    applicationId: string;
    stackName: string;
    identity: string;
    recipient: string;
    label: string | null;
    /** Written in the same row, so a key created with a pin is never seen unpinned. */
    pin?: BlueprintTargetPin;
  }): PublicSopsIdentity {
    const id = crypto.randomUUID();
    const now = Date.now();
    const encrypted = CryptoService.getInstance().encrypt(args.identity);
    this.db().prepare(
      `INSERT INTO gitops_sops_identities (
        id, application_id, stack_name, recipient, encrypted_identity, label, created_at, rotated_at,
        pin_hub_instance_id, pin_blueprint_id, pinned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      id, args.applicationId, args.stackName, args.recipient, encrypted, args.label, now,
      args.pin?.hubInstanceId ?? null, args.pin?.blueprintId ?? null, args.pin ? now : null,
    );
    return { id, recipient: args.recipient, label: args.label, createdAt: now, rotatedAt: null };
  }

  // ---- Blueprint target keys (a node's own keys for a Blueprint stack) ----

  listBlueprintTarget(stackName: string): PublicBlueprintTargetIdentity[] {
    const rows = this.db().prepare(
      `SELECT id, recipient, label, created_at, rotated_at, pin_hub_instance_id, pin_blueprint_id
       FROM gitops_sops_identities
       WHERE stack_name = ? AND application_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    ).all(stackName, BLUEPRINT_TARGET_SCOPE) as Array<{
      id: string; recipient: string; label: string | null; created_at: number; rotated_at: number | null;
      pin_hub_instance_id: string | null; pin_blueprint_id: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      recipient: row.recipient,
      label: row.label,
      createdAt: row.created_at,
      rotatedAt: row.rotated_at,
      pin: row.pin_hub_instance_id !== null && row.pin_blueprint_id !== null
        ? { hubInstanceId: row.pin_hub_instance_id, blueprintId: row.pin_blueprint_id }
        : null,
    }));
  }

  async generateBlueprintTarget(args: {
    stackName: string;
    label?: string | null;
    pin?: BlueprintTargetPin;
  }): Promise<PublicBlueprintTargetIdentity> {
    const created = await this.generateIdentity({
      applicationId: BLUEPRINT_TARGET_SCOPE,
      stackName: args.stackName,
      label: args.label,
      pin: args.pin,
    });
    return { ...created, pin: args.pin ?? null };
  }

  async importBlueprintTarget(args: {
    stackName: string;
    identity: string;
    label?: string | null;
    pin?: BlueprintTargetPin;
  }): Promise<PublicBlueprintTargetIdentity> {
    const created = await this.importIdentity({
      applicationId: BLUEPRINT_TARGET_SCOPE,
      stackName: args.stackName,
      identity: args.identity,
      label: args.label,
      pin: args.pin,
    });
    return { ...created, pin: args.pin ?? null };
  }

  deleteBlueprintTarget(stackName: string, id: string): boolean {
    const result = this.db().prepare(
      'DELETE FROM gitops_sops_identities WHERE id = ? AND stack_name = ? AND application_id = ?',
    ).run(id, stackName, BLUEPRINT_TARGET_SCOPE);
    return result.changes > 0;
  }

  /**
   * The keys that may decrypt for this hub and Blueprint: those pinned to it,
   * and those not pinned yet (pinned by the caller on their first successful
   * decrypt). A key pinned to any other hub or Blueprint is never returned.
   */
  blueprintTargetIdentityMap(stackName: string, pin: BlueprintTargetPin): {
    identities: Map<string, string>;
    unpinnedIds: string[];
  } {
    const rows = this.db().prepare(
      `SELECT id, recipient, encrypted_identity, pin_hub_instance_id, pin_blueprint_id
       FROM gitops_sops_identities
       WHERE stack_name = ? AND application_id = ?
         AND ((pin_hub_instance_id IS NULL AND pin_blueprint_id IS NULL)
              OR (pin_hub_instance_id = ? AND pin_blueprint_id = ?))`,
    ).all(stackName, BLUEPRINT_TARGET_SCOPE, pin.hubInstanceId, pin.blueprintId) as Array<{
      id: string; recipient: string; encrypted_identity: string;
      pin_hub_instance_id: string | null; pin_blueprint_id: number | null;
    }>;
    const cryptoSvc = CryptoService.getInstance();
    const identities = new Map<string, string>();
    const unpinnedIds: string[] = [];
    for (const row of rows) {
      identities.set(row.recipient, cryptoSvc.decrypt(row.encrypted_identity));
      if (row.pin_hub_instance_id === null) unpinnedIds.push(row.id);
    }
    return { identities, unpinnedIds };
  }

  /** Pin keys that are not pinned yet. A key already pinned keeps its pin. */
  pinBlueprintTargets(stackName: string, ids: readonly string[], pin: BlueprintTargetPin): void {
    const stmt = this.db().prepare(
      `UPDATE gitops_sops_identities
       SET pin_hub_instance_id = ?, pin_blueprint_id = ?, pinned_at = ?
       WHERE id = ? AND stack_name = ? AND application_id = ? AND pin_hub_instance_id IS NULL`,
    );
    const now = Date.now();
    for (const id of ids) stmt.run(pin.hubInstanceId, pin.blueprintId, now, id, stackName, BLUEPRINT_TARGET_SCOPE);
  }

  /** Move a key's pin. The explicit, audited operator action; nothing else changes a pin. */
  repinBlueprintTarget(stackName: string, id: string, pin: BlueprintTargetPin): boolean {
    const result = this.db().prepare(
      `UPDATE gitops_sops_identities
       SET pin_hub_instance_id = ?, pin_blueprint_id = ?, pinned_at = ?
       WHERE id = ? AND stack_name = ? AND application_id = ?`,
    ).run(pin.hubInstanceId, pin.blueprintId, Date.now(), id, stackName, BLUEPRINT_TARGET_SCOPE);
    return result.changes > 0;
  }

  /** Rebind identities whose application_id is still the stack-name placeholder. */
  adoptStackScopedIdentities(applicationId: string, stackName: string): void {
    this.db().prepare(
      `UPDATE gitops_sops_identities SET application_id = ?
       WHERE stack_name = ? AND application_id = ? AND ${NOT_BLUEPRINT_TARGET}`,
    ).run(applicationId, stackName, stackName);
  }

  deleteIdentity(args: {
    id: string;
    applicationId: string;
    stackName: string;
    acknowledgeDestructive: boolean;
  }): { deleted: boolean; impact: SopsIdentityImpact[] } {
    const row = this.db().prepare(
      `SELECT id, recipient FROM gitops_sops_identities
       WHERE id = ? AND stack_name = ? AND ${NOT_BLUEPRINT_TARGET}`,
    ).get(args.id, args.stackName) as { id: string; recipient: string } | undefined;
    if (!row) throw new Error('Identity not found');

    const impact = this.impactForRecipient(args.applicationId, args.stackName, row.recipient);
    if (impact.length > 0 && !args.acknowledgeDestructive) {
      return { deleted: false, impact };
    }
    this.db().prepare('DELETE FROM gitops_sops_identities WHERE id = ?').run(args.id);
    return { deleted: true, impact };
  }

  async rotateIdentity(args: {
    id: string;
    applicationId: string;
    stackName: string;
    label?: string | null;
  }): Promise<{ previous: PublicSopsIdentity; next: PublicSopsIdentity; impact: SopsIdentityImpact[] }> {
    const row = this.db().prepare(
      `SELECT id, recipient FROM gitops_sops_identities
       WHERE id = ? AND stack_name = ? AND ${NOT_BLUEPRINT_TARGET}`,
    ).get(args.id, args.stackName) as { id: string; recipient: string } | undefined;
    if (!row) throw new Error('Identity not found');
    const impact = this.impactForRecipient(args.applicationId, args.stackName, row.recipient);
    const now = Date.now();
    this.db().prepare(
      'UPDATE gitops_sops_identities SET rotated_at = ? WHERE id = ?',
    ).run(now, args.id);
    const previous = this.listPublic(args.applicationId, args.stackName).find((i) => i.id === args.id);
    if (!previous) throw new Error('Identity not found after rotate mark');
    const next = await this.generateIdentity({
      applicationId: args.applicationId,
      stackName: args.stackName,
      label: args.label ?? null,
    });
    return { previous: { ...previous, rotatedAt: now }, next, impact };
  }

  impactForRecipient(applicationId: string, stackName: string, recipient: string): SopsIdentityImpact[] {
    const rows = this.db().prepare(
      `SELECT g.id, g.commit_sha, g.secret_capability_json
       FROM gitops_generations g
       JOIN gitops_applications a ON a.id = g.application_id
       WHERE a.stack_name = ? OR g.application_id = ?
       ORDER BY g.created_at DESC`,
    ).all(stackName, applicationId) as Array<{ id: string; commit_sha: string; secret_capability_json: string | null }>;

    // A generation is impacted only when removing this identity makes an input
    // that was decryptable before the removal undecryptable. A sibling
    // recipient on the same file keeps it decryptable, so it is not an impact.
    const all = new Set(this.listPublic(applicationId, stackName).map((identity) => identity.recipient));
    const after = new Set([...all].filter((candidate) => candidate !== recipient));

    const impacts: SopsIdentityImpact[] = [];
    for (const row of rows) {
      const cap = parseSecretCapabilityFromJson(row.secret_capability_json);
      if (!cap) continue;
      const affected = cap.inputs.length === 0
        ? cap.requiredRecipients.includes(recipient)
        : cap.inputs.some((input) => {
          const recipients = input.recipientIds ?? [];
          if (input.encryption !== 'sops-age' || recipients.length === 0) return false;
          const decryptableBefore = recipients.some((candidate) => all.has(candidate));
          const decryptableAfter = recipients.some((candidate) => after.has(candidate));
          return decryptableBefore && !decryptableAfter;
        });
      if (!affected) continue;
      impacts.push({
        generationId: row.id,
        commitSha: row.commit_sha,
        status: cap.ready ? 'ready' : (cap.failureClass ?? 'unknown'),
        requiredRecipients: cap.requiredRecipients,
      });
    }
    return impacts;
  }

  computeReadiness(args: {
    applicationId: string;
    stackName: string;
    policy: EncryptedSourcePolicy;
    inputs: Array<{ recipientIds?: string[]; encryption?: string }>;
  }): SopsIdentityReadiness {
    const identities = this.listPublic(args.applicationId, args.stackName);
    const known = new Set(identities.map((i) => i.recipient));
    const required = new Set<string>();
    const missing = new Set<string>();
    for (const input of args.inputs) {
      if (input.encryption !== 'sops-age') continue;
      const recipients = input.recipientIds ?? [];
      for (const recipient of recipients) required.add(recipient);
      // A file encrypted to several recipients is decryptable by any one of
      // them, so it counts as missing only when none is available.
      if (recipients.length > 0 && !recipients.some((recipient) => known.has(recipient))) {
        for (const recipient of recipients) missing.add(recipient);
      }
    }
    const missingRecipients = [...missing];
    return {
      identities,
      requiredRecipients: [...required],
      ready: missingRecipients.length === 0,
      failureClass: missingRecipients.length > 0 ? 'missing_key' : undefined,
      policy: args.policy,
    };
  }
}

export function getEncryptedSourcePolicy(stackName: string): EncryptedSourcePolicy {
  const row = DatabaseService.getInstance().getDb().prepare(
    'SELECT encrypted_source_policy FROM stack_git_sources WHERE stack_name = ?',
  ).get(stackName) as { encrypted_source_policy: string | null } | undefined;
  if (row?.encrypted_source_policy === 'require_encrypted') return 'require_encrypted';
  return 'allow_plaintext';
}

export function setEncryptedSourcePolicy(stackName: string, policy: EncryptedSourcePolicy): void {
  DatabaseService.getInstance().getDb().prepare(
    'UPDATE stack_git_sources SET encrypted_source_policy = ?, updated_at = ? WHERE stack_name = ?',
  ).run(policy, Date.now(), stackName);
}
