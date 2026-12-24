import { Router, type Request, type Response } from 'express';
import path from 'path';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { rejectApiTokenScope } from '../middleware/apiTokenScope';
import { requireAdmin, requireLocalUserSession } from '../middleware/tierGates';
import { enrollmentLimiter } from '../middleware/rateLimiters';
import { DeployedStackDeletionService } from '../services/DeployedStackDeletionService';
import { DatabaseService } from '../services/DatabaseService';
import type { Node } from '../services/DatabaseService';
import { NodeRegistry } from '../services/NodeRegistry';
import { CacheService } from '../services/CacheService';
import { REMOTE_META_NAMESPACE, invalidateRemoteMetaCache } from '../helpers/cacheInvalidation';
import { getActiveCapabilities, getSenchoVersion, probeRemoteMeta, type RemoteMeta } from '../services/CapabilityRegistry';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { PilotCloseCode } from '../pilot/protocol';
import { readPilotCredential } from '../services/PilotCredentialState';
import { MeshProxyTunnelDialer } from '../services/MeshProxyTunnelDialer';
import { FleetUpdateTrackerService } from '../services/FleetUpdateTrackerService';
import { ImageUpdateService } from '../services/ImageUpdateService';
import { FleetSyncService } from '../services/FleetSyncService';
import { isValidRemoteUrl } from '../utils/validation';
import { getErrorMessage } from '../utils/errors';
import { toPublicNode } from '../helpers/publicNode';
import { markCommunitySupportMilestone } from '../helpers/communitySupportMilestone';
import { isDebugEnabled } from '../utils/debug';
import { sanitizeForLog } from '../utils/safeLog';
import { logDebugTiming } from '../utils/requestTiming';
import { BlueprintReconciler } from '../services/BlueprintReconciler';
import { recordPlacementShift, snapshotPlacementWith } from '../services/gitops/nodePlacementProducers';
import { projectCommittedRevisions } from '../helpers/gitopsResponse';
import { assertSafeOutboundUrl, safeRemoteFetch, UnsafeOutboundTargetError } from '../utils/outboundTarget';
import { mintPilotEnrollment as mintPilotEnrollmentForNode, mintPilotEnrollmentToken, pilotEnrollmentHubKey } from '../helpers/pilotEnrollment';
import { buildHubOperatorEnv } from '../helpers/pilotEnrollmentCompose';
import { assessOperatorPinRequest, buildOperatorPinBlockResponse } from '../helpers/operatorPinBlock';
import {
  deriveOperatorPinState,
  deriveRetirementState,
  type OperatorPinKeyView,
  type RetirementState,
} from '../services/operatorAssertion/pinStatus';
import { readRetirementDeliveryEvidence } from '../services/operatorAssertion/retirementDelivery';
import { HubOperatorKeyService } from '../services/operatorAssertion/hubKey';
import { readPilotMigration, armPilotMigration } from '../services/PilotMigrationService';
import { resolvePrimaryUrl } from '../helpers/primaryUrl';
import { isArchiveStorableName } from '../services/cloudBackupArchive';
import { getExistingSealingKey } from '../helpers/registryEnvelopeSeal';
import { SealedSecretDeliveryService, type SealingKeyReport } from '../services/sealedSecrets/SealedSecretDeliveryService';
import { isSealedSecretError } from '../services/sealedSecrets/errors';
import { normalizeNodeAddress, NODE_TOKEN_REQUIRED_CODE, NODE_TOKEN_REQUIRED_MESSAGE } from '../helpers/nodeAddress';
import { nodeCredentialProblem, isUserSessionNodeCredential, userSessionNodeCredentialMessage } from '../helpers/nodeCredential';

const NODE_SCOPE_MESSAGE = 'API tokens cannot manage nodes.';

/**
 * Registration-time installation-identity probes, cached briefly per URL and
 * credential. A user who submits the form twice while a host is unreachable
 * pays the probe timeout once, and a test file that creates many nodes against
 * one address does not multiply it. A failure is cached as "no identity"; the
 * node is still added, unbound, and minting refuses until it binds.
 */
const REGISTRATION_PROBE_TTL_MS = 30_000;
const registrationProbeCache = new Map<string, { at: number; identity: string | null }>();
/**
 * Node names become directory segments in the snapshot archive a node's files
 * are stored under, so a name the tar format cannot store would make every
 * backup that captures this node unreadable. Refuse it where it is entered;
 * the producer also refuses such a name so rows created before this check
 * (or written by a sidecar tool) cannot publish such an archive.
 */
const NODE_NAME_STORAGE_MESSAGE = 'Node name must be valid Unicode text without NUL characters';
const API_URL_REQUIRED_MESSAGE = 'API URL is required for proxy-mode remote nodes';
const REMOTE_META_CACHE_TTL = 3 * 60 * 1000;
const DEFAULT_COMPOSE_DIR = '/app/compose';
const DEFAULT_PILOT_COMPOSE_DIR = '/opt/docker/sencho';

function normalizePilotComposeDir(value: unknown): string | null {
  if (value !== undefined && value !== null && typeof value !== 'string') return null;
  const raw = typeof value === 'string' ? value.trim() : '';
  const candidate = raw || DEFAULT_PILOT_COMPOSE_DIR;
  if (!path.posix.isAbsolute(candidate) || /[\0\r\n]/.test(candidate)) return null;
  // normalize keeps a trailing slash, so `/opt/x/` would otherwise read as a
  // different directory from `/opt/x` (a no-op save then trips the connected-Pilot lock).
  const normalized = path.posix.normalize(candidate);
  let end = normalized.length;
  while (end > 1 && normalized[end - 1] === '/') end -= 1;
  return normalized.slice(0, end);
}

function mintPilotEnrollment(nodeId: number, req: Request): ReturnType<typeof mintPilotEnrollmentForNode> {
  const node = DatabaseService.getInstance().getNode(nodeId);
  if (!node) throw new Error('Node not found');
  const composeDir = normalizePilotComposeDir(node.compose_dir);
  if (!composeDir) throw new Error('Pilot compose directory must be an absolute path');
  return mintPilotEnrollmentForNode(nodeId, resolvePrimaryUrl(req), composeDir, req.user?.username ?? 'operator');
}

export const nodesRouter = Router();

/**
 * Placement as it currently resolves, for every Blueprint.
 *
 * Taken either side of a cordon, and today the two snapshots are always equal,
 * so a cordon revises nothing and reports no revisions. That is the correct
 * answer, not a gap: a cordon suppresses *new* placements, while this snapshot
 * reports what each Blueprint asks for, and those are different questions.
 * `listDesiredNodes` accordingly does not read `cordoned` at all, and the
 * reconciler applies the cordon filter later, when it decides what to place.
 *
 * The comparison is kept rather than short-circuited because it is the same
 * shared helper the label routes use, where placement genuinely does move, and
 * because it is what would start reporting correctly if the desired set ever
 * became cordon-aware. Cheap either way: two in-memory selector evaluations.
 */
function snapshotBlueprintPlacement() {
  const db = DatabaseService.getInstance();
  const nodes = db.getNodes();
  return snapshotPlacementWith(
    (blueprint) => BlueprintReconciler.getInstance().listDesiredNodes(blueprint, nodes).map(n => n.id),
    db.listBlueprints(),
  );
}

