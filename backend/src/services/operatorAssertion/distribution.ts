import {
  base64UrlDecode,
  base64UrlEncode,
  fingerprintForPublicKey,
  importPublicKey,
  keyIdForPublicKey,
  operatorRetirementBytes,
  signEd25519,
  verifyEd25519,
} from './crypto';
import crypto from 'crypto';
import { HubOperatorKeyService, type HubKeyRetirementNotice } from './hubKey';
import { NodeOperatorKeyring } from './nodeIdentity';
import type { OperatorKeyPin } from './types';
import type { ControlFrame } from '../../pilot/protocol';

/**
 * Hub public-key distribution over the authenticated Pilot tunnel.
 *
 * The payload carries every pin a node may need and is signed by a currently
 * trusted key. A retry is idempotent. A node that already holds pins refuses a
 * payload signed by a key it does not trust, so a compromised agent cannot
 * inject a key: the agent only forwards bytes, and the node verifies them.
 *
 * First use (an empty keyring) is the one honest exception: there is no
 * previously trusted key to sign with, so the payload is verified against the
 * key it names over the credential-authenticated tunnel. That is also what the
 * enrollment payload covers for a new node, so the exception is a recovery path,
 * not the normal one.
 */

export interface OperatorKeyringEntry {
  kid: string;
  publicKeyPem: string;
  hubInstanceId: string;
  activatedAt: number;
}

export interface OperatorKeyringPayload {
  type: 'operator-keyring';
  instanceId: string;
  keys: OperatorKeyringEntry[];
  /** One signature per trusted key, all over the same canonical bytes. */
  signatures: Array<{ kid: string; signature: string }>;
  /**
   * One-time retirement proofs, each signed by the key it retires. Optional so
   * an older hub payload stays exactly compatible, and an older agent ignores
   * it. Retired keys are not in `keys`: they are never installed, trusted for a
   * handshake, or allowed to sign a keyring.
   */
  retired?: HubKeyRetirementNotice[];
}

function canonicalEntries(entries: OperatorKeyringEntry[]): OperatorKeyringEntry[] {
  return [...entries]
    .sort((a, b) => a.kid.localeCompare(b.kid))
    .map((entry) => ({
      kid: entry.kid,
      publicKeyPem: entry.publicKeyPem,
      hubInstanceId: entry.hubInstanceId,
      activatedAt: entry.activatedAt,
    }));
}

/** The exact bytes signed and verified. Sorting makes wire order irrelevant. */
export function canonicalKeyringBytes(entries: OperatorKeyringEntry[]): string {
  return JSON.stringify(canonicalEntries(entries));
}

/** Build the payload the hub sends at tunnel connect and after a rotation. */
export function buildOperatorKeyringPayload(): OperatorKeyringPayload {
  const hub = HubOperatorKeyService.getInstance();
  const keys = canonicalEntries(hub.listPublicKeys().map((key) => ({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: key.activatedAt,
  })));
  const material = hub.getSigningMaterials();
  const canonical = canonicalKeyringBytes(keys);
  const signatures = material.map((entry) => ({
    kid: entry.kid,
    signature: base64UrlEncode(signEd25519(canonical, entry.privateKeyPem)),
  }));
  const retired = hub.getRetirementNotices();
  return {
    type: 'operator-keyring',
    instanceId: hub.getInstanceId(),
    keys,
    signatures,
    ...(retired.length > 0 ? { retired } : {}),
  };
}

/** A `ctrl` frame carrying the payload. */
export function buildOperatorKeyringFrame(): ControlFrame {
  return { t: 'ctrl', op: 'operator_keyring', payload: buildOperatorKeyringPayload() as unknown as Record<string, unknown> };
}

export interface OperatorHandshakePayload {
  type: 'operator-handshake';
  nonce: string;
  kid: string;
  signature: string;
}

export type OperatorHandshakeResult =
  | { ok: true }
  | { ok: false; reason: 'malformed' | 'unknown_key' | 'retired_key' | 'bad_signature' };

/** The exact bytes the hub signs to prove possession at the tunnel handshake. */
export function operatorHandshakeBytes(nonce: string, kid: string): string {
  return `sencho-operator-handshake\n${kid}\n${nonce}`;
}

