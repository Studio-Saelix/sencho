import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth';
import { requireAdmin, requireLocalUserSession, requireNodeProxy } from '../middleware/tierGates';
import { NodeOperatorKeyring } from '../services/operatorAssertion/nodeIdentity';
import { fingerprintForPublicKey, importPublicKey } from '../services/operatorAssertion/crypto';
import {
  HubOperatorKeyError,
  HubOperatorKeyService,
  type HubKeyPublic,
} from '../services/operatorAssertion/hubKey';
import { applyRetirementNotices } from '../services/operatorAssertion/distribution';
import { DatabaseService } from '../services/DatabaseService';
import { nodesNotEnforcing, retirementStatesForKey } from '../services/operatorAssertion/pinStatus';
import {
  deliverRetirementsToAllProxyNodes,
  readRetirementDeliveryEvidence,
  refreshProxyRetirementCapabilities,
} from '../services/operatorAssertion/retirementDelivery';

/**
 * Hub operator key trust and lifecycle.
 *
 * On a proxy node, the local administrator confirms the hub fingerprint before
 * it is stored. A hub operator cannot install a key it chose, and there is no
 * key delivery here from the hub side.
 *
 * The rollover and retirement routes are the control instance's own key
 * lifecycle. They require a person signed in on the instance that receives the
 * call, so a hub operator (a remote principal) and a machine credential are
 * both refused by the local-session guard. No response, audit row or error ever
 * carries private material: only the key id and the fingerprint are public.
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

const retirementSchema = z.object({
  confirm: z.literal(true),
  // Required, as true, to retire a key while any node is not known to refuse
  // it. Absent or false never skips the check.
  acknowledgeUnenforcedNodes: z.boolean().optional(),
});

const retirementPushSchema = z.object({
  instanceId: z.string().uuid(),
  notices: z.array(z.object({
    kid: z.string().regex(/^hk_[0-9a-f]{32}$/),
    retiredAt: z.number().int().positive().safe(),
    signature: z.string().min(1).max(256),
  }).strict()).min(1).max(64),
}).strict();

const KID_PATTERN = /^hk_[0-9a-f]{32}$/;

function publicKeyView(key: HubKeyPublic, activeKid: string): Record<string, unknown> {
  return {
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint,
    activatedAt: key.activatedAt,
    retiredAt: key.retiredAt,
    active: key.kid === activeKid,
  };
}

/**
 * One audit row for a lifecycle action. It names the actor in the ordinary
 * username column, and the key id and hub instance in the summary. It never
 * includes a private key, a PEM or a fingerprint (the fingerprint is public but
 * not needed to reconstruct the action, and the key id already identifies it).
 */
function recordKeyAudit(
  req: Request,
  res: Response,
  action: 'rollover' | 'retire',
  kid: string,
  instanceId: string,
  detail = '',
): void {
  try {
    DatabaseService.getInstance().insertAuditLog({
      timestamp: Date.now(),
      username: req.user?.username ?? 'unknown',
      method: req.method,
      path: req.originalUrl,
      status_code: res.statusCode,
      node_id: null,
      ip_address: req.ip || '',
      summary: `operator_key.${action}: kid=${kid} instance=${instanceId}${detail}`,
    });
  } catch (error) {
    console.warn('[OperatorTrust] Audit log write failed:', error instanceof Error ? error.message : 'unknown');
  }
}

/**
 * Record the active key id and trusted set after a lifecycle action. Without
 * this, the next boot would mistake an intentional rollover or retirement for a
 * restored store: a rollover changes the active id, and a retirement changes the
 * trusted set, so both sides must move together.
 */
function recordKeyIdentity(service: HubOperatorKeyService): void {
  try {
    DatabaseService.getInstance().recordHubOperatorKeyIdentity(
      service.getActiveKeyId(),
      service.getTrustedKeySet(),
    );
  } catch (error) {
    console.warn(
      '[OperatorTrust] Could not record the hub operator key state:',
      error instanceof Error ? error.message : 'unknown',
    );
  }
}

/** Per-node state for one hub key, from what each node last reported. */
function nodeRetirementStates(kid: string) {
  return retirementStatesForKey(DatabaseService.getInstance().getNodes(), kid, readRetirementDeliveryEvidence());
}

/** Longest a request waits to learn whether proxy nodes advertise retirement delivery. */
const CAPABILITY_REFRESH_BUDGET_MS = 4000;