nodesRouter.get('/', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'node:read')) return;
  const startedAt = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  let count = 0;
  try {
    const nodes = DatabaseService.getInstance().getNodes();
    count = nodes.length;
    res.json(nodes.map(toPublicNode));
  } catch (error) {
    outcome = 'error';
    res.status(500).json({ error: 'Failed to fetch nodes' });
  } finally {
    // Gateway-owned: /api/nodes is proxy-exempt, so this always runs on the
    // control instance and gates on the gateway's developer_mode.
    logDebugTiming('[Nodes:debug]', {
      route: 'GET /nodes',
      count,
      elapsedMs: Date.now() - startedAt,
      outcome,
    });
  }
});

function csvCell(value: string): string {
  // A spreadsheet formula in a node name or other cell must not run when the
  // operator opens the export. The token alphabet never starts this way.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * Every node's credential reading, for the Fleet view's Pilot re-enrollment
 * sheet. Read-only: no token, no hash, only the generation prefix and state.
 * Admin only, matching the button that opens the sheet: this is credential
 * administration state, not a general fleet read.
 *
 * The pin state is the same advisory value `GET /:id/operator-identity`
 * derives, included here so the Fleet overview can count nodes that need
 * attention without one operator-identity request per node. It is null for a
 * row this workflow does not apply to, exactly like the credential reading's
 * `eligible`: a local node and an API proxy have no Pilot pin to act on.
 */
nodesRouter.get('/pilot/credentials', (req: Request, res: Response) => {
  if (!requireLocalUserSession(req, res)) return;
  if (!requireAdmin(req, res)) return;
  res.set('Cache-Control', 'no-store');
  try {
    const now = Date.now();
    const nodes = DatabaseService.getInstance().getNodes();
    const pilotNodes = nodes.filter((node) => node.type === 'remote' && node.mode === 'pilot_agent');
    // One key list for the whole response: the store is the authority, and
    // reading it per node would repeat the same key decoding for every row.
    // A store that cannot be read leaves the pin reading null rather than
    // failing the credential table the sheet already serves.
    let hubKeys: ReturnType<HubOperatorKeyService['listAllPublicKeys']> | null = null;
    if (pilotNodes.length > 0) {
      try {
        hubKeys = HubOperatorKeyService.getInstance().listAllPublicKeys();
      } catch (error) {
        console.error('Failed to read hub operator keys for Pilot pin state:', error);
      }
    }
    res.json(nodes.map((node) => ({
      nodeId: node.id,
      name: node.name,
      type: node.type,
      mode: node.mode,
      status: node.status,
      credential: readPilotCredential(node, now),
      migration: readPilotMigration(node, now),
      operatorPin: hubKeys !== null && node.type === 'remote' && node.mode === 'pilot_agent'
        ? operatorPinReading(node, hubKeys)
        : null,
    })));
  } catch (error) {
    console.error('Failed to read Pilot credential state:', error);
    res.status(500).json({ error: 'Failed to read Pilot credential state' });
  }
});

/**
 * Bulk re-enrollment: mint a fresh one-use enrollment for each selected Pilot,
 * just in time, and return the tokens once in this response.
 *
 * Session and admin only, signed in on this instance. A saved API token or a
 * node_proxy machine credential is refused, and a hub operator admitted by an
 * assertion is refused by requireLocalUserSession even with an admin role: the
 * registry and enrollment belong to this instance.
 *
 * The token is deliberately absent from every other sink: no log line, no
 * cache header, no audit row. The audit names the operator and each node.
 */
nodesRouter.post('/pilot/re-enroll', enrollmentLimiter, (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (!requireAdmin(req, res)) return;

  const body = (req.body ?? {}) as { nodeIds?: unknown; confirm?: unknown };
  if (body.confirm !== true) {
    res.status(400).json({
      error: 'Confirm that the enrollment tokens are secrets for the selected nodes and must go over your trusted channel.',
      code: 'CONFIRMATION_REQUIRED',
    });
    return;
  }
  if (!Array.isArray(body.nodeIds) || body.nodeIds.length === 0) {
    res.status(400).json({ error: 'Select at least one node.' });
    return;
  }

  const ids: number[] = [];
  for (const raw of body.nodeIds) {
    if (!Number.isInteger(raw) || (raw as number) <= 0) {
      res.status(400).json({ error: 'nodeIds must be a list of positive node ids.' });
      return;
    }
    if (!ids.includes(raw as number)) ids.push(raw as number);
  }

  const db = DatabaseService.getInstance();
  const now = Date.now();
  const username = req.user?.username ?? 'unknown';
  const ip = req.ip || '';
  const results: Array<{
    nodeId: number;
    name: string | null;
    status: 'generated' | 'ineligible' | 'failed';
    error: string | null;
    enrollment: { token: string; expiresAt: number } | null;
    credential: ReturnType<typeof readPilotCredential> | null;
  }> = [];

  for (const nodeId of ids) {
    const node = db.getNode(nodeId);
    if (!node) {
      results.push({ nodeId, name: null, status: 'ineligible', error: 'Node not found.', enrollment: null, credential: null });
      continue;
    }
    if (node.type !== 'remote' || node.mode !== 'pilot_agent') {
      results.push({
        nodeId,
        name: node.name,
        status: 'ineligible',
        error: 'Enrollment only applies to Pilot Agent nodes.',
        enrollment: null,
        credential: readPilotCredential(node, now),
      });
      continue;
    }

    try {
      // The old tunnel is authenticated against the row this replaces, so close
      // it first; a credential that no longer verifies must not stay live.
      PilotTunnelManager.getInstance().closeTunnel(nodeId, PilotCloseCode.EnrollmentRegenerated, 'enrollment regenerated');
      const enrollment = mintPilotEnrollmentToken(nodeId, username);
      db.insertAuditLog({
        timestamp: Date.now(),
        username,
        method: 'POST',
        path: '/api/nodes/pilot/re-enroll',
        status_code: 200,
        node_id: nodeId,
        ip_address: ip,
        summary: `Regenerated Pilot enrollment in bulk for node "${node.name}" (${nodeId}); token not recorded`,
      });
      const fresh = db.getNode(nodeId) ?? node;
      results.push({
        nodeId,
        name: node.name,
        status: 'generated',
        error: null,
        enrollment,
        credential: readPilotCredential(fresh, now),
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to regenerate enrollment';
      results.push({ nodeId, name: node.name, status: 'failed', error: message, enrollment: null, credential: readPilotCredential(node, now) });
    }
  }

  const generated = results.filter((result) => result.status === 'generated');
  const warning = generated.length === 0
    ? 'No enrollment tokens were generated.'
    : `These enrollment tokens are secrets for ${generated.length} node${generated.length === 1 ? '' : 's'}. `
      + 'Deliver each over your own trusted channel. They are shown once in this response and are not recorded.';
  const csv = [
    'node_id,node_name,status,generation_prefix,expires_at,enrollment_token',
    ...results.map((result) => [
      String(result.nodeId),
      csvCell(result.name ?? ''),
      result.status,
      result.credential?.generationPrefix ?? '',
      result.enrollment ? new Date(result.enrollment.expiresAt).toISOString() : '',
      result.enrollment?.token ?? '',
    ].join(',')),
  ].join('\n');

  // The response body is the only place any token appears: no proxy or browser
  // cache may retain it, and the operator has one chance to export it.
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  res.json({
    success: true,
    generatedAt: now,
    nodeCount: generated.length,
    warning,
    once: true,
    results,
    export: {
      format: 'csv' as const,
      filename: `pilot-reenrollment-${new Date(now).toISOString().replace(/[:.]/g, '-')}.csv`,
      content: csv,
    },
  });
});

nodesRouter.get('/scheduling-summary', authMiddleware, (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'node:read')) return;
  try {
    const db = DatabaseService.getInstance();
    const scheduleSummary = db.getNodeSchedulingSummary();
    const updateSummary = db.getNodeUpdateSummary();

    const result: Record<number, {
      active_tasks: number;
      auto_update_enabled: boolean;
      next_run_at: number | null;
      stacks_with_updates: number;
    }> = {};

    for (const s of scheduleSummary) {
      result[s.node_id] = {
        active_tasks: s.active_tasks,
        auto_update_enabled: s.auto_update_enabled === 1,
        next_run_at: s.next_run_at,
        stacks_with_updates: 0,
      };
    }
    for (const u of updateSummary) {
      if (result[u.node_id]) {
        result[u.node_id].stacks_with_updates = u.stacks_with_updates;
      } else {
        result[u.node_id] = {
          active_tasks: 0,
          auto_update_enabled: false,
          next_run_at: null,
          stacks_with_updates: u.stacks_with_updates,
        };
      }
    }

    res.json(result);
  } catch (error) {
    console.error('Failed to fetch node scheduling summary:', error);
    res.status(500).json({ error: 'Failed to fetch node scheduling summary' });
  }
});

nodesRouter.get('/:id', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'node:read', 'node', req.params.id as string)) return;
  try {
    const id = parseInt(req.params.id as string);
    const node = DatabaseService.getInstance().getNode(id);
    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }
    res.json(toPublicNode(node));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch node' });
  }
});

