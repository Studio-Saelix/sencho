import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { importPublicKey, keyIdForPublicKey } from './crypto';
import { OPERATOR_ASSERTION_SKEW_SECONDS, OPERATOR_ASSERTION_TTL_SECONDS } from './types';
import type { OperatorKeyPin } from './types';

/**
 * This instance's identity as a node, and the pins of hub operator keys it
 * trusts.
 *
 * Both live on the node, in DATA_DIR, independent of the hub's registry id and
 * of the node's local row id. A Pilot keeps them across a delete and re-add
 * because they are files in its own volume, not rows in the hub database.
 *
 * A pin can be retired. Retirement is terminal: a key is never un-retired. The
 * pin is kept for the assertion lifetime plus skew after the hub's retirement
 * time, so an assertion already minted before the retirement still completes,
 * and is refused after that bound.
 */

const KEYRING_VERSION = 1;
const IDENTITY_VERSION = 1;

/**
 * Retirement grace. The hub stops signing with a key when it is retired, so the
 * only assertions that can still exist were minted before that moment and carry
 * at most the fixed 60 second lifetime. The extra 30 second skew is the same
 * allowance verification applies to `exp`. After this window a retired key is
 * refused outright with `retired_key`.
 */
export const RETIRED_KEY_GRACE_MS = (OPERATOR_ASSERTION_TTL_SECONDS + OPERATOR_ASSERTION_SKEW_SECONDS) * 1000;

export type OperatorKeyPinState = 'ok' | 'unknown' | 'retired' | 'not_yet_active';

interface StoredKeyring {
  version: number;
  keys: OperatorKeyPin[];
}

interface StoredNodeIdentity {
  version: number;
  installationId: string;
  createdAt: number;
}

function dataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function operatorDir(dir = dataDir()): string {
  return path.join(dir, 'operator');
}

function keyringPath(dir = dataDir()): string {
  return path.join(operatorDir(dir), 'keyring.json');
}

/** The pin file this node reads, for the operator CLI and its output. */
export function operatorKeyringPath(dir = dataDir()): string {
  return keyringPath(dir);
}

function identityPath(dir = dataDir()): string {
  return path.join(operatorDir(dir), 'node-identity.json');
}

function writeJson(target: string, value: unknown): void {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(parent, 0o700);
  } catch {
    // Best effort on platforms without chmod.
  }
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Best effort.
  }
}

function parseKeyring(raw: string): StoredKeyring {
  const parsed = JSON.parse(raw) as Partial<StoredKeyring>;
  if (parsed.version !== KEYRING_VERSION || !Array.isArray(parsed.keys)) {
    throw new Error('operator keyring is not in a recognised shape');
  }
  for (const pin of parsed.keys) {
    if (
      typeof pin?.kid !== 'string'
      || typeof pin.publicKeyPem !== 'string'
      || typeof pin.hubInstanceId !== 'string'
      || (pin.activatedAt !== null && typeof pin.activatedAt !== 'number')
      || (pin.retiredAt !== undefined && pin.retiredAt !== null && typeof pin.retiredAt !== 'number')
    ) {
      throw new Error('operator keyring holds a malformed pin');
    }
    // Keyrings written before rollover support have no retirement marker.
    if (pin.retiredAt === undefined) pin.retiredAt = null;
  }
  return parsed as StoredKeyring;
}

export class NodeOperatorKeyring {
  private static instance: NodeOperatorKeyring | null = null;
  private state: StoredKeyring | null = null;
  /** Kids retired in memory whose keyring file has not been written yet. */
  private readonly unsaved = new Set<string>();

  public static getInstance(): NodeOperatorKeyring {
    if (!NodeOperatorKeyring.instance) NodeOperatorKeyring.instance = new NodeOperatorKeyring();
    return NodeOperatorKeyring.instance;
  }

  /** Test-only: forget the cached keyring so a new DATA_DIR is read. */
  public static resetForTest(): void {
    NodeOperatorKeyring.instance = null;
  }

  private load(): StoredKeyring {
    if (this.state) return this.state;
    const target = keyringPath();
    if (fs.existsSync(target)) {
      this.state = parseKeyring(fs.readFileSync(target, 'utf8'));
      return this.state;
    }
    this.state = { version: KEYRING_VERSION, keys: [] };
    return this.state;
  }

