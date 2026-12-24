import { Router, type Request, type Response } from 'express';
import DockerController from '../services/DockerController';
import { FileSystemService } from '../services/FileSystemService';
import { OUTSIDE_IMAGE_TEXT, runtimeLabelReader } from '../services/shownRuntimeLabels';
import { excludeSelfContainers } from '../helpers/excludeSelfContainers';
import { requirePermission } from '../middleware/permissions';
import { requireAdmin } from '../middleware/tierGates';
import { invalidateNodeCaches } from '../helpers/cacheInvalidation';
import { sendIfDockerEndpointProtected } from '../helpers/dockerEndpointRoute';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { sanitizeForLog } from '../utils/safeLog';

export const containersRouter = Router();

containersRouter.get('/', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    const dockerController = DockerController.getInstance(req.nodeId);
    const all = req.query.all === 'true' || req.query.all === '1';
    const containers = all
      ? await dockerController.getAllContainers()
      : await dockerController.getRunningContainers();
    const readShownLabels = runtimeLabelReader(req.nodeId);
    res.json(await Promise.all((await excludeSelfContainers(containers)).map(async (container) => {
      const shown = await readShownLabels({ labels: container.Labels ?? {}, imageLabels: null });
      return { ...container, Labels: shown.labels, ...(shown.outsideBuild ? { Command: OUTSIDE_IMAGE_TEXT } : {}) };
    })));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch containers' });
  }
});

containersRouter.get('/:id/logs', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    const id = req.params.id as string;
    const dockerController = DockerController.getInstance(req.nodeId);
    await dockerController.streamContainerLogs(id, req, res);
  } catch (error) {
    res.status(500).json({ error: 'Failed to initialize log stream' });
  }
});

containersRouter.post('/:id/start', async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id as string;
    const dockerController = DockerController.getInstance(req.nodeId);
    await dockerController.startContainer(id);
    invalidateNodeCaches(req.nodeId);
    res.json({ message: 'Container started' });
  } catch (error) {
    // A data restore owns a volume this container mounts: say so, as the Files
    // and Volumes browser does, instead of answering a generic 500.
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: error.code });
      return;
    }
    console.error('[Containers] Start failed for %s:', sanitizeForLog(req.params.id as string), error);
    res.status(500).json({ error: 'Failed to start container' });
  }
});

containersRouter.post('/:id/stop', async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id as string;
    const dockerController = DockerController.getInstance(req.nodeId);
    await dockerController.stopContainer(id);
    invalidateNodeCaches(req.nodeId);
    res.json({ message: 'Container stopped' });
  } catch (error) {
    if (sendIfDockerEndpointProtected(res, error)) return;
    console.error('[Containers] Stop failed for %s:', sanitizeForLog(req.params.id as string), error);
    res.status(500).json({ error: 'Failed to stop container' });
  }
});

containersRouter.post('/:id/restart', async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = req.params.id as string;
    const dockerController = DockerController.getInstance(req.nodeId);
    await dockerController.restartContainer(id);
    invalidateNodeCaches(req.nodeId);
    res.json({ message: 'Container restarted' });
  } catch (error) {
    if (sendIfDockerEndpointProtected(res, error)) return;
    if (isDataRestoreFenceError(error)) {
      res.status(409).json({ error: error.message, code: error.code });
      return;
    }
    console.error('[Containers] Restart failed for %s:', sanitizeForLog(req.params.id as string), error);
    res.status(500).json({ error: 'Failed to restart container' });
  }
});

export const portsRouter = Router();

portsRouter.get('/in-use', async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    const fsService = FileSystemService.getInstance(req.nodeId);
    const stacks = await fsService.getStacks();
    const dockerController = DockerController.getInstance(req.nodeId);
    const portsInUse = await dockerController.getPortsInUse(stacks);
    res.json(portsInUse);
  } catch (error) {
    console.error('[Ports] Failed to fetch ports in use:', error);
    res.status(500).json({ error: 'Failed to fetch ports in use' });
  }
});