/**
 * Read each proxy node's current answer before the states are computed, so the
 * gate never reads a node as unknown only because nobody asked it yet. A node
 * that does not answer in time keeps what the hub already knew about it.
 */
async function refreshProxyCapabilities(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      refreshProxyRetirementCapabilities(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, CAPABILITY_REFRESH_BUDGET_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Retirement proofs from the hub, authenticated by this node's own machine
 * credential and nothing else: a user session, an API token and a hub operator
 * are all refused. The credential only gets a caller to the proof check; the
 * authorization is each notice's signature by the pinned key it retires, which
 * is verified by the same function the Pilot keyring frame uses. The route can
 * only mark an already pinned key retired. It adds no key, changes no role and
 * returns no key material, and a repeat is a no-op.
 */
operatorTrustRouter.post('/retirements', (req: Request, res: Response): void => {
  if (!requireNodeProxy(req, res)) return;
  const parsed = retirementPushSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'The retirement notices are not valid.', code: 'INVALID_RETIREMENT_NOTICES' });
    return;
  }
  let outcomes: ReturnType<typeof applyRetirementNotices>['outcomes'];
  try {
    ({ outcomes } = applyRetirementNotices(
      NodeOperatorKeyring.getInstance(),
      parsed.data.instanceId,
      parsed.data.notices,
      { clampToNow: true },
    ));
  } catch (error) {
    // An unreadable or unwritable keyring is never answered as unknown_pin or
    // marked: the hub must keep the node pending and try again. A retry is safe
    // because applying a notice twice is a no-op.
    console.warn('[OperatorTrust] Retirement could not be applied:', error instanceof Error ? error.message : 'unknown');
    res.status(503).json({
      error: 'This node could not read or update its pinned hub keys. Try again.',
      code: 'KEYRING_UNAVAILABLE',
    });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ results: outcomes.map((outcome) => ({ kid: outcome.kid, result: outcome.result })) });
});

operatorTrustRouter.get('/trusted-hubs', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  const pins = NodeOperatorKeyring.getInstance().listPins().map((pin) => ({
    kid: pin.kid,
    hubInstanceId: pin.hubInstanceId,
    fingerprint: fingerprintForPublicKey(importPublicKey(pin.publicKeyPem)),
    activatedAt: pin.activatedAt,
    retiredAt: pin.retiredAt ?? null,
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
      retiredAt: null,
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
  if (!KID_PATTERN.test(kid)) {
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
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    instanceId: key.instanceId,
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint,
    activatedAt: key.activatedAt,
  });
});

/** Every operator key this instance holds, for a local administrator. Never private material. */
operatorTrustRouter.get('/hub-keys', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  const service = HubOperatorKeyService.getInstance();
  const activeKid = service.getActiveKeyId();
  const instanceId = service.getInstanceId();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    instanceId,
    activeKid,
    keys: service.listAllPublicKeys().map((key) => ({
      ...publicKeyView(key, activeKid),
      // For a retired key: whether each node still accepts it. Reported state
      // only, never a pass for a node that has not said.
      ...(key.retiredAt !== null ? { nodes: nodeRetirementStates(key.kid) } : {}),
    })),
  });
});

/**
 * Which nodes still accept this key, or would after it is retired. Read only.
 * `nodesNotEnforcing` lists every node whose state is not `enforced`.
 */
operatorTrustRouter.get('/hub-key/:kid/enforcement', async (req: Request, res: Response): Promise<void> => {
  if (!guard(req, res)) return;
  const kid = String(req.params.kid);
  const known = KID_PATTERN.test(kid)
    && HubOperatorKeyService.getInstance().listAllPublicKeys().some((key) => key.kid === kid);
  if (!known) {
    res.status(404).json({ error: 'Unknown hub operator key id.', code: 'UNKNOWN_HUB_KEY' });
    return;
  }
  await refreshProxyCapabilities();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ kid, nodesNotEnforcing: nodesNotEnforcing(nodeRetirementStates(kid)) });
});

/**
 * Generate a new operator key and make it active.
 *
 * Older trusted keys stay for verification and for signing the keyring, so a
 * node that pins one of them can verify the keyring, install the new key, and
 * verify the next handshake without a second enrollment. The response carries
 * the new key id and fingerprint only.
 */