/**
 * The hub signs a fresh nonce with its active key. The agent verifies it
 * against a key it already pinned, which is the proof that matters on a
 * non-confidential Pilot transport.
 */
export function buildOperatorHandshake(
  nonce = crypto.randomBytes(32).toString('base64url'),
): OperatorHandshakePayload {
  const material = HubOperatorKeyService.getInstance().getSigningMaterial();
  return {
    type: 'operator-handshake',
    nonce,
    kid: material.kid,
    signature: base64UrlEncode(signEd25519(operatorHandshakeBytes(nonce, material.kid), material.privateKeyPem)),
  };
}

export function buildOperatorHandshakeFrame(): ControlFrame {
  return { t: 'ctrl', op: 'operator_handshake', payload: buildOperatorHandshake() as unknown as Record<string, unknown> };
}

export function verifyOperatorHandshake(payload: unknown, nowMs = Date.now()): OperatorHandshakeResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'malformed' };
  }
  const candidate = payload as Partial<OperatorHandshakePayload>;
  if (
    candidate.type !== 'operator-handshake'
    || typeof candidate.nonce !== 'string'
    || candidate.nonce.length < 16
    || candidate.nonce.length > 128
    || typeof candidate.kid !== 'string'
    || typeof candidate.signature !== 'string'
  ) {
    return { ok: false, reason: 'malformed' };
  }
  const keyring = NodeOperatorKeyring.getInstance();
  const pinState = keyring.getPinState(candidate.kid, nowMs);
  if (pinState === 'retired') return { ok: false, reason: 'retired_key' };
  if (pinState !== 'ok') return { ok: false, reason: 'unknown_key' };
  const pin = keyring.getPin(candidate.kid, nowMs);
  if (!pin) return { ok: false, reason: 'unknown_key' };
  let signature: Buffer;
  try {
    signature = base64UrlDecode(candidate.signature);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyEd25519(operatorHandshakeBytes(candidate.nonce, candidate.kid), signature, pin.publicKeyPem)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true };
}

function parsePayload(value: unknown): OperatorKeyringPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('keyring payload is not an object');
  const payload = value as Partial<OperatorKeyringPayload>;
  if (payload.type !== 'operator-keyring') throw new Error('keyring payload has the wrong type');
  if (typeof payload.instanceId !== 'string' || !payload.instanceId) throw new Error('keyring payload has no hub instance id');
  if (!Array.isArray(payload.keys) || payload.keys.length === 0) throw new Error('keyring payload has no keys');
  if (!Array.isArray(payload.signatures) || payload.signatures.length === 0) {
    throw new Error('keyring payload has no signatures');
  }
  const signatures = payload.signatures.map((entry) => {
    if (!entry || typeof entry.kid !== 'string' || typeof entry.signature !== 'string') {
      throw new Error('keyring payload holds a malformed signature');
    }
    return { kid: entry.kid, signature: entry.signature };
  });
  const keys: OperatorKeyringEntry[] = payload.keys.map((entry) => {
    if (
      !entry
      || typeof entry.kid !== 'string'
      || typeof entry.publicKeyPem !== 'string'
      || typeof entry.hubInstanceId !== 'string'
      || typeof entry.activatedAt !== 'number'
    ) {
      throw new Error('keyring payload holds a malformed key');
    }
    if (keyIdForPublicKey(importPublicKey(entry.publicKeyPem)) !== entry.kid) {
      throw new Error('keyring payload key id does not match its public key');
    }
    return {
      kid: entry.kid,
      publicKeyPem: entry.publicKeyPem,
      hubInstanceId: entry.hubInstanceId,
      activatedAt: entry.activatedAt,
    };
  });
  const retiredRaw = payload.retired;
  if (retiredRaw !== undefined && !Array.isArray(retiredRaw)) {
    throw new Error('keyring payload retirement list is not an array');
  }
  const retired: HubKeyRetirementNotice[] = (retiredRaw ?? []).map((entry) => {
    if (
      !entry
      || typeof entry.kid !== 'string'
      || typeof entry.retiredAt !== 'number'
      || !Number.isFinite(entry.retiredAt)
      || entry.retiredAt <= 0
      || typeof entry.signature !== 'string'
      || entry.signature.length === 0
    ) {
      throw new Error('keyring payload holds a malformed retirement notice');
    }
    if (keys.some((key) => key.kid === entry.kid)) {
      throw new Error('keyring payload retires a key it still trusts');
    }
    return { kid: entry.kid, retiredAt: entry.retiredAt, signature: entry.signature };
  });
  return {
    type: 'operator-keyring',
    instanceId: payload.instanceId,
    keys: canonicalEntries(keys),
    signatures,
    ...(retired.length > 0 ? { retired } : {}),
  };
}

