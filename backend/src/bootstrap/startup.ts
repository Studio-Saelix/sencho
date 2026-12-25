import type { Server } from 'http';
import crypto from 'crypto';
import os from 'os';
import { FileSystemService } from '../services/FileSystemService';
import { NodeRegistry } from '../services/NodeRegistry';
import { DatabaseService } from '../services/DatabaseService';
import { compactDatabaseIfRequested } from '../services/databaseCompaction';
import { LicenseService } from '../services/LicenseService';
import SelfUpdateService from '../services/SelfUpdateService';
import { ImageOperationService } from '../services/ImageOperationService';
import SelfIdentityService from '../services/SelfIdentityService';
import { MonitorService } from '../services/MonitorService';
import { AutoHealService } from '../services/AutoHealService';
import { HealthGateService } from '../services/HealthGateService';
import { ServiceUpdateRecoveryService } from '../services/ServiceUpdateRecoveryService';
import { DeployedStackDeletionService } from '../services/DeployedStackDeletionService';
import { StackUpdateRecoveryService } from '../services/StackUpdateRecoveryService';
import { RecoveryOperationStore } from '../services/recovery/operations';
import { RecoveryEngineService } from '../services/recovery/operationRunner';
import { RecoveryRetentionScheduler } from '../services/recovery/retentionScheduler';
import { registerResticEngine } from '../services/recovery/restic/engineRegistration';
import { FleetSyncRetryService } from '../services/FleetSyncRetryService';
import { SuppressionRetractionRetryService } from '../services/SuppressionRetractionRetryService';
import { DockerEventManager } from '../services/DockerEventManager';
import TrivyService, { sweepStaleTrivyTempDirs } from '../services/TrivyService';
import { ImageUpdateService } from '../services/ImageUpdateService';
import { SchedulerService } from '../services/SchedulerService';
import { MfaService } from '../services/MfaService';
import { MeshService } from '../services/MeshService';
import { BlueprintReconciler } from '../services/BlueprintReconciler';
import { CveIntelService } from '../services/CveIntelService';
import { RetirementDeliverySweep, deliverRetirementsToNode } from '../services/operatorAssertion/retirementDelivery';
import { applyPilotModeCapabilityFilter } from '../services/CapabilityRegistry';
import { PilotTunnelManager } from '../services/PilotTunnelManager';
import { PilotMetrics } from '../services/PilotMetrics';
import { startPilotMigrationExpirySweep } from '../services/PilotMigrationService';
import { invalidateRemoteMetaCache } from '../helpers/cacheInvalidation';
import { GitSourceService, sweepStaleTempDirs as sweepStaleGitTempDirs, sweepGitManifestOrphans } from '../services/GitSourceService';
import { assertCreatesSettled, reclassifyInterruptedOperations, resolveInterruptedCreates } from '../services/gitops/createRecovery';
import { loadMigrationManifests, migrateDirectGitStacks, migrateInlineBlueprints } from '../services/gitops/migrate';
import { setGitOpsEventSink } from '../services/gitops/publish';
import { GitOpsDecryptOverlay } from '../services/gitops/sops/overlay';
import { SourceController } from '../services/gitops/SourceController';
import { NotificationService } from '../services/NotificationService';
import { sanitizeForLog } from '../utils/safeLog';
import { PORT } from '../helpers/constants';
import { isNativeTlsEnabled } from '../helpers/nativeTls';
import { sweepDockerAuthTempDirs, classifyDockerAuthChildName } from '../helpers/dockerAuthTempDir';
import { sweepOrphanedCapturedProjects } from '../helpers/capturedProject';
import { sweepStaleDigestPinDirs } from '../helpers/digestPinTempDir';
import { recordRegistryDeliveryEvent } from '../helpers/registryDeliveryEvidence';
import { PreparedSourceStore } from '../services/preparedSourceStore';
import { RegistryDeliveryService } from '../services/RegistryDeliveryService';
import { RegistryDeliveryReconciler } from '../services/RegistryDeliveryReconciler';
import { LOW_MEMORY_FLOOR_BYTES } from '../utils/spawnErrors';
import { NodeBootstrapOperationService } from '../services/nodeBootstrap/NodeBootstrapOperationService';
import { NodeReadinessService } from '../services/nodeBootstrap/NodeReadinessService';
import { getErrorMessage } from '../utils/errors';
import { getOrCreateSealingKey } from '../helpers/registryEnvelopeSeal';
import { reconcileHubOperatorKeyAtStartup } from '../services/operatorAssertion/reconcile';

