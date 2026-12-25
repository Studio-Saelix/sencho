import { Router, type Request, type Response } from 'express';
import { ComposeExpansionRefusal } from '../helpers/composeExpansionGuard';
import { isRecoveryVolumeProtectedError } from '../helpers/recoveryVolumeGuard';
import { isSecretVolumeProtectedError, SECRET_VOLUME_PROTECTED_CODE } from '../helpers/secretVolume';
import path from 'path';
import { promises as fsPromises } from 'fs';
import { authMiddleware } from '../middleware/auth';
import { requireAdmin } from '../middleware/tierGates';
import { requirePermission } from '../middleware/permissions';
import {
  InvalidTemplateEnvError,
  templateService,
  validateTemplateEnvEntries,
} from '../services/TemplateService';
import { FileSystemService } from '../services/FileSystemService';
import { ComposeProjectClaimError, ComposeService } from '../services/ComposeService';
import { DatabaseService } from '../services/DatabaseService';
import { ErrorParser } from '../utils/ErrorParser';
import { MissingExternalNetworksError } from '../services/network/missingExternalNetworksError';
import { isValidStackName, isPathWithinBase } from '../utils/validation';
import { isDebugEnabled } from '../utils/debug';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { policyBlockPayload, policyEvidenceFor, PulledCandidateBlockedError, pulledDeployCandidateVerification, runPolicyGate, triggerPostDeployScan } from '../helpers/policyGate';
import { invalidateNodeCaches } from '../helpers/cacheInvalidation';
import { getRegistryDeliveryContext, getRegistryDeliveryLockContext } from '../helpers/registryDeliveryContext';
import { materializePreparedSourceToStack } from '../helpers/registryDeliveryMaterialize';
import { StackOpLockService } from '../services/StackOpLockService';
import { getTerminalWs, DEPLOY_SESSION_HEADER } from '../websocket/generic';
import { DATA_RESTORE_FENCE_CODE, isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';

async function tryAcquireTemplateDeployLock(
  req: Request,
  res: Response,
  stackName: string,
): Promise<boolean> {
  const lockContext = getRegistryDeliveryLockContext();
  if (getRegistryDeliveryContext() && !lockContext) {
    res.status(400).json({ error: 'Registry delivery lock context missing' });
    return false;
  }
  const user = req.user?.username ?? 'system';
  const locks = StackOpLockService.getInstance();
  const result = locks.tryAcquire(
    req.nodeId,
    stackName,
    'deploy',
    user,
    lockContext,
  );
  if (!result.acquired) {
    if (result.existing.action === 'data_restore' && !locks.get(req.nodeId, stackName)) {
      await FileSystemService.getInstance(req.nodeId).refuseIfComposeFenced(stackName);
      res.status(409).json({
        error: `A data restore is overwriting data used by ${stackName}. Resolve the restore before deploying this stack.`,
        code: DATA_RESTORE_FENCE_CODE,
        rolledBack: false,
      });
      return false;
    }
    res.status(409).json({
      error: `${stackName} is already busy`,
      code: 'stack_op_in_progress',
      inProgress: {
        action: result.existing.action,
        startedAt: result.existing.startedAt,
        user: result.existing.user,
      },
    });
    return false;
  }
  return true;
}

export const templatesRouter = Router();

templatesRouter.get('/', authMiddleware, async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:read')) return;
  try {
    const templates = await templateService.getTemplates();

    const imageRefs = templates.map(t => t.image).filter((i): i is string => !!i);
    const scanSummary = DatabaseService.getInstance().getLatestScanSummaryByImageRefs(req.nodeId, imageRefs);

    const topCandidates = templates
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => (t.stars ?? 0) > 0)
      .sort((a, b) => (b.t.stars ?? 0) - (a.t.stars ?? 0))
      .slice(0, 5);
    const weekIndex = Math.floor(Date.now() / (7 * 86_400_000));
    const featuredIndex = topCandidates.length > 0
      ? topCandidates[weekIndex % topCandidates.length].i
      : -1;

    const enriched = templates.map((t, i) => {
      const summary = t.image ? scanSummary.get(t.image) : undefined;
      // No findings is only `clean` when the scan read packages. If it read none, or the
      // record does not say, the empty result is `unverified`, never a pass.
      const scan_status: 'clean' | 'vulnerable' | 'unverified' | 'unscanned' = !summary
        ? 'unscanned'
        : summary.total > 0
          ? 'vulnerable'
          : summary.packagesRead === true ? 'clean' : 'unverified';
      return {
        ...t,
        scan_status,
        scan_cve_count: summary?.total ?? 0,
        scan_critical_count: summary?.critical ?? 0,
        scan_high_count: summary?.high ?? 0,
        featured: i === featuredIndex,
      };
    });

    res.json(enriched);
  } catch (error) {
    console.error('[Templates] Failed to fetch:', error);
    res.status(500).json({ error: getErrorMessage(error, 'Failed to fetch templates') });
  }
});

