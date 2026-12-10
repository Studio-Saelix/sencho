import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CryptoService } from '../CryptoService';
import {
  base64UrlEncode,
  fingerprintForPublicKey,
  generateHubKey,
  importPublicKey,
  keyIdForPublicKey,
  operatorRetirementBytes,
  sha256Hex,
  signEd25519,
} from './crypto';

/**
 * The hub's operator-signing keypair store.
 *
 * Generated at first boot, one Ed25519 key, private key encrypted at rest with
 * the instance data key (`CryptoService`). The file lives in DATA_DIR beside
 * the encryption key, outside `global_settings` and outside every setting a
 * remote administrator can rewrite. No route returns it; the only public value
 * is the fingerprint, which is not a secret.
 *
 * A rollover keeps the previous key in the same store so an already-pinned node
 * can verify the keyring with its pin, install the new key, and then verify a
 * handshake signed by the new active key. Retirement removes a key from future
 * signing and from the keyring payload; the retired public key is kept so an
 * admin listing can still explain what happened.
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
  /**
   * One-time proof, signed by this key as it was retired. It lets a node whose
   * only pin is this key learn that the key is retired even though the keyring
   * it receives is signed by a key it does not trust yet. A retired key never
   * produces another signature.
   */
  retirementSignature: string | null;
}

interface StoredHubKeyFile {
  version: number;
  instanceId: string;
  activeKid: string;
  keys: StoredHubKey[];
}

/**
 * The trusted key set as the hub last recorded it: a stable, order-independent
 * identity (a hash of the sorted non-retired key ids) plus the ids themselves
 * so a warning can name what changed. A retired key is not part of it, so a
 * restore that brings one back changes the identity.
 */
export interface HubOperatorKeySet {
  hash: string;
  kids: string[];
}

export function hubOperatorKeySet(
  keys: ReadonlyArray<{ kid: string; retiredAt: number | null }>,
): HubOperatorKeySet {
  const kids = keys
    .filter((key) => key.retiredAt === null)
    .map((key) => key.kid)
    .sort();
  return { hash: sha256Hex(kids.join('\n')), kids };
}

export interface HubKeyPublic {
  instanceId: string;
  kid: string;
  publicKeyPem: string;
  fingerprint: string;
  activatedAt: number;
  retiredAt: number | null;
}

export interface HubKeyRetirementNotice {
  kid: string;
  retiredAt: number;
  signature: string;
}

export interface HubKeySigningMaterial {
  kid: string;
  /** Used only by the assertion signer. Never logged, serialised or returned by a route. */
  privateKeyPem: string;
}

export type HubOperatorKeyErrorCode = 'unknown_key' | 'active_key' | 'last_trusted_key';

export class HubOperatorKeyError extends Error {
  constructor(public readonly code: HubOperatorKeyErrorCode, message: string) {
    super(message);
    this.name = 'HubOperatorKeyError';
  }
}

export type HubOperatorKeyStoreErrorCode =
  | 'HUB_OPERATOR_KEY_STORE_CORRUPT'
  | 'HUB_OPERATOR_KEY_STORE_UNDECRYPTABLE';

/**
 * A store that exists but cannot be read or decrypted. Startup turns this into
 * a fatal, named refusal: regenerating over a store that already exists would
 * silently replace the hub's signing identity and invalidate every node pin.
 */
export class HubOperatorKeyStoreError extends Error {
  constructor(public readonly code: HubOperatorKeyStoreErrorCode, message: string) {
    super(message);
    this.name = 'HubOperatorKeyStoreError';
  }
}

function dataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function storePath(dir = dataDir()): string {
  return path.join(dir, DIR_NAME, FILE_NAME);
}

function corruptStoreMessage(target: string, reason: string): string {
  return `HUB_OPERATOR_KEY_STORE_CORRUPT: ${target} is corrupt or not a recognised hub operator key store (${reason}). The file was not modified. Restore hub-key.json together with the encryption.key that encrypted it, or move the store aside to generate a new key and re-pin every node.`;
}

