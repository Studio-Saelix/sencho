import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { buildPolicyGateOptions, policyEvidenceFor } from '../helpers/policyGate';
import { markCommunitySupportMilestone } from '../helpers/communitySupportMilestone';
import { REGISTRY_DELIVERY_BODY_FIELD } from '../helpers/registryDeliveryBodyLimits';
import { invalidateFleetUpdateCache } from '../helpers/fleetUpdateCache';
import { isValidStackName } from '../utils/validation';
import { ImageUpdateFactsService, ImageUpdateFactsError } from '../services/ImageUpdateFactsService';
import { ImageUpdateObservationService, ImageUpdateObservationError } from '../services/ImageUpdateObservationService';
import {
  hashImageUpdateFacts, IMAGE_UPDATE_FACTS_IMAGE_LIMIT, IMAGE_UPDATE_OBSERVATION_TOKEN_LIMIT,
} from '../services/imageUpdateFacts';
import { digestTriggerAllowed, directivesFromFacts } from '../services/updateDetectionDirectives';
import { applyAutomaticStackUpdate, type AutomaticUpdateTrigger } from '../services/automaticStackUpdate';
import { skippedVerification } from '../services/hubPostUpdateVerification';
import { DATA_RESTORE_FENCE_CODE, isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';

interface CheckedUpdateRequest {
  contractVersion: 1;
  stack: string;
  digestUpdateImages: string[];
  /**
   * The digest each triggering image had when the hub observed it. A hub with
   * registry credentials supplies these, so the target can evaluate a digest
   * ignore without its own registry probe. Absent from an older hub.
   */
  digestCandidates: Record<string, string | null>;
  observationToken: string;
  /** `scheduled` when a scheduled task asked for it; `automatic` otherwise. */
  trigger: AutomaticUpdateTrigger;
}

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

function parseDigestCandidates(value: unknown, images: string[]): Record<string, string | null> | null {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > IMAGE_UPDATE_FACTS_IMAGE_LIMIT) return null;
  const out: Record<string, string | null> = {};
  for (const [ref, digest] of entries) {
    if (!images.includes(ref)) return null;
    if (digest !== null && (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest))) return null;
    out[ref] = digest as string | null;
  }
  return out;
}

function parseCheckedRequest(body: unknown): CheckedUpdateRequest | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some(key => !['contractVersion', 'stack', 'digestUpdateImages', 'digestCandidates', 'observationToken', 'trigger', REGISTRY_DELIVERY_BODY_FIELD].includes(key))) return null;
  if (value.contractVersion !== 1 || typeof value.stack !== 'string' || !isValidStackName(value.stack)
    || typeof value.observationToken !== 'string' || !value.observationToken
    || value.observationToken.length > IMAGE_UPDATE_OBSERVATION_TOKEN_LIMIT
    || !Array.isArray(value.digestUpdateImages) || value.digestUpdateImages.length === 0
    || value.digestUpdateImages.length > IMAGE_UPDATE_FACTS_IMAGE_LIMIT
    || !value.digestUpdateImages.every((ref): ref is string => typeof ref === 'string' && ref.length > 0 && ref.length <= 2048)
    || new Set(value.digestUpdateImages).size !== value.digestUpdateImages.length) return null;
  // Absent is an older hub, which only ran automatic checks.
  const trigger = value.trigger === undefined ? 'automatic' : value.trigger;
  if (trigger !== 'scheduled' && trigger !== 'automatic') return null;
  const digestCandidates = parseDigestCandidates(value.digestCandidates, value.digestUpdateImages);
  if (!digestCandidates) return null;
  return {
    contractVersion: 1,
    stack: value.stack,
    observationToken: value.observationToken,
    digestUpdateImages: value.digestUpdateImages,
    digestCandidates,
    trigger,
  };
}

export const checkedAutoUpdateRouter = Router();