nodesRouter.post('/', enrollmentLimiter, async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (!requirePermission(req, res, 'node:manage')) return;
  try {
    const { name, type, compose_dir, is_default, api_url, api_token, mode } = req.body;

    if (!name || typeof name !== 'string' || name.trim() === '') {
      return res.status(400).json({ error: 'Node name is required' });
    }
    if (!isArchiveStorableName(name)) {
      return res.status(400).json({ error: NODE_NAME_STORAGE_MESSAGE });
    }
    if (!type || !['local', 'remote'].includes(type)) {
      return res.status(400).json({ error: 'Node type must be "local" or "remote"' });
    }

    const resolvedMode: 'proxy' | 'pilot_agent' = type === 'remote' && mode === 'pilot_agent' ? 'pilot_agent' : 'proxy';
    const pilotComposeDir = resolvedMode === 'pilot_agent' ? normalizePilotComposeDir(compose_dir) : null;
    if (resolvedMode === 'pilot_agent' && !pilotComposeDir) {
      return res.status(400).json({ error: 'Pilot compose directory must be an absolute path' });
    }

    if (type === 'remote' && resolvedMode === 'proxy') {
      if (!api_url || typeof api_url !== 'string') {
        return res.status(400).json({ error: API_URL_REQUIRED_MESSAGE });
      }
      const urlCheck = isValidRemoteUrl(api_url);
      if (!urlCheck.valid) {
        return res.status(400).json({ error: urlCheck.reason });
      }
      try {
        await assertSafeOutboundUrl(api_url);
      } catch (error: unknown) {
        if (error instanceof UnsafeOutboundTargetError) {
          const message = error.reason === 'blocked'
            ? 'API URL target is not allowed'
            : 'API URL host could not be resolved';
          return res.status(400).json({ error: message });
        }
        throw error;
      }
      const credentialProblem = nodeCredentialProblem(api_token);
      if (credentialProblem) {
        return res.status(400).json({ error: credentialProblem });
      }
    }

    // For a proxy node there is no tunnel, so its installation identity comes
    // at registration: the hub reads it from the node's own meta after
    // validating its URL and credential, and stores it on the node row. A second
    // node reporting an identity already bound is a restored or cloned node and
    // is refused. An unreachable node is still added, unbound; minting then
    // refuses because there is no audience.
    let operatorInstallationId: string | null = null;
    if (type === 'remote' && resolvedMode === 'proxy' && api_url) {
      // /api/meta is public; the credential adds nothing to this answer and
      // must not sit in an in-memory key.
      const cacheKey = api_url;
      const cached = registrationProbeCache.get(cacheKey);
      if (cached && Date.now() - cached.at < REGISTRATION_PROBE_TTL_MS) {
        operatorInstallationId = cached.identity;
      } else {
        const probe = await probeRemoteMeta(api_url, api_token || '', false, undefined, 2000);
        if (probe.kind === 'ok') {
          operatorInstallationId = probe.meta.operatorInstallationId ?? null;
        } else if (isDebugEnabled()) {
          console.log('[Nodes:diag] Node registration could not read an installation identity:', probe.kind);
        }
        registrationProbeCache.set(cacheKey, { at: Date.now(), identity: operatorInstallationId });
      }
      if (operatorInstallationId) {
        const holder = DatabaseService.getInstance().getNodeByOperatorInstallationId(operatorInstallationId);
        if (holder) {
          return res.status(409).json({
            error: 'Another node already reports this installation identity. A restored or cloned node cannot be registered twice.',
            code: 'NODE_IDENTITY_CONFLICT',
          });
        }
      }
    }

    const id = DatabaseService.getInstance().addNode({
      name,
      type,
      compose_dir: pilotComposeDir ?? (compose_dir || DEFAULT_COMPOSE_DIR),
      is_default: is_default || false,
      api_url: resolvedMode === 'pilot_agent' || !api_url ? '' : (normalizeNodeAddress(api_url) ?? api_url),
      api_token: resolvedMode === 'pilot_agent' ? '' : (api_token || ''),
      mode: resolvedMode,
    });

    NodeRegistry.getInstance().notifyNodeAdded(id);
    console.log(`[Nodes] Created ${type} node "${sanitizeForLog(name)}" (id=${id}, mode=${resolvedMode})`);
    if (operatorInstallationId) {
      const binding = DatabaseService.getInstance().bindNodeOperatorIdentity(id, operatorInstallationId);
      if (!binding.ok) {
        // A race between the check above and this insert: the unique index won.
        DatabaseService.getInstance().deleteNode(id);
        return res.status(409).json({
          error: 'Another node already reports this installation identity.',
          code: 'NODE_IDENTITY_CONFLICT',
        });
      }
    }

    // Backfill replicated security state on the new remote so an operator who
    // adds a node mid-life does not have to wait for the next policy edit
    // before scan_policies and cve_suppressions land. No-op for local nodes
    // and pilot-agent nodes (FleetSyncService.pushResource filters them out).
    if (type === 'remote' && resolvedMode === 'proxy') {
      FleetSyncService.getInstance().pushResourceAsync('scan_policies');
      FleetSyncService.getInstance().pushResourceAsync('cve_suppressions');
    }

    let enrollment: ReturnType<typeof mintPilotEnrollment> | null = null;
    if (resolvedMode === 'pilot_agent') {
      enrollment = mintPilotEnrollment(id, req);
    }

    const isPlainHttp = resolvedMode === 'proxy' && type === 'remote' && api_url && api_url.startsWith('http://');
    markCommunitySupportMilestone(res, 'fleet');
    res.json({
      success: true,
      id,
      ...(enrollment && { enrollment }),
      ...(isPlainHttp && {
        warning: 'This node uses plain HTTP. Use HTTPS or a VPN for connections over the public internet.'
      })
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('A local node already exists')) {
      return res.status(409).json({ error: message });
    }
    if (message.includes('UNIQUE constraint')) {
      return res.status(409).json({ error: 'A node with that name already exists' });
    }
    console.error('Failed to create node:', error);
    res.status(500).json({ error: message || 'Failed to create node' });
  }
});

