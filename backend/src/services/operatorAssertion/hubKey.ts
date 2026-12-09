import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CryptoService } from '../CryptoService';
import {
  fingerprintForPublicKey,
  generateHubKey,
  importPublicKey,
  keyIdForPublicKey,
} from './crypto';

/**
 * The hub's operator-signing keypair.
 *
 * Generated at first boot, one Ed25519 key, private key encrypted at rest with
 * the instance data key (`CryptoService`). The file lives in DATA_DIR beside
 * the encryption key, outside `global_settings` and outside every setting a
 * remote administrator can rewrite. No route returns it; the only public value
 * is the fingerprint, which is not a secret.
 */

const STORE_VERSION = 1;
const DIR_NAME = 'operator';
const FILE_NAME = 'hub-key.json';

interface StoredHubKey {
  kid: string;
  publicKeyPem: string;
  privateKeyEnc: string;
  createdAt: number;
  activatedAt: number;
  retiredAt: number | null;
}

interface StoredHubKeyFile {
  version: number;
  instanceId: string;
  activeKid: string;
  keys: StoredHubKey[];
}

export interface HubKeyPublic {
  instanceId: string;
  kid: string;
  publicKeyPem: string;
  fingerprint: string;
  activatedAt: number;
}

export interface HubKeySigningMaterial {
  kid: string;
  /** Used only by the assertion signer. Never logged, serialised or returned by a route. */
  privateKeyPem: string;
}

function dataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function storePath(dir = dataDir()): string {
  return path.join(dir, DIR_NAME, FILE_NAME);
}

function writeStore(file: StoredHubKeyFile, dir = dataDir()): void {
  const target = storePath(dir);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(parent, 0o700);
  } catch {
    // Windows and some filesystems do not support chmod; the file mode below is best-effort too.
  }
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Best effort, as above.
  }
}

function parseStore(raw: string): StoredHubKeyFile {
  const parsed = JSON.parse(raw) as Partial<StoredHubKeyFile>;
  if (
    parsed.version !== STORE_VERSION
    || typeof parsed.instanceId !== 'string'
    || parsed.instanceId.length === 0
    || typeof parsed.activeKid !== 'string'
    || !Array.isArray(parsed.keys)
    || parsed.keys.length === 0
  ) {
    throw new Error('hub operator key store is not in a recognised shape');
  }
  for (const key of parsed.keys) {
    if (
      typeof key?.kid !== 'string'
      || typeof key.publicKeyPem !== 'string'
      || typeof key.privateKeyEnc !== 'string'
      || typeof key.createdAt !== 'number'
      || typeof key.activatedAt !== 'number'
    ) {
      throw new Error('hub operator key store holds a malformed key');
    }
  }
  if (!parsed.keys.some((key) => key.kid === parsed.activeKid)) {
    throw new Error('hub operator key store has no active key');
  }
  return parsed as StoredHubKeyFile;
}

export class HubOperatorKeyService {
  private static instance: HubOperatorKeyService | null = null;
  private state: StoredHubKeyFile | null = null;

  public static getInstance(): HubOperatorKeyService {
    if (!HubOperatorKeyService.instance) HubOperatorKeyService.instance = new HubOperatorKeyService();
    return HubOperatorKeyService.instance;
  }

  /** Test-only: forget the cached store so a new DATA_DIR is read. */
  public static resetForTest(): void {
    HubOperatorKeyService.instance = null;
  }

  private load(): StoredHubKeyFile {
    if (this.state) return this.state;
    const target = storePath();
    if (fs.existsSync(target)) {
      this.state = parseStore(fs.readFileSync(target, 'utf8'));
      return this.state;
    }

    const generated = generateHubKey();
    const now = Date.now();
    const file: StoredHubKeyFile = {
      version: STORE_VERSION,
      // A hub instance id independent of the licensing instance id: one is a
      // commercial identifier, the other an assertion issuer, and a remote
      // administrator must never be able to rewrite the latter.
      instanceId: crypto.randomUUID(),
      activeKid: generated.kid,
      keys: [{
        kid: generated.kid,
        publicKeyPem: generated.publicKeyPem,
        privateKeyEnc: CryptoService.getInstance().encrypt(generated.privateKeyPem),
        createdAt: now,
        activatedAt: now,
        retiredAt: null,
      }],
    };
    writeStore(file);
    this.state = file;
    return file;
  }