  /**
   * The state of a pin at a moment.
   *
   * A retired key is still usable for the assertion lifetime plus skew measured
   * from the hub's retirement time, so in-flight work completes on the
   * documented bound. After that it is `retired`, a named refusal, never a
   * fallback to another key.
   */
  public getPinState(kid: string, nowMs = Date.now()): OperatorKeyPinState {
    const pin = this.load().keys.find((entry) => entry.kid === kid);
    if (!pin) return 'unknown';
    if (pin.retiredAt !== null && pin.retiredAt !== undefined) {
      if (nowMs > pin.retiredAt + RETIRED_KEY_GRACE_MS) return 'retired';
    }
    if (pin.activatedAt !== null && pin.activatedAt > nowMs) return 'not_yet_active';
    return 'ok';
  }

  /**
   * The pinned key for a kid, or null.
   *
   * Never falls back to trying another key: an unknown, not-yet-active or
   * retired-past-its-grace kid is refused, which is what makes a retired key
   * fail closed until the node is re-enrolled or re-pinned.
   */
  public getPin(kid: string, nowMs = Date.now()): OperatorKeyPin | null {
    if (this.getPinState(kid, nowMs) !== 'ok') return null;
    return this.load().keys.find((entry) => entry.kid === kid) ?? null;
  }

  public hasPin(kid: string): boolean {
    return this.load().keys.some((entry) => entry.kid === kid);
  }

  /** Whether any pin is still trusted for a key the hub may sign with. */
  public hasTrustedPin(): boolean {
    return this.load().keys.some((entry) => entry.retiredAt === null || entry.retiredAt === undefined);
  }

  public listPins(): OperatorKeyPin[] {
    return [...this.load().keys];
  }

  /**
   * Mark a pin retired. Idempotent and terminal: a later delivery can never
   * make a retired key trusted again. Returns true when the pin changed.
   */
  public markRetired(kid: string, retiredAt: number): boolean {
    const state = this.load();
    const pin = state.keys.find((entry) => entry.kid === kid);
    if (!pin) return false;
    const alreadyRetired = pin.retiredAt !== null && pin.retiredAt !== undefined;
    // A retirement whose save failed stays in force in this process (fail
    // closed), but it is not reported as applied until it is saved: a repeat
    // delivery retries the save and only then reports the change.
    if (alreadyRetired && !this.unsaved.has(kid)) return false;
    if (!alreadyRetired) pin.retiredAt = retiredAt;
    this.unsaved.add(kid);
    writeJson(keyringPath(), state);
    this.unsaved.delete(kid);
    return true;
  }

  /**
   * Apply a verified keyring's key set: every pinned key of the same hub that
   * the payload no longer carries is retired at receipt time. A payload is
   * authoritative only after its signature verified, so this cannot be driven
   * by an unauthenticated frame. Pins from another hub instance are left alone.
   */
  public reconcileRetirement(
    hubInstanceId: string,
    trustedKids: ReadonlySet<string>,
    nowMs = Date.now(),
  ): number {
    let changed = 0;
    for (const pin of this.load().keys) {
      if (pin.hubInstanceId !== hubInstanceId) continue;
      if (pin.retiredAt !== null && pin.retiredAt !== undefined) continue;
      if (trustedKids.has(pin.kid)) continue;
      if (this.markRetired(pin.kid, nowMs)) changed += 1;
    }
    return changed;
  }

