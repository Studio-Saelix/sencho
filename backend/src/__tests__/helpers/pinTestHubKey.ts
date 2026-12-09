/**
 * Pin the current hub operator key into the node keyring for an in-process
 * test whose real Pilot agent connects over a plain loopback transport.
 *
 * Production gets this pin from the enrollment payload (or a local
 * confirmation); a non-confidential first-use keyring is deliberately refused,
 * so a test that expects a tunnel must represent an already-pinned node.
 */
export async function pinTestHubOperatorKey(): Promise<void> {
  const { HubOperatorKeyService } = await import('../../services/operatorAssertion/hubKey');
  const { NodeOperatorKeyring } = await import('../../services/operatorAssertion/nodeIdentity');
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: Date.now() - 60_000,
  });
}
