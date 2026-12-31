import si from 'systeminformation';
import DockerController from './DockerController';
import { DatabaseService } from './DatabaseService';
import { FileSystemService } from './FileSystemService';
import { ComposeDoctorService } from './ComposeDoctorService';
import { ComposeService } from './ComposeService';
import {
  composeVersionContainerFromLabels,
  findComposeVersionSkew,
} from '../helpers/composeVersionSkew';
import { listNodeContainers, type ListedContainer } from '../helpers/dockerEndpointGuard';
import { UpdatePreviewService, isMovingTag, filterPreviewForService, buildDetectionDisabledPreview } from './UpdatePreviewService';
import { ImageUpdateService } from './ImageUpdateService';
import { buildEffectiveServiceModel, type EffectiveServiceModelResult } from './effectiveServiceModel';
import { filterContainersByComposeService } from '../helpers/composeServiceMatch';
import { isDockerHealthcheckActive } from '../helpers/healthcheckPresence';
import { withTimeout } from '../utils/withTimeout';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import {
  aggregateRollbackOverall,
  aggregateVerdict,
  backupSlotSignal,
  buildRollbackItems,
  buildServicesSignal,
  composeVersionSignal,
  containersSignal,
  describeRollbackManagedInputs,
  storedComposeCoverage,
  storedRestoreCoverage,
  type RestoreCoverage,
  type StoredComposeCoverage,
  diskSignal,
  driftSignal,
  healthchecksSignal,
  isTroubledContainer,
  preflightSignal,
  serviceSignal,
  updatePolicySignal,
  updatePreviewSignal,
  type Errored,
  type ServiceMembership,
} from './updateGuard/readiness';
import type {
  ContainerProbe,
  ReadinessSignal,
  RollbackReadinessReport,
  UpdatePolicyReadiness,
  UpdateReadinessReport,
} from './updateGuard/types';
import { resolveUpdatePolicyPair, type UpdatePolicyPair } from './updatePolicy';
import { SENCHO_UPDATE_LABEL } from '../helpers/senchoLabels';

// Bound on the network-and-socket-backed inputs (container probe, update
// preview, disk stats, and the Compose version probe) so a hung registry,
// Docker socket, or Compose binary cannot stall the report past the dialog's
// own fetch timeout; the remaining inputs are local DB/file reads. Every bound
// starts together, so the slowest one sets the report's ceiling. A timed-out
// input degrades to its 'unknown' signal instead of failing the report.
const INPUT_TIMEOUT_MS = 3_000;

/**
 * Headroom kept between the optional Compose version probe's own timeout and a
 * caller-supplied deadline. The probe's wait has to end early enough for the
 * report to be assembled before the caller stops waiting for it.
 */
const OPTIONAL_PROBE_DEADLINE_MARGIN_MS = 250;

/** Optional ceilings for `computeUpdateReadiness`; lets a batched caller share its deadline. */
export interface UpdateReadinessOptions {
  /**
   * Epoch-ms instant by which the caller stops waiting for this report. Only
   * the optional Compose version probe is shortened to fit: required inputs
   * keep their own bound and the caller's outer timeout still decides whether
   * they were available. Omitted for the direct route, which uses the dialog
   * budget. A non-finite value is treated as an expired deadline. No effect
   * when `serviceName` is set, because service-scoped readiness omits the
   * version signal.
   */
  deadlineEpochMs?: number;
  /**
   * When false, the optional Compose version probe is not started and no
   * version signal is added. A batched caller defers it so its required
   * evidence is collected before any optional wait can compete for the pass,
   * then adds the signal with `composeVersionSignalFor`.
   */
  includeComposeVersion?: boolean;
  /**
   * When false, no update-policy render is made and no policy signal or
   * `updatePolicy` field is added. A batched caller (the Fleet readiness rollup)
   * sets this: the policy never affects a verdict, so a per-stack render is cost
   * without a finding.
   */
  includeUpdatePolicy?: boolean;
  /**
   * Receives the full-stack container probes this report was built from, so a
   * caller that deferred the version probe can add its signal without a second
   * Docker read. Called for a full-stack computation only.
   */
  captureContainerProbes?: (containers: ContainerProbe[] | Errored) => void;
}