function undecryptableStoreMessage(target: string): string {
  return `HUB_OPERATOR_KEY_STORE_UNDECRYPTABLE: ${target} cannot be decrypted with this instance's encryption.key. The file was not modified. Restore hub-key.json together with the encryption.key that encrypted it, or move the store aside to generate a new key and re-pin every node.`;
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
      || key.privateKeyEnc.length === 0
      || typeof key.createdAt !== 'number'
      || typeof key.activatedAt !== 'number'
      || (key.retiredAt !== undefined && key.retiredAt !== null && typeof key.retiredAt !== 'number')
      || (key.retirementSignature !== undefined
        && key.retirementSignature !== null
        && typeof key.retirementSignature !== 'string')
    ) {
      throw new Error('hub operator key store holds a malformed key');
    }
    // A store written before rollover support has no retirement fields. Keep
    // the same store version so an older binary can still read it, and
    // normalise the rows the rest of the service handles.
    if (key.retiredAt === undefined) key.retiredAt = null;
    if (key.retirementSignature === undefined) key.retirementSignature = null;
  }
  const file = parsed as StoredHubKeyFile;
  if (!file.keys.some((key) => key.kid === file.activeKid)) {
    throw new Error('hub operator key store has no active key');
  }
  const active = file.keys.find((key) => key.kid === file.activeKid)!;
  if (active.retiredAt !== null) {
    throw new Error('hub operator key store has a retired active key');
  }
  return file;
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

  /**
   * Whether a key store already exists. Read-only commands use this so they
   * never generate a first key in a directory that was not a hub.
   */
  public storeExists(): boolean {
    return this.state !== null || fs.existsSync(storePath());
  }

  private load(): StoredHubKeyFile {
    if (this.state) return this.state;
    const target = storePath();
    if (fs.existsSync(target)) {
      let raw: string;
      try {
        raw = fs.readFileSync(target, 'utf8');
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'the file could not be read';
        throw new HubOperatorKeyStoreError('HUB_OPERATOR_KEY_STORE_CORRUPT', corruptStoreMessage(target, reason));
      }
      try {
        this.state = parseStore(raw);
      } catch (error) {
        // A JSON parse error can quote part of the file, so only the shape
        // category is carried into the message. The parseStore messages are
        // our own fixed strings and safe to pass through.
        const reason = error instanceof SyntaxError
          ? 'the file is not valid JSON'
          : error instanceof Error && error.message
            ? error.message
            : 'the file is not in a recognised shape';
        throw new HubOperatorKeyStoreError('HUB_OPERATOR_KEY_STORE_CORRUPT', corruptStoreMessage(target, reason));
      }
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
        retirementSignature: null,
      }],
    };
    writeStore(file);
    this.state = file;
    return file;
  }

  /**
   * Prove the store is usable before the server accepts traffic. `load` refuses
   * to rewrite an existing file, so a corrupt store is never regenerated over.
   * Every trusted key must decrypt with the instance data key; a retired key is
   * kept only as evidence and is never used to sign again.
   */
  public validateAtStartup(): void {
    const state = this.load();
    for (const key of state.keys) {
      // A stored public key must derive the id recorded beside it. Otherwise a
      // substituted-but-valid PEM would boot and serve a key that no node can
      // pin, which is a corrupt store, not a working one. The check reads only;
      // the file is never rewritten.
      if (!HubOperatorKeyService.matchesKid(key.publicKeyPem, key.kid)) {
        throw new HubOperatorKeyStoreError(
          'HUB_OPERATOR_KEY_STORE_CORRUPT',
          corruptStoreMessage(
            storePath(),
            `the stored public key for ${key.kid} does not derive that key id`,
          ),
        );
      }
      if (key.retiredAt !== null) continue;
      try {
        CryptoService.getInstance().decrypt(key.privateKeyEnc);
      } catch {
        throw new HubOperatorKeyStoreError(
          'HUB_OPERATOR_KEY_STORE_UNDECRYPTABLE',
          undecryptableStoreMessage(storePath()),
        );
      }
    }
  }

  private publicFor(stored: StoredHubKey, instanceId: string): HubKeyPublic {
    return {
      instanceId,
      kid: stored.kid,
      publicKeyPem: stored.publicKeyPem,
      fingerprint: fingerprintForPublicKey(importPublicKey(stored.publicKeyPem)),
      activatedAt: stored.activatedAt,
      retiredAt: stored.retiredAt,
    };
  }

  public getInstanceId(): string {
    return this.load().instanceId;
  }

  public getActiveKeyId(): string {
    return this.load().activeKid;
  }

  /**
   * The trusted (non-retired) key set, with a stable order-independent identity.
   * Startup compares it with the set the last boot recorded so a restore that
   * brings back a retired key is detected even when the active id is unchanged.
   */
  public getTrustedKeySet(): HubOperatorKeySet {
    return hubOperatorKeySet(this.load().keys);
  }

  /** The active public key, safe to hand to an enrollment payload or a node UI. */
  public getActivePublicKey(): HubKeyPublic {
    const state = this.load();
    const stored = state.keys.find((key) => key.kid === state.activeKid);
    if (!stored) throw new Error('hub operator key store lost its active key');
    return this.publicFor(stored, state.instanceId);
  }

  /**
   * Every trusted public key, for distribution. Retired keys are excluded: a
   * node must not install one, and a keyring signed by one would contradict the
   * retirement. Never includes a private key.
   */
  public listPublicKeys(): HubKeyPublic[] {
    const state = this.load();
    return state.keys
      .filter((stored) => stored.retiredAt === null)
      .map((stored) => this.publicFor(stored, state.instanceId));
  }

  /** Every public key including retired ones, for a local admin listing only. */
  public listAllPublicKeys(): HubKeyPublic[] {
    const state = this.load();
    return state.keys.map((stored) => this.publicFor(stored, state.instanceId));
  }

  public getFingerprint(kid?: string): string {
    if (!kid || kid === this.getActiveKeyId()) return this.getActivePublicKey().fingerprint;
    const state = this.load();
    const stored = state.keys.find((key) => key.kid === kid);
    if (!stored) throw new Error('unknown hub operator key id');
    return fingerprintForPublicKey(importPublicKey(stored.publicKeyPem));
  }

  /**
   * Generate a new key and make it active. Older trusted keys stay in the store
   * so a node pinned to one of them can verify the keyring that carries the new
   * key, and so the keyring can still be signed by a key those nodes trust.
   */
  public rotate(now = Date.now()): HubKeyPublic {
    const state = this.load();
    let generated = generateHubKey();
    while (state.keys.some((key) => key.kid === generated.kid)) generated = generateHubKey();
    const stored: StoredHubKey = {
      kid: generated.kid,
      publicKeyPem: generated.publicKeyPem,
      privateKeyEnc: CryptoService.getInstance().encrypt(generated.privateKeyPem),
      createdAt: now,
      activatedAt: now,
      retiredAt: null,
      retirementSignature: null,
    };
    state.keys.push(stored);
    state.activeKid = stored.kid;
    writeStore(state);
    this.state = state;
    return this.publicFor(stored, state.instanceId);
  }

  /**
   * Retire a non-active key. It stops signing immediately, and a later keyring
   * payload omits it. The active key can never be retired, so the store always
   * keeps at least one trusted key.
   */
  public retire(kid: string, now = Date.now()): HubKeyPublic {
    const state = this.load();
    const stored = state.keys.find((key) => key.kid === kid);
    if (!stored) throw new HubOperatorKeyError('unknown_key', 'unknown hub operator key id');
    if (state.activeKid === kid) {
      throw new HubOperatorKeyError('active_key', 'the active hub operator key cannot be retired');
    }
    if (stored.retiredAt !== null) return this.publicFor(stored, state.instanceId);
    const trusted = state.keys.filter((key) => key.retiredAt === null);
    if (trusted.length <= 1) {
      throw new HubOperatorKeyError('last_trusted_key', 'the last trusted hub operator key cannot be retired');
    }
    const retirementSignature = base64UrlEncode(signEd25519(
      operatorRetirementBytes(state.instanceId, kid, now),
      CryptoService.getInstance().decrypt(stored.privateKeyEnc),
    ));
    stored.retiredAt = now;
    stored.retirementSignature = retirementSignature;
    writeStore(state);
    this.state = state;
    return this.publicFor(stored, state.instanceId);
  }

  /**
   * One-time retirement proofs for the keys this hub has retired. Each proof is
   * signed by the key it retires, so a node that pins only that key can still
   * learn the retirement from an otherwise unverifiable keyring payload.
   */
  public getRetirementNotices(): HubKeyRetirementNotice[] {
    const state = this.load();
    return state.keys
      .filter((key) => key.retiredAt !== null && typeof key.retirementSignature === 'string')
      .map((key) => ({
        kid: key.kid,
        retiredAt: key.retiredAt as number,
        signature: key.retirementSignature as string,
      }));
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
   * Every trusted signing material, for keyring distribution. A retired key is
   * never included: it must not sign an assertion, a keyring or a handshake
   * after retirement. The one-time retirement proof is created during `retire`.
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

  /** Whether a key id is present and still trusted for signing. */
  public isTrustedKeyId(kid: string): boolean {
    return this.load().keys.some((key) => key.kid === kid && key.retiredAt === null);
  }

  /** Whether the store holds this key id at all, including a retired one. */
  public isKnownKeyId(kid: string): boolean {
    return this.load().keys.some((key) => key.kid === kid);
  }

  /** Verify a stored public key derives its recorded id. Startup uses this to refuse a substituted key. */
  public static matchesKid(publicKeyPem: string, kid: string): boolean {
    try {
      return keyIdForPublicKey(importPublicKey(publicKeyPem)) === kid;
    } catch {
      return false;
    }
  }
}