/**
 * Assisted legacy migration, workflow A. This is a risk acceptance, not a
 * mitigation: whoever presents the node's old credential first receives the new
 * one, and the real agent can be locked out. Only a global admin signed in on
 * this instance may arm it; an API token, a machine credential and a forwarded
 * hub-operator role are refused, and a view cannot reach it at all.
 */
function requireMigrationOperator(req: Request, res: Response): boolean {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return false;
  if (!requireLocalUserSession(req, res)) return false;
  if (!requireAdmin(req, res)) return false;
  return true;
}

function migrationNodeView(node: ReturnType<DatabaseService['getNode']>, now: number) {
  if (!node) return null;
  return {
    nodeId: node.id,
    name: node.name,
    type: node.type,
    mode: node.mode,
    status: node.status,
    connectivity: PilotTunnelManager.getInstance().hasActiveTunnel(node.id) ? 'online' as const : 'offline' as const,
    credential: readPilotCredential(node, now),
    migration: readPilotMigration(node, now),
  };
}

/** Every node's migration reading, for the per-node dialog list. No credential is returned. */
nodesRouter.get('/pilot/migrations', (req: Request, res: Response) => {
  if (!requireMigrationOperator(req, res)) return;
  res.set('Cache-Control', 'no-store');
  try {
    const now = Date.now();
    res.json(DatabaseService.getInstance().getNodes()
      .map((node) => migrationNodeView(node, now))
      .filter((row): row is NonNullable<typeof row> => row != null));
  } catch (error) {
    console.error('Failed to read Pilot migration state:', error);
    res.status(500).json({ error: 'Failed to read Pilot migration state' });
  }
});

/** One node's migration state, attestation, window and recorded steps. */
nodesRouter.get('/:id/pilot/migrate', (req: Request, res: Response) => {
  if (!requireMigrationOperator(req, res)) return;
  const nodeId = Number(req.params.id);
  if (!Number.isInteger(nodeId) || nodeId <= 0) {
    res.status(400).json({ error: 'Invalid node id' });
    return;
  }
  try {
    const node = DatabaseService.getInstance().getNode(nodeId);
    if (!node) {
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.json(migrationNodeView(node, Date.now()));
  } catch (error) {
    console.error('Failed to read Pilot migration state:', error);
    res.status(500).json({ error: 'Failed to read Pilot migration state' });
  }
});

/**
 * Arm one node. The body carries the per-node attestation and the three
 * separate confirmations; the window length is bounded server-side. There is
 * deliberately no bulk form: one node per request.
 */
nodesRouter.post('/:id/pilot/migrate/arm', (req: Request, res: Response) => {
  if (!requireMigrationOperator(req, res)) return;
  const nodeId = Number(req.params.id);
  if (!Number.isInteger(nodeId) || nodeId <= 0) {
    res.status(400).json({ error: 'Invalid node id' });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const result = armPilotMigration({
    nodeId,
    actor: req.user?.username ?? 'unknown',
    attestation: typeof body.attestation === 'string' ? body.attestation : '',
    hostNotCompromised: body.hostNotCompromised === true,
    recoveryPath: body.recoveryPath === true,
    dataDirWritable: body.dataDirWritable === true,
    windowSeconds: typeof body.windowSeconds === 'number' ? body.windowSeconds : undefined,
    ip: req.ip || '',
  });
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, code: result.code });
    return;
  }
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, migration: result.reading });
});

nodesRouter.post('/:id/pilot/enroll', enrollmentLimiter, async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdStr = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdStr)) return;
  try {
    const nodeId = parseInt(nodeIdStr, 10);
    if (!Number.isFinite(nodeId)) {
      return res.status(400).json({ error: 'Invalid node id' });
    }
    const node = DatabaseService.getInstance().getNode(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    if (node.type !== 'remote' || node.mode !== 'pilot_agent') {
      return res.status(400).json({ error: 'Enrollment only applies to pilot-agent nodes' });
    }
    PilotTunnelManager.getInstance().closeTunnel(nodeId, PilotCloseCode.EnrollmentRegenerated, 'enrollment regenerated');
    const enrollment = mintPilotEnrollment(nodeId, req);
    res.json({ success: true, enrollment });
  } catch (error: unknown) {
    console.error('Failed to regenerate pilot enrollment:', error);
    const message = error instanceof Error ? error.message : 'Failed to regenerate enrollment';
    res.status(500).json({ error: message });
  }
});

function operatorReportedKeyIds(node: Node): string[] {
  return (node.operator_reported_key_ids ?? '')
    .split(',')
    .map((kid) => kid.trim())
    .filter(Boolean);
}

/**
 * The advisory pin state for a row, from the key ids the node last reported
 * and the hub's key list. The credentials payload and the identity route share
 * this derivation so the Fleet line cannot disagree with the node panel.
 */
function operatorPinReading(
  node: Node,
  keys: readonly OperatorPinKeyView[],
): {
  state: ReturnType<typeof deriveOperatorPinState>;
  reportedAt: number | null;
} {
  return {
    state: deriveOperatorPinState({
      reportedKeyIds: operatorReportedKeyIds(node),
      reportedAt: node.operator_reported_at ?? null,
      keys,
      identityBound: Boolean(node.operator_installation_id),
    }),
    reportedAt: node.operator_reported_at ?? null,
  };
}

/**
 * The advisory pin status for one node, as of its last authenticated connect.
 * Display only: no minting, handshake or key-trust decision reads this.
 */
function operatorPinStatusView(node: Node): {
  reportedKeyIds: string[];
  reportedAt: number | null;
  activeKid: string;
  activeFingerprint: string;
  retiredKids: string[];
  state: ReturnType<typeof deriveOperatorPinState>;
} {
  const hub = HubOperatorKeyService.getInstance();
  const active = hub.getActivePublicKey();
  const keys = hub.listAllPublicKeys();
  const reading = operatorPinReading(node, keys);
  return {
    reportedKeyIds: operatorReportedKeyIds(node),
    reportedAt: reading.reportedAt,
    activeKid: active.kid,
    activeFingerprint: active.fingerprint,
    retiredKids: keys.filter((key) => key.retiredAt !== null).map((key) => key.kid),
    state: reading.state,
  };
}

/** Whether this node still accepts each key this hub has retired. Empty for the local node. */
function retiredKeyStates(node: Node): Array<{ kid: string; state: RetirementState }> {
  const delivery = readRetirementDeliveryEvidence();
  return HubOperatorKeyService.getInstance().listAllPublicKeys()
    .filter((key) => key.retiredAt !== null)
    .flatMap((key) => {
      const state = deriveRetirementState(node, key, delivery);
      return state === null ? [] : [{ kid: key.kid, state }];
    });
}

/**
 * The out-of-band pin block for one existing remote Pilot.
 *
 * Read-only. It renders the active hub operator key in the exact shape the
 * agent's environment install consumes, so an operator can pin an existing
 * Pilot without minting a fresh enrollment, closing a tunnel or changing the
 * node row. A local node and a proxy node have no pin block: a local node is
 * already local, and a proxy node pins through its own local trust route.
 *
 * The response is split by transport. Only a loopback request, or a verified
 * confidential request through a trusted TLS proxy, gets the copyable material.
 * Any other plain HTTP request gets only the informational view and a statement
 * that this page is not a trust anchor. An operator who copies a substituted
 * block from a tampered page and compares it with the agent log would otherwise
 * compare two values from the same page and learn nothing.
 */
