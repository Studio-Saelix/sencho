import jwt from 'jsonwebtoken';
import { looksLikeApiToken, verifyApiTokenChecksum } from '../utils/apiTokenFormat';

/**
 * What a pasted or stored node credential can authenticate as. A node expects a
 * machine credential: an opaque API token, or a node_proxy / pilot_tunnel JWT
 * from its own JWT secret. A user session token is not one, because a node
 * resolves it as that user and its forwarded role has no effect there.
 */
export type NodeCredentialKind =
  | 'empty'
  | 'api-token'
  | 'node-token'
  | 'pilot-tunnel'
  | 'user-session'
  | 'other';

/** Classify a node credential. Whitespace around a header value is lost on the wire. */
export function classifyNodeCredential(value: string): NodeCredentialKind {
  const credential = value.trim();
  if (credential === '') return 'empty';
  if (looksLikeApiToken(credential)) {
    return verifyApiTokenChecksum(credential) ? 'api-token' : 'other';
  }
  let payload: unknown;
  try {
    payload = jwt.decode(credential);
  } catch {
    return 'other';
  }
  if (payload === null || typeof payload !== 'object') return 'other';
  const { scope, username } = payload as { scope?: unknown; username?: unknown };
  if (scope === 'node_proxy') return 'node-token';
  if (scope === 'pilot_tunnel') return 'pilot-tunnel';
  if (scope === undefined && typeof username === 'string' && username !== '') return 'user-session';
  return 'other';
}

/** Whether a user session token, rather than a machine credential, is stored. */
export function isUserSessionNodeCredential(value: string): boolean {
  return classifyNodeCredential(value) === 'user-session';
}

/** The hub-side sentence for a saved user session used as a node credential. */
export function userSessionNodeCredentialMessage(nodeName: string): string {
  return `Remote node "${nodeName}" uses a user session token as its node credential. Replace it with a node token or an API token in Settings, Nodes, before non-admin users act on it.`;
}

/**
 * Why a pasted credential cannot be used as a node credential, or null when it
 * can (including an empty or absent value, which means no credential is
 * configured). Wording is for an operator on the node form.
 */
export function nodeCredentialProblem(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const accepted = 'On the remote node, generate a node token in Settings, Nodes, or create an API token in Settings, API Tokens, then paste it here.';
  if (typeof value !== 'string') {
    return `This value is not a node token or an API token. ${accepted}`;
  }
  const kind = classifyNodeCredential(value);
  if (kind === 'empty' || kind === 'api-token' || kind === 'node-token' || kind === 'pilot-tunnel') {
    return null;
  }
  const lead = kind === 'user-session'
    ? 'A user session token cannot be used as a node credential.'
    : 'This value is not a node token or an API token.';
  return `${lead} ${accepted}`;
}

/**
 * The form of a node credential that goes on the wire. Whitespace around a header
 * value is lost on the way, so a node reads the credential without it, and
 * anything here that reasons about the credential has to reason about that same
 * form. Applied where credentials are stored and read back.
 */
export function canonicalNodeCredential(value: string): string {
  return value.trim();
}