templatesRouter.post('/refresh-cache', authMiddleware, (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  templateService.clearCache();
  console.log('[Templates] Cache cleared by', req.user?.username || 'unknown');
  res.json({ success: true });
});

templatesRouter.post('/deploy', authMiddleware, async (req: Request, res: Response) => {
  if (!requirePermission(req, res, 'stack:create')) return;
  if (!requirePermission(req, res, 'stack:deploy')) return;
  let lockedStackName: string | null = null;
  try {
    const { stackName, template, envVars, skip_scan } = req.body;

    if (!stackName || !template) {
      return res.status(400).json({ error: 'stackName and template are required' });
    }

    if (!isValidStackName(stackName)) {
      return res.status(400).json({ error: 'Stack name can only contain alphanumeric characters, hyphens, and underscores' });
    }

    if (envVars !== undefined) {
      try {
        validateTemplateEnvEntries(envVars);
      } catch (err) {
        if (err instanceof InvalidTemplateEnvError) {
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }
    }

    const fsService = FileSystemService.getInstance(req.nodeId);
    const baseDir = fsService.getBaseDir();
    const stackPath = path.join(baseDir, stackName);
    if (!isPathWithinBase(stackPath, baseDir)) {
      return res.status(400).json({ error: 'Invalid stack path' });
    }

    if (!(await tryAcquireTemplateDeployLock(req, res, stackName))) {
      return;
    }
    lockedStackName = stackName;

    try {
      await fsPromises.access(stackPath);

      if (await fsService.hasComposeFile(stackPath)) {
        return res.status(409).json({
          error: `A stack directory named '${stackName}' already exists. Please choose a different Stack Name.`,
          rolledBack: false
        });
      }

      console.log(`[Templates] Cleaned up orphaned stack directory: ${stackName}`);
      await fsService.deleteStack(stackName);
    } catch (err) {
      // A fence refusal from the compose check or the orphan deletion means a
      // data restore holds the directory: it is not an orphan to replace.
      if (isDataRestoreFenceError(err)) {
        return res.status(409).json({ error: err.message, code: DATA_RESTORE_FENCE_CODE, rolledBack: false });
      }
      // Directory does not exist; proceed with deploy
    }

    const debug = isDebugEnabled();
    const deployStartedAt = Date.now();
    console.log(`[Templates] Deploy started: ${stackName}`);
    if (debug) console.debug('[Templates:debug] Deploy payload', {
      stackName,
      // title/source are registry/client-supplied; bound the title so a long
      // value cannot bloat the log line. No env values or YAML are logged.
      templateTitle: String(template.title ?? '').slice(0, 80),
      source: String(template.source ?? '').slice(0, 40),
      portCount: Array.isArray(template.ports) ? template.ports.length : 0,
      volumeCount: Array.isArray(template.volumes) ? template.volumes.length : 0,
      envVarCount: envVars ? Object.keys(envVars).length : 0,
    });

    /**
     * Remove the stack this request created after a data restore's fence
     * refused it before any runtime was started, and answer the refusal as a
     * refusal: `409` with `code: "data_restore"`, and `rolledBack` saying
     * whether the files this request wrote are gone (the removal is file work
     * the same fence can refuse, and then the files stay).
     */
    const answerFenceRefusal = async (refusal: Error): Promise<void> => {
      let rolledBack = true;
      try {
        await fsService.deleteStack(stackName);
      } catch (cleanupErr) {
        rolledBack = false;
        console.warn('[Templates] The files of %s stay after a data restore refused the deploy: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(cleanupErr, 'cleanup failed')));
      }
      invalidateNodeCaches(req.nodeId);
      if (!res.headersSent) {
        res.status(409).json({ error: refusal.message, code: DATA_RESTORE_FENCE_CODE, rolledBack });
      }
    };

    try {
      await fsService.createStack(stackName);

      const deliveryPrepId = getRegistryDeliveryContext()?.envelope.prepId;
      if (deliveryPrepId) {
        await materializePreparedSourceToStack(deliveryPrepId, req.nodeId, stackName);
      } else {
        const composeYaml = templateService.generateComposeFromTemplate(template, stackName);
        await fsService.saveStackContent(stackName, composeYaml);

        if (envVars && Object.keys(envVars).length > 0) {
          const envString = templateService.generateEnvString(envVars);
          await fsService.saveEnvContent(stackName, envString);
        }
      }
    } catch (saveErr) {
      // A save a data restore's fence refused started nothing: the files this
      // request wrote are removed where the fence allows, and the answer is
      // the fence's, not a generic failure.
      if (isDataRestoreFenceError(saveErr)) {
        await answerFenceRefusal(saveErr);
        return;
      }
      throw saveErr;
    }

    try {
      if (!(await runPolicyGate(req, res, stackName, req.nodeId, { imageSource: 'compose' }))) {
        try {
          await fsService.deleteStack(stackName);
        } catch (cleanupErr) {
          console.error(`[Templates] Cleanup after policy block failed for ${stackName}:`, cleanupErr);
        }
        return;
      }
      const atomic = true;
      await ComposeService.getInstance(req.nodeId).deployStack(
        stackName,
        getTerminalWs(req.get(DEPLOY_SESSION_HEADER)),
        atomic,
        req.deployContext ?? { source: 'template', actor: req.user?.username ?? null },
        pulledDeployCandidateVerification(req, res, stackName, req.nodeId),
      );
      invalidateNodeCaches(req.nodeId);
      console.log(`[Templates] Deploy completed: ${stackName}`);
      if (debug) console.debug(`[Templates:debug] Deploy timing: ${stackName} took ${Date.now() - deployStartedAt}ms`);
      res.json({ success: true, message: 'Template deployed successfully', ...policyEvidenceFor(res) });
      if (!skip_scan) {
        triggerPostDeployScan(stackName, req.nodeId).catch(err =>
          console.error(`[Security] Post-deploy scan failed for ${stackName}:`, err),
        );
      }
    } catch (deployError: unknown) {
      // deployStack throws a fence refusal as itself only before Compose was
      // handed the up (a later one comes wrapped in its rollback), so no
      // runtime was started: there is nothing to take down, and the files go.
      if (isDataRestoreFenceError(deployError)) {
        await answerFenceRefusal(deployError);
        return;
      }
      const rawError = getErrorMessage(deployError, String(deployError));
      console.error(`[Templates] Deploy failed: ${stackName} -`, rawError);
      if (deployError instanceof PulledCandidateBlockedError) {
        // The pulled image was refused before Compose ran, so there is no
        // runtime to take down. Remove the stack this request just created,
        // exactly as a pre-flight block does, and answer like every other
        // policy block so the same dialog opens.
        try {
          await fsService.deleteStack(stackName);
        } catch (cleanupErr) {
          console.error(`[Templates] Cleanup after policy block failed for ${stackName}:`, cleanupErr);
        }
        if (!res.headersSent) {
          res.status(409).json({
            error: deployError.message,
            code: 'policy_blocked',
            ...policyBlockPayload(deployError.gate.policy, deployError.gate.violations, deployError.gate.evidence),
          });
        }
        return;
      }
      // A pre-flight refusal already carries a specific, actionable diagnosis
      // and nothing was ever started, so it always rolls back. Matching its
      // text against the generic rules would both suppress the rollback and
      // replace the real cause with a rule's paraphrase.
      const refusal = deployError instanceof MissingExternalNetworksError ? deployError : null;
      const parsed = refusal === null ? ErrorParser.parse(rawError) : null;

      // A secret volume refusal also lands before Compose runs, so it always rolls back too.
      const shouldRollback = refusal !== null || isSecretVolumeProtectedError(deployError)
        || (parsed?.rule ? parsed.rule.canSilentlyRollback : true);
      let rolledBack = false;
      let downFenceRefusal: string | null = null;

      if (shouldRollback) {
        let dockerDownCompleted = true;
        let fileDeleteCompleted = true;
        const compose = ComposeService.getInstance(req.nodeId);
        try {
          try {
            await compose.downStack(stackName, { removeVolumes: true });
          } catch (volumeErr) {
            // A volume removal the node refuses (the stack declares the recovery
            // repository or a secret volume, or its volumes could not be read)
            // must not strand the rollback: take the stack down without removing
            // volumes.
            if (!isRecoveryVolumeProtectedError(volumeErr) && !isSecretVolumeProtectedError(volumeErr)) throw volumeErr;
            console.error('[Templates] Rollback of %s keeps its volumes: %s', sanitizeForLog(stackName), sanitizeForLog(volumeErr.message));
            // This request just created the stack and Compose may reject the
            // file the deploy failed on. Nothing was started, so the rollback
            // may take it down from the authored invocation when no model can
            // be rendered. Stack deletion always requires the verified snapshot.
            await compose.downStack(stackName, { allowUnverifiedRender: true });
          }
        } catch (downErr) {
          if (downErr instanceof ComposeExpansionRefusal
            || (deployError instanceof ComposeProjectClaimError && downErr instanceof ComposeProjectClaimError)) {
            // Sencho refused to run Compose for this stack, or its deploy and
            // take down over another project's containers. The stack is the one
            // this request just created, so nothing was ever started: there is
            // nothing to take down, and its files go as for any rollback.
            console.warn('[Templates] Rollback of %s skips Docker down: %s', sanitizeForLog(stackName), sanitizeForLog(downErr.message));
          } else {
            dockerDownCompleted = false;
            // The endpoint guard, or a data restore's fence on a file the down
            // names: nothing was taken down, so the files stay.
            if (isDataRestoreFenceError(downErr)) downFenceRefusal = downErr.message;
            console.error("[Templates] Rollback Stage 1 (Docker down) failed:", downErr);
          }
        }

        // A refused or failed down leaves containers possibly running; their
        // files must stay. Only a completed teardown may remove them.
        if (dockerDownCompleted) {
          try {
            await fsService.deleteStack(stackName);
          } catch (fsErr) {
            fileDeleteCompleted = false;
            console.error("[Templates] Rollback Stage 2 (File deletion) failed:", fsErr);
          }
        } else {
          fileDeleteCompleted = false;
        }
        rolledBack = dockerDownCompleted && fileDeleteCompleted;
      }

      invalidateNodeCaches(req.nodeId);
      if (isSecretVolumeProtectedError(deployError)) {
        // Refused before Compose ran: answer like every other secret volume refusal.
        res.status(423).json({ error: deployError.message, code: SECRET_VOLUME_PROTECTED_CODE, rolledBack });
        return;
      }
      res.status(500).json({
        error: refusal?.message ?? parsed?.message ?? rawError,
        rolledBack,
        ruleId: refusal?.code ?? parsed?.rule?.id ?? 'UNKNOWN',
        // The deploy failed for its own reason; the teardown after it was
        // refused by a data restore, so its containers and files stay.
        ...(downFenceRefusal ? { rollbackRefusal: { code: DATA_RESTORE_FENCE_CODE, error: downFenceRefusal } } : {}),
      });
    }
  } catch (error: unknown) {
    if (isDataRestoreFenceError(error)) {
      if (!res.headersSent) res.status(409).json({ error: error.message, code: DATA_RESTORE_FENCE_CODE, rolledBack: false });
      return;
    }
    const message = getErrorMessage(error, 'Failed to deploy template');
    console.error('[Templates] Deploy error:', message);
    res.status(500).json({ error: message });
  } finally {
    if (lockedStackName) {
      StackOpLockService.getInstance().release(req.nodeId, lockedStackName);
    }
  }
});
