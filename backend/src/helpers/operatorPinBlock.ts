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
  + 'Read the pin on the hub host with `node dist/cli/operatorKey.js show`, from the host key store, or from a TLS session whose certificate you verified, before installing it.';

export interface OperatorPinBlockMaterial {
  instanceId: string;
  kid: string;
  publicKeyPem: string;
  fingerprint: string;
  activatedAt: number;
  environment: Record<string, string>;
  yamlLines: string[];
}

export interface OperatorPinBlockStatus {
  state: string;
  /** When the node last reported its key ids, the basis of `state`. */
  stateAsOf: number | null;
}

export interface OperatorPinBlockResponse {
  instanceId: string;
  kid: string;
  fingerprint: string;
  activatedAt: number;
  confidentialRequest: boolean;
  warning: string | null;
  state: string;
  stateAsOf: number | null;
  publicKeyPem?: string;
  environment?: Record<string, string>;
  yamlLines?: string[];
  authority?: string;
}

/**
 * Build the pin block response for the transport that served it.
 *
 * A confidential request gets everything needed to paste into the existing
 * compose. Any other request gets only the informational view: no public key,
 * no environment values and no YAML. That is a hard refusal of the copyable
 * material, not a warning beside it. An operator who copied a substituted
 * block from a tampered page and compared it with the agent log would see two
 * values from the same page and the comparison would prove nothing.
 */
export function buildOperatorPinBlockResponse(input: {
  material: OperatorPinBlockMaterial;
  confidentiality: OperatorPinRequestConfidentiality;
  status: OperatorPinBlockStatus;
}): OperatorPinBlockResponse {
  const { material, confidentiality, status } = input;
  if (!confidentiality.confidentialRequest) {
    return {
      instanceId: material.instanceId,
      kid: material.kid,
      fingerprint: material.fingerprint,
      activatedAt: material.activatedAt,
      confidentialRequest: false,
      warning: confidentiality.warning ?? OPERATOR_PIN_PLAIN_HTTP_WARNING,
      authority: 'hub_host_cli_or_file',
      state: status.state,
      stateAsOf: status.stateAsOf,
    };
  }
  return {
    instanceId: material.instanceId,
    kid: material.kid,
    publicKeyPem: material.publicKeyPem,
    fingerprint: material.fingerprint,
    activatedAt: material.activatedAt,
    environment: material.environment,
    yamlLines: material.yamlLines,
    confidentialRequest: true,
    warning: null,
    state: status.state,
    stateAsOf: status.stateAsOf,
  };
}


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