nodesRouter.get('/:id/operator-pin', (req: Request, res: Response): void => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdRaw = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdRaw)) return;
  const nodeId = parseNodeIdParam(nodeIdRaw, res);
  if (nodeId === null) return;
  const node = DatabaseService.getInstance().getNode(nodeId)!;
  if (node.type !== 'remote') {
    res.status(404).json({
      error: 'The pin block applies to a remote Pilot node. This is the local node.',
      code: 'NODE_PIN_NOT_PILOT',
      reason: 'local_node',
    });
    return;
  }
  if (node.mode !== 'pilot_agent') {
    res.status(404).json({
      error: 'The pin block applies to a remote Pilot node. A proxy node pins the hub key on itself.',
      code: 'NODE_PIN_NOT_PILOT',
      reason: 'proxy_node',
    });
    return;
  }

  const key = pilotEnrollmentHubKey();
  if (!key) {
    res.status(500).json({
      error: "Could not read this hub's operator key.",
      code: 'HUB_OPERATOR_KEY_UNAVAILABLE',
    });
    return;
  }
  const environment = buildHubOperatorEnv({
    instanceId: key.instanceId,
    kid: key.kid,
    publicKeyDerBase64: key.publicKeyDerBase64,
    activatedAt: key.activatedAt,
  });
  const status = operatorPinStatusView(node);
  const confidentiality = assessOperatorPinRequest({
    socketEncrypted: (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true,
    forwardedProto: req.headers['x-forwarded-proto'] as string | undefined,
    peerAddress: (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress,
  });
  res.set('Cache-Control', 'no-store');
  res.json(buildOperatorPinBlockResponse({
    material: {
      instanceId: key.instanceId,
      kid: key.kid,
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint,
      activatedAt: key.activatedAt,
      environment: { ...environment.values },
      yamlLines: environment.yamlLines,
    },
    confidentiality,
    status: { state: status.state, stateAsOf: status.reportedAt },
  }));
});

/**
 * Read a node's bound and pending installation identities and the pin state
 * derived from the key ids it last reported. The local administrator sees the
 * exact pending value before confirming it. `state` is advisory and as of the
 * last connect; minting still follows the live capability probe.
 */
nodesRouter.get('/:id/operator-identity', (req: Request, res: Response): void => {
  const nodeIdRaw = req.params.id as string;
  if (!requireLocalUserSession(req, res)) return;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdRaw)) return;
  const nodeId = parseNodeIdParam(nodeIdRaw, res);
  if (nodeId === null) return;
  const node = DatabaseService.getInstance().getNode(nodeId)!;
  const status = operatorPinStatusView(node);
  res.set('Cache-Control', 'no-store');
  res.json({
    retiredKeys: retiredKeyStates(node),
    bound: node.operator_installation_id ?? null,
    boundAt: node.operator_identity_bound_at ?? null,
    pending: node.operator_pending_installation_id ?? null,
    pendingAt: node.operator_pending_identity_at ?? null,
    reportedKeyIds: status.reportedKeyIds,
    reportedAt: status.reportedAt,
    activeKid: status.activeKid,
    activeFingerprint: status.activeFingerprint,
    retiredKids: status.retiredKids,
    state: status.state,
  });
});

/**
 * Re-read a remote node's installation identity, or confirm a recorded pending
 * one.
 *
 * Registration does this once. A node that was offline then is bound here. A
 * changed identity is recorded as pending by the tunnel or this route, minting
 * stays stopped, and only `confirm: true` with the exact recorded value turns
 * it into the binding. A fresh probe is never accepted as confirmation, so a
 * reconnect loop cannot walk a changed value in.
 */
nodesRouter.post('/:id/operator-identity/refresh', async (req: Request, res: Response): Promise<void> => {
  const nodeIdRaw = req.params.id as string;
  if (!requireLocalUserSession(req, res)) return;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdRaw)) return;
  const nodeId = parseNodeIdParam(nodeIdRaw, res);
  if (nodeId === null) return;
  const db = DatabaseService.getInstance();
  const node = db.getNode(nodeId)!;
  if (node.type !== 'remote') {
    res.status(400).json({ error: 'Only a remote node has an installation identity to bind.', code: 'NODE_IDENTITY_NOT_REMOTE' });
    return;
  }

  const pending = node.operator_pending_installation_id ?? null;
  if (pending) {
    if (req.body?.confirm !== true) {
      res.status(409).json({
        error: 'This node presented a different installation identity. Confirm the recorded value to re-bind it.',
        code: 'NODE_IDENTITY_CHANGED',
        current: node.operator_installation_id ?? null,
        pending,
      });
      return;
    }
    if (typeof req.body?.installationId === 'string' && req.body.installationId !== pending) {
      res.status(409).json({
        error: 'The confirmed value does not match the identity the node presented.',
        code: 'NODE_IDENTITY_CHANGED',
        pending,
      });
      return;
    }
    const confirmed = db.confirmNodeOperatorIdentity(nodeId, pending);
    if (!confirmed.ok) {
      res.status(409).json({
        error: confirmed.reason === 'bound_elsewhere'
          ? 'Another node already reports this installation identity.'
          : 'The pending identity could not be confirmed.',
        code: confirmed.reason === 'bound_elsewhere' ? 'NODE_IDENTITY_CONFLICT' : 'NODE_IDENTITY_CHANGED',
      });
      return;
    }
    res.json({ success: true, installationId: pending, boundAt: Date.now(), confirmed: true });
    return;
  }

  const probe = await NodeRegistry.getInstance().probeRemoteMeta(nodeId);
  if (probe.kind !== 'ok') {
    res.status(503).json({
      error: 'The node did not answer, so its installation identity cannot be read right now.',
      code: 'NODE_IDENTITY_UNAVAILABLE',
    });
    return;
  }
  const presented = probe.meta.operatorInstallationId ?? null;
  if (!presented) {
    res.status(409).json({
      error: 'This node does not report an installation identity. Upgrade it before operator administration can be bound.',
      code: 'NODE_IDENTITY_UNAVAILABLE',
    });
    return;
  }

  const existing = node.operator_installation_id ?? null;
  if (existing && existing !== presented) {
    // Record, never bind. Minting is stopped while the pending value exists.
    const recorded = db.recordNodeOperatorIdentityPending(nodeId, presented);
    if (!recorded.ok) {
      res.status(409).json({
        error: 'Another node already reports this installation identity.',
        code: 'NODE_IDENTITY_CONFLICT',
      });
      return;
    }
    res.status(409).json({
      error: 'This node presented a different installation identity. Confirm the recorded value to re-bind it.',
      code: 'NODE_IDENTITY_CHANGED',
      current: existing,
      pending: presented,
    });
    return;
  }

  if (existing === presented) {
    res.json({ success: true, installationId: presented, boundAt: node.operator_identity_bound_at ?? null });
    return;
  }

  const binding = db.bindNodeOperatorIdentity(nodeId, presented);
  if (!binding.ok) {
    res.status(409).json({
      error: binding.reason === 'bound_elsewhere'
        ? 'Another node already reports this installation identity.'
        : 'This node presented a different installation identity.',
      code: binding.reason === 'bound_elsewhere' ? 'NODE_IDENTITY_CONFLICT' : 'NODE_IDENTITY_CHANGED',
    });
    return;
  }
  res.json({ success: true, installationId: presented, boundAt: Date.now() });
});

