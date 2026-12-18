/**
 * A node's own age keys for a Blueprint stack it runs.
 *
 * A Git-managed Blueprint rollout delivers SOPS ciphertext to a node and the
 * node decrypts it with a key it holds itself, so keys never travel. These
 * routes create, import, list, re-pin and delete those keys. They need no Git
 * source, they are reached like every other stack route (on this node, or
 * through the hub's proxy with the node active), and they never return key
 * material. Every write carries its own audit summary.
 */
import { Router, type Request, type Response } from 'express';
import { promises as fsPromises } from 'fs';
import path from 'path';
import { requirePermission } from '../middleware/permissions';
import { FileSystemService } from '../services/FileSystemService';
import { BLUEPRINT_MARKER_FILENAME } from '../helpers/blueprintMarker';
import { InvalidAgeIdentityError, SopsIdentityStore, type BlueprintTargetPin } from '../services/gitops/sops/identityStore';
import { isHubLeafMachineHop, parseBlueprintKeyPin } from '../helpers/blueprintKeyPin';
import { isValidStackName } from '../utils/validation';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

export const blueprintTargetKeysRouter = Router();

const SUFFIX = 'blueprint-target-keys';

function stackNameOf(req: Request, res: Response): string | null {
  const stackName = req.params.stackName as string;
  if (!isValidStackName(stackName)) {
    res.status(400).json({ error: 'Invalid stack name' });
    return null;
  }
  return stackName;
}

/**
 * A key may be attached to a stack this node does not run yet, or to one a
 * Blueprint runs here. A stack on the node with no Blueprint marker is someone
 * else's, and a key attached to it would be one a Blueprint could later reach.
 * The marker only decides where a key may be attached; the pin decides what
 * the key may decrypt.
 */
async function refuseNonBlueprintStack(req: Request, res: Response, stackName: string): Promise<boolean> {
  const baseDir = path.resolve(FileSystemService.getInstance(req.nodeId).getBaseDir());
  const stackDir = path.resolve(baseDir, stackName);
  if (!stackDir.startsWith(baseDir + path.sep)) {
    res.status(400).json({ error: 'Invalid path' });
    return true;
  }
  // Only a missing path proves absence. Any other failure to look is answered
  // as this node's error, never read as "no stack here" or "no marker".
  const exists = async (target: string): Promise<boolean | 'error'> => {
    try {
      await fsPromises.access(target);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      console.error('[BlueprintTargetKeys] Could not check the stack directory:', sanitizeForLog(getErrorMessage(err, 'unknown')));
      return 'error';
    }
  };
  const dir = await exists(stackDir);
  const marker = dir === true ? await exists(path.join(stackDir, BLUEPRINT_MARKER_FILENAME)) : false;
  if (dir === 'error' || marker === 'error') {
    res.status(500).json({ error: 'Could not check the stack on this node' });
    return true;
  }
  if (dir && !marker) {
    res.status(409).json({
      error: `A stack named "${stackName}" exists on this node and is not managed by a Blueprint, so a Blueprint key cannot be attached to it.`,
      code: 'not_blueprint_stack',
    });
    return true;
  }
  return false;
}

/**
 * The pin a key is created or imported with. Only the hub, acting from its
 * Blueprint, knows which hub and Blueprint the key is for, so only a role-free
 * hub service call may name one: a user request the hub forwards is a machine
 * hop too, and must not choose a pin. Anyone else attaches an unpinned key,
 * pinned on its first successful decrypt. Undefined when no pin was asked for;
 * null when the request was refused here.
 */
function pinFromHub(req: Request, res: Response): BlueprintTargetPin | undefined | null {
  const body = (req.body ?? {}) as { pin?: unknown };
  if (body.pin === undefined) return undefined;
  const parsed = parseBlueprintKeyPin(body.pin);
  if (!parsed || !isHubLeafMachineHop(req) || req.hubBackgroundCall !== true) {
    res.status(400).json({ error: 'A key is pinned at creation or import only by the hub' });
    return null;
  }
  return parsed;
}

/**
 * Answer a failed key write. A pasted key that is not valid gets its own fixed
 * message, and anything else a fixed one too: an error raised while handling a
 * pasted key may quote it, so no error text reaches the response.
 */
