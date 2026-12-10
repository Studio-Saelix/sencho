import { isTrustedProxyPeer } from './trustedProxyCidrs';

/**
 * Confidentiality of the request that served a hub operator pin block.
 *
 * A plain HTTP hub page is a convenience view, never a trust anchor: an
 * on-path attacker can rewrite the whole response, including the key and a
 * fingerprint that matches it. The pin block therefore reports whether the
 * request itself was confidential, so the operator can tell a value read from
 * the hub host or a verified TLS session from one served over cleartext.
 *
 * Loopback counts as confidential because the request did not cross a network.
 * A forwarded `https` scheme counts only when the peer is a configured trusted
 * proxy; an untrusted peer can set that header itself.
 */
export const OPERATOR_PIN_PLAIN_HTTP_WARNING =
  'This response was served over plain HTTP to a non-loopback client. A plain HTTP hub page is not a trust anchor. '
  + 'Read the pin from the hub host with `node dist/cli/operatorKey.js show`, or from a TLS session whose certificate you verified, before installing it.';

export interface OperatorPinRequestInput {
  socketEncrypted: boolean;
  forwardedProto?: string | undefined;
  peerAddress?: string | undefined;
}

export interface OperatorPinRequestConfidentiality {
  confidentialRequest: boolean;
  /** Present only when the request is not confidential. */
  warning: string | null;
}

function normalizedAddress(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const mappedIpv4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
  return mappedIpv4 ?? address;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  const normalized = normalizedAddress(address);
  if (!normalized) return false;
  if (normalized === '::1') return true;
  return /^127\./.test(normalized);
}

export function assessOperatorPinRequest(
  input: OperatorPinRequestInput,
): OperatorPinRequestConfidentiality {
  const loopback = isLoopbackAddress(input.peerAddress);
  const encrypted = input.socketEncrypted === true;
  const forwardedProto = input.forwardedProto?.split(',')[0]?.trim().toLowerCase();
  const trustedTlsProxy = forwardedProto === 'https' && isTrustedProxyPeer(input.peerAddress);
  const confidentialRequest = loopback || encrypted || trustedTlsProxy;
  return {
    confidentialRequest,
    warning: confidentialRequest ? null : OPERATOR_PIN_PLAIN_HTTP_WARNING,
  };
}