export interface NodeKeyringReport {
  /** Pins this node still trusts for a signature. */
  trustedKids: string[];
  /** Pins this node holds but has marked retired. */
  retiredKids: string[];
}

/**
 * What this node tells the hub about its operator keyring on an authenticated
 * connect.
 *
 * The trusted report drives keyring delivery: a retired pin is kept for the
 * in-flight grace but is no longer trusted, so it is not in that set. The
 * retired report is a separate disclosure so the hub can tell a truly pinless
 * node, which may install on first use over a confidential transport, from a
 * node whose only pins are retired, which must never receive a handshake. Both
 * values are public key ids.
 */
export function buildNodeKeyringReport(): NodeKeyringReport {
  const pins = NodeOperatorKeyring.getInstance().listPins();
  return {
    trustedKids: pins.filter((pin) => (pin.retiredAt ?? null) === null).map((pin) => pin.kid),
    retiredKids: pins.filter((pin) => (pin.retiredAt ?? null) !== null).map((pin) => pin.kid),
  };
}

export interface KeyringInstallResult {
  ok: boolean;
  installed: number;
  firstUse: boolean;
  reason?: 'malformed' | 'unknown_signer' | 'bad_signature' | 'first_use_denied';
}

export interface InstallKeyringOptions {
  /**
   * Whether an empty keyring may install a payload over TLS-authenticated
   * transport. A non-confidential Pilot transport sets this false: there is no
   * pinned key to verify and no TLS to authenticate the hub.
   */
  allowFirstUse?: boolean;
}

/**
 * Install the pin carried by the enrollment payload, before the first connect.
 *
 * A new Pilot gets the hub key this way, so it never has to trust on first use
 * over the tunnel. A missing or malformed value is not fatal: the tunnel
 * distribution still runs, and verification fails closed until a key is pinned.
 */
export function installOperatorKeyFromEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const instanceId = env.SENCHO_HUB_OPERATOR_INSTANCE?.trim();
  const kid = env.SENCHO_HUB_OPERATOR_KID?.trim();
  const keyB64 = env.SENCHO_HUB_OPERATOR_KEY_B64?.trim();
  if (!instanceId || !kid || !keyB64) return false;
  try {
    const der = Buffer.from(keyB64, 'base64');
    const publicKey = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fingerprint = fingerprintForPublicKey(publicKey);
    const keyring = NodeOperatorKeyring.getInstance();
    const existingPins = keyring.listPins();
    const addsKey = !existingPins.some((pin) => pin.kid === kid);
    const otherHubInstances = [...new Set(
      existingPins.filter((pin) => pin.hubInstanceId !== instanceId).map((pin) => pin.hubInstanceId),
    )];
    const activatedAtRaw = Number(env.SENCHO_HUB_OPERATOR_ACTIVATED_AT);
    keyring.trust({
      kid,
      publicKeyPem,
      hubInstanceId: instanceId,
      activatedAt: Number.isFinite(activatedAtRaw) && activatedAtRaw > 0 ? activatedAtRaw : Date.now(),
    });
    // The operator compares this line with the authentic hub-side value. The
    // public key itself is never logged.
    console.log(`[Pilot] Hub operator key pinned: kid=${kid} fingerprint=${fingerprint}`);
    if (addsKey && otherHubInstances.length > 0) {
      console.warn(
        `[Pilot] Environment pin adds a second hub instance: existing=${otherHubInstances.join(',')} incoming=${instanceId}. `
        + 'Both hubs remain trusted until a local action removes one.',
      );
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    if (message.includes('conflicts with the stored key')) {
      console.warn(
        `[Pilot] Environment pin conflicts with an existing pin for kid=${kid}; the stored pin is kept.`,
      );
    } else {
      console.warn('[Pilot] Could not install the enrollment hub operator key:', message);
    }
    return false;
  }
}