function writeFailure(res: Response, error: unknown, action: string): void {
  if (error instanceof InvalidAgeIdentityError) {
    res.status(400).json({ error: error.message, code: 'invalid_age_identity' });
    return;
  }
  console.error(`[BlueprintTargetKeys] ${action} failed:`, sanitizeForLog(getErrorMessage(error, 'unknown')));
  res.status(500).json({ error: `Could not ${action} on this node.` });
}

blueprintTargetKeysRouter.get(`/:stackName/${SUFFIX}`, (req: Request, res: Response): void => {
  const stackName = stackNameOf(req, res);
  if (!stackName) return;
  if (!requirePermission(req, res, 'stack:read', 'stack', stackName)) return;
  res.json({ identities: SopsIdentityStore.getInstance().listBlueprintTarget(stackName) });
});

blueprintTargetKeysRouter.post(`/:stackName/${SUFFIX}`, async (req: Request, res: Response): Promise<void> => {
  const stackName = stackNameOf(req, res);
  if (!stackName) return;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const pin = pinFromHub(req, res);
  if (pin === null) return;
  try {
    if (await refuseNonBlueprintStack(req, res, stackName)) return;
    const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 120) : null;
    const created = await SopsIdentityStore.getInstance().generateBlueprintTarget({ stackName, label, pin });
    res.locals.auditSummary = `Created a Blueprint key for stack "${stackName}" (recipient ${created.recipient})`;
    res.status(201).json(created);
  } catch (error) {
    writeFailure(res, error, 'create the key');
  }
});

blueprintTargetKeysRouter.post(`/:stackName/${SUFFIX}/import`, async (req: Request, res: Response): Promise<void> => {
  const stackName = stackNameOf(req, res);
  if (!stackName) return;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const identity = typeof req.body?.identity === 'string' ? req.body.identity : '';
  if (!identity.trim()) {
    res.status(400).json({ error: 'identity is required' });
    return;
  }
  const pin = pinFromHub(req, res);
  if (pin === null) return;
  try {
    if (await refuseNonBlueprintStack(req, res, stackName)) return;
    const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 120) : null;
    const imported = await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity, label, pin });
    res.locals.auditSummary = `Imported a Blueprint key for stack "${stackName}" (recipient ${imported.recipient})`;
    res.status(201).json(imported);
  } catch (error) {
    writeFailure(res, error, 'import the key');
  }
});

blueprintTargetKeysRouter.post(`/:stackName/${SUFFIX}/:id/pin`, (req: Request, res: Response): void => {
  const stackName = stackNameOf(req, res);
  if (!stackName) return;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  // Only the hub moves a pin, and only to itself and a Blueprint it authorized
  // the person for. A person here, or a person's request the hub forwards,
  // could otherwise point a key at any hub or Blueprint.
  if (!isHubLeafMachineHop(req) || req.hubBackgroundCall !== true) {
    res.status(403).json({ error: "A key is re-pinned only from the Blueprint's hub" });
    return;
  }
  const pin = parseBlueprintKeyPin(req.body);
  if (!pin) {
    res.status(400).json({ error: 'hubInstanceId and a positive integer blueprintId are required' });
    return;
  }
  const id = req.params.id as string;
  if (!SopsIdentityStore.getInstance().repinBlueprintTarget(stackName, id, pin)) {
    res.status(404).json({ error: 'Key not found' });
    return;
  }
  res.locals.auditSummary = `Pinned a Blueprint key for stack "${stackName}" to Blueprint ${pin.blueprintId} of hub ${pin.hubInstanceId}`;
  const key = SopsIdentityStore.getInstance().listBlueprintTarget(stackName).find((entry) => entry.id === id);
  res.json(key);
});

blueprintTargetKeysRouter.delete(`/:stackName/${SUFFIX}/:id`, (req: Request, res: Response): void => {
  const stackName = stackNameOf(req, res);
  if (!stackName) return;
  if (!requirePermission(req, res, 'stack:edit', 'stack', stackName)) return;
  const id = req.params.id as string;
  if (!SopsIdentityStore.getInstance().deleteBlueprintTarget(stackName, id)) {
    res.status(404).json({ error: 'Key not found' });
    return;
  }
  res.locals.auditSummary = `Deleted a Blueprint key for stack "${stackName}"`;
  res.status(204).end();
});