/**
 * The optional Compose version probe's own ceiling for a caller-supplied
 * deadline. It keeps the probe inside the deadline with room for the report to
 * be assembled, and treats a deadline the arithmetic cannot produce as
 * expired rather than falling back to the full input budget.
 */
function optionalProbeBudget(deadlineEpochMs: number | undefined): number {
  if (deadlineEpochMs === undefined) return INPUT_TIMEOUT_MS;
  if (!Number.isFinite(deadlineEpochMs)) return 0;
  return Math.min(INPUT_TIMEOUT_MS, deadlineEpochMs - Date.now() - OPTIONAL_PROBE_DEADLINE_MARGIN_MS);
}

/**
 * Thrown by `computeUpdateReadiness` when a `serviceName` is given for a
 * stack that has one (or zero) declared services: service-scoped readiness
 * requires a real choice among siblings. The route maps this to a 400,
 * distinct from the 500 a genuine computation failure gets.
 */
export class SingleServiceUpdateReadinessError extends Error {
  constructor() {
    super('Service-scoped readiness requires a stack with more than one service.');
    this.name = 'SingleServiceUpdateReadinessError';
  }
}

/**
 * Computes update readiness and rollback readiness for a stack, on demand,
 * from existing per-feature stores (preflight runs, drift findings, the atomic
 * backup slot, the update preview, live Docker state). Derived data only;
 * nothing here is persisted.
 */
export class UpdateGuardService {
  private static instance: UpdateGuardService;

  public static getInstance(): UpdateGuardService {
    if (!UpdateGuardService.instance) {
      UpdateGuardService.instance = new UpdateGuardService();
    }
    return UpdateGuardService.instance;
  }