nodesRouter.put('/:id', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeId = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeId)) return;
  try {
    const id = parseInt(nodeId);
    const updates = req.body;

    // Credential verification is written by the tunnel handler only, when a
    // node presents the current generation. A client edit must never be able
    // to forge a "current" reading.
    delete updates.pilot_credential_verified_at;
    delete updates.pilot_credential_generation;
    delete updates.pilot_reenrollment_requested_at;
    // The same holds for the keys the node reported: only its own connect says so.
    delete updates.operator_reported_key_ids;
    delete updates.operator_reported_at;
    delete updates.operator_reported_retired_key_ids;

    // Keep the existing credential unless a real new token is supplied: the
    // stored token is never returned to the client, so an untouched edit form
    // must not clear it. Anything that is not a non-empty string (blank, null,
    // missing, wrong type) drops the field here (defense-in-depth alongside the
    // frontend) so it can never overwrite a configured token; only a non-empty
    // string rotates it.
    if (typeof updates.api_token !== 'string' || updates.api_token.trim() === '') {
      delete updates.api_token;
    } else {
      const credentialProblem = nodeCredentialProblem(updates.api_token);
      if (credentialProblem) {
        return res.status(400).json({ error: credentialProblem });
      }
    }

    const existingNode = DatabaseService.getInstance().getNode(id);
    if (!existingNode) {
      return res.status(404).json({ error: 'Node not found' });
    }

    // POST and PUT both reject blank or whitespace-only names with the same
    // message. Stored names are not trimmed. An unchanged name is exempt so a
    // legacy row created before POST gained this check can still be saved as-is.
    const nameChanged = updates.name !== undefined && updates.name !== existingNode.name;
    if (nameChanged && (typeof updates.name !== 'string' || updates.name.trim() === '')) {
      return res.status(400).json({ error: 'Node name is required' });
    }
    if (nameChanged && typeof updates.name === 'string' && !isArchiveStorableName(updates.name)) {
      return res.status(400).json({ error: NODE_NAME_STORAGE_MESSAGE });
    }
    // Best-effort pre-check; the catch below remaps a racing UNIQUE violation
    // to the same 409.
    if (nameChanged && DatabaseService.getInstance().getNodes().some((n) => n.name === updates.name)) {
      return res.status(409).json({ error: 'A node with that name already exists' });
    }

    if (existingNode.mode === 'pilot_agent' && updates.compose_dir !== undefined) {
      const composeDir = normalizePilotComposeDir(updates.compose_dir);
      if (!composeDir) {
        return res.status(400).json({ error: 'Pilot compose directory must be an absolute path' });
      }
      // After the Pilot has connected, its compose directory is a deployed bind
      // mount. Changing it through an ordinary save would leave the running
      // agent pointing at the old path, so the change is refused and relocation
      // stays a separate, previewed operation. An unchanged value still saves,
      // as does an edit to any other field.
      const currentComposeDir = normalizePilotComposeDir(existingNode.compose_dir) ?? DEFAULT_PILOT_COMPOSE_DIR;
      if (existingNode.pilot_last_seen != null && composeDir !== currentComposeDir) {
        return res.status(409).json({
          error: 'This Pilot has already connected. Changing its Compose directory is a relocation, which is a separate operation.',
          code: 'PILOT_COMPOSE_DIR_LOCKED',
        });
      }
      updates.compose_dir = composeDir;
    }

    if (updates.type !== undefined && !['local', 'remote'].includes(updates.type)) {
      return res.status(400).json({ error: 'Node type must be "local" or "remote"' });
    }

    // A node in proxy mode is only reachable at its address.
    const nextMode = updates.mode ?? existingNode.mode;
    const lacksAddress = updates.api_url === ''
      || (existingNode.mode === 'pilot_agent' && !(updates.api_url ?? existingNode.api_url));
    if (existingNode.type === 'remote' && nextMode !== 'pilot_agent' && lacksAddress) {
      return res.status(400).json({ error: API_URL_REQUIRED_MESSAGE });
    }

    if (updates.api_url !== undefined && updates.api_url !== '') {
      if (typeof updates.api_url !== 'string') {
        return res.status(400).json({ error: 'API URL must be text' });
      }
      const urlCheck = isValidRemoteUrl(updates.api_url);
      if (!urlCheck.valid) {
        return res.status(400).json({ error: urlCheck.reason });
      }
      try {
        await assertSafeOutboundUrl(updates.api_url);
      } catch (error: unknown) {
        if (error instanceof UnsafeOutboundTargetError) {
          const message = error.reason === 'blocked'
            ? 'API URL target is not allowed'
            : 'API URL host could not be resolved';
          return res.status(400).json({ error: message });
        }
        throw error;
      }
    }

    // A saved token belongs to the address it was entered for, so a new address
    // is saved only together with its own token. Read the node again here: it can
    // change during the lookup above, and nothing may be awaited between this
    // check and the save.
    const nodeBefore = DatabaseService.getInstance().getNode(id) ?? existingNode;
    const savedUrl = nodeBefore.api_url ?? '';
    if (updates.api_url && updates.api_url !== savedUrl) {
      const plainUrl = normalizeNodeAddress(updates.api_url);
      if (plainUrl !== normalizeNodeAddress(savedUrl) && updates.api_token === undefined) {
        return res.status(400).json({ error: NODE_TOKEN_REQUIRED_MESSAGE, code: NODE_TOKEN_REQUIRED_CODE });
      }
      updates.api_url = plainUrl ?? updates.api_url;
    }

    DatabaseService.getInstance().updateNode(id, updates);

    NodeRegistry.getInstance().evictConnection(id);
    NodeRegistry.getInstance().notifyNodeUpdated(id);
    console.log(`[Nodes] Updated node ${id} ("${sanitizeForLog(existingNode.name)}")`);

    // Trigger 2: if the address or the api_token of a proxy-mode remote changed,
    // its mesh bridge still runs to the old target: replace it. Gate on actual
    // value change so a Save that only edits name / compose_dir does not cycle
    // the bridge (the frontend sends the full formData on every Save).
    const addressChanged =
      typeof updates.api_url === 'string' &&
      normalizeNodeAddress(updates.api_url) !== normalizeNodeAddress(savedUrl);
    const tokenChanged =
      typeof updates.api_token === 'string' &&
      updates.api_token !== nodeBefore.api_token;
    if ((addressChanged || tokenChanged) && nodeBefore.type === 'remote' && nodeBefore.mode === 'proxy') {
      const reason = addressChanged ? 'node address changed' : 'peer token rotated';
      const dialer = MeshProxyTunnelDialer.getInstance();
      if (nextMode !== 'pilot_agent' && DatabaseService.getInstance().getNodeMeshEnabled(id)) {
        void dialer.redialBridge(id, reason).catch((err) => {
          console.warn(`[Mesh] re-dial failed for node ${id} (${reason}): ${(err as Error).message}`);
        });
      } else {
        dialer.closeBridge(id, reason);
      }
    }

    const isPlainHttp = updates.api_url && updates.api_url.startsWith('http://');
    res.json({
      success: true,
      ...(isPlainHttp && {
        warning: 'This node uses plain HTTP. Use HTTPS or a VPN for connections over the public internet.'
      })
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('Node type cannot be changed')) {
      return res.status(400).json({ error: message });
    }
    if (message.includes('UNIQUE constraint')) {
      return res.status(409).json({ error: 'A node with that name already exists' });
    }
    console.error('Failed to update node:', error);
    res.status(500).json({ error: message || 'Failed to update node' });
  }
});

