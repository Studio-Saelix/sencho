import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth';
import { requireAdmin, requireLocalUserSession } from '../middleware/tierGates';
import { NodeOperatorKeyring } from '../services/operatorAssertion/nodeIdentity';
import { fingerprintForPublicKey, importPublicKey } from '../services/operatorAssertion/crypto';
import { HubOperatorKeyService } from '../services/operatorAssertion/hubKey';
import { PilotTunnelManager } from '../services/PilotTunnelManager';

/**
 * Local confirmation of a hub operator key on a proxy node.
 *
 * A proxy node has no tunnel, so it receives the hub public key at registration
 * and its local administrator confirms the hub fingerprint before it is stored.
 * These routes require a person signed in on this instance: a hub operator
 * cannot install a key it chose, and there is no key delivery here from the hub
 * side.
 */
export const operatorTrustRouter = Router();

operatorTrustRouter.use(authMiddleware);

function guard(req: Request, res: Response): boolean {
  if (!requireLocalUserSession(req, res)) return false;
  return requireAdmin(req, res);
}

const trustSchema = z.object({
  kid: z.string().regex(/^hk_[0-9a-f]{32}$/),
  hubInstanceId: z.string().uuid(),
  publicKeyPem: z.string().min(1).max(2048),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{20,64}$/),
});

operatorTrustRouter.get('/trusted-hubs', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  const pins = NodeOperatorKeyring.getInstance().listPins().map((pin) => ({
    kid: pin.kid,
    hubInstanceId: pin.hubInstanceId,
    fingerprint: fingerprintForPublicKey(importPublicKey(pin.publicKeyPem)),
    activatedAt: pin.activatedAt,
  }));
  res.json({ pins });
});

operatorTrustRouter.post('/trusted-hubs', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  const parsed = trustSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'The hub key is not a valid pin.', code: 'INVALID_HUB_KEY' });
    return;
  }
  try {
    const actual = fingerprintForPublicKey(importPublicKey(parsed.data.publicKeyPem));
    if (actual !== parsed.data.fingerprint) {
      res.status(400).json({
        error: 'The fingerprint does not match the key. Compare it with the value the hub shows, then try again.',
        code: 'FINGERPRINT_MISMATCH',
      });
      return;
    }
    NodeOperatorKeyring.getInstance().trust({
      kid: parsed.data.kid,
      publicKeyPem: parsed.data.publicKeyPem,
      hubInstanceId: parsed.data.hubInstanceId,
      activatedAt: Date.now(),
    });
    res.json({ success: true, fingerprint: actual });
  } catch (error) {
    // A conflicting key under a known id is a refusal, never an overwrite.
    res.status(409).json({
      error: 'This hub key id is already pinned with a different key.',
      code: 'HUB_KEY_CONFLICT',
    });
    void error;
  }
});

operatorTrustRouter.delete('/trusted-hubs/:kid', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  const kid = String(req.params.kid);
  if (!/^hk_[0-9a-f]{32}$/.test(kid)) {
    res.status(400).json({ error: 'Unknown hub key id.', code: 'INVALID_HUB_KEY' });
    return;
  }
  // Removing the last pin makes every assertion fail closed, which is the
  // documented recovery path when a hub key is lost.
  NodeOperatorKeyring.getInstance().remove(kid);
  res.json({ success: true });
});

/**
 * This instance's own operator-signing public key. The fingerprint is the value
 * a proxy node's local administrator confirms before pinning it. The private key
 * is never part of any response.
 */
operatorTrustRouter.get('/hub-key', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  res.json({
    instanceId: key.instanceId,
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint,
    activatedAt: key.activatedAt,
  });
});

operatorTrustRouter.post('/hub-key/rotate', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  try {
    const key = HubOperatorKeyService.getInstance().rotate();
    // Connected Pilots receive the new key immediately, signed by the key they
    // already trust. A proxy node's administrator confirms the new fingerprint
    // locally before pinning it.
    PilotTunnelManager.getInstance().broadcastOperatorKeyring();
    res.json({
      success: true,
      kid: key.kid,
      fingerprint: key.fingerprint,
      instanceId: key.instanceId,
      note: 'Nodes that have not received this key fail closed until they do.',
    });
  } catch (error) {
    res.status(500).json({ error: 'Could not rotate the hub operator key.' });
    void error;
  }
});