checkedAutoUpdateRouter.post('/execute-checked', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (req.machineAuthScope !== 'node_proxy' && req.machineAuthScope !== 'pilot_tunnel') {
    res.status(403).json({ error: 'Machine authentication required' });
    return;
  }
  const input = parseCheckedRequest(req.body);
  if (!input) {
    res.status(400).json({ error: 'Invalid checked automatic update request' });
    return;
  }
  if (!requirePermission(req, res, 'stack:deploy', 'stack', input.stack, req.nodeId)) return;
  const envelope = { contractVersion: 1, stack: input.stack, applied: false, healthGateId: null, verification: skippedVerification() };
  try {
    const factsService = ImageUpdateFactsService.getInstance();
    const observations = ImageUpdateObservationService.getInstance();
    const verifyFacts = async (): Promise<string> => {
      const binding = observations.verifyCurrent(input.observationToken, { stack: input.stack });
      const facts = await factsService.readLocal(req.nodeId, input.stack);
      const hash = hashImageUpdateFacts(facts);
      if (!facts.model.renderable || binding.factsHash !== hash
        || input.digestUpdateImages.some(ref => !facts.images.some(image => image.ref === ref) || ref.includes('@'))
        // The trigger decision is part of the observation: a label change that
        // suppresses one of these images makes the request stale, even when the
        // hub (an older one) never asked for the labels.
        || input.digestUpdateImages.some(ref => !binding.triggerRefs.includes(ref))) {
        throw new ImageUpdateObservationError('IMAGE_UPDATE_OBSERVATION_STALE', 409);
      }
      const directives = directivesFromFacts(facts);
      for (const ref of input.digestUpdateImages) {
        const owners = facts.services
          .filter(service => !service.hasBuild
            && (service.declaredImage === ref || service.runtimeImages.includes(ref)))
          .map(service => service.name);
        if (!digestTriggerAllowed(owners, directives, input.digestCandidates[ref] ?? null)) {
          throw new ImageUpdateObservationError('IMAGE_UPDATE_OBSERVATION_STALE', 409);
        }
      }
      return hash;
    };
    const result = await applyAutomaticStackUpdate({
      nodeId: req.nodeId, stackName: input.stack, updatedImages: input.digestUpdateImages,
      policyOptions: buildPolicyGateOptions(req, { bypass: false, actor: `auto-update:${req.user?.username ?? 'scheduler'}` }),
      verificationOwner: 'hub_authority',
      trigger: input.trigger,
      observation: {
        verify: async () => { await verifyFacts(); },
        consume: async () => {
          const factsHash = await verifyFacts();
          observations.consumeCurrent(input.observationToken, { stack: input.stack, factsHash });
        },
      },
    });
    if (result.applied) {
      invalidateFleetUpdateCache();
      markCommunitySupportMilestone(res, 'update');
    }
    res.json({
      ...envelope, result: result.result, applied: result.applied, healthGateId: result.healthGateId,
      ...(result.endpointRefusal ? { endpointRefusal: result.endpointRefusal } : {}),
      ...(result.updatePolicy ? { updatePolicy: result.updatePolicy } : {}),
      ...policyEvidenceFor(res),
    });
  } catch (error) {
    if (error instanceof ImageUpdateObservationError) {
      res.status(error.status).json({ ...envelope, result: error.code === 'IMAGE_UPDATE_OBSERVATION_STALE' ? 'stale_observation' : 'rejected', code: error.code });
      return;
    }
    if (isDataRestoreFenceError(error)) {
      // A restore is overwriting what the update reads: a refusal with its
      // reason, not an update that ran and failed. The hub reports the stack
      // as failed with that reason.
      res.status(409).json({ ...envelope, result: 'rejected', code: DATA_RESTORE_FENCE_CODE, error: error.message });
      return;
    }
    if (error instanceof ImageUpdateFactsError) {
      res.status(error.status).json({ ...envelope, result: 'rejected', code: error.code });
      return;
    }
    console.error('[AutoUpdate] Checked automatic update failed:', error);
    res.status(500).json({ ...envelope, result: 'rejected', error: 'Checked automatic update failed' });
  }
});