/**
 * `unknown_pin` means this node holds no pin for the key id. `other_instance`
 * means it holds a pin under that id for a different hub, so the notice says
 * nothing about it: the sender must not read it as enforced.
 */
export type RetirementNoticeResult =
  | 'marked'
  | 'already_retired'
  | 'unknown_pin'
  | 'other_instance'
  | 'invalid_proof';

export interface ApplyRetirementOptions {
  /**
   * When true, one invalid proof means no proof is applied at all (the keyring
   * frame rule: a payload is never half-applied). When false each notice
   * stands on its own.
   */
  atomic?: boolean;
  /**
   * Never record a retirement time later than receipt. A proof is signed by the
   * key it retires, so its holder chooses the time: without the clamp a holder
   * could pre-empt the hub with a far-future time and keep the key trusted.
   */
  clampToNow?: boolean;
  nowMs?: number;
}

/**
 * The one place a retirement notice is verified and applied.
 *
 * A notice is accepted only when it is signed by the very key it retires,
 * checked against a pin this node already holds under the same hub instance.
 * It can only narrow trust: it marks an already-pinned key retired and never
 * adds a key, raises a role or reads anything. Applying twice is a no-op. A
 * kid this node has not pinned is ignored, and an invalid proof changes
 * nothing. The Pilot keyring frame and the node retirement route both call it.
 */
export function applyRetirementNotices(
  keyring: NodeOperatorKeyring,
  instanceId: string,
  notices: readonly HubKeyRetirementNotice[],
  options: ApplyRetirementOptions = {},
): { outcomes: Array<{ kid: string; result: RetirementNoticeResult }>; applied: boolean } {
  const pins = keyring.listPins();
  const nowMs = options.nowMs ?? Date.now();
  const checked = notices.map((notice) => {
    const pin = pins.find((entry) => entry.kid === notice.kid);
    if (!pin) return { notice, result: 'unknown_pin' as RetirementNoticeResult };
    if (pin.hubInstanceId !== instanceId) return { notice, result: 'other_instance' as RetirementNoticeResult };
    let raw: Buffer;
    try {
      raw = base64UrlDecode(notice.signature);
    } catch {
      return { notice, result: 'invalid_proof' as RetirementNoticeResult };
    }
    const valid = verifyEd25519(
      operatorRetirementBytes(instanceId, notice.kid, notice.retiredAt),
      raw,
      pin.publicKeyPem,
    );
    return { notice, result: (valid ? 'marked' : 'invalid_proof') as RetirementNoticeResult };
  });
  const anyInvalid = checked.some((entry) => entry.result === 'invalid_proof');
  if (options.atomic && anyInvalid) {
    return { outcomes: checked.map((entry) => ({ kid: entry.notice.kid, result: entry.result })), applied: false };
  }
  const outcomes = checked.map((entry) => {
    if (entry.result !== 'marked') return { kid: entry.notice.kid, result: entry.result };
    const retiredAt = options.clampToNow ? Math.min(entry.notice.retiredAt, nowMs) : entry.notice.retiredAt;
    // INFO, public values only: the key id and the hub's retirement time. Only
    // the delivery that changes the pin is logged, so a repeated keyring does
    // not repeat the line.
    if (keyring.markRetired(entry.notice.kid, retiredAt)) {
      console.log(`[Pilot] Hub operator key retired: kid=${entry.notice.kid} retiredAt=${retiredAt}`);
      return { kid: entry.notice.kid, result: 'marked' as RetirementNoticeResult };
    }
    return { kid: entry.notice.kid, result: 'already_retired' as RetirementNoticeResult };
  });
  return { outcomes, applied: true };
}

/**
 * Verify and install a distribution payload on this node.
 *
 * The keyring is mutated only by authenticated statements: retirement proofs
 * are each signed by the key they retire, and the key set changes only after a
 * keyring signature by an already-pinned key verifies.
 */