  /**
   * Probe the stack's containers, matched by Compose project label or working
   * directory exactly as the endpoint guard and Compose Doctor match them, and
   * normalized for the pure scoring functions. Throws on Docker errors; callers
   * map that to the 'error' sentinel. When `serviceName` is given, narrows to
   * that service's containers before inspecting (labeled containers, per §6).
   */
  async probeContainers(nodeId: number, stackName: string, serviceName?: string): Promise<ContainerProbe[]> {
    const docker = DockerController.getInstance(nodeId).getDocker();
    // The project label alone misses a stack whose Compose project name differs
    // from its directory (a top-level `name:` key or another override). The
    // shared lookup adds working-directory identity, so readiness judges the
    // same containers as the guard, Compose Doctor, and the deploy notice. A
    // container with no id cannot be inspected and is no evidence either way.
    const { stack } = await listNodeContainers(nodeId, stackName);
    // Scope before validating ids. A selected-service probe answers for that
    // service alone, so an unrelated sibling whose list response omitted its id
    // must not turn the selected service's healthy state into unknown. The
    // full-stack update and rollback probes pass no serviceName and still fail
    // closed on any uninspectable container; the sibling probe also validates
    // the whole set, and its failure stays advisory-only.
    const scoped = serviceName ? filterContainersByComposeService(stack, serviceName) : stack;
    // Docker supplies an id for every listed container. One without it cannot
    // be inspected, so fail closed rather than judge a partial set and call the
    // remaining containers a matching version.
    const candidates = scoped.filter((info): info is ListedContainer & { Id: string } => typeof info.Id === 'string' && info.Id !== '');
    if (candidates.length !== scoped.length) {
      throw new Error(serviceName
        ? `A container for service "${serviceName}" in stack "${stackName}" has no id, so its state and Compose labels cannot be read.`
        : `A container in stack "${stackName}" has no id, so its state and Compose labels cannot be read.`);
    }
    const probes = await Promise.all(
      candidates.map(async (info): Promise<ContainerProbe | null> => {
        const name = info.Names?.[0]?.replace(/^\//, '') ?? info.Id.slice(0, 12);
        let inspect: Awaited<ReturnType<ReturnType<typeof docker.getContainer>['inspect']>>;
        try {
          inspect = await docker.getContainer(info.Id).inspect();
        } catch (e: unknown) {
          // A container removed between list and inspect (auto-heal or update
          // churn) should not collapse the whole probe; skip just that one.
          if ((e as { statusCode?: number })?.statusCode === 404) return null;
          throw e;
        }
        const mounts = (inspect.Mounts ?? []).map(m =>
          m.Type === 'volume' ? `volume ${m.Name ?? 'unnamed'}` : `${m.Type} ${m.Source ?? ''}`.trim(),
        );
        const compose = composeVersionContainerFromLabels(info.Labels);
        return {
          name,
          state: inspect.State?.Status ?? info.State ?? 'unknown',
          health: inspect.State?.Health?.Status ?? null,
          exitCode: typeof inspect.State?.ExitCode === 'number' ? inspect.State.ExitCode : null,
          hasHealthcheck: isDockerHealthcheckActive(inspect.Config?.Healthcheck?.Test),
          restartPolicy: inspect.HostConfig?.RestartPolicy?.Name || null,
          mounts,
          service: compose.service,
          composeVersion: compose.composeVersion,
          oneOff: compose.oneOff,
        };
      }),
    );
    return probes.filter((p): p is ContainerProbe => p !== null);
  }

  /**
   * When `serviceName` is set, scopes the verdict-affecting inputs (labeled
   * containers, healthchecks, the update preview, and drift) to that service
   * only; the stack guardrails (preflight, disk, backup, Docker reachability)
   * stay unchanged (§6). A render failure or missing service fails closed via
   * the added `service` signal; a single-service stack throws instead of
   * scoping (the caller/route maps that to a 400).
   */
  async computeUpdateReadiness(
    nodeId: number,
    stackName: string,
    serviceName?: string,
    options: UpdateReadinessOptions = {},
  ): Promise<UpdateReadinessReport> {
    const db = DatabaseService.getInstance();
    const now = Date.now();

    let model: EffectiveServiceModelResult | null = null;
    if (serviceName) {
      model = await buildEffectiveServiceModel(nodeId, stackName);
      if (model.renderable && model.services.length <= 1) {
        throw new SingleServiceUpdateReadinessError();
      }
    }

    // Start the Compose version probe alongside the other inputs, not after
    // them. The readiness dialog aborts its fetch after four seconds, so a
    // five-second probe appended to a three-second input budget would discard
    // every other signal; the shared input budget keeps the whole computation
    // inside that deadline with transport margin. A timed-out probe degrades to
    // the informational unknown signal below and leaves the rest of the report.
    //
    // A batched caller can defer this probe instead of waiting for it here.
    // That is what keeps the optional wait from competing with the required
    // inputs of later stacks: the caller collects every required verdict
    // first, then adds the signal from whatever pass time remains. A caller
    // that supplies a deadline still shrinks an inline probe to the room left;
    // when none remains the probe is skipped and reported as the informational
    // unknown.
    const includeComposeVersion = options.includeComposeVersion !== false;
    const includeUpdatePolicy = options.includeUpdatePolicy !== false;
    const versionProbeBudget = includeComposeVersion ? optionalProbeBudget(options.deadlineEpochMs) : 0;
    let composeVersionProbe: Promise<string | null | Errored> | null = null;
    if (!serviceName && includeComposeVersion) {
      if (versionProbeBudget > 0) {
        composeVersionProbe = this.collect('compose version', stackName, () =>
          withTimeout(ComposeService.getInstance(nodeId).composeVersion(), versionProbeBudget, 'readiness compose version'));
      } else {
        // The skip is deliberate, not a read failure, so say so in the log. The
        // report still carries the informational unknown row when the container
        // probe succeeded (the row is skipped with the rest when it did not).
        console.warn(
          '[UpdateGuard] compose version probe skipped for %s: the readiness deadline leaves no usable time for it',
          sanitizeForLog(stackName),
        );
        composeVersionProbe = Promise.resolve<Errored>('error');
      }
    }

    const [preflight, drift, containers, siblings, preview, backup, disk, updatePolicyPair] = await Promise.all([
      this.collect('preflight', stackName, () => ComposeDoctorService.getInstance().getLatest(nodeId, stackName)),
      this.collect('drift', stackName, async () =>
        db.getOpenDriftFindings(nodeId, stackName).filter(f => !serviceName || f.service === serviceName).length),
      this.collect('containers', stackName, () =>
        withTimeout(this.probeContainers(nodeId, stackName, serviceName), INPUT_TIMEOUT_MS, 'readiness container probe')),
      serviceName
        ? this.collect('sibling containers', stackName, () =>
            withTimeout(this.probeContainers(nodeId, stackName), INPUT_TIMEOUT_MS, 'readiness sibling probe'))
        : Promise.resolve<ContainerProbe[] | Errored>([]),
      this.collect('update preview', stackName, async () => {
        // Check inside the thunk so the read stays with the getPreview call.
        // Stack GET/POST update-preview use the same isChecksEnabled gate.
        if (!ImageUpdateService.isChecksEnabled()) {
          const disabled = buildDetectionDisabledPreview(stackName);
          return serviceName ? filterPreviewForService(disabled, serviceName) : disabled;
        }
        const full = await withTimeout(UpdatePreviewService.getInstance().getPreview(nodeId, stackName), INPUT_TIMEOUT_MS, 'readiness update preview');
        return serviceName ? filterPreviewForService(full, serviceName) : full;
      }),
      this.collect('backup info', stackName, () => FileSystemService.getInstance(nodeId).getBackupInfo(stackName)),
      this.collect('disk', stackName, () => this.readDiskUsage()),
      includeUpdatePolicy
        // One render answers both trigger classes. It is bounded like the other
        // optional inputs and never competes with the verdict's own evidence.
        ? this.collect('update policy', stackName, () =>
            withTimeout(
              resolveUpdatePolicyPair(nodeId, stackName, serviceName
                ? { scope: 'service', serviceName }
                : { scope: 'stack' }),
              INPUT_TIMEOUT_MS,
              'readiness update policy',
            ))
        : Promise.resolve<Errored>('error'),
    ]);

    // Hand the probes to a caller that deferred the optional version signal,
    // so it can add that signal later without a second Docker read.
    if (!serviceName) options.captureContainerProbes?.(containers);

    const settings = db.getGlobalSettings();
    const limitPercent = parseInt(settings['host_disk_limit'] ?? '90', 10) || 90;

    const signals = [
      preflightSignal(preflight),
      driftSignal(drift),
      containersSignal(containers),
      healthchecksSignal(containers),
      updatePreviewSignal(preview === 'error' ? 'error' : preview.summary, preview === 'error' ? undefined : preview.images),
      buildServicesSignal(preview === 'error' ? 'error' : preview.build_services),
      backupSlotSignal(backup, now),
      diskSignal(typeof disk === 'number' ? { usePercent: disk, limitPercent } : 'error'),
    ];
    if (serviceName) {
      signals.push(serviceSignal(this.resolveServiceMembership(model, serviceName)));
    } else if (includeComposeVersion && containers !== 'error' && composeVersionProbe) {
      // Stack-scope only: a service-scoped update force-recreates the selected
      // service and leaves the others alone, so the version of its siblings is
      // not this verdict's business. When the container probe failed, its own
      // signal already says the state could not be read.
      const runningVersion = await composeVersionProbe;
      signals.push(composeVersionSignal(runningVersion === 'error'
        ? 'error'
        : findComposeVersionSkew(containers, runningVersion)));
    }

    const advisories = serviceName
      ? [
          this.siblingHealthAdvisory(containers, siblings),
          this.dependencyAdvisory(model, serviceName),
        ].filter((note): note is string => note !== null)
      : [];

    const updatePolicy = includeUpdatePolicy ? toUpdatePolicyReadiness(updatePolicyPair) : null;
    if (updatePolicy) signals.push(updatePolicySignal(updatePolicy));

    return {
      stack: stackName,
      computedAt: now,
      verdict: aggregateVerdict(signals),
      signals,
      serviceName: serviceName ?? null,
      ...(updatePolicy ? { updatePolicy } : {}),
      advisories,
    };
  }

  /**
   * The optional Compose-version signal for containers an earlier full-stack
   * report probed. A batched caller runs this after its required evidence is
   * collected, so a hung probe can delay only this enrichment and never a
   * verdict it explains. `deadlineEpochMs` bounds the version read; a
   * non-finite or elapsed deadline yields the informational unknown.
   */
  async composeVersionSignalFor(
    nodeId: number,
    stackName: string,
    containers: ContainerProbe[],
    options: UpdateReadinessOptions = {},
  ): Promise<ReadinessSignal> {
    const budget = optionalProbeBudget(options.deadlineEpochMs);
    if (budget > 0) {
      const runningVersion = await this.collect('compose version', stackName, () =>
        withTimeout(ComposeService.getInstance(nodeId).composeVersion(), budget, 'readiness compose version'));
      return composeVersionSignal(runningVersion === 'error'
        ? 'error'
        : findComposeVersionSkew(containers, runningVersion));
    }
    // The skip is deliberate, not a read failure, so say so in the log, exactly
    // as the inline path does when a deadline leaves no room.
    console.warn(
      '[UpdateGuard] compose version probe skipped for %s: the readiness deadline leaves no usable time for it',
      sanitizeForLog(stackName),
    );
    return composeVersionSignal('error');
  }

  /** Model-membership facts for the selected service; 'error' when the model failed to render. */
  private resolveServiceMembership(model: EffectiveServiceModelResult | null, serviceName: string): ServiceMembership | Errored {
    if (!model || !model.renderable) return 'error';
    const spec = model.services.find(s => s.name === serviceName);
    if (!spec) return { found: false };
    return { found: true, hasBuild: spec.hasBuild, declaredImage: spec.declaredImage, expectedReplicas: spec.expectedReplicas };
  }

  /** Advisory only (§6): a sibling already unhealthy before the update never blocks the selected service's verdict. */
  private siblingHealthAdvisory(selected: ContainerProbe[] | Errored, all: ContainerProbe[] | Errored): string | null {
    if (selected === 'error' || all === 'error') return null;
    const selectedNames = new Set(selected.map(c => c.name));
    const troubled = all.filter(c => !selectedNames.has(c.name) && isTroubledContainer(c));
    if (troubled.length === 0) return null;
    const names = troubled.map(c => c.name).join(', ');
    return `Other containers in this stack are already unhealthy: ${names}. This does not block the selected service.`;
  }

  /** Advisory only (§6): dependsOn relationships are informational; this update never recreates siblings. */
  private dependencyAdvisory(model: EffectiveServiceModelResult | null, serviceName: string): string | null {
    if (!model || !model.renderable) return null;
    const spec = model.services.find(s => s.name === serviceName);
    const dependsOn = spec?.dependsOn ?? [];
    const dependents = model.services.filter(s => s.dependsOn.includes(serviceName)).map(s => s.name);
    const parts: string[] = [];
    if (dependsOn.length > 0) parts.push(`depends on ${dependsOn.join(', ')}`);
    if (dependents.length > 0) parts.push(`is a dependency of ${dependents.join(', ')}`);
    if (parts.length === 0) return null;
    return `This service ${parts.join(' and ')}. Those services are not restarted by this update.`;
  }

  async computeRollbackReadiness(nodeId: number, stackName: string): Promise<RollbackReadinessReport> {
    const db = DatabaseService.getInstance();
    const fsSvc = FileSystemService.getInstance(nodeId);
    const now = Date.now();

    const [backup, envSummary, stackHasEnv, preview, lastDeployAt, containers] = await Promise.all([
      this.collect('backup info', stackName, () => fsSvc.getBackupInfo(stackName)),
      this.collect('backup env summary', stackName, () => fsSvc.getBackupEnvSummary(stackName)),
      this.collect('stack env presence', stackName, () => fsSvc.envExists(stackName)),
      this.collect('update preview', stackName, async () => {
        if (!ImageUpdateService.isChecksEnabled()) {
          return buildDetectionDisabledPreview(stackName);
        }
        return withTimeout(UpdatePreviewService.getInstance().getPreview(nodeId, stackName), INPUT_TIMEOUT_MS, 'rollback readiness update preview');
      }),
      this.collect('activity history', stackName, async () => {
        const events = db.getStackActivity(nodeId, stackName, { limit: 50 });
        // A successful update is as good a known-good marker as a deploy.
        return events.find(e => e.category === 'deploy_success' || e.category === 'image_update_applied')?.timestamp ?? null;
      }),
      this.collect('containers', stackName, () =>
        withTimeout(this.probeContainers(nodeId, stackName), INPUT_TIMEOUT_MS, 'rollback readiness container probe')),
    ]);

    const { StackUpdateRecoveryService, shortGenerationId } = await import('./StackUpdateRecoveryService');
    const { recordedNoContainers, recordedNothingRunning, recordedServicesNotInFiles, stoppedServicesOf } = await import('./recoveryServicesJson');
    const { earlierProjectOf, earlierVersionLeft } = await import('./recoveryEarlierProject');
    const { assessGenerationEligibility } = await import('./rollbackEligibility');
    const { RollbackGenerationStore } = await import('./RollbackGenerationStore');
    const recoverySvc = StackUpdateRecoveryService.getInstance();
    const currentGen = recoverySvc.getCurrent(nodeId, stackName);

    // A rollback restores the stored generation, so its coverage is read from
    // that generation. A row with no stored content has no coverage recorded,
    // and a stored manifest that cannot be read is reported as unreadable.
    const storedManifest = currentGen?.content_path
      ? await this.collect('recovery generation content', stackName, () =>
        RollbackGenerationStore.readVerifiedGeneration(nodeId, stackName, currentGen.content_path!))
      : null;
    const restoreCoverage: RestoreCoverage = storedManifest === null
      ? 'not_recorded'
      : storedManifest === 'error'
        ? 'unreadable'
        : storedRestoreCoverage(storedManifest);
    const composeCoverage: StoredComposeCoverage = storedManifest === null || storedManifest === 'error'
      ? 'not_recorded'
      : storedComposeCoverage(storedManifest);

    const earlierVersionRuns = currentGen
      ? await this.collect('earlier project', stackName, async () => await earlierVersionLeft(currentGen) !== null)
      : false;
    const notInFiles = recordedServicesNotInFiles(currentGen?.services_json ?? '');
    const allStopped = currentGen !== undefined && recordedNothingRunning(currentGen.services_json);
    const wouldStop = currentGen && allStopped
      ? await this.collect('running containers', stackName, async () => {
        const { running, outOfReach } = await recoverySvc.stopsForNothing(currentGen);
        return running.length > 0 ? { outOfReach: outOfReach(running) } : null;
      })
      : null;
    const recoveryGeneration = currentGen
      ? {
        exists: true as const,
        shortId: shortGenerationId(currentGen.id),
        restoreCoverage,
        composeCoverage,
        noContainers: recordedNoContainers(currentGen.services_json),
        allStopped,
        wouldStop: wouldStop === 'error' ? null : wouldStop,
        holdsMountedFile: storedManifest !== null && storedManifest !== 'error'
          && storedManifest.entries.some((e) => e.state === 'present' && e.dependencyKind === 'bind-mount'),
        stoppedServices: stoppedServicesOf(currentGen.services_json),
        servicesNotInFiles: notInFiles.noneLeft || notInFiles.looksRenamed
          ? 'refused' as const
          : notInFiles.names.length > 0 ? 'left_out' as const : undefined,
        earlierVersionRuns: earlierVersionRuns === true,
        otherVolumes: earlierProjectOf(currentGen)?.ownVolumes === true,
      }
      : { exists: false as const };

    const policyEligibility = currentGen
      ? await this.collect('rollback eligibility', stackName, () => assessGenerationEligibility(currentGen))
      : null;

    const liveInventory = await this.collect('managed inputs', stackName, async () => {
      const { resolveRollbackInventory } = await import('./rollbackInventory');
      return resolveRollbackInventory(nodeId, stackName);
    });
    const managedInputs = describeRollbackManagedInputs({
      coverage: currentGen ? restoreCoverage : null,
      stored: storedManifest === null || storedManifest === 'error' ? null : storedManifest,
      live: liveInventory,
    });

    const sopsKeys = await this.collect('repository secrets', stackName, async () => {
      const gitSource = db.getGitSource(stackName);
      if (!gitSource) return null;

      const { missingRecipientsForCapability, resolveActiveCapability } = await import('./gitops/sops/capability');
      const { SopsIdentityStore } = await import('./gitops/sops/identityStore');
      const { GitOpsStore } = await import('./gitops/store');
      const app = GitOpsStore.getInstance().getLiveDirectApplication(stackName);
      if (!app) {
        return { ready: true, detail: 'No GitOps application is linked yet.' };
      }

      const capability = resolveActiveCapability({
        stackName,
        nodeId,
        gitopsGenerationId: currentGen?.gitops_generation_id ?? null,
      });
      if (!capability || capability.requiredRecipients.length === 0) {
        return { ready: true, detail: 'The restore target does not require SOPS decryption on this node.' };
      }

      const known = new Set(
        SopsIdentityStore.getInstance().listPublic(app.id, stackName).map((identity) => identity.recipient),
      );
      const missing = missingRecipientsForCapability(capability, known);
      if (missing.length > 0) {
        return {
          ready: false,
          detail: `Rollback restore needs age recipient(s) that are not on this node: ${missing.join(', ')}`,
        };
      }
      return { ready: true, detail: 'Required age identities are available on this node.' };
    });

    const items = buildRollbackItems({
      backup,
      envSummary,
      stackHasEnv,
      rollbackTarget: preview === 'error'
        ? 'error'
        : {
            target: preview.rollback_target,
            // Any image on a moving tag means restoring files cannot guarantee
            // the image reverts, so the rollback target is not a true revert.
            moving: preview.images.some(img => isMovingTag(img.current_tag)),
          },
      lastDeployAt,
      containers,
      recoveryGeneration,
      policyEligibility: policyEligibility === 'error' ? 'error' : policyEligibility,
      managedInputs: managedInputs === 'error' ? 'error' : managedInputs,
      sopsKeys: sopsKeys === 'error' ? 'error' : sopsKeys,
    }, now);

    // Partial-revert disclosure for Git-managed stacks when exact generation
    // coverage is not available. Prefer generation-backed wording when present.
    let note: string | undefined;
    const gitSource = db.getGitSource(stackName);
    if (currentGen) {
      note = undefined;
    } else if (gitSource && (gitSource.manifest_state === 'active' || gitSource.manifest_state === 'partial' || gitSource.manifest_state === 'migrated')) {
      note = 'This stack is Git-managed. Rollback restores compose files and .env; other materialized inputs are not reverted. Re-apply the previous revision from Git to restore them.';
    }

    return { stack: stackName, computedAt: now, overall: aggregateRollbackOverall(items), items, note };
  }

  /** Host disk use percent for the main filesystem, or null when unavailable. */
  private async readDiskUsage(): Promise<number | null> {
    const fsSize = await withTimeout(si.fsSize(), INPUT_TIMEOUT_MS, 'readiness disk stats');
    const mainDisk = fsSize.find(fs => fs.mount === '/' || fs.mount === 'C:') || fsSize[0];
    if (typeof mainDisk?.use !== 'number') {
      console.warn('[UpdateGuard] disk stats returned no usable mount; disk signal degrades to unknown');
      return null;
    }
    return mainDisk.use;
  }

  /** Run one input collector; a failure degrades to the 'error' sentinel. */
  private async collect<T>(label: string, stackName: string, fn: () => Promise<T>): Promise<T | Errored> {
    try {
      return await fn();
    } catch (error) {
      console.warn(
        '[UpdateGuard] %s unavailable for %s:',
        label, sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
      return 'error';
    }
  }
}

/**
 * Project a resolved pair onto the report field. An unreadable render is
 * reported as unrenderable and blocks the manual update, matching what the
 * update route itself would do.
 */
function toUpdatePolicyReadiness(pair: UpdatePolicyPair | null | Errored): UpdatePolicyReadiness {
  if (pair === 'error' || pair === null) {
    return {
      evaluation: 'unrenderable',
      services: [],
      manualDecision: 'block',
      unattendedDecision: 'skip',
      reason: `Compose could not be rendered, so Sencho cannot evaluate ${SENCHO_UPDATE_LABEL}.`,
    };
  }
  const { manual, unattended } = pair;
  return {
    evaluation: manual.evaluation === 'evaluated' ? 'evaluated' : 'unrenderable',
    services: manual.evaluation === 'evaluated' ? manual.services : [],
    manualDecision: manual.decision === 'allow' ? 'allow' : 'block',
    unattendedDecision: unattended.decision === 'allow' ? 'allow' : 'skip',
    reason: manual.reason,
  };
}