nodesRouter.delete('/:id', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  try {
    const id = parseInt(nodeIdParam);
    const existing = DatabaseService.getInstance().getNode(id);
    if (!existing) {
      return res.status(404).json({ error: 'Node not found' });
    }
    if (existing.is_default) {
      return res.status(400).json({ error: 'Cannot delete the default node' });
    }
    // Release any live tunnel or mesh bridge before deleting the record so it is
    // freed immediately rather than lingering until the peer disconnects. Close a
    // proxy-mode mesh bridge through its dialer FIRST: closeBridge removes the
    // bridge before closing it, so the dialer does not schedule a reactive redial
    // against a node that is about to disappear. closeTunnel then closes a
    // pilot-agent tunnel; both are no-ops when this node has no such bridge (a
    // local node, or one with no active connection). Mirrors the re-enroll path.
    MeshProxyTunnelDialer.getInstance().closeBridge(id, 'node deleted');
    PilotTunnelManager.getInstance().closeTunnel(id, PilotCloseCode.NormalClosure, 'node deleted');
    // Local-socket nodes: ready tombstone + recovery-row retirement in the same
    // transaction as the node delete, then sweep tags/paths. Remote hub records
    // create no Docker cleanup tombstone.
    const movedBlueprints = existing.type === 'local'
      ? await DeployedStackDeletionService.getInstance().deleteLocalNode(id)
      : DeployedStackDeletionService.getInstance().deleteNodeWithGitOps(id);
    NodeRegistry.getInstance().evictConnection(id);
    NodeRegistry.getInstance().notifyNodeRemoved(id);
    CacheService.getInstance().invalidate(`${REMOTE_META_NAMESPACE}:${id}`);
    FleetUpdateTrackerService.getInstance().delete(id);
    ImageUpdateService.getInstance().clearNodeRuntimeMaps(id);
    console.log(`[Nodes] Deleted node ${id} ("${sanitizeForLog(existing.name)}")`);
    res.json({ success: true, gitopsRevisions: projectCommittedRevisions(movedBlueprints, 'node delete') });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('Cannot delete the only local node')) {
      return res.status(400).json({ error: message });
    }
    console.error('Failed to delete node:', error);
    res.status(500).json({ error: message || 'Failed to delete node' });
  }
});

nodesRouter.post('/:id/cordon', (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  if (!/^[1-9]\d*$/.test(nodeIdParam)) {
    res.status(400).json({ error: 'Invalid node id' });
    return;
  }
  const id = parseInt(nodeIdParam, 10);
  const rawReason = (req.body && typeof req.body === 'object') ? (req.body as { reason?: unknown }).reason : undefined;
  let reason: string | null = null;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') {
      res.status(400).json({ error: 'reason must be a string' });
      return;
    }
    const trimmed = rawReason.trim();
    if (trimmed.length > 256) {
      res.status(400).json({ error: 'reason must be 256 characters or fewer' });
      return;
    }
    reason = trimmed.length > 0 ? trimmed : null;
  }
  try {
    const existing = DatabaseService.getInstance().getNode(id);
    if (!existing) {
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    // The cordon and the placement it moves commit together.
    const { node: updated, moved } = DatabaseService.getInstance().getDb().transaction(() => {
      const before = snapshotBlueprintPlacement();
      const node = DatabaseService.getInstance().setNodeCordoned(id, true, reason);
      const moved = existing.cordoned
        ? []
        : recordPlacementShift(before, snapshotBlueprintPlacement(), req.user?.username ?? null, 'node_cordon');
      return { node, moved };
    })();
    if (isDebugEnabled()) console.log('[Federation:diag] cordoned node=%s reasonLen=%s', sanitizeForLog(id), sanitizeForLog(reason?.length ?? 0));
    res.set('cache-control', 'no-store').json({ ...toPublicNode(updated!), gitopsRevisions: projectCommittedRevisions(moved, 'node cordon') });
  } catch (error: unknown) {
    console.error('Failed to cordon node:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to cordon node' });
  }
});

nodesRouter.post('/:id/uncordon', (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  if (!/^[1-9]\d*$/.test(nodeIdParam)) {
    res.status(400).json({ error: 'Invalid node id' });
    return;
  }
  const id = parseInt(nodeIdParam, 10);
  try {
    const existing = DatabaseService.getInstance().getNode(id);
    if (!existing) {
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    const { node: updated, moved } = DatabaseService.getInstance().getDb().transaction(() => {
      const before = snapshotBlueprintPlacement();
      const node = DatabaseService.getInstance().setNodeCordoned(id, false, null);
      const moved = existing.cordoned
        ? recordPlacementShift(before, snapshotBlueprintPlacement(), req.user?.username ?? null, 'node_uncordon')
        : [];
      return { node, moved };
    })();
    res.set('cache-control', 'no-store').json({ ...toPublicNode(updated!), gitopsRevisions: projectCommittedRevisions(moved, 'node uncordon') });
  } catch (error: unknown) {
    console.error('Failed to uncordon node:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to uncordon node' });
  }
});

function parseNodeIdParam(raw: string, res: Response): number | null {
  const id = parseInt(raw, 10);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid node id' });
    return null;
  }
  if (!DatabaseService.getInstance().getNode(id)) {
    res.status(404).json({ error: 'Node not found' });
    return null;
  }
  return id;
}

/** The response shape the Sealing key sheet reads. */
function sealingKeyView(report: SealingKeyReport) {
  return {
    kind: 'remote' as const,
    readiness: report.readiness,
    pinned: report.pinned
      ? {
        fingerprint: report.pinned.fingerprint,
        registeredAt: report.pinned.registeredAt,
        confidential: report.pinned.confidential,
        confirmedBy: report.pinned.confirmedBy,
        confirmedAt: report.pinned.confirmedAt,
      }
      : null,
    presented: report.presented,
  };
}

/**
 * A node's sealing key status. For this instance: its own fingerprint. For a
 * remote node: whether it can receive a sealed secret, the pinned key and the
 * key it presents now (one capability probe and one key fetch, on demand).
 */
nodesRouter.get('/:id/sealing-key', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  const id = parseNodeIdParam(nodeIdParam, res);
  if (id === null) return;
  try {
    res.set('Cache-Control', 'no-store');
    const node = DatabaseService.getInstance().getNode(id);
    if (node?.type !== 'remote') {
      const own = getExistingSealingKey();
      if (!own) {
        res.status(503).json({ error: 'This instance has no sealing key yet. Restart Sencho to create it.' });
        return;
      }
      res.json({ kind: 'local', fingerprint: own.fingerprint });
      return;
    }
    res.json(sealingKeyView(await SealedSecretDeliveryService.getInstance().evaluateReadiness(id)));
  } catch (error: unknown) {
    console.error('[Nodes] Sealing key status failed:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to read the sealing key status' });
  }
});

/**
 * An Admin confirms a remote node's sealing key fingerprint out of band, which
 * trusts the key for sealed delivery when it was never seen over a
 * confidential connection.
 */
nodesRouter.post('/:id/sealing-key/confirm', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (req.machineAuthScope) {
    res.status(403).json({ error: 'Only a signed-in Admin can confirm a sealing key.' });
    return;
  }
  if (!requireAdmin(req, res)) return;
  const id = parseNodeIdParam(req.params.id as string, res);
  if (id === null) return;
  const fingerprint = (req.body as { fingerprint?: unknown } | undefined)?.fingerprint;
  if (typeof fingerprint !== 'string' || fingerprint.length === 0 || fingerprint.length > 128) {
    res.status(400).json({ error: 'fingerprint is required' });
    return;
  }
  if (DatabaseService.getInstance().getNode(id)?.type !== 'remote') {
    res.status(400).json({ error: 'Only a remote node\'s sealing key needs confirmation' });
    return;
  }
  try {
    const report = await SealedSecretDeliveryService.getInstance().confirmFingerprint(id, fingerprint, req.user?.username ?? 'unknown');
    res.json(sealingKeyView(report));
  } catch (error: unknown) {
    if (isSealedSecretError(error)) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    console.error('[Nodes] Sealing key confirmation failed:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(500).json({ error: 'Failed to confirm the sealing key' });
  }
});