operatorTrustRouter.post('/hub-key/rotate', (req: Request, res: Response): void => {
  if (!guard(req, res)) return;
  try {
    const service = HubOperatorKeyService.getInstance();
    const key = service.rotate();
    // An intentional rollover moves both the active id and the trusted set the
    // hub last ran with. Without this, the next boot would mistake the new key
    // for a restored store and warn on a change the operator made on purpose.
    recordKeyIdentity(service);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      instanceId: key.instanceId,
      kid: key.kid,
      fingerprint: key.fingerprint,
      activatedAt: key.activatedAt,
    });
    recordKeyAudit(req, res, 'rollover', key.kid, key.instanceId);
  } catch {
    // A bounded code only: a store error must not put a path or a key value in
    // a response or a log line.
    console.error('[OperatorTrust] Hub operator key rollover failed');
    res.status(500).json({ error: 'Could not generate a new hub operator key.', code: 'HUB_KEY_ROTATION_FAILED' });
  }
});

/**
 * Retire a non-active operator key after an explicit confirmation.
 *
 * The key stops signing at once and is excluded from the keyring payload. It
 * remains usable on nodes for assertions already minted before this moment,
 * bounded by the assertion lifetime plus skew. The active key can never be
 * retired, so the store always keeps at least one trusted key.
 */
operatorTrustRouter.post('/hub-key/:kid/retire', async (req: Request, res: Response): Promise<void> => {
  if (!guard(req, res)) return;
  const kid = String(req.params.kid);
  if (!KID_PATTERN.test(kid)) {
    res.status(404).json({ error: 'Unknown hub operator key id.', code: 'UNKNOWN_HUB_KEY' });
    return;
  }
  const parsed = retirementSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Retiring a hub key requires explicit confirmation.',
      code: 'CONFIRMATION_REQUIRED',
    });
    return;
  }
  try {
    await refreshProxyCapabilities();
    const service = HubOperatorKeyService.getInstance();
    // Retiring is the point of no return for a key a node may still trust. If
    // any node is not known to refuse it, the request must say it knows.
    const target = service.listAllPublicKeys().find((candidate) => candidate.kid === kid);
    const willRetire = target !== undefined
      && target.retiredAt === null
      && service.getActiveKeyId() !== kid
      && service.listPublicKeys().length > 1;
    const notEnforcing = nodesNotEnforcing(nodeRetirementStates(kid));
    if (willRetire && notEnforcing.length > 0 && parsed.data.acknowledgeUnenforcedNodes !== true) {
      res.status(409).json({
        error: 'Some nodes may still accept this key after it is retired. Review them, then retire with acknowledgement.',
        code: 'UNENFORCED_NODES_NEED_ACKNOWLEDGEMENT',
        nodesNotEnforcing: notEnforcing,
      });
      return;
    }
    const key = service.retire(kid);
    // Hand the signed notice to every proxy node now. A node that is offline or
    // refuses it stays pending and is retried from the stored state.
    void deliverRetirementsToAllProxyNodes().catch(() => undefined);
    // A retirement shrinks the trusted set without changing the active id. The
    // next boot must see the recorded set as already updated, or it would warn
    // about an intentional retirement and, worse, miss a restore that brings the
    // retired key back before that boot.
    recordKeyIdentity(service);
    res.status(200).json({
      success: true,
      instanceId: key.instanceId,
      kid: key.kid,
      retiredAt: key.retiredAt,
      activeKid: service.getActiveKeyId(),
      nodesNotEnforcing: notEnforcing,
    });
    recordKeyAudit(
      req,
      res,
      'retire',
      key.kid,
      key.instanceId,
      ` nodes_not_enforcing=${notEnforcing.length}${notEnforcing.length > 0 ? ' acknowledged=true' : ''}`,
    );
  } catch (error) {
    if (error instanceof HubOperatorKeyError) {
      if (error.code === 'unknown_key') {
        res.status(404).json({ error: 'Unknown hub operator key id.', code: 'UNKNOWN_HUB_KEY' });
        return;
      }
      if (error.code === 'active_key') {
        res.status(409).json({
          error: 'The active hub operator key cannot be retired. Roll over to a new key, then retire this one.',
          code: 'ACTIVE_HUB_KEY_CANNOT_BE_RETIRED',
        });
        return;
      }
      res.status(409).json({
        error: 'The last trusted hub operator key cannot be retired.',
        code: 'LAST_TRUSTED_HUB_KEY',
      });
      return;
    }
    console.error('[OperatorTrust] Hub operator key retirement failed');
    res.status(500).json({ error: 'Could not retire the hub operator key.', code: 'HUB_KEY_RETIREMENT_FAILED' });
  }
});
