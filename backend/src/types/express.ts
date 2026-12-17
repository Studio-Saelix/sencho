import type { ApiTokenScope, ApiToken } from '../services/DatabaseService';
import type { LicenseTier } from '../services/license-types';
import type { PermissionAction } from '../middleware/permissions';

// Extend Express Request type for user and node context.
// This file is imported for its side effects only (ambient declaration).
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express type augmentation requires namespace syntax
  namespace Express {
    interface Request {
      user?: import('../middleware/permissions').PermissionSubject;
      nodeId: number;
      apiTokenScope?: ApiTokenScope;
      /** The validated API token row id, for attribution and the node-administration grant. */
      apiTokenId?: number;
      /** Active API token resolved by the rate limiter's key generator (which runs before auth), memoized so `authMiddleware` reuses it without a second DB lookup. Set only for a request bearing a real, non-revoked, non-expired API token. */
      _apiToken?: ApiToken;
      rawBody?: Buffer;
      /** License tier asserted by the main instance on proxied requests. Only set for trusted node_proxy tokens. */
      proxyTier?: LicenseTier;
      /** User ID carried by a scoped `mfa_pending` token. Only set while the user is completing the MFA challenge. */
      mfaPendingUserId?: number;
      /** True when the pending MFA session originated from an SSO login (LDAP or OIDC) rather than a password login. */
      mfaPendingSso?: boolean;
      /** True when the caller's session was started with "stay signed in" (read from its session record). Read by reissueSessionAfterTokenBump so a password/MFA change doesn't silently shorten a remembered session. */
      sessionRemember?: boolean;
      /** Id of the user session that authenticated this request (the token's sid). Set by authMiddleware for session cookies and session Bearer tokens only. */
      sessionId?: string;
      /** Cached remote-proxy target resolved by `remoteNodeProxy`'s outer gate so the http-proxy router/proxyReq callbacks do not re-resolve. */
      proxyTarget?: { apiUrl: string; apiToken: string; trustedLoopback?: boolean };
      /**
       * What the GitOps identity hop decided before forwarding: the outbound
       * query (including whether the remote must filter to its own node) and
       * the pre-rewrite route. Both are stashed because `pathRewrite` mutates
       * `req.url` before the response callbacks run, so re-deriving either one
       * there would silently look at `/api/...` and match nothing.
       */
      gitopsIdentity?: { query: string; preRewritePath: string };
      /** Trusted deploy provenance from machine auth or gateway overwrite. */
      deployContext?: import('../services/network/missingExternalNetworksError').DeployInvocationContext;
      /** Verified JWT scope for machine credentials (`node_proxy` / `pilot_tunnel`). */
      machineAuthScope?: 'node_proxy' | 'pilot_tunnel';
      /**
       * Which credential authenticated this request. Set by authMiddleware.
       * Minting an operator assertion requires a cookie session specifically, so
       * a bearer user session cannot be mistaken for one.
       */
      authKind?: 'session-cookie' | 'session-bearer' | 'api-token' | 'machine' | 'mfa-pending';
      /** The verified hub operator identity. Set only from a validated assertion. */
      operatorPrincipal?: import('../services/operatorAssertion/types').HubOperatorIdentity;
      /** The signed correlation id of the assertion this hop carried or minted. */
      operatorCorrelationId?: string;
      /** The signed idempotency key of the assertion this hop carried or minted. */
      operatorIdempotencyKey?: string | null;
      /** The signed body binding (`sha256` digest or `channel`) for the idempotency scope. */
      operatorIdempotencyDigest?: string | null;
      /**
       * Hub-side: the target supports assertions and the credential predicate
       * passed, so `prepareHopHeaders` may mint. Set after the capability probe.
       */
      proxyOperatorAssertion?: boolean;
      /**
       * Hub-side: which assertion shape this hop will mint. Version 1 is the
       * existing session assertion; version 2 adds `cred` and `token_id` and is
       * minted only for an explicitly enabled token on a session-gated route.
       */
      proxyOperatorAssertionVersion?: 1 | 2;
      /** The token name at the time of a v2 token hop, for hub-side attribution. */
      operatorTokenName?: string;
      /**
       * True only under machine auth when no forwarded role header arrived:
       * the hub's own background call, never a user request it proxied.
       */
      hubBackgroundCall?: boolean;
      /** How the forwarding hub knows this node, trusted only under machine auth. Never set from browser sessions. */
      hubNode?: { id: number; name: string };
      /**
       * Hub-bound stack-scoped action evidence, trusted only when set under
       * machine auth (`node_proxy` / `pilot_tunnel`). Never set from browser sessions.
       */
      scopedStackEvidence?: { stackName: string; actions: ReadonlySet<PermissionAction> };
      /**
       * Hub-bound stack and node actions held through a role assigned on this
       * node, trusted only under machine auth. Never set from browser sessions.
       */
      scopedNodeEvidence?: ReadonlySet<PermissionAction>;
      /**
       * Hub-side pending evidence to attach on the outbound proxy hop when
       * the caller's global role alone would not grant the primary action.
       */
      proxyScopedStackEvidence?: { stackName: string; actions: readonly PermissionAction[] };
      /** Hub-side pending node evidence to attach on the outbound proxy hop. */
      proxyScopedNodeEvidence?: readonly PermissionAction[];
      /**
       * Named-stack classification from the hub gate. Stashed because
       * http-proxy pathRewrite mutates req.url before proxyRes, so
       * re-classifying req.path there would miss DELETE cleanup.
       */
      proxyNamedStackRoute?: { stackName: string; action: PermissionAction };
      /**
       * Elevated role for a single proxied request. Set by the settings
       * pre-authorization gate when the hub-side scoped permission check
       * passes for a non-admin user. Resets to undefined after the hop.
       */
      proxyElevatedRole?: 'node-admin';
      /**
       * The selected node's identity in this hub's numbering, attached to a
       * socket-inventory hop so the node that produces the answer reports the
       * node the caller asked about rather than its own local node.
       */
      proxyNodeIdentity?: {
        id: number;
        name: string;
        type: 'local' | 'remote';
        mode: 'proxy' | 'pilot_agent';
      };
      /** Verified registry delivery envelope for the current classified operation. */
      registryDeliveryEnvelope?: import('../helpers/registryDeliveryContext').RegistryDeliveryEnvelope;
      /** Abort controller wired for registry delivery disconnect handling. */
      registryDeliveryAbortController?: AbortController;
    }
  }
}

export {};
