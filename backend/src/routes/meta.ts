import { Router, type Request, type Response } from 'express';
import { getActiveCapabilities, getSenchoVersion } from '../services/CapabilityRegistry';
import { classifyImageChannel } from '../helpers/imageChannel';
import { classifyBuildChannel, isRepinBlocked } from '../helpers/selfUpdateCompose';
import { MeshService } from '../services/MeshService';
import SelfUpdateService from '../services/SelfUpdateService';
import SelfIdentityService from '../services/SelfIdentityService';
import { ImageOperationService } from '../services/ImageOperationService';
import { NodeInstallationIdentity, NodeOperatorKeyring } from '../services/operatorAssertion/nodeIdentity';
import { OP_ASSERTION_CAPABILITY, OP_ASSERTION_V2_CAPABILITY } from '../services/operatorAssertion/capability';

// Captured at boot. Exposed via /api/health and /api/meta so the Fleet update
// overlay can distinguish a brand-new process from the old one still mid-pull.
const processStartedAt = Date.now();

export const metaRouter = Router();

// Public health endpoint (no auth). Used by Docker HEALTHCHECK and uptime monitors.
// The `mesh.dataPlane` block reports whether `MeshService.setupMeshNetwork`
// completed successfully; an `ok: false` value means cross-node mesh routing
// is disabled on this node and the operator should consult the activity log
// or set `SENCHO_MESH_SUBNET` to a free /24 and restart the container.
metaRouter.get('/health', (_req: Request, res: Response): void => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    startedAt: processStartedAt,
    mesh: {
      dataPlane: MeshService.getInstance().getDataPlaneStatus(),
    },
  });
});

// Public meta endpoint. Returns this instance's version and supported
// capabilities. No auth required (like /health). Used by remote nodes during
// connection tests.
//
// Image-pin fields are intentionally limited to the non-sensitive subset:
// `imagePinKind` (a bounded enum), `updateBlocked` (a boolean), and
// `imageChannel` (community|hardened|unknown). The full composeImageRef is
// NEVER exposed here because this endpoint is public and the ref can carry a
// private registry/repository name.
metaRouter.get('/meta', async (_req: Request, res: Response): Promise<void> => {
  const selfUpdate = SelfUpdateService.getInstance();
  // A bounded code (update_failed or an endpoint_provider_* outcome), never the error text.
  const updateError = selfUpdate.getLastErrorCode();
  const pin = await selfUpdate.getPinInfo({ cacheOnly: true });
  const completedAt = ImageOperationService.getInstance().getEndpointProviderCompletedAt();
  const updateBlocked = pin ? isRepinBlocked(pin.pinKind) : false;
  const runningRef = SelfIdentityService.getInstance().getBuildInfo().imageRef;
  // Bounded (never free text) reason the node cannot recreate its own Compose
  // configuration. Present only while self-update is unavailable, so an
  // eligible node's public document is unchanged.
  const selfUpdateUnavailable = selfUpdate.isAvailable() ? null : selfUpdate.getUnavailableCode();
  res.json({
    version: getSenchoVersion(),
    // Operator assertions are advertised only once this node has a pinned hub
    // key that the hub may still sign with. Before that a minted assertion
    // would be refused on every hop, so the hub must not mint at all; the node
    // keeps its ordinary session refusal. A node whose only pin is retired
    // advertises neither the version 1 nor the version 2 assertion capability
    // and stays reachable for ordinary proxied work until it is re-enrolled or
    // re-pinned.
    capabilities: NodeOperatorKeyring.getInstance().hasTrustedPin()
      ? getActiveCapabilities()
      : getActiveCapabilities().filter(
        (capability) => capability !== OP_ASSERTION_CAPABILITY
          && capability !== OP_ASSERTION_V2_CAPABILITY,
      ),
    startedAt: processStartedAt,
    experimental: process.env.SENCHO_EXPERIMENTAL === 'true',
    // The node's per-installation identity, so a hub can bind it when a proxy
    // node is registered. Opaque, not a credential, and the same value the
    // tunnel presents. Older nodes omit it and simply cannot be administered by
    // an operator assertion.
    operatorInstallationId: NodeInstallationIdentity.getInstance().getInstallationId(),
    ...(pin ? {
      imagePinKind: pin.pinKind,
      imageChannel: classifyImageChannel(pin.composeImageRef),
    } : {}),
    // Bounded build channel of the RUNNING image (stable|dev|preview|unknown).
    // Like imagePinKind, this is a non-sensitive enum; no image reference is
    // ever exposed on this public endpoint.
    ...(runningRef ? { buildChannel: classifyBuildChannel(runningRef) } : {}),
    ...(selfUpdateUnavailable ? { selfUpdateUnavailable } : {}),
    updateBlocked,
    ...(updateError ? { updateError } : {}),
    // A boolean only: tells the hub a Docker endpoint replacement is still being
    // verified, so a restart alone is not read as a completed update.
    ...(ImageOperationService.getInstance().isEndpointProviderPending() ? { endpointProviderPending: true } : {}),
    // A timestamp only: lets the hub complete a remote Reapply that replaced
    // just the Docker endpoint, where the Sencho process never restarted.
    ...(completedAt ? { endpointProviderCompletedAt: completedAt } : {}),
  });
});
