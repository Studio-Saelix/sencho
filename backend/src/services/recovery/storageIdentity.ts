import { createHash, randomUUID } from 'crypto';
import path from 'path';
import type Docker from 'dockerode';
import { getRecoveryAuthorityId, recoveryDb } from './recoveryDb';
import { errorMessageForLog } from '../../utils/safeLog';
import { RecoveryError } from './redaction';
import type { StorageDependent, StorageIdentity, StorageKind } from './types';

/**
 * Durable storage identity: the one place that decides which bytes a recovery
 * point belongs to.
 *
 * The key is authority + owning engine + kind + canonical locator. A stack name
 * is never part of it (a rename keeps the identity), nor is a node's integer id
 * or display name (each node records its own storage; the hub refers to it by
 * authority). A volume recreated under the same name changes its generation
 * token, which opens a new generation linked to the old one, so coverage of the
 * old data never reads as coverage of the new.
 */

/** Docker's own volume-name grammar. Case-sensitive, so no case folding. */
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]+$/;

/** True for a name Docker accepts for a volume. Anything else never reaches the daemon. */
export function isDockerVolumeName(name: string): boolean {
  return typeof name === 'string' && VOLUME_NAME.test(name);
}

/**
 * Canonical form of a locator, or `invalid_request`. Normalizing doubled and
 * trailing slashes makes two spellings of one directory one identity; `..`
 * segments and the filesystem root are refused rather than normalized away, so
 * a traversal cannot become an identity. Symlinks are not resolved here: the
 * node-local adapter must pass the real path.
 */
export function canonicalizeLocator(kind: StorageKind, raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) {
    throw new RecoveryError('invalid_request');
  }
  if (kind === 'named_volume') {
    if (!isDockerVolumeName(raw)) throw new RecoveryError('invalid_request');
    return raw;
  }
  if (!path.posix.isAbsolute(raw) || raw.split('/').includes('..')) {
    throw new RecoveryError('invalid_request');
  }
  const normalized = path.posix.normalize(raw).replace(/\/+$/, '');
  if (normalized === '') throw new RecoveryError('invalid_request');
  return normalized;
}

export function deriveStorageKey(authorityId: string, ownerNodeKey: string, kind: StorageKind, locator: string): string {
  return createHash('sha256')
    .update(JSON.stringify([authorityId, ownerNodeKey, kind, locator]))
    .digest('hex');
}

/**
 * The owning engine's stable identity. Docker persists its engine id across
 * daemon restarts, and it changes when the node is rebuilt on a new engine,
 * which is exactly when storage on the old engine stops being this storage.
 */
export async function resolveOwnerNodeKey(docker: Pick<Docker, 'info'>): Promise<string> {
  let info: unknown;
  try {
    info = await docker.info();
  } catch (err) {
    console.warn('[Recovery] Could not read the Docker engine identity:', errorMessageForLog(err));
    throw new RecoveryError('identity_unknown');
  }
  const id = (info as { ID?: unknown } | null)?.ID;
  if (typeof id !== 'string' || id.trim() === '') throw new RecoveryError('identity_unknown');
  return `docker-engine:${id.trim()}`;
}

interface IdentityRow {
  id: string;
  authority_id: string;
  owner_node_key: string;
  kind: StorageKind;
  locator: string;
  storage_key: string;
  generation: number;
  generation_token: string;
  lineage_parent_id: string | null;
  state: 'current' | 'superseded';
  first_seen_at: number;
  last_seen_at: number;
}