/**
 * Clear the hub-pinned sealing public key for a remote node (TOFU reset). The
 * row carries the sealed-delivery trust too, so both go together. The next
 * contact re-pins whatever key the target presents.
 */
nodesRouter.delete('/:id/sealing-key', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  try {
    const id = parseInt(nodeIdParam, 10);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid node id' });
      return;
    }
    const db = DatabaseService.getInstance();
    const node = db.getNode(id);
    if (!node) {
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    if (node.type !== 'remote') {
      res.status(400).json({ error: 'Sealing key pins apply only to remote nodes' });
      return;
    }
    const previous = db.getNodeSealingKey(id);
    db.clearNodeSealingKey(id);
    console.log(
      `[Nodes] Sealing key pin cleared for node ${id} ("${sanitizeForLog(node.name)}")`,
      previous ? { fingerprint: previous.fingerprint } : { fingerprint: null },
    );
    res.status(204).send();
  } catch (error: unknown) {
    console.error('Failed to clear node sealing key:', error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to clear sealing key pin') });
  }
});

/**
 * Reset the FleetSync control anchor on a remote peer.
 *
 * Proxies POST /api/fleet/role/reanchor to the peer using its stored
 * Bearer token. On success, clears every sticky-error row for this node
 * so the next push re-attempts cleanly and the peer accepts the central's
 * fingerprint as the new anchor.
 *
 * Used when a peer was previously enrolled by a different central:
 * FleetSync keeps 409'ing every reconcile tick, the sticky flag halts
 * retries, and this endpoint is the one-click operator recovery.
 */
nodesRouter.post('/:id/fleet-sync/reset-anchor', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  // Also requireAdmin so reset stays symmetric with GET /api/fleet/sync-status.
  // A node-admin must not reset anchors they cannot observe (status is admin-only).
  if (!requireAdmin(req, res)) return;
  try {
    const id = parseInt(nodeIdParam, 10);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid node id' });
      return;
    }
    const node = DatabaseService.getInstance().getNode(id);
    if (!node) {
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    if (node.type !== 'remote' || node.mode !== 'proxy') {
      res.status(400).json({ error: 'Reset anchor only applies to proxy-mode remote nodes' });
      return;
    }
    if (!node.api_url || !node.api_token) {
      res.status(400).json({ error: 'Node is missing api_url or api_token' });
      return;
    }

    const baseUrl = node.api_url.replace(/\/$/, '');
    let peerResponse: globalThis.Response;
    try {
      peerResponse = await safeRemoteFetch(`${baseUrl}/api/fleet/role/reanchor`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${node.api_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ override: true }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (networkErr) {
      const message = getErrorMessage(networkErr, 'Failed to reach peer');
      console.warn(`[Nodes] Reset anchor unreachable for node ${id}: ${message}`);
      res.status(504).json({ error: `Peer unreachable: ${message}` });
      return;
    }

    if (!peerResponse.ok) {
      const status = peerResponse.status;
      const body = await peerResponse.json().catch(() => ({}));
      const peerError = (body as { error?: string })?.error
        ?? `Peer returned HTTP ${status}`;
      if (status === 401 || status === 403) {
        console.warn(`[Nodes] Reset anchor rejected by peer ${id}: ${peerError}`);
        res.status(502).json({
          error: `Peer rejected the reanchor request: ${peerError}. The node's API token may need to be regenerated.`,
        });
        return;
      }
      res.status(502).json({ error: peerError });
      return;
    }

    DatabaseService.getInstance().clearFleetSyncStickyForNode(id);
    console.log(`[Nodes] Fleet-sync anchor reset on node ${id} ("${node.name}")`);
    res.json({ success: true });
  } catch (error: unknown) {
    console.error('Failed to reset fleet-sync anchor:', error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to reset fleet-sync anchor') });
  }
});

nodesRouter.post('/:id/test', async (req: Request, res: Response) => {
  if (rejectApiTokenScope(req, res, NODE_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  const nodeIdParam = req.params.id as string;
  if (!requirePermission(req, res, 'node:manage', 'node', nodeIdParam)) return;
  try {
    const id = parseInt(nodeIdParam);
    // The connection test uses the stored credential directly, without the
    // proxy's relay headers, so apply the same saved-session rule here. An
    // admin may still test the node; a node-admin may not use that credential.
    const testedNode = DatabaseService.getInstance().getNode(id);
    if (
      testedNode
      && testedNode.type === 'remote'
      && req.user?.role !== 'admin'
      && isUserSessionNodeCredential(testedNode.api_token ?? '')
    ) {
      console.warn(`[Nodes] Refused connection test for node ${id}: saved credential is a user session`);
      res.status(403).json({
        error: userSessionNodeCredentialMessage(testedNode.name),
        code: 'NODE_CREDENTIAL_NOT_SUPPORTED',
      });
      return;
    }
    const startedAt = Date.now();
    const result = await NodeRegistry.getInstance().testConnection(id);
    // An explicit test is the operator asking for fresh truth: drop the cached
    // /api/meta so the next read rebuilds version and capabilities live rather
    // than serving a value up to the remote-meta TTL old.
    invalidateRemoteMetaCache(id);
    if (!result.success) {
      console.warn(`[Nodes] Connection test failed for node ${id}: ${sanitizeForLog(result.error ?? 'unknown')}`);
    }
    if (isDebugEnabled()) {
      console.log(`[Nodes:diag] test node=${id} success=${result.success} ms=${Date.now() - startedAt}`);
    }
    res.json(result);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Connection test failed';
    res.status(500).json({ success: false, error: message });
  }
});

nodesRouter.get('/:id/meta', authMiddleware, async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'node:read', 'node', req.params.id as string)) return;
  const startedAt = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  let id = NaN;
  let nodeType = 'unknown';
  try {
    id = parseInt(req.params.id as string);
    const node = DatabaseService.getInstance().getNode(id);
    if (!node) {
      outcome = 'error';
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    nodeType = node.type;

    if (node.type === 'local') {
      res.json({ version: getSenchoVersion(), capabilities: getActiveCapabilities() });
      return;
    }

    const cacheKey = `${REMOTE_META_NAMESPACE}:${id}`;
    const meta = await CacheService.getInstance().getOrFetch<RemoteMeta>(
      cacheKey,
      REMOTE_META_CACHE_TTL,
      async () => {
        const fetched = await NodeRegistry.getInstance().fetchMetaForNode(id);
        if (fetched.version === null) {
          throw new Error('Remote meta fetch returned null version');
        }
        return fetched;
      },
    );

    res.json(meta);
  } catch (error: unknown) {
    outcome = 'error';
    console.error('Failed to fetch node meta:', error);
    const message = getErrorMessage(error, 'Failed to fetch node metadata');
    res.status(500).json({ error: message });
  } finally {
    // Gateway-owned: the frontend fetches meta with localOnly, so this runs on
    // the control instance and gates on the gateway's developer_mode.
    logDebugTiming('[Nodes:debug]', {
      route: 'GET /nodes/:id/meta',
      node: id,
      type: nodeType,
      elapsedMs: Date.now() - startedAt,
      outcome,
    });
  }
});