  /**
   * Install a hub public key. Idempotent for the same kid and key; a differing
   * key under a known kid is a conflict and is refused rather than overwritten,
   * because that is either a hub re-key impersonating the old id or a corrupted
   * keyring. A retired pin is never made trusted again.
   */
  public trust(pin: OperatorKeyPin): void {
    if (!pin.kid || !pin.hubInstanceId || !pin.publicKeyPem) {
      throw new Error('operator key pin is incomplete');
    }
    if (keyIdForPublicKey(importPublicKey(pin.publicKeyPem)) !== pin.kid) {
      throw new Error('operator key pin id does not match its public key');
    }
    const state = this.load();
    const existing = state.keys.find((entry) => entry.kid === pin.kid);
    if (existing) {
      if (existing.publicKeyPem !== pin.publicKeyPem || existing.hubInstanceId !== pin.hubInstanceId) {
        throw new Error('operator key pin conflicts with the stored key for this id');
      }
      let changed = false;
      if (existing.activatedAt === null && pin.activatedAt !== null) {
        existing.activatedAt = pin.activatedAt;
        changed = true;
      }
      // Retirement is terminal. A payload that names a retired key cannot
      // resurrect it, and a retirement marker on an incoming pin is applied.
      if ((existing.retiredAt === null || existing.retiredAt === undefined)
        && pin.retiredAt !== null && pin.retiredAt !== undefined) {
        existing.retiredAt = pin.retiredAt;
        changed = true;
      }
      if (changed) writeJson(keyringPath(), state);
      return;
    }
    state.keys.push({
      kid: pin.kid,
      publicKeyPem: pin.publicKeyPem,
      hubInstanceId: pin.hubInstanceId,
      activatedAt: pin.activatedAt,
      retiredAt: pin.retiredAt ?? null,
    });
    writeJson(keyringPath(), state);
  }

  /**
   * Remove one pin, for the documented lost-key recovery path.
   *
   * Removal is fail-closed and never a fallback: after it the key id verifies
   * nothing, and a node with no other trusted pin is unadministrable until a
   * key is pinned locally. It deletes exactly the named record: a retirement
   * stays terminal for every pin that remains, and no delivery can un-retire
   * one. Re-adding a removed key is a new local action, not a fallback.
   *
   * Returns true when the pin was present and is now gone.
   */
  public remove(kid: string): boolean {
    const state = this.load();
    const remaining = state.keys.filter((entry) => entry.kid !== kid);
    if (remaining.length === state.keys.length) return false;
    state.keys = remaining;
    writeJson(keyringPath(), state);
    return true;
  }

  /**
   * Remove every pin belonging to one hub instance, for a hub rebuild or a pin
   * installed from the wrong hub. Returns the number of pins removed.
   *
   * The same fail-closed rule as `remove` applies: nothing is substituted, and
   * removing the last trusted pin leaves the node unadministrable.
   */
  public removeInstance(hubInstanceId: string): number {
    const state = this.load();
    const remaining = state.keys.filter((entry) => entry.hubInstanceId !== hubInstanceId);
    const removed = state.keys.length - remaining.length;
    if (removed === 0) return 0;
    state.keys = remaining;
    writeJson(keyringPath(), state);
    return removed;
  }

  /** Test-only and recovery use: drop every pin. */
  public clear(): void {
    this.state = { version: KEYRING_VERSION, keys: [] };
    writeJson(keyringPath(), this.state);
  }
}

export class NodeInstallationIdentity {
  private static instance: NodeInstallationIdentity | null = null;
  private state: StoredNodeIdentity | null = null;

  public static getInstance(): NodeInstallationIdentity {
    if (!NodeInstallationIdentity.instance) NodeInstallationIdentity.instance = new NodeInstallationIdentity();
    return NodeInstallationIdentity.instance;
  }

  /** Test-only: forget the cached identity so a new DATA_DIR is read. */
  public static resetForTest(): void {
    NodeInstallationIdentity.instance = null;
  }

  private load(): StoredNodeIdentity {
    if (this.state) return this.state;
    const target = identityPath();
    if (fs.existsSync(target)) {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as Partial<StoredNodeIdentity>;
      if (parsed.version !== IDENTITY_VERSION || typeof parsed.installationId !== 'string' || !parsed.installationId) {
        throw new Error('node installation identity is not in a recognised shape');
      }
      this.state = parsed as StoredNodeIdentity;
      return this.state;
    }
    const now = Date.now();
    const file: StoredNodeIdentity = {
      version: IDENTITY_VERSION,
      installationId: crypto.randomUUID(),
      createdAt: now,
    };
    writeJson(identityPath(), file);
    this.state = file;
    return file;
  }

  /** The per-installation identity. Stable for the life of the node's data volume. */
  public getInstallationId(): string {
    return this.load().installationId;
  }
}