function toIdentity(row: IdentityRow): StorageIdentity {
  return {
    id: row.id,
    authorityId: row.authority_id,
    ownerNodeKey: row.owner_node_key,
    kind: row.kind,
    locator: row.locator,
    storageKey: row.storage_key,
    generation: row.generation,
    generationToken: row.generation_token,
    lineageParentId: row.lineage_parent_id,
    state: row.state,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

export interface StorageObservation {
  ownerNodeKey: string;
  kind: StorageKind;
  locator: string;
  /** Adapter token that changes on every recreate (see `StorageIdentity.generationToken`). */
  generationToken: string;
  /** The complete set of stacks that reference this storage right now. */
  dependents: readonly StorageDependent[];
}

export class StorageIdentityStore {
  private static instance: StorageIdentityStore;

  static getInstance(): StorageIdentityStore {
    if (!StorageIdentityStore.instance) StorageIdentityStore.instance = new StorageIdentityStore();
    return StorageIdentityStore.instance;
  }

  /**
   * Record that a storage root exists now, with its current dependents, and
   * return its identity. Same key and token: the existing generation. Same key,
   * new token: the old generation is superseded and a new one is linked to it.
   * The dependent set is replaced as a whole, so a stack that stopped using the
   * storage stops being a dependent.
   *
   * A token that belongs to a superseded generation is a stale observation (an
   * inspect taken before the recreate, written after it). It is refused as
   * `identity_unknown` and changes nothing, so it can neither roll the current
   * generation back nor replace the dependents with an old view.
   */
  observe(observation: StorageObservation, now = Date.now()): StorageIdentity {
    const token = typeof observation.generationToken === 'string' ? observation.generationToken.trim() : '';
    if (token === '' || observation.ownerNodeKey.trim() === '') throw new RecoveryError('identity_unknown');
    const locator = canonicalizeLocator(observation.kind, observation.locator);
    const authorityId = getRecoveryAuthorityId();
    const storageKey = deriveStorageKey(authorityId, observation.ownerNodeKey, observation.kind, locator);
    const db = recoveryDb();

    return db.transaction((): StorageIdentity => {
      const current = db.prepare(
        "SELECT * FROM recovery_storage_identities WHERE storage_key = ? AND state = 'current'",
      ).get(storageKey) as IdentityRow | undefined;

      let id: string;
      if (current && current.generation_token === token) {
        db.prepare('UPDATE recovery_storage_identities SET last_seen_at = ? WHERE id = ?').run(now, current.id);
        id = current.id;
      } else {
        const seenBefore = db.prepare(
          'SELECT 1 FROM recovery_storage_identities WHERE storage_key = ? AND generation_token = ?',
        ).get(storageKey, token);
        if (seenBefore) throw new RecoveryError('identity_unknown');
        if (current) {
          db.prepare("UPDATE recovery_storage_identities SET state = 'superseded' WHERE id = ?").run(current.id);
        }
        const latest = db.prepare(
          'SELECT MAX(generation) AS g FROM recovery_storage_identities WHERE storage_key = ?',
        ).get(storageKey) as { g: number | null };
        id = randomUUID();
        db.prepare(`
          INSERT INTO recovery_storage_identities
            (id, authority_id, owner_node_key, kind, locator, storage_key, generation,
             generation_token, lineage_parent_id, state, first_seen_at, last_seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?)
        `).run(
          id, authorityId, observation.ownerNodeKey, observation.kind, locator, storageKey,
          (latest.g ?? 0) + 1, token, current?.id ?? null, now, now,
        );
      }
      this.replaceDependents(storageKey, observation.dependents, now);
      return toIdentity(db.prepare('SELECT * FROM recovery_storage_identities WHERE id = ?').get(id) as IdentityRow);
    })();
  }

  getById(id: string): StorageIdentity | null {
    const row = recoveryDb().prepare('SELECT * FROM recovery_storage_identities WHERE id = ?').get(id) as IdentityRow | undefined;
    return row ? toIdentity(row) : null;
  }

  getCurrent(storageKey: string): StorageIdentity | null {
    const row = recoveryDb().prepare(
      "SELECT * FROM recovery_storage_identities WHERE storage_key = ? AND state = 'current'",
    ).get(storageKey) as IdentityRow | undefined;
    return row ? toIdentity(row) : null;
  }

  /**
   * The current identity of this engine and kind whose generation token is
   * `token`, under any locator. A host directory reached by two host spellings
   * (a host symlink, a second mount of the Sencho container) has one token, so
   * the second spelling resolves to the identity the first one created: one
   * lock, one set of points, one dependent set.
   */
  listCurrentByGenerationToken(ownerNodeKey: string, kind: StorageKind, token: string, limit: number): StorageIdentity[] {
    const rows = recoveryDb().prepare(`
      SELECT * FROM recovery_storage_identities
      WHERE authority_id = ? AND owner_node_key = ? AND kind = ? AND generation_token = ? AND state = 'current'
      ORDER BY first_seen_at LIMIT ?
    `).all(getRecoveryAuthorityId(), ownerNodeKey, kind, token, limit) as IdentityRow[];
    return rows.map(toIdentity);
  }

  /** Every current identity of a kind on this engine, for a node-wide listing. */
  listCurrent(ownerNodeKey: string, kind: StorageKind): StorageIdentity[] {
    const rows = recoveryDb().prepare(`
      SELECT * FROM recovery_storage_identities
      WHERE authority_id = ? AND owner_node_key = ? AND kind = ? AND state = 'current'
      ORDER BY locator
    `).all(getRecoveryAuthorityId(), ownerNodeKey, kind) as IdentityRow[];
    return rows.map(toIdentity);
  }

  /** Every generation of a key, oldest first. */
  listGenerations(storageKey: string): StorageIdentity[] {
    const rows = recoveryDb().prepare(
      'SELECT * FROM recovery_storage_identities WHERE storage_key = ? ORDER BY generation',
    ).all(storageKey) as IdentityRow[];
    return rows.map(toIdentity);
  }

  listDependents(storageKey: string): StorageDependent[] {
    const rows = recoveryDb().prepare(
      'SELECT stack_name, service_name FROM recovery_storage_dependents WHERE storage_key = ? ORDER BY stack_name, service_name',
    ).all(storageKey) as Array<{ stack_name: string; service_name: string }>;
    return rows.map((r) => ({ stackName: r.stack_name, serviceName: r.service_name === '' ? null : r.service_name }));
  }

  /**
   * Forget every recorded dependency of a stack that no longer exists. A shared
   * storage keeps its other stacks' rows: only `stack_name = ?` is deleted. The
   * points, holds, identities and restore intents are evidence and stay.
   */
  removeDependentsForStack(stackName: string): number {
    const result = recoveryDb()
      .prepare('DELETE FROM recovery_storage_dependents WHERE stack_name = ?')
      .run(stackName);
    return Number(result.changes);
  }

  /** Every stack recorded for a volume without a service: as declaring it, not through a container. */
  listVolumeDeclarations(): Array<{ storageKey: string; volumeName: string; stackName: string }> {
    const rows = recoveryDb().prepare(`
      SELECT DISTINCT d.storage_key, i.locator, d.stack_name
      FROM recovery_storage_dependents d
      JOIN recovery_storage_identities i ON i.storage_key = d.storage_key
      WHERE d.service_name = '' AND i.kind = 'named_volume'
    `).all() as Array<{ storage_key: string; locator: string; stack_name: string }>;
    return rows.map((r) => ({ storageKey: r.storage_key, volumeName: r.locator, stackName: r.stack_name }));
  }

  /** Forget that a stack declares a storage. A row written from one of its containers stays. */
  removeDeclaration(storageKey: string, stackName: string): void {
    recoveryDb()
      .prepare("DELETE FROM recovery_storage_dependents WHERE storage_key = ? AND stack_name = ? AND service_name = ''")
      .run(storageKey, stackName);
  }

  private replaceDependents(storageKey: string, dependents: readonly StorageDependent[], now: number): void {
    const db = recoveryDb();
    db.prepare('DELETE FROM recovery_storage_dependents WHERE storage_key = ?').run(storageKey);
    const insert = db.prepare(`
      INSERT INTO recovery_storage_dependents (storage_key, stack_name, service_name, observed_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (storage_key, stack_name, service_name) DO NOTHING
    `);
    for (const dependent of dependents) {
      if (typeof dependent.stackName !== 'string' || dependent.stackName === '') {
        throw new RecoveryError('invalid_request');
      }
      insert.run(storageKey, dependent.stackName, dependent.serviceName ?? '', now);
    }
  }
}