function isPilotMode(): boolean {
  return process.env.SENCHO_MODE === 'pilot';
}

/**
 * The address the HTTP server binds in this mode.
 *
 * A Pilot has no UI and serves only its own agent over loopback. Binding the
 * wildcard address there would put the node's administrative API on the
 * container network, so pilot mode binds the IPv4 loopback literal and every
 * other mode keeps the existing wildcard bind.
 */
export function pilotListenHost(isPilotAgent: boolean): string | undefined {
  return isPilotAgent ? '127.0.0.1' : undefined;
}

/**
 * Pilot-agent hosts never run the first-run setup wizard, so the wizard
 * path that normally generates `auth_jwt_secret` (routes/auth.ts) never
 * fires. Without that secret, the agent-side loopback auth helper
 * (`pilot/agent.ts::getLoopbackAuthHeader`) cannot mint the local
 * `node_proxy` JWT it injects on every forwarded HTTP/WS request, and the
 * local Sencho's `authMiddleware` rejects every proxied call with
 * 401 "Authentication required". Generate the secret here on first boot in
 * pilot mode; subsequent boots reuse the persisted value. No-op outside
 * pilot mode (the wizard owns the lifecycle there).
 *
 * Returns true when a fresh secret was written, false otherwise.
 */
export function ensurePilotJwtSecret(): boolean {
  if (!isPilotMode()) return false;
  const dbSvc = DatabaseService.getInstance();
  if (dbSvc.getGlobalSettings().auth_jwt_secret) return false;
  const generated = crypto.randomBytes(64).toString('hex');
  dbSvc.updateGlobalSetting('auth_jwt_secret', generated);
  console.log('[Startup] pilot-agent: generated local auth_jwt_secret');
  return true;
}

/**
 * Load or create this instance's sealing key and print its public
 * fingerprint. The line is the out-of-band value an Admin compares before
 * confirming the key on a control instance; it works for Pilot agents (which
 * serve no UI) and needs no feature flag. A public-key fingerprint is not a
 * secret. A failure is logged and does not block startup: sealing then fails
 * closed on first use.
 */
export function announceSealingKey(): void {
  try {
    const { fingerprint } = getOrCreateSealingKey();
    console.log(`[Sealing] This node's sealing key fingerprint: ${fingerprint}`);
  } catch (err) {
    console.error('[Sealing] Could not load or create the sealing key:', (err as Error).message);
  }
}

/** Keep the pilot's persisted local node aligned with its configured mount. */
export function reconcilePilotComposeDir(): boolean {
  if (!isPilotMode()) return false;
  const configuredDir = process.env.COMPOSE_DIR?.trim();
  if (!configuredDir) return false;

  const db = DatabaseService.getInstance();
  const localNode = db.getDefaultNode();
  if (!localNode || localNode.compose_dir === configuredDir) return false;

  db.updateNode(localNode.id, { compose_dir: configuredDir });
  console.log(`[Startup] pilot-agent: compose directory set to ${configuredDir}`);
  return true;
}

/** Exported so the node it clears is directly testable. */
export function clearSelfContainerNotificationRouting(): void {
  const identity = SelfIdentityService.getInstance().getIdentity();
  const changed = DatabaseService.getInstance().clearSelfContainerNotificationRouting(
    NodeRegistry.getInstance().getOwnRecordsNodeId(),
    {
      containerName: identity.containerName,
      composeProjectName: identity.composeProjectName,
    },
  );
  if (changed > 0) {
    console.log(`[Startup] Cleared stack routing from ${changed} Sencho self-container notification(s)`);
  }
}

