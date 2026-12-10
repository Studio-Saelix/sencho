import crypto from 'crypto';

/**
 * Small cryptographic helpers shared by the hub key store, the node keyring and
 * the assertion codec.
 *
 * Ed25519 is used through Node's built-in crypto: no third-party dependency,
 * and the private key stays a KeyObject except while it is being encrypted for
 * storage.
 */

/** base64url with no padding, the JWS encoding. */
export function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** Strict base64url decode. Rejects padding, whitespace and any non-alphabet byte. */
export function base64UrlDecode(input: string): Buffer {
  if (input.length === 0 || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error('invalid base64url');
  }
  return Buffer.from(input, 'base64url');
}

export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** A compact, stable key id derived from the public key's SPKI encoding. */
export function keyIdForPublicKey(publicKey: crypto.KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return `hk_${sha256Hex(der).slice(0, 32)}`;
}

/** A human-comparable fingerprint for out-of-band confirmation. Never a secret. */
export function fingerprintForPublicKey(publicKey: crypto.KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return `SHA256:${crypto.createHash('sha256').update(der).digest('base64').replace(/=+$/, '')}`;
}

export interface GeneratedHubKey {
  kid: string;
  fingerprint: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

/** Generate a fresh Ed25519 keypair for a hub. */
export function generateHubKey(): GeneratedHubKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    kid: keyIdForPublicKey(publicKey),
    fingerprint: fingerprintForPublicKey(publicKey),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function importPublicKey(pem: string): crypto.KeyObject {
  return crypto.createPublicKey(pem);
}

export function importPrivateKey(pem: string): crypto.KeyObject {
  return crypto.createPrivateKey(pem);
}

/** Sign the JWS signing input with Ed25519. */
export function signEd25519(signingInput: string, privateKeyPem: string): Buffer {
  return crypto.sign(null, Buffer.from(signingInput, 'utf8'), importPrivateKey(privateKeyPem));
}

/** Verify an Ed25519 signature over the exact signing input bytes. */
export function verifyEd25519(signingInput: string, signature: Buffer, publicKeyPem: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(signingInput, 'utf8'), importPublicKey(publicKeyPem), signature);
  } catch {
    // A malformed key or signature is a verification failure, never an escape.
    return false;
  }
}

/**
 * The exact bytes a hub signs as the one-time proof that a key is retired.
 *
 * The proof is signed by the key it retires, so a node that pins only that key
 * can verify it even when the keyring itself is signed by a key the node does
 * not trust yet. It is never used to sign an assertion, a keyring or a
 * handshake.
 */
export function operatorRetirementBytes(instanceId: string, kid: string, retiredAt: number): string {
  return `sencho-operator-retirement\n${instanceId}\n${kid}\n${retiredAt}`;
}

/** Constant-time comparison for two equal-length hex strings. */
export function safeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