export function installOperatorKeyring(
  payload: unknown,
  nowMs = Date.now(),
  options: InstallKeyringOptions = {},
): KeyringInstallResult {
  const allowFirstUse = options.allowFirstUse !== false;
  let parsed: OperatorKeyringPayload;
  try {
    parsed = parsePayload(payload);
  } catch {
    return { ok: false, installed: 0, firstUse: false, reason: 'malformed' };
  }

  const keyring = NodeOperatorKeyring.getInstance();
  const existingPins = keyring.listPins();
  // Reject a conflicting key under a known id before installing anything, so a
  // payload cannot be half-applied.
  for (const entry of parsed.keys) {
    const existing = existingPins.find((pin) => pin.kid === entry.kid);
    if (existing && (existing.publicKeyPem !== entry.publicKeyPem || existing.hubInstanceId !== entry.hubInstanceId)) {
      return { ok: false, installed: 0, firstUse: false, reason: 'malformed' };
    }
  }

  // A retirement proof is verified against the pin it names, so it applies even
  // when the keyring above cannot be installed: that is the only-pin-retired
  // node, which must still learn that its key is retired and stop advertising
  // assertion capability. All proofs are checked before any is applied.
  const retirement = applyRetirementNotices(keyring, parsed.instanceId, parsed.retired ?? [], { atomic: true });
  if (!retirement.applied) {
    return { ok: false, installed: 0, firstUse: false, reason: 'bad_signature' };
  }

  const canonical = canonicalKeyringBytes(parsed.keys);
  const keyById = new Map(parsed.keys.map((key) => [key.kid, key]));
  const candidates = parsed.signatures.filter((signature) => keyById.has(signature.kid));
  let firstUse = false;
  let verified = false;

  if (existingPins.length > 0) {
    // Only a key that is already pinned may sign a keyring update. Trying every
    // signature would make an untrusted key as good as a trusted one.
    for (const signature of candidates) {
      const trusted = keyring.getPin(signature.kid, nowMs);
      if (!trusted) continue;
      let raw: Buffer;
      try {
        raw = base64UrlDecode(signature.signature);
      } catch {
        continue;
      }
      if (verifyEd25519(canonical, raw, trusted.publicKeyPem)) {
        verified = true;
        break;
      }
    }
    if (!verified) {
      const hasTrustedCandidate = candidates.some((signature) => keyring.getPin(signature.kid, nowMs) !== null);
      return { ok: false, installed: 0, firstUse: false, reason: hasTrustedCandidate ? 'bad_signature' : 'unknown_signer' };
    }
  } else {
    // No key has ever been trusted here. On a confidential transport (TLS or
    // the authenticated tunnel) the payload proves possession of a key it
    // names. On a non-confidential Pilot transport there is no such anchor, so
    // first use is refused: the hub must be pinned through enrollment or a
    // local confirmation first.
    if (!allowFirstUse) {
      return { ok: false, installed: 0, firstUse: false, reason: 'first_use_denied' };
    }
    firstUse = true;
    for (const signature of candidates) {
      const key = keyById.get(signature.kid)!;
      let raw: Buffer;
      try {
        raw = base64UrlDecode(signature.signature);
      } catch {
        continue;
      }
      if (verifyEd25519(canonical, raw, key.publicKeyPem)) {
        verified = true;
        break;
      }
    }
    if (!verified) return { ok: false, installed: 0, firstUse: false, reason: 'bad_signature' };
  }

  let installed = 0;
  for (const entry of parsed.keys) {
    const pin: OperatorKeyPin = {
      kid: entry.kid,
      publicKeyPem: entry.publicKeyPem,
      hubInstanceId: entry.hubInstanceId,
      activatedAt: entry.activatedAt,
      retiredAt: null,
    };
    try {
      keyring.trust(pin);
      installed += 1;
    } catch {
      // A conflicting key under a known kid is refused by trust(); leave the
      // rest of the payload unapplied rather than half-installing it.
      return { ok: false, installed: 0, firstUse, reason: 'malformed' };
    }
  }
  // A verified keyring is authoritative for the set of trusted keys. A pinned
  // key it no longer carries was retired at the hub, so mark it retired at
  // receipt. The assertion lifetime plus skew still lets in-flight work finish.
  keyring.reconcileRetirement(parsed.instanceId, new Set(parsed.keys.map((entry) => entry.kid)), nowMs);
  return { ok: true, installed, firstUse };
}