/**
 * Remove the decrypt overlays a stopped process left.
 *
 * Must finish before any startup step that can deploy, roll back or recover a
 * stack, because each of those builds its own overlay. A failure is logged and
 * Sencho still starts; the next start tries again.
 */
export async function sweepLeftoverDecryptOverlays(): Promise<void> {
  try {
    const result = await GitOpsDecryptOverlay.getInstance().sweepLeftovers();
    if (result.status === 'in_use') {
      console.warn('[GitOpsSops] Another Sencho process on this data folder is using or removing decrypted files, so this start removed none. Any left over are removed at the next start.');
    } else if (result.removed > 0) {
      console.log(`[GitOpsSops] Removed ${result.removed} leftover decrypt folder(s)`);
    }
  } catch (err) {
    console.warn('[GitOpsSops] Leftover decrypt folders could not be removed:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Reconcile-attempt recovery, then the managed-area sweep, in that fixed
 * order: an attempt reserved but never settled (a crash between the two)
 * must be resolved from durable state before the sweep or
 * SourceController's own timer (started later in startServer, after
 * registry delivery recovery settles per AUD-36) can race a recovery pass
 * over the same attempts. Exported so this ordering is directly testable
 * without driving the rest of startServer's unrelated service
 * initialization.
 */
export async function runGitOpsSourceRecovery(): Promise<void> {
  try {
    await GitSourceService.getInstance().recoverUnsettledReconcileAttempts();
  } catch (err) {
    console.error('[GitSource] Reconcile-attempt recovery failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }

  // The managed-area sweep follows. It preserves anything whose ownership it
  // cannot prove, so a failure here can only leave files behind, never remove
  // the wrong ones, and retrying next boot is safe.
  try {
    await sweepGitManifestOrphans();
  } catch (err) {
    console.warn('[GitManifest] Managed-area sweep failed:', err instanceof Error ? err.message : String(err));
  }

  try {
    const { repairGitOpsOutbox } = await import('../services/gitops/outbox');
    repairGitOpsOutbox();
  } catch (err) {
    console.error('[GitOps] Outbox repair failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

/**
 * Settle recovery work a previous process left behind: operations it left
 * queued or running end as completion_unknown and their locks turn stale,
 * before anything can start new recovery work. A failure is logged and Sencho
 * still starts: the store refuses to move to running, finish or lock any of
 * that work, because it belongs to an epoch that never runs again and only
 * reconciliation can settle it. A build that cannot use the recovery schema
 * leaves those rows alone.
 */
export function runRecoveryReconcile(): void {
  if (DatabaseService.getInstance().getRecoverySchemaOutcome().kind !== 'current') return;
  try {
    const settled = RecoveryOperationStore.getInstance().reconcileAtStartup();
    if (settled.interruptedOperations + settled.unknownPoints + settled.staleLocks > 0) {
      console.warn(
        '[Startup] Recovery reconcile: %d interrupted operations, %d unknown points, %d stale locks',
        settled.interruptedOperations, settled.unknownPoints, settled.staleLocks,
      );
    }
  } catch (err) {
    console.error('[Startup] Recovery reconcile failed:', err);
  }
}

/**
 * Start the volume-protection engine, if this build has one, and run its boot
 * sequence.
 *
 * The sequence is ordered and gated: foundation reconciliation first, then the
 * removal of helpers a dead process left, then restic's own locks, then the
 * restore intents, then the first health read. Until it finishes, every mutating
 * recovery route answers `503`, so cleanup can never race this process's own
 * work. It runs detached so a slow Docker daemon cannot hold the HTTP bind; the
 * gate is what keeps recovery closed until it is done.
 */
export function startRecoveryEngine(): void {
  if (DatabaseService.getInstance().getRecoverySchemaOutcome().kind !== 'current') return;
  try {
    // This machine's own node, never the default one: an operator can make a
    // remote node the default, and that node runs its own engine.
    const localNodeId = NodeRegistry.getInstance().getLocalNodeId();
    if (localNodeId === null) return;
    registerResticEngine(localNodeId);
    void RecoveryEngineService.getInstance(localNodeId).runBootSequence().catch((err: unknown) => {
      console.error('[Startup] Recovery engine boot failed:', err instanceof Error ? err.message : String(err));
    });
  } catch (err) {
    console.error('[Startup] Recovery engine registration failed:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Start the retention schedule on this node. It is off until an administrator
 * enables it; the service is started regardless so a change takes effect without
 * a restart, and a node whose recovery schema this build cannot use starts
 * nothing. It is a singleton beside the other background services and starts no
 * helper by itself.
 */
export function startRecoveryScheduler(): void {
  if (DatabaseService.getInstance().getRecoverySchemaOutcome().kind !== 'current') return;
  try {
    RecoveryRetentionScheduler.getInstance().start();
  } catch (err) {
    console.error('[Startup] Recovery retention scheduler failed to start:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Run the startup sequence: stack-directory migration, service initialization,
 * background watchdogs, then bind the HTTP server. The caller passes the
 * already-constructed server so tests can import the module without binding a
 * port.
 */
export async function startServer(server: Server): Promise<void> {
  const freeBytes = os.freemem();
  const freeMiB = Math.round(freeBytes / (1024 * 1024));
  const totalMiB = Math.round(os.totalmem() / (1024 * 1024));
  const floorMiB = Math.round(LOW_MEMORY_FLOOR_BYTES / (1024 * 1024));
  console.log(`[Startup] Host memory: ${freeMiB} MiB free of ${totalMiB} MiB`);
  if (freeBytes < LOW_MEMORY_FLOOR_BYTES) {
    console.warn(
      `[Startup] Free host memory is ${freeMiB} MiB (below ${floorMiB} MiB floor). ` +
      'Sencho operations that spawn child processes (docker, /bin/sh) may fail ' +
      'with misleading ENOENT errors under memory pressure.'
    );
  }

  // First, while nothing else uses the database.
  compactDatabaseIfRequested(DatabaseService.getInstance().getDb());

  reconcilePilotComposeDir();

  // A corrupt or undecryptable operator key store must stop the hub before it
  // accepts traffic or mints: regenerating over it would replace the signing
  // identity and invalidate every node pin. A restored or replaced store is
  // reconciled here too, so its warning and audit row appear once, at boot.
  // A Pilot agent never signs operator assertions, so it neither reads nor
  // creates a hub key store.
  if (!isPilotMode()) reconcileHubOperatorKeyAtStartup();

  try {
    console.log('Running stack migration check...');
    const defaultFsService = FileSystemService.getInstance(NodeRegistry.getInstance().getDefaultNodeId());
    await defaultFsService.migrateFlatToDirectory();
    console.log('Migration check completed');
  } catch (error) {
    console.error('Migration failed:', error);
  }

  ensurePilotJwtSecret();
  announceSealingKey();

  if (isPilotMode()) {
    applyPilotModeCapabilityFilter();
  }

  // Hydrate pilot/mesh counters from the persisted snapshot before any
  // service that increments them (MeshService, PilotTunnelManager) starts.
  // Failures fall through to zero-initialized counters; do not block boot.
  try {
    PilotMetrics.load(DatabaseService.getInstance());
  } catch (err) {
    console.warn('[Startup] PilotMetrics load failed:', (err as Error).message);
  }

  // Bound assisted-migration windows even when no operator is watching: a node
  // that does not reconnect inside its window is failed, not left pending.
  startPilotMigrationExpirySweep();

  // Initialize the license service before any tier-gated code can run.
  LicenseService.getInstance().initialize();

  // Announce committed GitOps transitions from here on. This has to precede
  // every reconcile and migration pass below, because all of them write
  // history: the deletion reconcile tombstones applications and targets, and
  // it awaits inside its loop, so a drain would otherwise land while the sink
  // was still absent. Those rows would then be counted and never signalled,
  // and the unannounced warning would fire on every boot that has a prepared
  // deletion intent, which is the fastest way to teach an operator to ignore
  // it when it means something. Nothing is connected this early, so announcing
  // costs nothing; the closure resolves the notification service lazily, so it
  // can be installed as soon as the database is up.
  setGitOpsEventSink((event) => NotificationService.getInstance().broadcastEvent(event));

  await sweepLeftoverDecryptOverlays();

  // Deletion-intent reconciliation must finish before mutation-capable
  // background services or HTTP accept traffic that could recreate a stack
  // name still covered by a prepared/ready tombstone.
  try {
    await DeployedStackDeletionService.getInstance().reconcileAtStartup();
  } catch (err) {
    console.error('[Startup] Deployed stack deletion reconcile failed:', (err as Error).message);
  }

  // Interrupted rollback restores must finish before mutation-capable services
  // or HTTP accept traffic. Fail closed: rethrow so unresolved intents never
  // leave mutators or HTTP accepting writes.
  try {
    await StackUpdateRecoveryService.getInstance().reconcileInterruptedRestoresAtStartup();
  } catch (err) {
    console.error('[Startup] Stack update recovery restore reconcile failed:', (err as Error).message);
    throw err;
  }
  StackUpdateRecoveryService.getInstance().start();

  // A node bootstrap run lives in this process and holds its SSH key in memory
  // only, so a restart ends it. Record each one as interrupted before HTTP
  // accepts requests, so no client sees it as still running.
  try {
    NodeBootstrapOperationService.getInstance().recoverOnStartup();
  } catch (err) {
    console.error('[Startup] Node bootstrap operation recovery failed:', sanitizeForLog(getErrorMessage(err, 'unknown error')));
  }
  // Bootstrapped nodes are checked for readiness on each tunnel-up; a check cut short by a restart is settled first.
  if (!isPilotMode()) {
    try {
      NodeReadinessService.getInstance().start();
    } catch (err) {
      console.error('[Startup] Node readiness service failed to start:', sanitizeForLog(getErrorMessage(err, 'unknown error')));
    }
  }

  runRecoveryReconcile();
  // The engine's own boot (helper cleanup, restic locks, restore intents, first
  // health read) starts here and gates the mutating recovery routes until it ends.
  startRecoveryEngine();
  startRecoveryScheduler();

  // Interrupted creates are settled here, ahead of the background mutators and
  // the HTTP bind below, because a scheduler or webhook that fired first could
  // act on a stack whose ownership is still undecided. Fail closed for the same
  // reason the restore reconcile above does: a create left unresolved can leave
  // a half-built stack directory that the deploy path cannot tell apart from a
  // finished one, and starting anyway would let a mutator act on it.
  try {
    const settled = await resolveInterruptedCreates();
    for (const entry of settled) {
      console.log(`[GitOps] Interrupted create for ${sanitizeForLog(entry.stackName)}: ${entry.outcome}`);
    }
    assertCreatesSettled(settled);
  } catch (err) {
    console.error('[GitOps] Interrupted-create recovery failed:', err instanceof Error ? err.stack ?? err.message : String(err));
    throw err;
  }
  // Operations the last process never finished are reclassified as unknown.
  // Without this an interrupted fetch or apply reports as still running for
  // ever and the stack is offered no actions at all.
  try {
    const reclassified = reclassifyInterruptedOperations();
    if (reclassified > 0) {
      console.log(`[GitOps] Reclassified ${reclassified} interrupted operation(s) as unknown`);
    }
  } catch (err) {
    console.error('[GitOps] Interrupted-operation reclassification failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }

  try {
    const { reconstructBlueprintRolloutQueue, liveHealthRolloutExecutor } = await import('../services/gitops/handoff');
    // The sink is installed before the gate starts, because starting the gate
    // reconciles verdicts that were persisted but never delivered, and each of
    // those has to be carried out. With no sink installed yet the decision would
    // be recorded and its follow-up dropped, leaving a rollback decided and never
    // performed.
    const { setHealthVerdictSink, executeHealthRolloutDecision } = await import('../services/gitops/healthRolloutExecutor');
    const executor = liveHealthRolloutExecutor();
    setHealthVerdictSink((args) => executeHealthRolloutDecision({ ...args, executor }));

    // The gate starts before the queue is reconstructed, because reconstruction
    // can deploy a target and arm the run that observes it. Arming throws until
    // the gate is started, and an unarmed reservation is finalized unknown, which
    // under a gated policy pauses a rollout this process had just applied and
    // could have watched.
    HealthGateService.getInstance().start();

    const resumed = await reconstructBlueprintRolloutQueue();
    if (resumed > 0) {
      console.log(`[GitOps] Resumed ${resumed} Blueprint rollout(s) after restart`);
    }
  } catch (err) {
    // The gate is started at the top of the block, before reconstruction. If the
    // block failed before reaching that point, start it here rather than leave it
    // closed for the life of the process. Never started a second time once it is
    // running: `start` sweeps the runs a previous process left observing, and a
    // second sweep would finalize the runs reconstruction had just armed, pausing
    // a resumed rollout on a verdict its own startup caused.
    if (!HealthGateService.getInstance().isStarted()) {
      HealthGateService.getInstance().start();
    }
    console.error('[GitOps] Blueprint rollout reconstruction failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }

  // Kept in its own step so a failure here is not reported as a rollout
  // reconstruction failure, which would name the wrong work.
  try {
    const { backfillMissingPreflightEvaluations } = await import('../services/gitops/handoff');
    const backfilled = await backfillMissingPreflightEvaluations();
    if (backfilled > 0) {
      console.log(`[GitOps] Backfilled preflight evidence for ${backfilled} Blueprint application(s)`);
    }
  } catch (err) {
    console.error('[GitOps] Preflight backfill failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }

  // Git stacks that predate the revision state model are brought into it here,
  // after interrupted work is settled so migration never races a half-finished
  // create, and before any mutation service can act on a stack the model does
  // not yet describe.
  try {
    await loadMigrationManifests();
    const migrated = migrateDirectGitStacks().filter((entry) => entry.outcome !== 'skipped_current');
    for (const entry of migrated) {
      console.log(`[GitOps] Migrated Git stack ${sanitizeForLog(entry.stackName)}: ${entry.outcome}`);
    }
  } catch (err) {
    console.error('[GitOps] Migration of pre-existing Git stacks failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }

  // Blueprints migrate separately, and a failure in one must not stop the
  // other: they share nothing, and coupling them would let a single unreadable
  // Git stack keep every Blueprint outside the model.
  try {
    const migratedBlueprints = migrateInlineBlueprints().filter((entry) => entry.outcome !== 'skipped_current');
    for (const entry of migratedBlueprints) {
      console.log(`[GitOps] Migrated blueprint ${sanitizeForLog(entry.stackName)}: ${entry.outcome}`);
    }
  } catch (err) {
    console.error('[GitOps] Migration of pre-existing blueprints failed:', err instanceof Error ? err.stack ?? err.message : String(err));
  }

  // Both steps must settle before SourceController starts below; see that
  // function's own doc comment for why.
  await runGitOpsSourceRecovery();

  // Registry delivery recovery sweeps must settle before any mutation-capable
  // producer starts (AUD-36).
  try {
    const deliverySourceId = RegistryDeliveryService.getInstance().getDeliverySourceId();
    PreparedSourceStore.getInstance().configure(deliverySourceId);
    const dockerSweep = await sweepDockerAuthTempDirs(deliverySourceId);
    for (const basename of dockerSweep.swept) {
      const kind = classifyDockerAuthChildName(basename);
      recordRegistryDeliveryEvent({
        deliverySourceId,
        eventType: kind === 'delivered' ? 'swept_delivered' : 'swept_local',
        tempDirId: basename,
      });
    }
    for (const basename of dockerSweep.legacyOrphansObserved) {
      recordRegistryDeliveryEvent({
        deliverySourceId,
        eventType: 'legacy_orphan_observed',
        tempDirId: basename,
      });
    }
    const preparedSwept = await PreparedSourceStore.getInstance().sweepOrphans(deliverySourceId);
    for (const basename of preparedSwept) {
      recordRegistryDeliveryEvent({
        deliverySourceId,
        eventType: 'swept_prepared',
        tempDirId: basename,
      });
    }
    PreparedSourceStore.getInstance().start();
    RegistryDeliveryReconciler.getInstance().start();
  } catch (err) {
    console.warn('[RegistryDelivery] Startup sweep failed:', err instanceof Error ? err.message : String(err));
  }

  // Synchronous starts: schedule background timers and continue. None of
  // these fire their first tick for at least a few seconds, so they
  // safely run alongside the async initializers below.
  MonitorService.getInstance().start();
  AutoHealService.getInstance().start();
  ServiceUpdateRecoveryService.getInstance().start();
  FleetSyncRetryService.getInstance().start();
  SuppressionRetractionRetryService.getInstance().start();
  ImageUpdateService.getInstance().start();
  SourceController.getInstance().start();
  SchedulerService.getInstance().start();
  MfaService.getInstance().start();
  MeshService.getInstance().start().catch((err) => {
    console.warn('[Startup] MeshService start failed:', (err as Error).message);
  });
  BlueprintReconciler.getInstance().start();
  CveIntelService.getInstance().start();
  // Signed hub key retirements for proxy nodes: retried from stored state, so a
  // pending delivery survives a restart. A node added or edited gets its own
  // attempt at once instead of waiting for the next sweep.
  RetirementDeliverySweep.getInstance().start();
  // A node added or edited by hand is asked again whatever it answered before.
  const pushRetirementsTo = (nodeId: number): void => {
    deliverRetirementsToNode(nodeId, { force: true }).catch((error) => {
      console.warn(
        `[OperatorKeyRetirement] Delivery to node ${nodeId} failed:`,
        error instanceof Error ? error.message : 'unknown',
      );
    });
  };
  NodeRegistry.getInstance().on('node-updated', pushRetirementsTo);
  NodeRegistry.getInstance().on('node-added', pushRetirementsTo);

  // Drop the cached /api/meta entry on tunnel reconnect so the next
  // /api/nodes/:id/meta refetches fresh capabilities and version through
  // the live loopback bridge instead of waiting for the 3-minute TTL.
  // Also flush durable mute-replica retractions that waited for this node.
  PilotTunnelManager.getInstance().on('tunnel-up', (nodeId: number) => {
    invalidateRemoteMetaCache(nodeId);
    void SuppressionRetractionRetryService.getInstance().flushNode(nodeId);
    void RegistryDeliveryReconciler.getInstance().reconcileNode(nodeId);
  });

  // Most async initializers still run in parallel. Docker event monitoring
  // is sequenced after self identity so it never classifies Sencho's own
  // container as a routeable stack event.
  await Promise.all([
    SelfUpdateService.getInstance().start(),
    SelfUpdateService.getInstance().initialize(),
    (async () => {
      await SelfIdentityService.getInstance().initialize();
      clearSelfContainerNotificationRouting();
      await DockerEventManager.getInstance().start();
    })(),
    TrivyService.getInstance().initialize(),
  ]);
  void ImageOperationService.getInstance().reconcileOnStartup().catch((error) => {
    console.error('[ImageOperation] Startup reconciliation failed:', error);
  });

  // Fire-and-forget housekeeping; logged but never awaited.
  sweepStaleGitTempDirs().catch((err) => {
    console.warn('[GitSource] Temp dir sweep failed:', (err as Error).message);
  });
  sweepStaleTrivyTempDirs().catch((err) => {
    console.warn('[Trivy] Temp dir sweep failed:', (err as Error).message);
  });
  sweepStaleDigestPinDirs().catch((err) => {
    console.warn('[Compose] Digest-pin temp dir sweep failed:', (err as Error).message);
  });
  sweepOrphanedCapturedProjects().catch((err) => {
    console.warn('[Compose] Captured project sweep failed:', (err as Error).message);
  });

  const isPilotAgent = isPilotMode();
  const listenHost = pilotListenHost(isPilotAgent);

  server.listen(PORT, listenHost, () => {
    const scheme = isNativeTlsEnabled() ? 'https' : 'http';
    console.log(`Server running on ${scheme}://${listenHost || '0.0.0.0'}:${PORT}${isPilotAgent ? ' (pilot-agent mode)' : ''}`);
    if (isPilotAgent) {
      import('../pilot/agent').then((m) => m.startPilotAgent(PORT)).catch((err) => {
        console.error('[Pilot] Agent startup failed:', err);
      });
    }
  });
}