  public getInstanceId(): string {
    return this.load().instanceId;
  }

  public getActiveKeyId(): string {
    return this.load().activeKid;
  }

  /** The active public key, safe to hand to an enrollment payload or a node UI. */
  public getActivePublicKey(): HubKeyPublic {
    const state = this.load();
    const stored = state.keys.find((key) => key.kid === state.activeKid);
    if (!stored) throw new Error('hub operator key store lost its active key');
    return {
      instanceId: state.instanceId,
      kid: stored.kid,
      publicKeyPem: stored.publicKeyPem,
      fingerprint: fingerprintForPublicKey(importPublicKey(stored.publicKeyPem)),
      activatedAt: stored.activatedAt,
    };
  }

  /** Every public key a node may need, for distribution. Never includes a private key. */
  public listPublicKeys(): HubKeyPublic[] {
    const state = this.load();
    return state.keys.map((stored) => ({
      instanceId: state.instanceId,
      kid: stored.kid,
      publicKeyPem: stored.publicKeyPem,
      fingerprint: fingerprintForPublicKey(importPublicKey(stored.publicKeyPem)),
      activatedAt: stored.activatedAt,
    }));
  }

  public getFingerprint(kid?: string): string {
    if (!kid || kid === this.getActiveKeyId()) return this.getActivePublicKey().fingerprint;
    const state = this.load();
    const stored = state.keys.find((key) => key.kid === kid);
    if (!stored) throw new Error('unknown hub operator key id');
    return fingerprintForPublicKey(importPublicKey(stored.publicKeyPem));
  }

  /**
   * Add a fresh active key and keep the previous one for its overlap window.
   * Rotation distribution belongs to the second slice; this is the storage
   * primitive it uses.
   */
  public rotate(): HubKeyPublic {
    const state = this.load();
    const generated = generateHubKey();
    const now = Date.now();
    state.keys.push({
      kid: generated.kid,
      publicKeyPem: generated.publicKeyPem,
      privateKeyEnc: CryptoService.getInstance().encrypt(generated.privateKeyPem),
      createdAt: now,
      activatedAt: now,
      retiredAt: null,
    });
    state.activeKid = generated.kid;
    writeStore(state);
    return this.getActivePublicKey();
  }

  /** Retire a key. The active key cannot be retired. */
  public retire(kid: string): void {
    const state = this.load();
    if (kid === state.activeKid) throw new Error('cannot retire the active hub operator key');
    const stored = state.keys.find((key) => key.kid === kid);
    if (!stored) throw new Error('unknown hub operator key id');
    stored.retiredAt = Date.now();
    writeStore(state);
  }

  /**
   * The active signing material. Only the assertion signer calls this; the value
   * must never be logged, stored elsewhere, or sent in a response.
   */
  public getSigningMaterial(): HubKeySigningMaterial {
    const state = this.load();
    const stored = state.keys.find((key) => key.kid === state.activeKid);
    if (!stored) throw new Error('hub operator key store lost its active key');
    return {
      kid: stored.kid,
      privateKeyPem: CryptoService.getInstance().decrypt(stored.privateKeyEnc),
    };
  }

  /**
   * Every non-retired signing material, for keyring distribution during a
   * rotation. The assertion signer still uses only the active key; this is for
   * the envelope a node verifies against the key it already trusts.
   */
  public getSigningMaterials(): HubKeySigningMaterial[] {
    const state = this.load();
    return state.keys
      .filter((key) => key.retiredAt === null)
      .map((key) => ({
        kid: key.kid,
        privateKeyPem: CryptoService.getInstance().decrypt(key.privateKeyEnc),
      }));
  }

  /** Verify a stored public key still derives its recorded id. Used by the loader's callers in tests. */
  public static matchesKid(publicKeyPem: string, kid: string): boolean {
    try {
      return keyIdForPublicKey(importPublicKey(publicKeyPem)) === kid;
    } catch {
      return false;
    }
  }
}
