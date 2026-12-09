import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { importPublicKey, keyIdForPublicKey } from './crypto';
import type { OperatorKeyPin } from './types';

/**
 * This instance's identity as a node, and the pins of hub operator keys it
 * trusts.
 *
 * Both live on the node, in DATA_DIR, independent of the hub's registry id and
 * of the node's local row id. A Pilot keeps them across a delete and re-add
 * because they are files in its own volume, not rows in the hub database.
 */

const KEYRING_VERSION = 1;
const IDENTITY_VERSION = 1;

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
    ) {
      throw new Error('operator keyring holds a malformed pin');
    }
  }
  return parsed as StoredKeyring;
}

export class NodeOperatorKeyring {
  private static instance: NodeOperatorKeyring | null = null;
  private state: StoredKeyring | null = null;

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
   * The pinned key for a kid, or null.
   *
   * Never falls back to trying another key: an unknown or not-yet-active kid is
   * refused, which is what makes a retired key fail closed until rotation
   * reaches this node.
   */
  public getPin(kid: string, nowMs = Date.now()): OperatorKeyPin | null {
    const pin = this.load().keys.find((entry) => entry.kid === kid);
    if (!pin) return null;
    if (pin.activatedAt !== null && pin.activatedAt > nowMs) return null;
    return pin;
  }

  public hasPin(kid: string): boolean {
    return this.load().keys.some((entry) => entry.kid === kid);
  }

  public listPins(): OperatorKeyPin[] {
    return [...this.load().keys];
  }

  /**
   * Install a hub public key. Idempotent for the same kid and key; a differing
   * key under a known kid is a conflict and is refused rather than overwritten,
   * because that is either a hub re-key impersonating the old id or a corrupted
   * keyring.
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
      if (existing.activatedAt === null && pin.activatedAt !== null) {
        existing.activatedAt = pin.activatedAt;
        writeJson(keyringPath(), state);
      }
      return;
    }
    state.keys.push({
      kid: pin.kid,
      publicKeyPem: pin.publicKeyPem,
      hubInstanceId: pin.hubInstanceId,
      activatedAt: pin.activatedAt,
    });
    writeJson(keyringPath(), state);
  }

  /** Remove a pin, for the documented lost-key recovery path. */
  public remove(kid: string): void {
    const state = this.load();
    state.keys = state.keys.filter((entry) => entry.kid !== kid);
    writeJson(keyringPath(), state);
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
