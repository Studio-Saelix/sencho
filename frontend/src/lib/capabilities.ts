/** Must stay in sync with backend/src/services/CapabilityRegistry.ts */
export const CAPABILITIES = [
  'stacks',
  'containers',
  'resources',
  'templates',
  'global-logs',
  'system-stats',
  'fleet',
  'auto-updates',
  'labels',
  'webhooks',
  'network-topology',
  'notifications',
  'notification-routing',
  'notification-suppression',
  'notification-suppression-schedule',
  'notification-suppression-replica-retraction',
  'host-console',
  'host-console-community',
  'container-exec',
  'audit-log',
  'scheduled-ops',
  'sso',
  'authentication-mode',
  'api-tokens',
  'users',
  'registries',
  'self-update',
  'endpoint-provider-replace',
  'endpoint-provider-only',
  'vulnerability-scanning',
  'compose-doctor',
  'update-guard',
  'compose-networking',
  'env-inventory',
  'container-label-inventory',
  'sencho-labels-v1',
  'sencho-label-policy-v1',
  'sencho-label-detection-v1',
  'sencho-checked-candidate-digest-v1',
  'project-env-files',
  'compose-storage',
  'cross-node-rbac',
  'stack-down-remove-volumes',
  'stack-delete-prune-volumes',
  'guided-external-network-preflight',
  'service-scoped-update',
  'service-scoped-stack-alert',
  'scoped-stack-auth-evidence',
  'api-token-actor-role',
  'node-scope-auth-evidence',
  'remote-registry-credentials',
  'remote-registry-exact-ref-proof-v1',
  'remote-registry-sealed-envelope-v1',
  'remote-image-inspect-v1',
  'remote-image-stack-refusal-v1',
  'remote-auto-update-checked-v1',
  'gitops-source-controller',
  'fleet-readiness-v1',
  'blueprint-digest-pins-v1',
  'blueprint-env-inputs-v1',
  'blueprint-sops-target-v1',
  'blueprint-repair-env-check-v1',
  'health-gate-observation-v1',
  'candidate-image-gate-v1',
  // A node that can create and restore volume points. The hub reads the recovery
  // descriptor for the detail; this flag keeps the shared registry identical on
  // both sides so a gate can be expressed at all.
  'volume-protection-v1',
  'host-usage-unknown-v1',
  'agent-observation-v1',
  // A node that answers the read-only Docker socket inventory. A hub must treat
  // an older remote as "this node cannot report its socket access", not as a
  // clean inventory with nothing to show.
  'socket-inventory-v1',
  // A node that accepts a sealed long-lived secret from its hub and keeps it in
  // a labelled volume no Sencho reader opens. An older node is unsupported, and
  // the hub refuses to send rather than falling back to plaintext.
  'sealed-secret-delivery-v1',
  // A node that re-reads its own Compose image pin on request, for a hub Recheck.
  'image-pin-refresh-v1',
  // A node that requires a signed-in user session for node-local settings
  // writes, users, maintenance mutations, diagnostics and environment.
  'operator-sessions-v1',
  // A node that verifies hub-delegated operator assertions from a pinned key.
  'operator-assertion-v1',
  // A node that can parse the version 2 operator assertion claim set (v1 plus
  // `cred` and `token_id`) and verify a hub-delegated token on the session-gated
  // administrative routes. A hub never mints version 2 to a node without it.
  'operator-assertion-v2',
  // A node whose retirement route accepts signed hub key retirements over its
  // node credential. The hub pushes a retirement only to a node that has it.
  'operator-key-retirement-v1',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** Legacy Host Console advertisement (Admiral hubs still accept this on remotes). */
export const HOST_CONSOLE_CAPABILITY = 'host-console' as const satisfies Capability;

/** Host Console works without a paid license on this node. */
export const HOST_CONSOLE_COMMUNITY_CAPABILITY = 'host-console-community' as const satisfies Capability;

export const STACK_DOWN_REMOVE_VOLUMES_CAPABILITY = 'stack-down-remove-volumes' as const satisfies Capability;
export const STACK_DELETE_PRUNE_VOLUMES_CAPABILITY = 'stack-delete-prune-volumes' as const satisfies Capability;
export const GUIDED_EXTERNAL_NETWORK_PREFLIGHT_CAPABILITY = 'guided-external-network-preflight' as const satisfies Capability;
export const SERVICE_SCOPED_UPDATE_CAPABILITY = 'service-scoped-update' as const satisfies Capability;
export const SERVICE_SCOPED_STACK_ALERT_CAPABILITY = 'service-scoped-stack-alert' as const satisfies Capability;

/**
 * The node evaluates the image an update would pull (resolved by digest for its
 * own platform) instead of the image it already holds. Without it, a hub-driven
 * unattended update is held by the Candidate not evaluated rule when a blocking
 * policy matches, and a manual update says so in the stack's update banner.
 */
export const CANDIDATE_IMAGE_GATE_CAPABILITY = 'candidate-image-gate-v1' as const satisfies Capability;

/** The node resolves the `io.sencho.*` label contract. */
export const SENCHO_LABELS_V1_CAPABILITY = 'sencho-labels-v1' as const satisfies Capability;

/** The node evaluates the behavioral labels (`io.sencho.update`, `io.sencho.notify.route`). */
export const SENCHO_LABEL_POLICY_CAPABILITY = 'sencho-label-policy-v1' as const satisfies Capability;

/** The node evaluates the update detection labels (`io.sencho.update.check`, `.ignore`, `.changelog`). */
export const SENCHO_LABEL_DETECTION_CAPABILITY = 'sencho-label-detection-v1' as const satisfies Capability;

/** The node accepts the observed digest candidate on a checked remote update. */
export const SENCHO_CHECKED_CANDIDATE_DIGEST_CAPABILITY = 'sencho-checked-candidate-digest-v1' as const satisfies Capability;
export const SCOPED_STACK_AUTH_EVIDENCE_CAPABILITY = 'scoped-stack-auth-evidence' as const satisfies Capability;
export const REMOTE_REGISTRY_CREDENTIALS_CAPABILITY = 'remote-registry-credentials' as const satisfies Capability;
export const REMOTE_REGISTRY_SEALED_ENVELOPE_V1_CAPABILITY =
  'remote-registry-sealed-envelope-v1' as const satisfies Capability;
export const REMOTE_IMAGE_INSPECT_V1_CAPABILITY = 'remote-image-inspect-v1' as const satisfies Capability;
export const REMOTE_AUTO_UPDATE_CHECKED_V1_CAPABILITY = 'remote-auto-update-checked-v1' as const satisfies Capability;
export const GITOPS_SOURCE_CONTROLLER_CAPABILITY = 'gitops-source-controller' as const satisfies Capability;
export const FLEET_READINESS_V1_CAPABILITY = 'fleet-readiness-v1' as const satisfies Capability;
