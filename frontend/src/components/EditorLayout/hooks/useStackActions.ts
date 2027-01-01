import { useRef, useCallback, useEffect, useState } from 'react';
import { isFileHash, planAuthoredLocation, type AuthoredLocation } from '@/lib/authoredLocation';
import { sha256Hex, decodeUtf8PreservingBom } from '@/lib/sha256';
import { apiFetch, withDeploySession } from '@/lib/api';
import {
  dockerEndpointRefusal,
  isRecord,
  isSelfStackProtectedResponse,
  parseRefusalThatLeftChanges,
  parseStackActionError,
  parseStackOpInProgress,
  parseTakeDownConfirmation,
  parseUpdateSuccessBody,
  postStackUpdate,
  stackOpInProgressMessage,
  type DockerEndpointRefusal,
  type StackActionError,
} from '@/lib/stackUpdate';
import {
  newAttemptId,
  abortAttempt,
  beginSpan,
  endSpan,
  flushPendingCommit,
  markMilestone,
  type PendingCommit,
  type SpanHandle,
} from '@/lib/hydrationTiming';
import { toast } from '@/components/ui/toast-store';
import { ENV_READ_FAILED_NOTICE } from '../envNotice';
import { openServiceUrl } from '@/lib/serviceUrl';
import { fetchServiceUrlEntry } from './useServiceUrls';
import { resolveOpenAppTarget, serviceUrlLookupPending } from '@/lib/serviceUrlResolve';
import { confirmComposeSourceReload } from '@/lib/composeSourceConflict';
import { readComposeInputsRefusal } from '@/lib/composeInputsRefusal';
import { StackOpenError, stackOpenConnectionMessage, stackOpenRefusalMessage } from '@/lib/stackOpenError';
import {
  classifyRemoteReadFailure,
  isNamedReadFailure,
  remoteReadFailureMessage,
} from '@/lib/remoteReadFailure';
import { requestServiceUpdate as postServiceUpdate, requestServiceRestore as postServiceRestore } from '@/lib/serviceUpdate';
import { parseUpdatePolicyRefusalText, toastUpdatePolicyRefusal } from '@/lib/updatePolicyRefusal';
import type { EffectiveServiceModelResult } from '@/types/effectiveServices';
import { absentFault, pendingSourceStatus, type GitSourcePendingMap } from '@/lib/gitopsState';
import type { GitOpsRevisionCarrier } from '@/types/gitops';
import type { useEditorViewState } from './useEditorViewState';
import type { useStackListState } from './useStackListState';
import type { useViewNavigationState } from './useViewNavigationState';
import type { OverlayState, LoadFileOptions } from './useOverlayState';
import type { Node } from '@/context/NodeContext';
import type { RunWithLogParams } from '@/context/DeployFeedbackContext';
import { parsePath } from '@/lib/router/senchoRoute';
import { resolveEnvFilePath } from '@/lib/router/envRoute';
import type { EditorTab, RouteStackLoadResult } from '@/lib/router/routeTypes';
import type { StackAction, RecoverableAction, FailureClassification, ContainerInfo } from '../EditorView';
import type { NotificationItem } from '../../dashboard/types';
import type { PolicyBlockPayload, PolicyBlockableAction } from '../../stack/PolicyBlockDialog';
import type {
  MissingExternalNetworksPayload,
} from '../../stack/MissingExternalNetworksDialog';
import type { PreDeployScanImage } from '@/types/security';
import { resolveStackFileKey } from './resolveStackFileKey';

interface RunResult {
  ok: boolean;
  errorMessage?: string;
  rolledBack?: boolean;
  /** Health gate run id from the success body, when the backend started one. */
  healthGateId?: string | null;
  /**
   * Deploy hit a missing-external-networks gate; the dialog owns deployPendingRef
   * until the operator cancels or continues.
   */
  deferredNetworks?: boolean;
}

type MissingExternalNetworksEnvelope = MissingExternalNetworksPayload & {
  declaredExternalCount: number;
};

/** healthGateId from a success body, or null when absent or unreadable. */
const parseHealthGateId = async (response: Response): Promise<string | null> => {
  const { healthGateId } = await parseUpdateSuccessBody(response);
  return healthGateId;
};

// Sentinel stored in overlayState.pendingUnsavedLoad to mark that the pending
// confirmation is a node switch (not a stack load). When the user confirms the
// discard, discardAndLoadPending calls setActiveNode(targetNode) and skips the
// stack-load branch, unless a parked destination rides on pendingLeaveAction,
// in which case that action finishes the switch instead.
export const NODE_SWITCH_PENDING_TOKEN = '__node-switch-pending__';

// Mirrors ImageUpdateService's post-update warning copy: UPDATE_STILL_PRESENT_WARNING,
// UPDATE_VERIFICATION_INCOMPLETE_WARNING, and UPDATE_DIGEST_UNCHANGED_WARNING. Those
// warnings assume an update was just applied, but checkUpdatesForStack runs before
// any update, so they are replaced with accurate pre-update copy. The set is a
// safety net for pairing changes: today only the verification-incomplete warning
// actually arrives outside the still_present branch, which is intercepted earlier.
// A stack-specific reason (e.g. a compose render failure) is still forwarded as-is.
const GENERIC_POST_UPDATE_WARNINGS: ReadonlySet<string> = new Set([
  'The update command completed, but Sencho still detects an available image update.',
  'The update command completed, but Sencho could not fully verify whether an image update remains.',
  'The update command completed, but the image digest was not updated. Your Docker daemon may cache older content through a registry mirror, or the container may still be pinned to the previous image. Check your daemon configuration or recreate the container with --force-recreate.',
]);

type EditorState = ReturnType<typeof useEditorViewState>;
type StackListState = ReturnType<typeof useStackListState>;
type NavState = ReturnType<typeof useViewNavigationState>;

interface UseStackActionsOptions {
  editorState: EditorState;
  stackListState: StackListState;
  navState: NavState;
  overlayState: OverlayState;
  activeNode: Node | null | undefined;
  setActiveNode: (node: Node) => void;
  nodes: Node[];
  runWithLog: (
    params: RunWithLogParams,
    run: (deployStarted: Promise<void>, deploySessionId: string) => Promise<RunResult>,
  ) => Promise<RunResult>;
  // Last live output line for a stack, but only while a deploy-feedback session
  // is streaming that exact stack; used to enrich failure diagnostics safely.
  getLastDeployOutputLine: (stackName: string) => string | undefined;
  diffPreviewEnabled: boolean;
  // Active node advertises the update-guard capability, so manual updates show
  // the pre-update readiness dialog. Defaults to false: without the
  // capability, updates run directly with no dialog.
  hasUpdateGuard?: boolean;
  // Active node advertises guided external-network preflight. Absent capability
  // keeps legacy deploy (no GET). Advertised-but-broken fails closed.
  hasGuidedExternalNetworkPreflight?: boolean;
  // Active node advertises service-scoped updates. Gates both the
  // effective-services fetch (skipped entirely on an older node, so
  // effectiveServices stays empty and no declared-service headers render)
  // and the manual per-service update/rebuild action.
  hasServiceScopedUpdate?: boolean;
  // Target-aware stack:edit check. Pass the loaded stack identity (folder name
  // or compose path); callers strip extensions when comparing to RBAC stack
  // names. Evaluated against the load target so post-load auto-edit is not
  // gated by a stale previously-selected stack.
  canEditStack: (stackNameOrFilename: string) => boolean;
  serviceUrlsRef?: { current: import('@/lib/serviceUrlResolve').ServiceUrlEntry | null };
  onStackFilesChanged?: () => void;
  /** Fail-closed: true only when active node meta explicitly lists stack-down-remove-volumes. */
  canOfferVolumeRemoval?: boolean;
  /**
   * Mobile (and any shell-owned) cleanup after deleting the stack that is
   * currently open in the editor. EditorLayout clears pending detail and
   * flips to the stack list surface. Required: the sole production caller
   * owns that state, and an optional callback would silently skip it.
   */
  onDeletedOpenStack: () => void;
  /**
   * Drop in-memory notifications for a deleted stack on the active node.
   * Caller must pass the node id and canonical stack basename (no .yml/.yaml).
   * Optional so unit tests that do not exercise delete can omit it.
   */
  removeNotificationsForStack?: (nodeId: number, stackName: string) => void;
  /** Admin role: required together with canReapplyCompose for Save & Reapply. */
  isAdmin?: boolean;
  /** Authoritative canReapplyCompose === true for the active node. */
  canReapplyCompose?: boolean;
  /** Why Reapply is unavailable on the active node, from the same read as
   *  canReapplyCompose. Null/absent when the node is (or may be) eligible. */
  reapplyUnavailableReason?: import('@/components/FleetView/types').ReapplyUnavailableReason | null;
  /**
   * Re-read eligibility for the node that is active at click time. Returns null
   * when this read no longer owns the decision: the active node changed
   * mid-read, a newer read superseded it, or no node was active. A null result
   * cancels the continuation that asked for it.
   */
  refreshReapplyEligibility?: () => Promise<{
    canReapply: boolean;
    reason: import('@/components/FleetView/types').ReapplyUnavailableReason | null;
    /** False when the re-read failed; canReapply/reason are then the previous answer. */
    proven?: boolean;
  } | null>;
}

const PRE_DEPLOY_SUMMARY_TIMEOUT_MS = 5000;

/**
 * Fetch the pre-deploy scan advisory for a manual deploy. Returns the image
 * list when the advisory is enabled and the backend answers in time, or null to
 * mean "no advisory, deploy normally" for every other case (setting off,
 * timeout, an older node without the route, or any error). Failing open is
 * deliberate: the advisory is visibility, it must never block a deploy. Bound to
 * the captured node so it targets the same node the deploy will hit.
 */
export async function fetchPreDeployAdvisory(
  stackName: string,
  opNodeId: number | null,
): Promise<PreDeployScanImage[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRE_DEPLOY_SUMMARY_TIMEOUT_MS);
  try {
    const res = await apiFetch(
      `/security/stacks/${encodeURIComponent(stackName)}/pre-deploy-summary`,
      { nodeId: opNodeId, signal: controller.signal },
    );
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!isRecord(data) || data.enabled !== true || !Array.isArray(data.images)) return null;
    return data.images as PreDeployScanImage[];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const MISSING_EXTERNAL_PREFLIGHT_TIMEOUT_MS = 10000;

function parseMissingExternalNetworksPayload(data: unknown): MissingExternalNetworksPayload | null {
  if (!isRecord(data)) return null;
  if (
    data.status !== 'ok'
    && data.status !== 'render_unavailable'
    && data.status !== 'runtime_unavailable'
  ) {
    return null;
  }
  if (typeof data.stackName !== 'string' || typeof data.autoCreateEnabled !== 'boolean') return null;
  if (!Array.isArray(data.networks)) return null;
  return {
    status: data.status,
    autoCreateEnabled: data.autoCreateEnabled,
    stackName: data.stackName,
    networks: data.networks as MissingExternalNetworksPayload['networks'],
    renderError:
      typeof data.renderError === 'string' && data.renderError.length > 0
        ? data.renderError
        : undefined,
  };
}

/**
 * Authoritative missing-external preflight for the captured deploy node.
 * Returns null only when the route is missing or the body is unusable (treat
 * as fail-closed when the capability is advertised).
 */
export async function fetchMissingExternalNetworks(
  stackName: string,
  opNodeId: number | null,
): Promise<MissingExternalNetworksEnvelope | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MISSING_EXTERNAL_PREFLIGHT_TIMEOUT_MS);
  try {
    const res = await apiFetch(
      `/stacks/${encodeURIComponent(stackName)}/missing-external-networks`,
      { nodeId: opNodeId, signal: controller.signal },
    );
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const payload = parseMissingExternalNetworksPayload(data);
    if (!payload || !isRecord(data)) return null;
    const declaredExternalCount = typeof data.declaredExternalCount === 'number'
      ? data.declaredExternalCount
      : 0;
    return { ...payload, declaredExternalCount };
  } catch (error) {
    console.error('Failed to fetch missing external networks:', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function createSafeExternalNetworks(
  networks: MissingExternalNetworksPayload['networks'],
  opNodeId: number | null,
): Promise<{ ok: boolean; errorMessage?: string }> {
  for (const network of networks.filter((n) => n.safe)) {
    try {
      const res = await apiFetch('/system/networks', {
        method: 'POST',
        nodeId: opNodeId,
        body: JSON.stringify({ name: network.name, driver: 'bridge' }),
      });
      if (res.ok || res.status === 409) continue;
      const body: unknown = await res.json().catch(() => null);
      const message = isRecord(body) && typeof body.error === 'string'
        ? body.error
        : `Failed to create network "${network.name}" (${res.status})`;
      return { ok: false, errorMessage: message };
    } catch (error) {
      console.error('Failed to create external network:', error);
      return {
        ok: false,
        errorMessage: error instanceof Error ? error.message : `Failed to create network "${network.name}"`,
      };
    }
  }
  return { ok: true };
}

function missingExternalBlocksDeploy(
  envelope: MissingExternalNetworksEnvelope,
): string | null {
  if (envelope.status === 'render_unavailable') {
    return envelope.renderError || 'Sencho could not render this stack\'s Compose model to check external networks.';
  }
  if (envelope.status === 'runtime_unavailable' && envelope.declaredExternalCount > 0) {
    return 'Sencho could not read Docker networking state to check external networks.';
  }
  return null;
}

function getResponseCode(rawBody: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(rawBody);
    return isRecord(payload) && typeof payload.code === 'string' ? payload.code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Success copy for an image pull. The route answers with its own message and the
 * names of any services that build from source and are therefore skipped; the
 * count and the list are derived here from those names, never from prose.
 */
const pullSuccessMessage = (body: unknown): string => {
  const message = isRecord(body) && typeof body.message === 'string' ? body.message.trim() : '';
  const skipped =
    isRecord(body) && Array.isArray(body.skippedBuildBacked)
      ? body.skippedBuildBacked.filter((name): name is string => typeof name === 'string')
      : [];
  if (skipped.length === 0) return message || 'Pulled registry images.';
  const noun = skipped.length === 1 ? 'service' : 'services';
  return `${message || 'Pulled registry images'}. Skipped ${skipped.length} build-backed ${noun}: ${skipped.join(', ')}.`;
};

/**
 * A failed pull reports the whole compose output, layer progress included, which
 * floods a toast. Keep the last few failure lines, which compose writes as
 * `<service> Error ...` or `Error ...`, and count the rest; with none, keep the
 * last line. The progress panel, when on, still streams the full output.
 */
const PULL_FAILURE_LINE = /^(\S+\s+)?error[\s:]/i;
const MAX_PULL_FAILURE_LINES = 3;
const summarizePullFailure = (detail: string): string => {
  const lines = detail.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const failures = [...new Set(lines.filter(line => PULL_FAILURE_LINE.test(line)))];
  if (failures.length === 0) return lines.at(-1) ?? detail;
  const shown = failures.slice(-MAX_PULL_FAILURE_LINES).join('; ');
  const hidden = failures.length - MAX_PULL_FAILURE_LINES;
  return hidden > 0 ? `${shown} (+${hidden} more in the progress output)` : shown;
};

export function useStackActions(options: UseStackActionsOptions) {
  const {
    editorState,
    stackListState,
    navState,
    overlayState,
    activeNode,
    setActiveNode,
    nodes,
    runWithLog,
    getLastDeployOutputLine,
    diffPreviewEnabled,
    hasUpdateGuard = false,
    hasGuidedExternalNetworkPreflight = false,
    hasServiceScopedUpdate = false,
    canEditStack,
    serviceUrlsRef,
    onStackFilesChanged,
    canOfferVolumeRemoval = false,
    onDeletedOpenStack,
    removeNotificationsForStack,
    isAdmin = false,
    canReapplyCompose = false,
    reapplyUnavailableReason = null,
    refreshReapplyEligibility,
  } = options;

  const pendingStackLoadRef = useRef<string | null>(null);
  const pendingLogsRef = useRef<{ stackName: string; containerName: string } | null>(null);
  // True from a deploy click through the async pre-deploy advisory phase until
  // the deploy starts or is cancelled, so a double-click cannot start two deploys.
  const deployPendingRef = useRef(false);
  // Aborts the most recent loadFile sequence (compose GET, envs GET, env content
  // GET, containers GET, backup GET). A node switch, an unmount, or a second
  // loadFile call before the first finishes all cancel the in-flight fetches so
  // late responses never overwrite freshly-loaded state.
  const loadFileAbortRef = useRef<AbortController | null>(null);

  // Hydration-timing: the current detail (loadFileCore) attempt, the file it is
  // loading, and the commits waiting for React to observe committed state.
  const detailAttemptRef = useRef<string | null>(null);
  const detailFileRef = useRef<string | null>(null);
  const detailVisiblePendingRef = useRef<PendingCommit | null>(null);
  const detailContainersPendingRef = useRef<PendingCommit | null>(null);
  const detailHydratedPendingRef = useRef<PendingCommit | null>(null);
  // Bumped when arming detail_visible so same-file reloads (selectedFile and
  // activeView unchanged) still re-run the commit effect.
  const [detailVisibleEpoch, setDetailVisibleEpoch] = useState(0);

  // Live ownership for container fetches: render-closure comparisons after an
  // await can accept a response for a stack/node that is no longer active.
  const selectedFileRef = useRef(stackListState.selectedFile);
  const activeNodeIdRef = useRef(activeNode?.id);
  const containersRef = useRef(editorState.containers);
  // The compose buffer a reveal may target, read after an await.
  const composeContentRef = useRef(editorState.content);
  const composeOriginalContentRef = useRef(editorState.originalContent);
  // A later location click supersedes an earlier one still fetching the file.
  const authoredLocationRequestRef = useRef(0);
  // A reveal belongs to the stack/node it was requested on; a switch clears it
  // so a pending range cannot open against the new stack's files.
  const revealOwnerRef = useRef(`${stackListState.selectedFile ?? ''}\u0000${activeNode?.id ?? ''}`);
  // Same-owner arbitration: soft refresh, Retry, and detail load can overlap
  // for one stack/node; only the newest generation may apply success or failure.
  const containersFetchGenRef = useRef(0);
  useEffect(() => {
    selectedFileRef.current = stackListState.selectedFile;
    activeNodeIdRef.current = activeNode?.id;
    containersRef.current = editorState.containers;
    composeContentRef.current = editorState.content;
    composeOriginalContentRef.current = editorState.originalContent;
    const owner = `${stackListState.selectedFile ?? ''}\u0000${activeNode?.id ?? ''}`;
    if (revealOwnerRef.current !== owner) {
      revealOwnerRef.current = owner;
      authoredLocationRequestRef.current += 1;
      editorState.setPendingReveal(null);
    }
  });

  // Cancel an open Save & Reapply confirmation if the active node or selected
  // stack diverges from the capture (never retarget a pending confirm).
  useEffect(() => {
    const capture = overlayState.composeReapplyCapture;
    if (!capture) return;
    if (
      activeNode?.id !== capture.nodeId
      || stackListState.selectedFile !== capture.stackFile
    ) {
      overlayState.setComposeReapplyCapture(null);
    }
  }, [
    activeNode?.id,
    stackListState.selectedFile,
    overlayState.composeReapplyCapture,
    overlayState.setComposeReapplyCapture,
  ]);

  useEffect(() => {
    return () => {
      loadFileAbortRef.current?.abort();
      containersFetchGenRef.current += 1;
    };
  }, []);

  // Commit-aligned detail milestones. Each fires once React has committed the
  // observed state for the owning attempt; commitMilestone no-ops for a
  // superseded (node switch) or aborted (re-load) attempt so an interrupted
  // load never records a success milestone.
  useEffect(() => {
    if (stackListState.selectedFile !== detailFileRef.current) return;
    if (navState.activeView !== 'editor') return;
    flushPendingCommit(detailVisiblePendingRef, 'detail_visible');
  }, [stackListState.selectedFile, navState.activeView, detailVisibleEpoch]);

  useEffect(() => {
    if (stackListState.selectedFile !== detailFileRef.current) return;
    flushPendingCommit(detailContainersPendingRef, 'detail_containers_ready');
  }, [editorState.containers, stackListState.selectedFile]);

  useEffect(() => {
    // Wait for the load to settle so this reflects the fully hydrated detail.
    if (editorState.isFileLoading) return;
    if (stackListState.selectedFile !== detailFileRef.current) return;
    flushPendingCommit(detailHydratedPendingRef, 'detail_hydrated');
  }, [editorState.isFileLoading, stackListState.selectedFile, editorState.containers]);

  const isAbortError = (err: unknown): boolean =>
    err instanceof Error && err.name === 'AbortError';

  const hasUnsavedChanges = () =>
    editorState.content !== editorState.originalContent ||
    editorState.envContent !== editorState.originalEnvContent;

  const isComposeDirty = () => editorState.content !== editorState.originalContent;
  const isEnvDirty = () => editorState.envContent !== editorState.originalEnvContent;

  const getStackMenuVisibility = (file: string) => {
    // Without authoritative status evidence every lifecycle action fails closed:
    // undefined status must not read as "exited but deployable".
    if (!hydrationReady()) {
      return {
        showDeploy: false,
        showStop: false,
        showRestart: false,
        showUpdate: false,
        showTakeDown: false,
      };
    }
    // A partial stack has running containers, so it shows the running-stack
    // lifecycle actions (stop/restart/update) rather than deploy.
    const raw = stackListState.stackStatuses[file];
    const status = raw === 'partial' ? 'running' : raw;
    const isSelf = stackListState.stackSelfFlags[file] === true;
    // A crash loop spends its downtime in Docker's `restarting` state, so the
    // bulk status reports it as `exited` with zero running containers. Stop is
    // the only verb that breaks the loop, and Deploy would leave it looping.
    const restartingCount = stackListState.stackCounts?.[file]?.restarting ?? 0;
    const looping = restartingCount > 0;
    return {
      showDeploy: !isSelf && status !== 'running' && !looping,
      showStop: !isSelf && (status === 'running' || looping),
      showRestart: status === 'running',
      showUpdate: !isSelf && status === 'running',
      showTakeDown: !isSelf && (raw === 'running' || raw === 'partial' || raw === 'exited'),
    };
  };

  const isSelfStackFile = (file: string | null | undefined): boolean =>
    !!file && stackListState.stackSelfFlags[file] === true;

  // Ref-backed readiness: evaluates the CURRENT node/list/evidence at call
  // time, so a dialog opened while ready cannot bypass a later readiness loss.
  const hydrationReady = stackListState.hydrationReady;

  // Executor-boundary readiness: the evidence must be authoritative for the
  // active node AND that node must still be the node the deferred operation
  // was captured for. A dialog opened on node A cannot dispatch after the
  // operator switched to node B, even once B finishes hydrating. Compares
  // against the existing effect-updated activeNodeIdRef (see above): by the
  // time a dialog is confirmed, the switch effect has long run.
  const hydrationReadyForNode = (opNodeId: number | null): boolean => {
    if (!hydrationReady()) return false;
    if (opNodeId !== (activeNodeIdRef.current ?? null)) return false;
    return true;
  };

  /**
   * Decide at the click whether the active node can reapply Sencho. The cached
   * answer may be stale in either direction (the node recovered, or lost its
   * Compose CLI or Docker connection after the editor loaded), so a reapply
   * confirmation only opens on a fresh read. Returns true when the node is
   * eligible. Otherwise it returns false: either the read no longer owns the
   * decision (a node switch or a newer read, nothing is shown), or the node is
   * ineligible and the protected dialog names it and the reason.
   */
  const verifyReapplyEligibility = async (): Promise<boolean> => {
    const node = activeNode ?? null;
    if (!isAdmin || !node) return false;
    const nodeId = node.id;
    let eligible = canReapplyCompose === true;
    let reason = reapplyUnavailableReason;
    if (refreshReapplyEligibility) {
      const fresh = await refreshReapplyEligibility();
      // The hook already returns null on a switch; keep the explicit check
      // so a different implementation cannot retarget the decision or dialog.
      if ((activeNodeIdRef.current ?? null) !== nodeId) return false;
      // A null result means a newer read superseded this one (or the node
      // changed). This request is discarded: continuing with the captured
      // answer would open a second dialog from this request while the newer
      // one decides for itself.
      if (!fresh) return false;
      eligible = fresh.canReapply;
      reason = fresh.reason;
    }
    if (eligible) return true;
    overlayState.openSelfStackProtected({ nodeName: node.name, reason: reason ?? null });
    return false;
  };

  const openSelfStackProtectedIfNeeded = (file: string | null | undefined): boolean => {
    // Without authoritative self identity the frontend must not guess: block
    // without opening the self-stack modal (which would falsely identify an
    // ordinary stack as Sencho). The backend 409 remains the last line.
    if (!hydrationReady()) return true;
    if (!isSelfStackFile(file)) return false;
    overlayState.openSelfStackProtected();
    return true;
  };

  /**
   * Opens the matching protected-operation dialog for a refused request: the
   * self-stack one, or the Docker endpoint guard's (which offers the safe
   * replacement path for the same node, stack and provider). Returns true when
   * the response was one of those refusals.
   */
  const openProtectedRefusal = (
    rawBody: string,
    status: number | undefined,
    stackFile: string,
    opNodeId: number | null,
  ): boolean => {
    // The target is required: a refusal must name the node and stack that were
    // actually refused, never whatever happens to be active when the answer
    // arrives.
    if (isSelfStackProtectedResponse(rawBody, status)) {
      overlayState.openSelfStackProtected();
      return true;
    }
    const endpointRefusal = dockerEndpointRefusal(rawBody, status);
    if (endpointRefusal) {
      // A switch during the request must not retarget the preview. Names and
      // types are only attached when the refused node is still the active one;
      // the dialog then explains that the editor moved.
      const sameNode = opNodeId !== null && activeNode?.id === opNodeId;
      overlayState.openDockerEndpointProtected({
        ...endpointRefusal,
        nodeId: opNodeId,
        nodeName: sameNode ? activeNode.name : null,
        nodeType: sameNode ? (activeNode.type === 'local' ? 'local' : 'remote') : null,
        stackFile,
      });
      return true;
    }
    return false;
  };

  /**
   * Same handoff for a service-scoped update or restore, whose request helper
   * returns the parsed refusal instead of the raw 409 body.
   */
  const openServiceEndpointRefusal = (
    result: { endpointRefusal?: DockerEndpointRefusal },
    stackFile: string,
    opNodeId: number | null,
  ): boolean => {
    const refusal = result.endpointRefusal;
    if (!refusal) return false;
    const sameNode = activeNode?.id === opNodeId;
    overlayState.openDockerEndpointProtected({
      ...refusal,
      nodeId: opNodeId,
      nodeName: sameNode ? activeNode.name : null,
      nodeType: sameNode ? (activeNode.type === 'local' ? 'local' : 'remote') : null,
      stackFile,
    });
    return true;
  };

  const openStackApp = (file: string) => {
    if (!hydrationReady()) return;
    const capturedNode = activeNode ?? null;
    const capturedNodeId = capturedNode?.id ?? null;
    const port = stackListState.stackPorts[file];
    const portService = stackListState.stackPortServices[file];
    const cached = serviceUrlsRef?.current ?? null;
    const finish = (target: { url: string } | { error: string } | null, popup: Window | null) => {
      if ((activeNodeIdRef.current ?? null) !== capturedNodeId) {
        popup?.close();
        return;
      }
      if (!target || 'error' in target) {
        popup?.close();
        if (target && 'error' in target) toast.error(target.error);
        return;
      }
      if (popup && !popup.closed) {
        popup.opener = null;
        popup.location.href = target.url;
        return;
      }
      openServiceUrl(target.url);
    };
    // A completed entry resolves synchronously. A lookup still in flight is
    // not a cache hit: the tab opens in the click below and waits for the
    // configured address instead of opening the generated one.
    if (cached && cached.stackName === file && cached.nodeId === capturedNodeId && !serviceUrlLookupPending(cached)) {
      finish(resolveOpenAppTarget({ entry: cached, publicPort: port, serviceName: portService, node: capturedNode }), null);
      return;
    }
    // Open the tab in this click so a slow lookup does not miss the browser's
    // user-activation window. The blank tab is navigated, or closed, once the
    // address is known.
    const popup = window.open('', '_blank');
    if (popup) popup.opener = null;
    void fetchServiceUrlEntry(capturedNodeId, file).then(next => {
      finish(resolveOpenAppTarget({ entry: next, publicPort: port, serviceName: portService, node: capturedNode }), popup);
    }).catch(error => {
      console.error('Failed to resolve service URL:', error);
      if ((activeNodeIdRef.current ?? null) !== capturedNodeId) {
        popup?.close();
        return;
      }
      const target = resolveOpenAppTarget({ entry: null, publicPort: port, serviceName: portService, node: capturedNode });
      if (!target) {
        popup?.close();
        toast.error('Service URL unavailable');
        return;
      }
      finish(target, popup);
    });
  };

  const resetEditorState = () => {
    // Cancel any in-flight loadFile chain before wiping state; a late response
    // arriving after the reset would otherwise repopulate the editor with the
    // previous node's data.
    loadFileAbortRef.current?.abort();
    loadFileAbortRef.current = null;
    // loadFileCore's finally skips clearing loading when the signal is aborted,
    // so clear it here. Otherwise useUrlSync's writer stays blocked after a
    // delete-leave (or any other reset) that aborts a mid-flight load.
    editorState.setIsFileLoading(false);
    stackListState.setSelectedFile(null);
    editorState.setContent('');
    editorState.setOriginalContent('');
    editorState.setComposeEtag(null);
    editorState.setComposeFilename(null);
    editorState.setEnvContent('');
    editorState.setOriginalEnvContent('');
    editorState.setEnvFiles([]);
    editorState.setSelectedEnvFile('');
    editorState.setEnvExists(false);
    editorState.setEnvInventoryFailed(false);
    editorState.setContainers([]);
    editorState.setContainersLoadStatus('idle');
    editorState.setContainersLoadError(null);
    containersFetchGenRef.current += 1;
    editorState.setEffectiveServices([]);
    editorState.setServiceUpdateInProgress(null);
    editorState.setIsEditing(false);
  };

  type ContainersFetchMode = 'foreground' | 'soft';
  type ContainersFetchResult =
    | { ok: true; containers: ContainerInfo[] }
    | { ok: false; reason: 'http' | 'malformed' | 'network' | 'aborted' | 'stale'; error?: string };
  type ContainersFetchOwnership = {
    signal?: AbortSignal;
    attemptId?: string;
    expectedFile: string;
    // The node the fetch was pinned to (null = local). A mid-flight node change
    // elsewhere cannot invalidate (or retarget) it.
    expectedNodeId: number | null;
    generation: number;
  };

  const ownershipStillValid = (
    ownership: ContainersFetchOwnership,
  ): 'ok' | 'aborted' | 'stale' => {
    if (ownership.signal?.aborted) return 'aborted';
    if (selectedFileRef.current !== ownership.expectedFile) return 'stale';
    // Both sides normalize against null: the ref is `number | undefined` (no
    // active node yet) and the ownership field is `number | null` (pinned
    // local target). `undefined !== null` is true in strict equality, so an
    // un-normalized pair would report a false stale for a plain local load.
    if ((activeNodeIdRef.current ?? null) !== ownership.expectedNodeId) return 'stale';
    if (containersFetchGenRef.current !== ownership.generation) return 'stale';
    if (
      ownership.attemptId !== undefined
      && detailAttemptRef.current !== ownership.attemptId
    ) {
      return 'stale';
    }
    return 'ok';
  };

  const applyContainersFetchFailure = (mode: ContainersFetchMode, message: string) => {
    if (mode === 'foreground') {
      editorState.setContainers([]);
      editorState.setContainersLoadStatus('error');
      editorState.setContainersLoadError(message);
      return;
    }
    // Soft: prior non-empty cards stay visible. Prior confirmed-empty becomes a
    // recoverable error so soft failure never keeps "No containers running".
    if (containersRef.current.length === 0) {
      editorState.setContainersLoadStatus('error');
      editorState.setContainersLoadError(message);
    }
  };

  const fetchStackContainers = async (
    stackFile: string,
    mode: ContainersFetchMode,
    ownership: Omit<ContainersFetchOwnership, 'generation'>,
  ): Promise<ContainersFetchResult> => {
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    const owned: ContainersFetchOwnership = {
      ...ownership,
      generation: ++containersFetchGenRef.current,
    };
    let headersSpan: SpanHandle | null = null;
    let bodySpan: SpanHandle | null = null;
    if (mode === 'foreground') {
      editorState.setContainersLoadStatus('loading');
      editorState.setContainersLoadError(null);
    }
    try {
      headersSpan = owned.attemptId
        ? beginSpan('fetch_headers', { attemptId: owned.attemptId })
        : null;
      const containersRes = await apiFetch(`/stacks/${stackName}/containers`, {
        signal: owned.signal,
        nodeId: owned.expectedNodeId ?? null,
      });
      const hopProxied = containersRes.headers.get('x-sencho-proxy') === '1';
      if (headersSpan !== null) {
        endSpan(headersSpan, { proxied: hopProxied, detail: { status: containersRes.status } });
        headersSpan = null;
      }
      const afterHeaders = ownershipStillValid(owned);
      if (afterHeaders !== 'ok') {
        return { ok: false, reason: afterHeaders };
      }
      if (!containersRes.ok) {
        // A refused compose file answers 409 with the reason: show it instead of
        // the bare status, which leaves the operator no way to know why.
        const refusal = await readComposeInputsRefusal(containersRes);
        const afterRefusalBody = ownershipStillValid(owned);
        if (afterRefusalBody !== 'ok') {
          return { ok: false, reason: afterRefusalBody };
        }
        const message = refusal ?? `Could not load containers (${containersRes.status}).`;
        applyContainersFetchFailure(mode, message);
        return { ok: false, reason: 'http', error: message };
      }
      bodySpan = owned.attemptId
        ? beginSpan('body_decode', { attemptId: owned.attemptId, proxied: hopProxied })
        : null;
      const conts: unknown = await containersRes.json();
      if (bodySpan !== null) {
        endSpan(bodySpan);
        bodySpan = null;
      }
      const afterBody = ownershipStillValid(owned);
      if (afterBody !== 'ok') {
        return { ok: false, reason: afterBody };
      }
      if (!Array.isArray(conts)) {
        const message = 'Container list response was invalid.';
        applyContainersFetchFailure(mode, message);
        return { ok: false, reason: 'malformed', error: message };
      }
      const list = conts as ContainerInfo[];
      const dispatchSpan = owned.attemptId
        ? beginSpan('state_dispatch', { attemptId: owned.attemptId, proxied: hopProxied })
        : null;
      editorState.setContainers(list);
      editorState.setContainersLoadStatus('success');
      editorState.setContainersLoadError(null);
      if (dispatchSpan !== null) endSpan(dispatchSpan);
      return { ok: true, containers: list };
    } catch (error) {
      if (headersSpan !== null) endSpan(headersSpan, { outcome: 'error' });
      if (bodySpan !== null) endSpan(bodySpan, { outcome: 'error' });
      if (isAbortError(error) || owned.signal?.aborted) {
        return { ok: false, reason: 'aborted' };
      }
      const afterCatch = ownershipStillValid(owned);
      if (afterCatch !== 'ok') {
        return { ok: false, reason: afterCatch };
      }
      console.error('Failed to load containers:', error);
      const message = 'Could not load containers.';
      applyContainersFetchFailure(mode, message);
      return { ok: false, reason: 'network', error: message };
    }
  };

  // Re-sync the open stack's container list. Used after both successful and
  // failed/stalled operations so the detail never shows containers that no
  // longer reflect reality. Returns 'ok' when the live list was applied,
  // 'skipped' when ownership arbitration dropped the result (stale/aborted or
  // wrong selection), and 'failed' on a real soft fetch error. Callers that
  // only care about a successful apply should check for 'ok'.
  // stackName is kept for call-site clarity; the fetch derives the name from stackFile.
  const refreshSelectedContainers = async (
    _stackName: string,
    stackFile: string,
  ): Promise<'ok' | 'skipped' | 'failed'> => {
    if (selectedFileRef.current !== stackFile) return 'skipped';
    const result = await fetchStackContainers(stackFile, 'soft', {
      expectedFile: stackFile,
      expectedNodeId: activeNodeIdRef.current ?? null,
    });
    if (result.ok) return 'ok';
    if (result.reason === 'stale' || result.reason === 'aborted') return 'skipped';
    return 'failed';
  };

  const retryContainersLoad = async () => {
    const stackFile = selectedFileRef.current;
    if (!stackFile) return;
    await fetchStackContainers(stackFile, 'foreground', {
      expectedFile: stackFile,
      expectedNodeId: activeNodeIdRef.current ?? null,
    });
  };

  const loadContainerState = (
    filename: string,
    signal: AbortSignal | undefined,
    attemptId: string | undefined,
    // Pin the fetch to this node (null = local). Only loadFileCore passes it;
    // the other callers construct the expectation from the current ref.
    expectedNodeId: number | null,
  ): Promise<ContainersFetchResult> =>
    fetchStackContainers(filename, 'foreground', {
      signal,
      attemptId,
      expectedFile: filename,
      expectedNodeId,
    });

  // Stack operations whose failure produces a recovery panel. A failed
  // stop/start/delete is not recoverable through retry/restart/rollback.
  const RECOVERABLE_ACTIONS: readonly StackAction[] = ['deploy', 'update', 'restart', 'rollback'];
  const isRecoverableAction = (action: StackAction): action is RecoverableAction =>
    RECOVERABLE_ACTIONS.includes(action);

  // Store a terminal failure so the in-detail recovery panel can offer next
  // steps. Non-recoverable actions are skipped. Snapshots the last output line
  // only when the deploy-feedback panel is streaming this stack at failure time
  // (see getLastDeployOutputLine); undefined otherwise.
  const recordActionFailureFor = (
    stackFile: string,
    stackName: string,
    action: StackAction,
    startedAt: number,
    errorMessage: string | undefined,
    rolledBack: boolean,
    failure?: FailureClassification,
  ) => {
    if (!isRecoverableAction(action)) return;
    stackListState.recordActionFailure(stackFile, {
      action,
      errorMessage,
      rolledBack,
      startedAt,
      endedAt: Date.now(),
      lastOutputLine: getLastDeployOutputLine(stackName),
      failure,
    });
  };

  const refreshGitSourcePending = async () => {
    try {
      const res = await apiFetch('/git-sources');
      if (!res.ok) return;
      // The revision is optional because this route is proxied: a node that
      // predates the revision model answers rows without one.
      const sources: Array<
        { stack_name: string; pending_commit_sha: string | null } & Partial<GitOpsRevisionCarrier>
      > = await res.json();
      const map: GitSourcePendingMap = {};
      for (const s of sources) {
        const revision = s.gitopsRevision;
        const status = revision ? pendingSourceStatus(revision) : null;
        if (status) {
          map[s.stack_name] = status;
          continue;
        }
        // Nothing answered. Either the row predates the model, or a GitOps write
        // failed and was swallowed while the pending commit still committed. The
        // flat pointer is the only thing left that can answer, and going quiet on
        // a stack that genuinely has an update waiting would be a regression.
        //
        // A projection that reports a fault is excluded: it means an application
        // was expected and could not be read, so the pointer is not evidence that
        // a candidate is ready, and naming a state here would be a guess. The
        // panels surface that fault properly; this indicator only ever claims
        // that an update is waiting.
        const unanswered = !revision
          || (revision.targetMode === 'not_applicable' && absentFault(revision).length === 0);
        if (unanswered && s.pending_commit_sha) {
          map[s.stack_name] = 'candidate_ready';
        }
      }
      editorState.setGitSourcePendingMap(map);
    } catch {
      // Non-critical; leave prior state.
    }
  };

  // loadFile and loadFileOnNode call each other (loadFileOnNode -> loadFile, navigateToNotification
  // -> loadFileOnNode or loadFile). A ref breaks the mutual-recursion hoisting constraint without
  // needing to hoist both functions or restructure the call graph.
  const loadFileRef = useRef<(filename: string, options?: LoadFileOptions) => Promise<void>>(async () => {});

  const loadFileOnNode = async (node: Node, filename: string, options?: LoadFileOptions) => {
    if (!filename) return;
    const currentFile = stackListState.selectedFile;
    const identityChanged = currentFile != null && (
      filename !== currentFile || node.id !== activeNodeIdRef.current
    );
    if (!options?.skipUnsavedCheck && identityChanged && hasUnsavedChanges()) {
      overlayState.setPendingUnsavedNode(node);
      overlayState.setPendingUnsavedLoad(filename);
      overlayState.setPendingLoadOptions(options ?? null);
      return;
    }
    setActiveNode(node);
    stackListState.setSearchQuery('');
    // Pin the load to the target node explicitly: activeNode has not re-rendered
    // yet, so an unpinned load would read the stale ref (or, once it does render,
    // whatever node another tab made active in the shared localStorage). Forward
    // the name too: this is the exact target, so the failure copy can name it
    // even when the render-time node list cannot resolve the id.
    await loadFileRef.current(filename, { ...options, nodeId: node.id, nodeName: node.name });
  };

  const clearEnvState = () => {
    editorState.setEnvFiles([]);
    editorState.setSelectedEnvFile('');
    editorState.setEnvContent('');
    editorState.setOriginalEnvContent('');
    editorState.setEnvExists(false);
    editorState.setEnvEtag(null);
    // Cleared with the rest; loadEnvState sets it again when the inventory
    // request itself failed rather than returned an empty list.
    editorState.setEnvInventoryFailed(false);
  };

  // ok=false means the env state is not trustworthy (inventory or content
  // could not be read, or the request was aborted); files carries the resolved
  // list when only the content fetch failed, so callers can tell that case
  // apart from a genuinely empty stack.
  const loadEnvState = async (
    filename: string,
    signal?: AbortSignal,
    opNodeId?: number | null,
  ): Promise<{ files: string[]; ok: boolean }> => {
    try {
      const envsRes = await apiFetch(`/stacks/${filename}/envs`, { signal, nodeId: opNodeId });
      if (signal?.aborted) return { files: [], ok: false };
      if (!envsRes.ok) {
        clearEnvState();
        editorState.setEnvInventoryFailed(true);
        return { files: [], ok: false };
      }
      const { envFiles } = await envsRes.json();
      if (signal?.aborted) return { files: [], ok: false };
      if (Array.isArray(envFiles) && envFiles.length > 0) {
        editorState.setEnvInventoryFailed(false);
        editorState.setEnvFiles(envFiles);
        const firstFile = envFiles[0];
        editorState.setSelectedEnvFile(firstFile);
        editorState.setEnvExists(true);
        const envContentRes = await apiFetch(
          `/stacks/${filename}/env?file=${encodeURIComponent(firstFile)}`,
          { signal, nodeId: opNodeId },
        );
        if (signal?.aborted) return { files: envFiles, ok: false };
        if (envContentRes.ok) {
          const envText = await envContentRes.text();
          editorState.setEnvContent(envText || '');
          editorState.setOriginalEnvContent(envText || '');
          editorState.setEnvEtag(envContentRes.headers.get('etag'));
          return { files: envFiles, ok: true };
        }
        // The file exists but its content could not be read. Presenting an
        // empty buffer would assert something untrue, and the next save would
        // be unguarded, so mark the env state unreadable: the editor shows the
        // failure notice and refuses to save or create over it.
        clearEnvState();
        editorState.setEnvInventoryFailed(true);
        return { files: envFiles, ok: false };
      }
      clearEnvState();
      return { files: [], ok: true };
    } catch (err) {
      if (isAbortError(err)) return { files: [], ok: false };
      clearEnvState();
      editorState.setEnvInventoryFailed(true);
      return { files: [], ok: false };
    }
  };

  const loadBackupState = async (filename: string, signal?: AbortSignal, opNodeId?: number | null) => {
    try {
      const backupRes = await apiFetch(`/stacks/${filename}/backup`, { signal, nodeId: opNodeId });
      if (signal?.aborted) return;
      if (backupRes.ok) editorState.setBackupInfo(await backupRes.json());
      else editorState.setBackupInfo({ exists: false, timestamp: null });
    } catch (err) {
      if (isAbortError(err)) return;
      editorState.setBackupInfo({ exists: false, timestamp: null });
    }
  };

  // Declared-service facts for the multi-service headers. Skipped entirely
  // without the capability so an older remote node never sees the extra
  // request; a render failure or non-ok response also fails closed to an
  // empty list, which keeps the legacy single-service layout.
  const loadEffectiveServicesState = async (filename: string, signal?: AbortSignal, opNodeId?: number | null) => {
    if (!hasServiceScopedUpdate) {
      editorState.setEffectiveServices([]);
      return;
    }
    const stackName = filename.replace(/\.(yml|yaml)$/, '');
    try {
      const res = await apiFetch(`/stacks/${stackName}/effective-services`, { signal, nodeId: opNodeId });
      if (signal?.aborted) return;
      if (!res.ok) {
        editorState.setEffectiveServices([]);
        return;
      }
      const data = await res.json() as EffectiveServiceModelResult;
      if (signal?.aborted) return;
      editorState.setEffectiveServices(data.renderable ? data.services : []);
    } catch (err) {
      if (isAbortError(err)) return;
      editorState.setEffectiveServices([]);
    }
  };

  const applyEditorRouteState = (tab: EditorTab) => {
    editorState.setActiveTab(tab);
    editorState.setEditingCompose(true);
    editorState.setIsEditing(false);
  };

  const loadFileCore = async (filename: string, options?: LoadFileOptions): Promise<RouteStackLoadResult> => {
    if (!filename) return { ok: false };
    if (
      !options?.skipUnsavedCheck &&
      stackListState.selectedFile &&
      filename !== stackListState.selectedFile &&
      hasUnsavedChanges()
    ) {
      overlayState.setPendingUnsavedLoad(filename);
      overlayState.setPendingLoadOptions(options ?? null);
      return { ok: false };
    }
    loadFileAbortRef.current?.abort();
    // Supersede the previous detail attempt so a late commit from an interrupted
    // load can never record a success milestone.
    if (detailAttemptRef.current) abortAttempt(detailAttemptRef.current);
    detailVisiblePendingRef.current = null;
    detailContainersPendingRef.current = null;
    detailHydratedPendingRef.current = null;
    const controller = new AbortController();
    loadFileAbortRef.current = controller;
    const { signal } = controller;
    const attemptId = newAttemptId();
    detailAttemptRef.current = attemptId;
    detailFileRef.current = filename;

    editorState.setIsFileLoading(true);
    editorState.setIsEditing(false);
    editorState.setEditingCompose(false);
    editorState.setActiveTab('compose');
    // Clear prior stack health before the first request so compose/env hydration
    // never shows another stack's containers or service grouping. Bump the
    // containers fetch generation so an in-flight soft refresh cannot rewrite
    // this cleared state before loadContainerState claims a newer generation.
    editorState.setContainers([]);
    editorState.setEffectiveServices([]);
    editorState.setContainersLoadError(null);
    editorState.setContainersLoadStatus('loading');
    containersFetchGenRef.current += 1;
    let headersSpan: SpanHandle | null = null;
    let bodySpan: SpanHandle | null = null;
    // Node pin for the whole load: an explicit option wins (loadFileOnNode),
    // otherwise the node this tab captured. Captured once here so no request in
    // the chain can follow a node another tab made active mid-load.
    const opNodeId = options?.nodeId !== undefined ? options.nodeId : (activeNode?.id ?? null);
    // Name the node this load is pinned to, not whichever node is active by
    // the time the failure renders. loadFileOnNode sets the active node and
    // calls straight into this closure, so `activeNode` can still be the
    // previous one. A pinned id resolved by the node list names that node; a
    // pinned id the list cannot resolve (a stale or partially loaded list) uses
    // the name the caller forwarded, because it held the exact target node. A
    // local load while a remote node is active, and a pin with no forwarded
    // name, leave the name unset: the copy then says "this node" instead of
    // blaming a node the request never reached.
    const opNode = opNodeId === null
      ? (activeNode?.type === 'local' ? activeNode : null)
      : nodes.find((node) => node.id === opNodeId)
        ?? (activeNode?.id === opNodeId ? activeNode : null);
    const opNodeName = opNode?.name?.trim() || options?.nodeName?.trim() || null;
    try {
      headersSpan = beginSpan('fetch_headers', { attemptId });
      const res = await apiFetch(`/stacks/${filename}`, { signal, nodeId: opNodeId });
      const proxied = res.headers.get('x-sencho-proxy') === '1';
      endSpan(headersSpan, { proxied, detail: { status: res.status } });
      headersSpan = null;
      if (signal.aborted) { abortAttempt(attemptId); return { ok: false }; }
      bodySpan = beginSpan('body_decode', { attemptId, proxied });
      const text = await res.text();
      endSpan(bodySpan);
      bodySpan = null;
      if (signal.aborted) { abortAttempt(attemptId); return { ok: false }; }
      if (!res.ok) {
        const refused = stackOpenRefusalMessage(filename, res.status, text);
        if (refused) throw new StackOpenError(refused);
        // A read with a known cause names that cause, so opening a stack on a
        // node with a disconnected Pilot is not reported as the operator's
        // connection. A 404 stays a plain failure: it can be a stack that is
        // gone as well as a node that does not serve the route.
        const readFailure = classifyRemoteReadFailure(res);
        if (isNamedReadFailure(readFailure) && readFailure !== 'unsupported') {
          throw new StackOpenError(remoteReadFailureMessage(readFailure, {
            nodeName: opNodeName,
            status: res.status,
            body: text,
          }));
        }
        throw new Error(`Failed to load stack: ${res.status}`);
      }
      const dispatchSpan = beginSpan('state_dispatch', { attemptId, proxied });
      const reloadingOpenFile = stackListState.selectedFile === filename;
      stackListState.setSelectedFile(filename);
      navState.setActiveView('editor');
      editorState.setContent(text || '');
      editorState.setOriginalContent(text || '');
      editorState.setComposeEtag(res.headers.get('etag'));
      editorState.setComposeFilename(res.headers.get('x-compose-file'));
      if (reloadingOpenFile) onStackFilesChanged?.();
      endSpan(dispatchSpan);
      detailVisiblePendingRef.current = { attemptId, token: filename, proxied };
      setDetailVisibleEpoch((n) => n + 1);
      const envLoad = await loadEnvState(filename, signal, opNodeId);
      const containersResult = await loadContainerState(filename, signal, attemptId, opNodeId);
      if (!signal.aborted) {
        if (containersResult.ok) {
          detailContainersPendingRef.current = {
            attemptId,
            token: `${filename}:${containersResult.containers.length}`,
            proxied,
          };
        } else if (containersResult.reason !== 'aborted' && containersResult.reason !== 'stale') {
          markMilestone('detail_containers_ready', {
            attemptId,
            outcome: 'error',
            proxied,
            detail: { reason: containersResult.reason },
          });
        }
      }
      await loadBackupState(filename, signal, opNodeId);
      await loadEffectiveServicesState(filename, signal, opNodeId);
      // Post-load auto-edit evaluates permission for the loaded target, not
      // the previously selected stack (selectedFile was just updated above).
      if (options?.startInComposeEdit && canEditStack(filename)) {
        editorState.setEditingCompose(true);
        editorState.setActiveTab('compose');
        editorState.setIsEditing(true);
      }
      if (!signal.aborted) {
        detailHydratedPendingRef.current = { attemptId, token: filename, proxied };
      }
      return { ok: true, envFiles: envLoad.files };
    } catch (error) {
      if (headersSpan !== null) endSpan(headersSpan, { outcome: 'error' });
      if (bodySpan !== null) endSpan(bodySpan, { outcome: 'error' });
      if (isAbortError(error) || signal.aborted) { abortAttempt(attemptId); return { ok: false }; }
      console.error('Failed to load file:', error);
      // A returned answer is classified above. `apiFetch` throws on a 401
      // before the caller can see it, attaching the response to the error, so
      // the catch has to classify that response too: a rejected node credential
      // is not the operator's connection, and a local 401 is an access denial.
      const refused = error instanceof StackOpenError ? error.message : undefined;
      const thrownResponse = (error as { response?: unknown } | null | undefined)?.response;
      const thrownFailure = thrownResponse instanceof Response
        ? classifyRemoteReadFailure(thrownResponse)
        : null;
      const namedFailure = isNamedReadFailure(thrownFailure) && thrownFailure !== 'unsupported'
        ? remoteReadFailureMessage(thrownFailure, {
          nodeName: opNodeName,
          status: thrownResponse instanceof Response ? thrownResponse.status : undefined,
        })
        : undefined;
      const openError = refused ?? namedFailure;
      toast.error(openError ?? stackOpenConnectionMessage(filename));
      stackListState.setSelectedFile(null);
      editorState.setContent('');
      editorState.setOriginalContent('');
      editorState.setComposeEtag(null);
      // The failed stack was never loaded, so its env state is unknown, not
      // absent. Clear it or the previous stack's "no env file" would authorize
      // a create against this one.
      clearEnvState();
      editorState.setContainers([]);
      editorState.setContainersLoadStatus('idle');
      editorState.setContainersLoadError(null);
      editorState.setEffectiveServices([]);
      return { ok: false, error: openError };
    } finally {
      if (!signal.aborted) {
        editorState.setIsFileLoading(false);
      }
    }
  };

  const loadFile = async (filename: string, options?: LoadFileOptions) => {
    await loadFileCore(filename, options);
  };

  const loadFileForRoute = async (filename: string): Promise<RouteStackLoadResult> => {
    return loadFileCore(filename);
  };

  // Keep ref in sync so loadFileOnNode always calls the latest loadFile closure
  loadFileRef.current = loadFile;

  const navigateToNotification = (notif: NotificationItem) => {
    if (!notif.stack_name) return;
    pendingLogsRef.current = notif.container_name
      ? { stackName: notif.stack_name, containerName: notif.container_name }
      : null;
    const targetNode =
      notif.nodeId !== undefined ? nodes.find(n => n.id === notif.nodeId) : activeNode;
    if (targetNode && targetNode.id !== activeNode?.id) {
      void loadFileOnNode(targetNode, notif.stack_name);
    } else {
      void loadFile(notif.stack_name);
    }
  };

  const changeEnvFile = async (file: string) => {
    editorState.setSelectedEnvFile(file);
    editorState.setIsFileLoading(true);
    // Pin the fetch to the node this tab captured; another tab switching the
    // shared active node mid-edit must not retarget this GET.
    const opNodeId = activeNode?.id ?? null;
    try {
      const res = await apiFetch(
        `/stacks/${stackListState.selectedFile}/env?file=${encodeURIComponent(file)}`,
        { nodeId: opNodeId },
      );
      if (!res.ok) {
        editorState.setEnvContent('');
        editorState.setOriginalEnvContent('');
        editorState.setEnvEtag(null);
        toast.error('Could not load env file');
        return;
      }
      const text = await res.text();
      editorState.setEnvContent(text || '');
      editorState.setOriginalEnvContent(text || '');
      editorState.setEnvEtag(res.headers.get('etag'));
    } catch (e) {
      console.error('Failed to switch env file', e);
      editorState.setEnvContent('');
      editorState.setOriginalEnvContent('');
      editorState.setEnvEtag(null);
      toast.error('Failed to load env file');
    } finally {
      editorState.setIsFileLoading(false);
    }
  };

  const saveComposeContent = async (args: {
    content: string;
    stackName: string;
    nodeId: number | null;
    etag: string | null;
    filename: string | null;
    force?: boolean;
  }): Promise<
    | { ok: true; etag: string | null }
    | { ok: false; conflict: true; code: string; currentContent: string; etag: string | null; filename: string | null }
    | { ok: false; conflict: false; error: string }
  > => {
    const headers: Record<string, string> = {};
    if (!args.force && args.etag) headers['If-Match'] = args.etag;
    if (args.filename) headers['X-Compose-File'] = args.filename;
    const opLoadSignal = loadFileAbortRef.current?.signal;
    try {
      const response = await apiFetch(`/stacks/${args.stackName}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: args.content }),
        nodeId: args.nodeId,
      });
      if (response.status === 412) {
        const payload = await response.json().catch(() => null) as { currentContent?: unknown; code?: unknown; filename?: unknown } | null;
        return {
          ok: false,
          conflict: true,
          code: typeof payload?.code === 'string' ? payload.code : 'stack_file_changed',
          currentContent: typeof payload?.currentContent === 'string' ? payload.currentContent : '',
          etag: response.headers.get('etag'),
          filename: response.headers.get('x-compose-file') ?? (typeof payload?.filename === 'string' ? payload.filename : null),
        };
      }
      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        let serverError = '';
        try {
          const parsed = JSON.parse(bodyText) as { error?: unknown } | null;
          if (parsed && typeof parsed.error === 'string') serverError = parsed.error;
        } catch {
          serverError = '';
        }
        return { ok: false, conflict: false, error: serverError || `HTTP ${response.status}` };
      }
      const stillOwns = !opLoadSignal?.aborted
        && stackListState.selectedFile === args.stackName
        && (activeNode?.id ?? null) === args.nodeId;
      if (stillOwns) {
        editorState.setOriginalContent(args.content);
        const newEtag = response.headers.get('etag');
        if (newEtag) editorState.setComposeEtag(newEtag);
        const savedName = response.headers.get('x-compose-file');
        if (savedName) editorState.setComposeFilename(savedName);
      }
      return { ok: true, etag: response.headers.get('etag') };
    } catch (error) {
      console.error('Failed to save compose file:', error);
      return { ok: false, conflict: false, error: (error as Error).message };
    }
  };

  const saveFile = async (options?: { force?: boolean; envPath?: string; create?: boolean }): Promise<boolean> => {
    if (editorState.activeTab === 'files') return false;
    if (!stackListState.selectedFile) return false;
    const force = options?.force === true;
    const pinnedEnvPath = options?.envPath;
    const isCompose = editorState.activeTab === 'compose';
    const currentContent = isCompose
      ? editorState.content || ''
      : editorState.envContent || '';
    // The env tab opens before an env file exists. Its first save asks the
    // backend to create the file Compose reads and returns the resolved path,
    // which becomes the selected file so later saves target it directly. A
    // confirmed overwrite after a create conflict retries with force=1 and
    // pins the exact file the conflict named, so a config change between the
    // two requests cannot move the write to another file. The retry passes
    // create explicitly so the mode cannot depend on state-update ordering.
    const creatingEnv = !isCompose && (options?.create ?? !editorState.envExists);
    // A failed inventory load is an unknown state, not an absent file: never
    // offer or perform a create over it.
    if (creatingEnv && editorState.envInventoryFailed) {
      toast.error(ENV_READ_FAILED_NOTICE);
      return false;
    }
    // Save & Deploy / Save & Pull on an untouched, still-empty env tab have
    // nothing to write. Skipping the create lets the deploy proceed and avoids
    // planting an empty env file the operator never edited.
    if (creatingEnv && (editorState.envContent || '') === '' && (editorState.originalEnvContent || '') === '') {
      toast.info('Nothing to save: the environment file is still empty.');
      return true;
    }
    const endpoint = isCompose
      ? `/stacks/${stackListState.selectedFile}`
      : creatingEnv
        ? `/stacks/${stackListState.selectedFile}/env?create=1${force ? '&force=1' : ''}${pinnedEnvPath ? `&file=${encodeURIComponent(pinnedEnvPath)}` : ''}`
        : `/stacks/${stackListState.selectedFile}/env?file=${encodeURIComponent(editorState.selectedEnvFile)}`;
    const etag = isCompose ? editorState.composeEtag : editorState.envEtag;
    const headers: Record<string, string> = {};
    if (creatingEnv && !force) {
      // The create branch of this build ignores the precondition (creation is
      // exclusive either way), but a node that predates create-on-save treats
      // it as a normal conditional write: an existing file answers 412 with
      // its content instead of being overwritten, and a missing file keeps
      // that node's handled 404.
      headers['If-Match'] = 'W/"0"';
    } else if (!force && etag) {
      headers['If-Match'] = etag;
    }
    if (isCompose && editorState.composeFilename) {
      headers['X-Compose-File'] = editorState.composeFilename;
    }
    // Pin the PUT to the node this tab captured at the start of the operation.
    // A forced retry re-enters this same closure and reads the same already
    // captured `activeNode` binding, so both PUTs carry one target.
    const opNodeId = activeNode?.id ?? null;
    // The load that produced the current editor state, captured before the PUT:
    // a stack switch during the request aborts it, so post-save recovery can
    // tell that the editor moved on and must not repaint.
    const opLoadSignal = loadFileAbortRef.current?.signal;
    try {
      const response = await apiFetch(endpoint, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: currentContent }),
        nodeId: opNodeId,
      });
      if (response.status === 412) {
        const payload = await response.json().catch(() => null);
        const currentRemoteContent =
          payload && typeof payload.currentContent === 'string' ? payload.currentContent : '';
        const conflictPath =
          payload && typeof payload.envPath === 'string' ? payload.envPath : '';
        // The response belongs to a stack the editor has left: a new load
        // aborted this one's signal and owns the state now. Do not paint the
        // old stack's file into it, and do not prompt for a conflict the
        // operator is no longer looking at.
        if (opLoadSignal?.aborted) return false;
        const conflictCode = payload && typeof payload === 'object' && 'code' in payload
          ? (payload as { code?: unknown }).code
          : undefined;
        if (isCompose && conflictCode === 'compose_source_changed') {
          const reload = confirmComposeSourceReload(message => window.confirm(message));
          if (!reload) {
            toast.error('The compose file on disk changed. Your edits were kept.');
            return false;
          }
          editorState.setContent(currentRemoteContent);
          editorState.setOriginalContent(currentRemoteContent);
          editorState.setComposeEtag(response.headers.get('etag'));
          const payloadName = payload && typeof payload === 'object' && 'filename' in payload
            ? (payload as { filename?: unknown }).filename
            : undefined;
          const nextName = response.headers.get('x-compose-file')
            ?? (typeof payloadName === 'string' ? payloadName : null);
          editorState.setComposeFilename(nextName);
          toast.info('Reloaded the current compose file.');
          onStackFilesChanged?.();
          return false;
        }
        // A create conflict means the file appeared after the tab loaded. Adopt
        // it and its ETag so the notice clears, later saves target the real
        // file, and a forced retry that fails cannot fall back to an unguarded
        // write on the next manual save.
        if (creatingEnv && conflictPath) {
          editorState.setEnvExists(true);
          editorState.setSelectedEnvFile(conflictPath);
          editorState.setEnvFiles([conflictPath]);
          editorState.setEnvEtag(response.headers.get('etag'));
        }
        const fileName = isCompose
          ? 'compose.yaml'
          : (conflictPath || editorState.selectedEnvFile || '.env').split('/').pop() ?? '.env';
        const confirmed = window.confirm(
          creatingEnv
            ? `${fileName} already exists for this stack and you have not loaded its contents. Overwriting replaces it with your edits. Click Cancel to reload the existing file instead.`
            : `${fileName} was changed by another tab or process. Overwrite their changes with yours? Click Cancel to discard your local edits and reload the latest version.`,
        );
        if (confirmed) {
          return await saveFile({ force: true, envPath: conflictPath || undefined, create: creatingEnv });
        }
        if (isCompose) {
          editorState.setContent(currentRemoteContent);
          editorState.setOriginalContent(currentRemoteContent);
          editorState.setComposeEtag(response.headers.get('etag'));
        } else if (creatingEnv && !conflictPath) {
          // A node that predates the envPath field named the conflict but not
          // the file, and such a node's route resolves the default env source,
          // so the retry cannot pin a path. Keep the 412 content visible, then
          // refresh the inventory so the tab stops offering to create one. The
          // refresh runs under the signal captured before the PUT; if a stack
          // switch aborts it, the new load owns the state and nothing more is
          // painted.
          editorState.setEnvContent(currentRemoteContent);
          editorState.setOriginalEnvContent(currentRemoteContent);
          editorState.setEnvEtag(response.headers.get('etag'));
          const refreshed = await loadEnvState(stackListState.selectedFile, opLoadSignal, opNodeId);
          if (opLoadSignal?.aborted) return false;
          if (!refreshed.ok) {
            // The refresh did not complete (or loaded no content). The buffer
            // still holds the conflicted file's content; the unknown-state
            // guard refuses the next save, so report the failure instead of
            // claiming a reload.
            editorState.setEnvContent(currentRemoteContent);
            editorState.setOriginalEnvContent(currentRemoteContent);
            editorState.setEnvEtag(response.headers.get('etag'));
            toast.error('Could not reload the environment files. Reload the editor before saving.');
            return false;
          }
        } else if (creatingEnv && conflictPath) {
          // The conflict named a file the editor had not loaded. Re-read the
          // env state instead of trusting the payload: the file can be removed
          // while the dialog is open, and adopting a path that no longer
          // exists would fail the allowed-file check on every later save. A
          // successful refresh adopts what is on disk now, or returns the
          // editor to create mode when nothing is left.
          const refreshed = await loadEnvState(stackListState.selectedFile, opLoadSignal, opNodeId);
          if (opLoadSignal?.aborted) return false;
          if (!refreshed.ok) {
            // Keep the conflicted content visible under its ETag; the
            // unknown-state guard refuses the next save instead of writing
            // over something unread.
            editorState.setEnvContent(currentRemoteContent);
            editorState.setOriginalEnvContent(currentRemoteContent);
            editorState.setEnvEtag(response.headers.get('etag'));
            toast.error('Could not reload the environment files. Reload the editor before saving.');
            return false;
          }
          if (refreshed.files.length === 0) {
            // The file vanished while the dialog was open; the refresh left
            // the editor in create mode, so the next save creates it.
            toast.info('The environment file no longer exists. Saving will create it.');
            return false;
          }
        } else {
          editorState.setEnvContent(currentRemoteContent);
          editorState.setOriginalEnvContent(currentRemoteContent);
          editorState.setEnvEtag(response.headers.get('etag'));
        }
        toast.success('Reloaded the latest version of the file.');
        return false;
      }
      if (!response.ok) {
        // Surface the server's error text, not the raw JSON envelope: a failed
        // save (404 vanished stack, 409 unusable path, 413 too large) is shown
        // to the operator in a toast.
        const bodyText = await response.text().catch(() => '');
        let serverError = '';
        try {
          const parsed = JSON.parse(bodyText) as { error?: unknown } | null;
          if (parsed && typeof parsed.error === 'string') serverError = parsed.error;
        } catch {
          // Non-JSON body (e.g. a proxy error page): fall back to the status.
        }
        throw new Error(serverError || `HTTP ${response.status}`);
      }
      // If the editor moved to another stack while the PUT was in flight, the
      // new load owns the state: the write succeeded, but none of this
      // response's file state may be painted into the editor.
      if (opLoadSignal?.aborted) return true;
      const newEtag = response.headers.get('etag');
      if (isCompose) {
        editorState.setOriginalContent(editorState.content);
        if (newEtag) editorState.setComposeEtag(newEtag);
      } else {
        editorState.setOriginalEnvContent(editorState.envContent);
        if (newEtag) editorState.setEnvEtag(newEtag);
        if (creatingEnv) {
          // Create path: adopt the resolved path the backend returns so the
          // next save targets the real file instead of failing the allowed-file
          // check. Present for both a fresh create and the forced overwrite.
          const payload = (await response.json().catch(() => null)) as
            { envPath?: unknown } | null;
          const createdPath =
            payload && typeof payload.envPath === 'string' ? payload.envPath : '';
          if (createdPath) {
            editorState.setEnvExists(true);
            editorState.setSelectedEnvFile(createdPath);
            editorState.setEnvFiles([createdPath]);
          } else {
            // A node that predates the envPath response accepted the write but
            // cannot name the path. Refresh the inventory so the editor leaves
            // create mode and later saves are normal conditional writes instead
            // of prompting for an overwrite on every save.
            const refreshed = await loadEnvState(stackListState.selectedFile, opLoadSignal, opNodeId);
            if (opLoadSignal?.aborted) return true;
            if (!refreshed.ok) {
              toast.error('Saved, but the environment files could not be reloaded. Reload the editor before the next save.');
            }
          }
        }
      }
      toast.success('File saved successfully!');
      onStackFilesChanged?.();
      return true;
    } catch (error) {
      console.error('Failed to save file:', error);
      toast.error(`Failed to save file: ${(error as Error).message}`);
      return false;
    }
  };

  const requestSave = () => {
    const isCompose = editorState.activeTab === 'compose';
    const orig = isCompose ? editorState.originalContent : editorState.originalEnvContent;
    const curr = isCompose ? editorState.content : editorState.envContent;
    if (diffPreviewEnabled && editorState.activeTab !== 'files' && curr !== orig) {
      overlayState.setDiffPreview({
        mode: 'save',
        language: isCompose ? 'yaml' : 'ini',
        original: orig,
        modified: curr,
        fileName: isCompose ? 'compose.yaml' : editorState.selectedEnvFile || '.env',
      });
    } else {
      void saveFile();
    }
  };

  const requestSaveAndDeploy = (e: React.MouseEvent) => {
    const isCompose = editorState.activeTab === 'compose';
    const orig = isCompose ? editorState.originalContent : editorState.originalEnvContent;
    const curr = isCompose ? editorState.content : editorState.envContent;
    if (diffPreviewEnabled && editorState.activeTab !== 'files' && curr !== orig) {
      overlayState.setDiffPreview({
        mode: 'save-and-deploy',
        language: isCompose ? 'yaml' : 'ini',
        original: orig,
        modified: curr,
        fileName: isCompose ? 'compose.yaml' : editorState.selectedEnvFile || '.env',
      });
    } else {
      void handleSaveAndDeploy(e);
    }
  };

  const requestSaveAndPullImages = (e: React.MouseEvent) => {
    const isCompose = editorState.activeTab === 'compose';
    const orig = isCompose ? editorState.originalContent : editorState.originalEnvContent;
    const curr = isCompose ? editorState.content : editorState.envContent;
    if (diffPreviewEnabled && editorState.activeTab !== 'files' && curr !== orig) {
      overlayState.setDiffPreview({
        mode: 'save-and-pull-images',
        language: isCompose ? 'yaml' : 'ini',
        original: orig,
        modified: curr,
        fileName: isCompose ? 'compose.yaml' : editorState.selectedEnvFile || '.env',
      });
    } else {
      void handleSaveAndPullImages(e);
    }
  };

  // Parse a 409 body for a scan-policy block. When it is one, record it (with
  // the originating action, file, and the node the operation targeted so the
  // bypass retries the right endpoint on the right node) so PolicyBlockDialog
  // can open, and return the policy name. Returns null when the body is not a
  // policy block (e.g. a stack-op-in-progress 409).
  const tryOpenPolicyBlock = (
    rawBody: string,
    stackName: string,
    stackFile: string,
    action: PolicyBlockableAction,
    opNodeId: number | null,
  ): string | null => {
    let parsed: PolicyBlockPayload | null = null;
    try {
      parsed = JSON.parse(rawBody) as PolicyBlockPayload;
    } catch {
      /* not JSON */
    }
    if (parsed && parsed.policy && Array.isArray(parsed.violations)) {
      overlayState.setPolicyBlock({ stackName, stackFile, action, payload: parsed, nodeId: opNodeId });
      return parsed.policy.name;
    }
    return null;
  };

  const openMissingExternalNetworksDialog = (
    payload: MissingExternalNetworksPayload,
    opNodeId: number | null,
    onContinue: () => void,
  ) => {
    let settled = false;
    const finishCancel = () => {
      if (settled) return;
      settled = true;
      overlayState.setMissingExternalNetworks(null);
      deployPendingRef.current = false;
    };
    overlayState.setMissingExternalNetworks({
      payload,
      creating: false,
      cancel: finishCancel,
      openNetworking: () => {
        finishCancel();
        const node = nodes.find((n) => n.id === opNodeId);
        if (node && activeNode?.id !== opNodeId) setActiveNode(node);
        navState.setActiveView('networking');
      },
      createAndContinue: () => void createAndContinue(),
    });

    function setCreating(creating: boolean, verified?: MissingExternalNetworksPayload): void {
      overlayState.setMissingExternalNetworks((current) => (
        current
          ? { ...current, creating, ...(verified ? { payload: verified } : {}) }
          : current
      ));
    }

    async function createAndContinue(): Promise<void> {
      if (settled) return;
      // Final boundary recheck before ANY mutation: creating Docker networks
      // on the captured node must not proceed after ownership was lost.
      if (!hydrationReadyForNode(opNodeId)) {
        settled = true;
        overlayState.setMissingExternalNetworks(null);
        deployPendingRef.current = false;
        toast.error('Status data unavailable. Refresh and try again.');
        return;
      }
      setCreating(true);

      const created = await createSafeExternalNetworks(payload.networks, opNodeId);
      if (!created.ok) {
        toast.error(created.errorMessage ?? 'Failed to create external networks');
        setCreating(false);
        return;
      }

      const verified = await fetchMissingExternalNetworks(payload.stackName, opNodeId);
      if (!verified || verified.status !== 'ok') {
        toast.error('Could not verify external networks after create.');
        setCreating(false);
        return;
      }

      const stillMissing = payload.networks.some((needed) => (
        verified.networks.some((network) => network.name === needed.name)
      ));
      if (stillMissing) {
        toast.error('Some external networks are still missing after create.');
        setCreating(false, verified);
        return;
      }

      settled = true;
      overlayState.setMissingExternalNetworks(null);
      onContinue();
    }
  };

  const finishSuccessfulDeploy = async (
    response: Response,
    stackName: string,
    stackFile: string,
    ignorePolicy: boolean,
  ): Promise<RunResult> => {
    overlayState.setPolicyBlock(null);
    const healthGateId = await parseHealthGateId(response);
    if (healthGateId) {
      toast.info(ignorePolicy ? 'Stack deployed (policy bypassed). Verifying health...' : 'Stack deployed. Verifying health...');
    } else {
      toast.success(ignorePolicy ? 'Stack deployed (policy bypassed).' : 'Stack deployed successfully!');
    }
    await refreshSelectedContainers(stackName, stackFile);
    try {
      const backupRes = await apiFetch(`/stacks/${stackName}/backup`);
      if (backupRes.ok) editorState.setBackupInfo(await backupRes.json());
    } catch {
      /* ignore */
    }
    stackListState.recordActionSuccess(stackFile);
    return { ok: true, healthGateId };
  };

  const runDeploy = async (
    stackName: string,
    stackFile: string,
    ignorePolicy: boolean,
    started?: Promise<void>,
    deploySessionId?: string,
    opNodeId?: number | null,
  ): Promise<RunResult> => {
    const previousStatus = stackListState.stackStatuses[stackFile];
    const startedAt = Date.now();
    stackListState.setOptimisticStatus(stackFile, 'running');
    try {
      const path = ignorePolicy
        ? `/stacks/${stackName}/deploy?ignorePolicy=true`
        : `/stacks/${stackName}/deploy`;
      if (started) await started;
      const response = await apiFetch(path, withDeploySession(deploySessionId ?? '', { method: 'POST', nodeId: opNodeId }));
      if (!response.ok) {
        const rawBody = await response.text();
        if (openProtectedRefusal(rawBody, response.status, stackFile, opNodeId ?? null)) {
          return { ok: false, errorMessage: 'Protected by Sencho' };
        }
        if (response.status === 409) {
          // Either 409 sub-case (op-in-progress or policy block) leaves the
          // stack in its prior state; undo the optimistic "running" flip once.
          if (previousStatus !== undefined)
            stackListState.setOptimisticStatus(stackFile, previousStatus as 'running' | 'exited');
          const inProgress = parseStackOpInProgress(rawBody);
          if (inProgress) {
            const message = stackOpInProgressMessage(stackName, inProgress);
            toast.error(message);
            return { ok: false, errorMessage: message };
          }
          const blockedBy = tryOpenPolicyBlock(rawBody, stackName, stackFile, 'deploy', opNodeId ?? null);
          if (blockedBy) {
            const message = `Deploy blocked by policy "${blockedBy}"`;
            toast.error(message);
            return { ok: false, errorMessage: message };
          }
          if (
            getResponseCode(rawBody) === 'missing_external_networks'
            && hasGuidedExternalNetworkPreflight
          ) {
            const envelope = await fetchMissingExternalNetworks(stackName, opNodeId ?? null);
            if (!envelope) {
              toast.error('Deploy needs missing external networks, but Sencho could not re-check them.');
              return { ok: false, errorMessage: 'Missing external networks check failed' };
            }
            const blockMessage = missingExternalBlocksDeploy(envelope);
            if (blockMessage) {
              toast.error(blockMessage);
              return { ok: false, errorMessage: blockMessage };
            }
            if (envelope.status === 'ok' && envelope.networks.length === 0) {
              // Networks appeared between gate and refetch; retry once.
              const retry = await apiFetch(
                path,
                withDeploySession(deploySessionId ?? '', { method: 'POST', nodeId: opNodeId }),
              );
              if (retry.ok) {
                return finishSuccessfulDeploy(retry, stackName, stackFile, ignorePolicy);
              }
              throw parseStackActionError(await retry.text(), 'Deploy failed', retry.status);
            }
            openMissingExternalNetworksDialog(envelope, opNodeId ?? null, () => {
              // Final boundary recheck: the reactive retry must not start a
              // deploy on the captured node after ownership was lost.
              if (!hydrationReadyForNode(opNodeId ?? null)) {
                deployPendingRef.current = false;
                toast.error('Status data unavailable. Refresh and try again.');
                return;
              }
              stackListState.setStackAction(stackFile, 'deploy');
              void runWithLog({ stackName, action: 'deploy', nodeId: opNodeId ?? null }, (startedRetry, ds) =>
                runDeploy(stackName, stackFile, ignorePolicy, startedRetry, ds, opNodeId),
              ).finally(() => {
                stackListState.clearStackAction(stackFile);
                stackListState.refreshStacks(true);
                deployPendingRef.current = false;
              });
            });
            return { ok: false, deferredNetworks: true };
          }
        }
        throw parseStackActionError(rawBody, 'Deploy failed', response.status);
      }
      return finishSuccessfulDeploy(response, stackName, stackFile, ignorePolicy);
    } catch (error) {
      console.error('Failed to deploy:', error);
      if (previousStatus !== undefined)
        stackListState.setOptimisticStatus(stackFile, previousStatus as 'running' | 'exited');
      const deployError = error as StackActionError;
      const errorMessage = deployError.message || 'Failed to deploy stack';
      toast.error(
        deployError.rolledBack === true
          ? `${errorMessage} - automatically restored the previous compose and env files.`
          : errorMessage,
      );
      recordActionFailureFor(stackFile, stackName, 'deploy', startedAt, errorMessage, deployError.rolledBack === true, deployError.failure);
      await refreshSelectedContainers(stackName, stackFile);
      return { ok: false, errorMessage, rolledBack: deployError.rolledBack };
    }
  };

  // Acquires registry images without reconciling the runtime. The running
  // workload is untouched, so there is no optimistic status flip to undo, and
  // the endpoint has no policy gate, so there is no policy-block branch. No
  // activity record is written either: the `deploy_success` and
  // `image_update_applied` records are the marker `UpdateGuardService` reads as
  // "last successful apply", so emitting one from a pull would corrupt rollback
  // readiness.
  const runPullImages = async (
    stackName: string,
    stackFile: string,
    started?: Promise<void>,
    deploySessionId?: string,
    opNodeId?: number | null,
  ): Promise<RunResult> => {
    try {
      if (started) await started;
      const response = await apiFetch(
        `/stacks/${stackName}/pull-images`,
        withDeploySession(deploySessionId ?? '', { method: 'POST', nodeId: opNodeId }),
      );
      if (!response.ok) {
        const rawBody = await response.text();
        if (openProtectedRefusal(rawBody, response.status, stackFile, opNodeId ?? null)) {
          return { ok: false, errorMessage: 'Protected by Sencho' };
        }
        if (response.status === 409) {
          const policyRefusal = parseUpdatePolicyRefusalText(rawBody, response.status);
          if (policyRefusal) {
            toastUpdatePolicyRefusal(policyRefusal, {
              nodeId: opNodeId ?? null,
              stackName,
              inEditor: true,
              onOpenComposeFile: stackListState.selectedFile === stackFile ? openComposeEditor : undefined,
            });
            return { ok: false, errorMessage: policyRefusal.message };
          }
          const inProgress = parseStackOpInProgress(rawBody);
          if (inProgress) {
            // The save half already reported success, so the bare in-progress
            // sentence would leave this half's outcome unstated. Naming it also
            // keeps the wording distinct from a Git pull, which means a fetch.
            const message = `Image pull failed: ${stackOpInProgressMessage(stackName, inProgress)}`;
            toast.error(message);
            return { ok: false, errorMessage: message };
          }
        }
        throw parseStackActionError(rawBody, 'The server rejected the request', response.status);
      }
      toast.success(pullSuccessMessage(await response.json().catch(() => null)));
      return { ok: true };
    } catch (error) {
      console.error('Failed to pull images:', error);
      const detail = summarizePullFailure((error as Error).message || 'no detail was returned');
      // The save half already confirmed itself with its own toast, so this one
      // reports only the half that failed and never re-states the save.
      toast.error(`Image pull failed: ${detail}`);
      return { ok: false, errorMessage: detail };
    }
  };

  // When a save has already succeeded and the follow-up action never starts, that
  // is a split outcome the operator has to be told about: without this they see the
  // save's own success toast and no indication that nothing was deployed or pulled.
  // The "Saved;" clause is what separates the two cases, because only the post-save
  // paths may claim a save happened. Declared above both actions that use it.
  const DEPLOY_LABELS = { midSentence: 'deploy', standalone: 'Deploy' };
  const PULL_LABELS = { midSentence: 'image pull', standalone: 'Image pull' };

  const reportNotStarted = (
    afterSave: boolean,
    labels: { midSentence: string; standalone: string },
    reason: string,
  ) => {
    toast.error(afterSave
      ? `Saved; ${labels.midSentence} not started: ${reason}`
      : `${labels.standalone} not started: ${reason}`);
  };

  const deployStack = async (e?: React.MouseEvent, options: { afterSave?: boolean } = {}) => {
    const afterSave = options.afterSave === true;
    // Report only after a save. A bare call is either blocked by an affordance the
    // UI already disables, or is a second click landing while the first deploy is
    // still starting, and an error toast there is wrong: the action IS running.
    const bail = (reason: string) => {
      if (afterSave) reportNotStarted(true, DEPLOY_LABELS, reason);
    };
    e?.preventDefault();
    e?.stopPropagation();
    if (!hydrationReady()) {
      bail('status data is unavailable. Refresh and try again.');
      return;
    }
    if (!stackListState.selectedFile) {
      bail('no stack is selected.');
      return;
    }
    if (stackListState.isStackBusy(stackListState.selectedFile) || deployPendingRef.current) {
      bail('another operation is already running on this stack.');
      return;
    }

    const stackFile = stackListState.selectedFile;
    if (isSelfStackFile(stackFile)) {
      const node = activeNode ?? null;
      if (isAdmin && node) {
        if (!(await verifyReapplyEligibility())) return;
        overlayState.setComposeReapplyCapture({
          nodeId: node.id,
          nodeType: node.type === 'local' ? 'local' : 'remote',
          nodeName: node.name,
          stackFile,
        });
        return;
      }
      overlayState.openSelfStackProtected();
      return;
    }

    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    // Snapshot the node once so the advisory fetch and the deploy stay bound to
    // it even if the active node changes while the advisory dialog is open.
    const opNodeId = activeNode?.id ?? null;
    deployPendingRef.current = true;

    // The actual deploy, pulled out so the optional pre-deploy advisory can gate
    // it without duplicating the action lifecycle. The stack action is set here
    // (not before the advisory) so cancelling the advisory leaves no stuck state.
    const runDeployFlow = async () => {
      // Final boundary recheck: an advisory or external-network dialog opened
      // while ready must not dispatch after readiness was lost or the active
      // node changed (the operation would target the captured node). Release
      // the pending guard so the UI is not stuck when blocked.
      if (!hydrationReadyForNode(opNodeId)) {
        deployPendingRef.current = false;
        toast.error('Status data unavailable. Refresh and try again.');
        return;
      }
      stackListState.setStackAction(stackFile, 'deploy');
      let deferredNetworks = false;
      try {
        const result = await runWithLog({ stackName, action: 'deploy', nodeId: opNodeId }, (started, ds) =>
          runDeploy(stackName, stackFile, false, started, ds, opNodeId),
        );
        deferredNetworks = result.deferredNetworks === true;
      } finally {
        stackListState.clearStackAction(stackFile);
        stackListState.refreshStacks(true);
        if (!deferredNetworks) {
          deployPendingRef.current = false;
        }
      }
    };

    const continueAfterExternalNetworks = () => {
      void runDeployFlow();
    };

    // Advisory runs before the deploy log opens (fails open: a null result means
    // setting off / timeout / older node / error, so the deploy proceeds).
    const beginDeployAfterAdvisory = async () => {
      if (hasGuidedExternalNetworkPreflight) {
        const envelope = await fetchMissingExternalNetworks(stackName, opNodeId);
        if (!envelope) {
          toast.error('Sencho could not check external networks on this node before deploy.');
          deployPendingRef.current = false;
          return;
        }
        const blockMessage = missingExternalBlocksDeploy(envelope);
        if (blockMessage) {
          toast.error(blockMessage);
          deployPendingRef.current = false;
          return;
        }
        if (envelope.status === 'ok' && envelope.networks.length > 0) {
          const allSafe = envelope.networks.every((n) => n.safe);
          if (!(allSafe && envelope.autoCreateEnabled)) {
            openMissingExternalNetworksDialog(envelope, opNodeId, continueAfterExternalNetworks);
            return;
          }
        }
      }
      await runDeployFlow();
    };

    const advisoryImages = await fetchPreDeployAdvisory(stackName, opNodeId);
    if (advisoryImages && advisoryImages.length > 0) {
      let settled = false;
      overlayState.setPreDeployAdvisory({
        stackName,
        images: advisoryImages,
        proceed: () => {
          if (settled) return;
          settled = true;
          overlayState.setPreDeployAdvisory(null);
          void beginDeployAfterAdvisory();
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          overlayState.setPreDeployAdvisory(null);
          deployPendingRef.current = false;
        },
      });
      return;
    }
    await beginDeployAfterAdvisory();
  };

  const pullStackImages = async (e?: React.MouseEvent, options: { afterSave?: boolean } = {}) => {
    const afterSave = options.afterSave === true;
    // Same rule as deployStack: only the post-save path owes the operator an
    // explanation, because only there has a success toast already gone out.
    const bail = (reason: string) => {
      if (afterSave) reportNotStarted(true, PULL_LABELS, reason);
    };
    e?.preventDefault();
    e?.stopPropagation();
    if (!hydrationReady()) {
      bail('status data is unavailable. Refresh and try again.');
      return;
    }
    if (!stackListState.selectedFile) {
      bail('no stack is selected.');
      return;
    }
    if (stackListState.isStackBusy(stackListState.selectedFile) || deployPendingRef.current) {
      bail('another operation is already running on this stack.');
      return;
    }

    const stackFile = stackListState.selectedFile;
    if (isSelfStackFile(stackFile)) {
      overlayState.openSelfStackProtected();
      return;
    }

    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    // Snapshot the node once so the log session and the POST stay bound to the
    // same target even if the active node changes mid-flight.
    const opNodeId = activeNode?.id ?? null;
    deployPendingRef.current = true;
    // Publish the pull like every sibling lifecycle action, so the surfaces that
    // read the action map see an operation in flight rather than an idle stack.
    // `isStackBusy` keys off map membership, so this is also what holds deploy
    // and update off while the pull runs. Two refreshes are deliberately absent:
    // the stack list, because a pull changes no runtime state, and the update
    // badge, because a pull does not recompute the ImageUpdateService snapshot
    // the badge reads; it catches up on that hook's own poll instead.
    stackListState.setStackAction(stackFile, 'pull');
    try {
      await runWithLog({ stackName, action: 'pull', nodeId: opNodeId }, (started, ds) =>
        runPullImages(stackName, stackFile, started, ds, opNodeId),
      );
    } finally {
      stackListState.clearStackAction(stackFile);
      deployPendingRef.current = false;
    }
  };

  const handleSaveAndDeploy = async (e: React.MouseEvent) => {
    // Readiness is rechecked before the PUT so a readiness loss while the file
    // was being edited cannot slip a mutation through.
    if (!hydrationReady()) return;
    const saved = await saveFile();
    if (!saved) return;
    // afterSave: the save already reported itself, so a deploy that skips has to
    // name itself rather than leave the operator with one success toast.
    await deployStack(e, { afterSave: true });
  };

  const handleSaveAndPullImages = async (e: React.MouseEvent) => {
    // Same readiness contract, and the same sentence, as the diff-preview path
    // in ShellOverlays: this writes the file before pulling, so it must not
    // proceed on unauthoritative status evidence, and both entry points for one
    // action must answer identically when they refuse.
    if (!hydrationReady()) {
      toast.error('Status data unavailable. Refresh and try again.');
      return;
    }
    const saved = await saveFile();
    if (!saved) return;
    // afterSave: the save already reported itself, so a pull that skips has to
    // name itself rather than leave the operator with one success toast.
    await pullStackImages(e, { afterSave: true });
  };

  // Admin "Deploy anyway": re-issue the blocked action with ?ignorePolicy=true.
  // Retries whichever action triggered the block (deploy or update) so an
  // update bypass still re-pulls images, matching the backend bypass on each
  // endpoint. The server ignores the flag unless the caller is an admin.
  const bypassPolicyAndRetry = async () => {
    const policyBlock = overlayState.policyBlock;
    if (!policyBlock) return;
    // The block is bound to the node it was raised against; the bypass may only
    // dispatch if that node is still the active node with authoritative
    // evidence. A switch to another fully-hydrated node must block the retry.
    const { stackName, stackFile, action, nodeId: opNodeId } = policyBlock;
    if (!hydrationReadyForNode(opNodeId)) {
      toast.error('Status data unavailable. Refresh and try again.');
      return;
    }
    const existingFile = stackListState.files.includes(stackFile)
      ? stackFile
      : (stackListState.files.find(f => f.replace(/\.(yml|yaml)$/, '') === stackName) ?? stackFile);
    overlayState.setPolicyBypassing(true);
    try {
      if (policyBlock.serviceName) {
        // A service-scoped block retries that service, not the whole stack.
        await requestServiceUpdate(existingFile, policyBlock.serviceName, 'update', true, opNodeId);
      } else if (action === 'update') {
        await runStackAction(existingFile, 'update', 'update', 'running', 'Stack updated successfully!', true, opNodeId);
      } else if (action === 'rollback') {
        await runRollback(existingFile, true, opNodeId);
      } else {
        stackListState.setStackAction(existingFile, 'deploy');
        try {
          await runWithLog({ stackName, action: 'deploy', nodeId: opNodeId }, (started, ds) =>
            runDeploy(stackName, existingFile, true, started, ds, opNodeId),
          );
        } finally {
          stackListState.clearStackAction(existingFile);
          stackListState.refreshStacks(true);
        }
      }
    } finally {
      overlayState.setPolicyBypassing(false);
    }
  };

  // The click handler for the open stack, so it takes no arguments. runRollback
  // names its target, so a confirmed retry acts on the stack and node the
  // operator was asked about.
  const rollbackStack = async () => {
    if (!hydrationReady()) return;
    if (!stackListState.selectedFile) return;
    await runRollback(stackListState.selectedFile, false, activeNode?.id ?? null);
  };

  const runRollback = async (stackFile: string, ignorePolicy: boolean, opNodeId: number | null) => {
    if (stackListState.isStackBusy(stackFile)) return;
    if (openSelfStackProtectedIfNeeded(stackFile)) return;
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    const startedAt = Date.now();
    stackListState.setStackAction(stackFile, 'rollback');
    stackListState.setOptimisticStatus(stackFile, 'running');
    try {
      const path = ignorePolicy
        ? `/stacks/${stackFile}/rollback?ignorePolicy=true`
        : `/stacks/${stackFile}/rollback`;
      const res = await apiFetch(path, { method: 'POST', nodeId: opNodeId });
      if (!res.ok) {
        const rawBody = await res.text();
        if (openProtectedRefusal(rawBody, res.status, stackFile, opNodeId)) {
          return;
        }
        if (res.status === 409) {
          const inProgress = parseStackOpInProgress(rawBody);
          if (inProgress) {
            const message = stackOpInProgressMessage(stackName, inProgress);
            toast.error(message);
            return;
          }
          const blockedBy = tryOpenPolicyBlock(rawBody, stackName, stackFile, 'rollback', opNodeId);
          if (blockedBy) {
            // The dialog explains the block, not that some files are not back.
            const leftChanges = parseRefusalThatLeftChanges(rawBody);
            if (leftChanges) toast.error(leftChanges, { duration: 30_000 });
            else toast.error(`Rollback blocked by policy "${blockedBy}"`);
            return;
          }
        }
        throw parseStackActionError(rawBody, 'Rollback failed', res.status);
      }
      overlayState.setPolicyBlock(null);
      const body: unknown = await res.json().catch(() => null);
      const message = isRecord(body) && typeof body.message === 'string' ? body.message.trim() : '';
      const text = message || 'Stack rolled back from recovery generation.';
      // It names what is missing, containers to act on or where content was kept, so it stays longer.
      if (isRecord(body) && body.notRestored) toast.warning(text, { duration: 30_000 });
      else if (isRecord(body) && body.keptFiles) toast.success(text, { duration: 30_000 });
      else toast.success(text);
      stackListState.recordActionSuccess(stackFile);
      // The rollback already succeeded; a failure of the cosmetic refetches below
      // (containers redeployed by the rollback, restored compose content, backup
      // info) must not be mis-recorded as a rollback failure. The editor buffers
      // belong to the open stack, so they are left alone once another one is open.
      const stillOpen = () =>
        selectedFileRef.current === stackFile && (activeNodeIdRef.current ?? null) === opNodeId;
      try {
        await refreshSelectedContainers(stackName, stackFile);
        if (!stillOpen()) return;
        const contentRes = await apiFetch(`/stacks/${stackFile}`, { nodeId: opNodeId });
        const text = await contentRes.text();
        if (!stillOpen()) return;
        editorState.setContent(text || '');
        editorState.setOriginalContent(text || '');
        const backupRes = await apiFetch(`/stacks/${stackFile}/backup`, { nodeId: opNodeId });
        const backupInfo = backupRes.ok ? await backupRes.json() : null;
        if (backupInfo && stillOpen()) editorState.setBackupInfo(backupInfo);
      } catch (refetchError) {
        console.error('Post-rollback refetch failed:', refetchError);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Rollback failed';
      toast.error(msg);
      recordActionFailureFor(stackFile, stackName, 'rollback', startedAt, msg, false,
        error instanceof Error ? (error as StackActionError).failure : undefined);
      await refreshSelectedContainers(stackName, stackFile);
    } finally {
      stackListState.clearStackAction(stackFile);
      stackListState.refreshStacks(true);
    }
  };

  const discardChanges = () => {
    if (editorState.activeTab === 'files') return;
    if (editorState.activeTab === 'compose') {
      editorState.setContent(editorState.originalContent);
    } else {
      editorState.setEnvContent(editorState.originalEnvContent);
    }
  };

  // Revert both compose and env buffers. Used by closeComposeEditor so a dirty
  // buffer on a non-active tab is not left hidden behind the Anatomy panel.
  // Keep discardChanges for the Save-dropdown current-tab discard.
  const discardAllChanges = () => {
    editorState.setContent(editorState.originalContent);
    editorState.setEnvContent(editorState.originalEnvContent);
  };

  const openComposeEditor = () => {
    const selected = stackListState.selectedFile;
    if (!selected || !canEditStack(selected)) return;
    editorState.setEditingCompose(true);
    editorState.setActiveTab('compose');
    editorState.setIsEditing(true);
  };

  /**
   * Open a reported authored location. One click, one handler: the compose tab
   * when the file is the loaded primary compose file, the Files tab otherwise.
   * A range belongs to one file revision: the compose surface re-reads the file
   * and applies the range only when the bytes hash to the revision the location
   * was computed against, so a clean stale buffer is refreshed, unsaved edits
   * are preserved, and a file that changed after the report was read opens
   * nothing. The Files surface rereads the same path in FileViewer, whose
   * existing discard confirmation covers a dirty viewer, and which verifies the
   * same digest before applying the range.
   */
  const openAuthoredLocation = (location: AuthoredLocation) => {
    const stackFile = stackListState.selectedFile;
    if (!stackFile) return;
    // A location that does not name its source revision cannot be verified, so
    // it is refused rather than applied to whatever the file holds now.
    if (!isFileHash(location.fileHash)) {
      editorState.setPendingReveal(null);
      toast.info('This location has no verified file revision, so it cannot be opened. Refresh and try the link again.');
      return;
    }
    const expectedHash = location.fileHash;
    const target = planAuthoredLocation(location, editorState.composeFilename);
    if (!target) return;
    // Any newer click supersedes a compose file read still in flight, even when
    // the newer one opens the Files surface.
    const request = ++authoredLocationRequestRef.current;
    if (target.surface === 'files') {
      editorState.setEditingCompose(true);
      editorState.setActiveTab('files');
      editorState.setPendingReveal({ target, location });
      return;
    }

    const opNodeId = activeNode?.id ?? null;
    const showCompose = () => {
      editorState.setEditingCompose(true);
      editorState.setActiveTab('compose');
    };
    const refuseForUnsavedEdits = () => {
      showCompose();
      editorState.setPendingReveal(null);
      toast.info('Save or discard your changes before opening this location.');
    };

    if (composeContentRef.current !== composeOriginalContentRef.current) {
      refuseForUnsavedEdits();
      return;
    }
    void (async () => {
      try {
        const res = await apiFetch(`/stacks/${stackFile}`, { nodeId: opNodeId });
        if (!res.ok) throw new Error('compose file unreadable');
        // Read the bytes the server hashed, not `res.text()`: the Fetch text
        // decoder drops a leading UTF-8 BOM and the server's digest covers it,
        // so a BOM-prefixed file would never match its own location.
        const text = decodeUtf8PreservingBom(await res.arrayBuffer());
        if (request !== authoredLocationRequestRef.current) return;
        if (selectedFileRef.current !== stackFile || activeNodeIdRef.current !== opNodeId) return;
        if (composeContentRef.current !== composeOriginalContentRef.current) {
          refuseForUnsavedEdits();
          return;
        }
        if (sha256Hex(text) !== expectedHash) {
          // The file moved on after the report was read; the range no longer
          // names the same lines, so open nothing rather than a guessed range.
          editorState.setPendingReveal(null);
          toast.info('This location is no longer current. The file changed after it was located; refresh and open its link again.');
          return;
        }
        // Adopt the same revision metadata loadFileCore uses, or the next
        // save would send a stale If-Match and be refused as a concurrent
        // edit. The file read here is the current disk state even when the
        // buffer text happens to match it.
        editorState.setComposeEtag(res.headers.get('etag'));
        editorState.setComposeFilename(res.headers.get('x-compose-file'));
        if (composeContentRef.current !== text) {
          // The buffer is clean but older than disk: refresh it so the range
          // applies to the content the report just located.
          editorState.setContent(text);
          editorState.setOriginalContent(text);
        }
        showCompose();
        editorState.setPendingReveal({ target, location, revision: text });
      } catch {
        if (request !== authoredLocationRequestRef.current) return;
        if (selectedFileRef.current !== stackFile || activeNodeIdRef.current !== opNodeId) return;
        editorState.setPendingReveal(null);
        toast.error('Could not confirm this location is still current.');
      }
    })();
  };

  const closeComposeEditor = () => {
    if (hasUnsavedChanges()) {
      discardAllChanges();
    }
    editorState.setEditingCompose(false);
  };

  const scanStackConfig = async () => {
    if (!stackListState.selectedFile || editorState.stackMisconfigScanning) return;
    const stackName = stackListState.selectedFile.replace(/\.(yml|yaml)$/, '');
    editorState.setStackMisconfigScanning(true);
    const loadingId = toast.loading(`Scanning ${stackName} configuration...`);
    try {
      const res = await apiFetch('/security/scan/stack', {
        method: 'POST',
        body: JSON.stringify({ stackName }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to start scan');
      if (data.status === 'failed') {
        throw new Error(data.error || 'Scan failed');
      }
      toast.success(
        `Config scan complete: ${data.misconfig_count ?? 0} misconfigurations found. Compose files are not checked.`,
      );
      overlayState.setStackMisconfigScanId(data.id as number);
    } catch (error) {
      const msg = error instanceof Error
        ? error.message
        : ((error as { error?: string })?.error ?? 'Config scan failed');
      toast.error(msg);
    } finally {
      toast.dismiss(loadingId);
      editorState.setStackMisconfigScanning(false);
    }
  };

  const runStackAction = async (
    stackFile: string,
    action: 'stop' | 'restart' | 'update',
    endpoint: string,
    optimisticStatus: 'running' | 'exited',
    successMessage: string,
    ignorePolicy = false,
    // Node the operation targets. Defaults to the live active node for direct
    // callers (toolbar stop/restart); the update path passes the node captured
    // when its readiness dialog opened so a mid-dialog node switch cannot
    // retarget the update.
    opNodeId: number | null = activeNode?.id ?? null,
  ): Promise<void> => {
    if (stackListState.isStackBusy(stackFile)) return;
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    const previousStatus = stackListState.stackStatuses[stackFile];
    const startedAt = Date.now();
    stackListState.setStackAction(stackFile, action);
    stackListState.setOptimisticStatus(stackFile, optimisticStatus);
    try {
      await runWithLog({ stackName, action, nodeId: opNodeId }, async (started, ds) => {
        await started;
        try {
          if (action === 'update') {
            const outcome = await postStackUpdate({ nodeId: opNodeId, stackName, deploySessionId: ds, ignorePolicy });
            switch (outcome.kind) {
              case 'self-stack':
                overlayState.openSelfStackProtected();
                return { ok: false as const, errorMessage: 'Sencho instance protected' };
              case 'docker-endpoint': {
                const sameNode = activeNode?.id === opNodeId;
                overlayState.openDockerEndpointProtected({
                  ...outcome.refusal,
                  nodeId: opNodeId,
                  nodeName: sameNode ? activeNode.name : null,
                  nodeType: sameNode ? (activeNode.type === 'local' ? 'local' : 'remote') : null,
                  stackFile,
                });
                return { ok: false as const, errorMessage: 'Protected by Sencho' };
              }
              case 'busy':
                toast.error(outcome.message);
                return { ok: false as const, errorMessage: outcome.message };
              case 'policy-blocked': {
                overlayState.setPolicyBlock({ stackName, stackFile, action: 'update', payload: outcome.payload, nodeId: opNodeId });
                const message = `Update blocked by policy "${outcome.policyName}"`;
                toast.error(message);
                return { ok: false as const, errorMessage: message };
              }
              case 'update-policy-blocked':
                // The label is authoritative; the editor only offers the way to
                // change it, in the same Compose file the update runs from.
                toastUpdatePolicyRefusal(outcome.refusal, {
                  nodeId: opNodeId,
                  stackName,
                  inEditor: true,
                  onOpenComposeFile: stackListState.selectedFile === stackFile ? openComposeEditor : undefined,
                });
                return { ok: false as const, errorMessage: outcome.refusal.message };
              case 'failed':
                recordActionFailureFor(stackFile, stackName, action, startedAt, outcome.error.message, outcome.error.rolledBack === true, outcome.error.failure);
                await refreshSelectedContainers(stackName, stackFile);
                return {
                  ok: false as const,
                  errorMessage: outcome.error.message,
                  rolledBack: outcome.error.rolledBack,
                };
              case 'ok':
                overlayState.setPolicyBlock(null);
                // With a health gate observing, the operation finishing is not the
                // final verdict yet; soften the toast so success is not claimed twice.
                if (outcome.healthGateId) {
                  toast.info('Stack updated. Verifying health...');
                } else {
                  toast.success(successMessage);
                }
                // Same surface as service-scoped Apply / Fleet Apply Now: the backend
                // may explain why a digest rebuild is still detected after Compose.
                if (outcome.recheckWarning) toast.info(outcome.recheckWarning);
                stackListState.fetchImageUpdates();
                await refreshSelectedContainers(stackName, stackFile);
                stackListState.recordActionSuccess(stackFile);
                return { ok: true as const, healthGateId: outcome.healthGateId };
            }
          }
          const response = await apiFetch(`/stacks/${stackName}/${endpoint}`, withDeploySession(ds, { method: 'POST', nodeId: opNodeId }));
          if (!response.ok) {
            const errText = await response.text();
            if (openProtectedRefusal(errText, response.status, stackFile, opNodeId)) {
              return { ok: false as const, errorMessage: 'Protected by Sencho' };
            }
            if (response.status === 409) {
              const inProgress = parseStackOpInProgress(errText);
              if (inProgress) {
                const message = stackOpInProgressMessage(stackName, inProgress);
                toast.error(message);
                return { ok: false as const, errorMessage: message };
              }
            }
            const actionError = parseStackActionError(errText, `${action} failed`, response.status);
            recordActionFailureFor(stackFile, stackName, action, startedAt, actionError.message, actionError.rolledBack === true, actionError.failure);
            await refreshSelectedContainers(stackName, stackFile);
            return {
              ok: false as const,
              errorMessage: actionError.message,
              rolledBack: actionError.rolledBack,
            };
          }
          overlayState.setPolicyBlock(null);
          const { healthGateId } = await parseUpdateSuccessBody(response);
          toast.success(successMessage);
          await refreshSelectedContainers(stackName, stackFile);
          stackListState.recordActionSuccess(stackFile);
          return { ok: true as const, healthGateId };
        } catch (err) {
          const message = (err as Error).message || `${action} failed`;
          recordActionFailureFor(stackFile, stackName, action, startedAt, message, false);
          await refreshSelectedContainers(stackName, stackFile);
          return { ok: false as const, errorMessage: message };
        }
      });
    } catch (error) {
      console.error(`Failed to ${action}:`, error);
      if (previousStatus !== undefined)
        stackListState.setOptimisticStatus(stackFile, previousStatus as 'running' | 'exited');
      toast.error((error as Error).message || `Failed to ${action} stack`);
    } finally {
      stackListState.clearStackAction(stackFile);
      stackListState.refreshStacks(true);
    }
  };

  const stopStack = async (e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    if (!hydrationReady()) return;
    if (!stackListState.selectedFile) return;
    if (openSelfStackProtectedIfNeeded(stackListState.selectedFile)) return;
    await runStackAction(stackListState.selectedFile, 'stop', 'stop', 'exited', 'Stack stopped successfully!');
  };

  const restartStack = async (e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    if (!hydrationReady()) return;
    if (!stackListState.selectedFile) return;
    await runStackAction(stackListState.selectedFile, 'restart', 'restart', 'running', 'Stack restarted successfully!');
  };

  const serviceAction = async (
    action: 'start' | 'stop' | 'restart',
    serviceName: string,
  ) => {
    if (!hydrationReady()) return;
    if (!stackListState.selectedFile) return;
    const stackFile = stackListState.selectedFile;
    if (action === 'stop' && openSelfStackProtectedIfNeeded(stackFile)) return;
    const opNodeId = activeNode?.id ?? null;
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    try {
      const r = await apiFetch(
        `/stacks/${stackName}/services/${encodeURIComponent(serviceName)}/${action}`,
        { method: 'POST', nodeId: opNodeId },
      );
      if (!r.ok) {
        const rawBody = await r.text();
        if (openProtectedRefusal(rawBody, r.status, stackFile, opNodeId)) {
          return;
        }
        throw new Error(rawBody || `${action} failed`);
      }
      const label =
        action === 'restart' ? 'restarted' : action === 'stop' ? 'stopped' : 'started';
      toast.success(`Service "${serviceName}" ${label}`);
      const selected = selectedFileRef.current;
      if (selected) await refreshSelectedContainers(stackName, selected);
    } catch (e) {
      console.error(`Failed to ${action} service "${serviceName}":`, e);
      toast.error((e as Error).message || `Failed to ${action} service "${serviceName}"`);
    } finally {
      stackListState.refreshStacks(true);
    }
  };

  // Single entry point for every manual update trigger (toolbar, sidebar
  // context menu, recovery retry). With the update-guard capability it opens
  // the readiness dialog first; the dialog's proceed runs the same
  // runWithLog-backed executor either way, so there is exactly one update path.
  const requestStackUpdate = async (stackFile: string): Promise<void> => {
    if (stackListState.isStackBusy(stackFile)) return;
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    // Capture the node now so the readiness fetch and the update both target it
    // even if the active node changes while the readiness dialog is open.
    const opNodeId = activeNode?.id ?? null;
    const run = () => {
      // Final boundary recheck: the readiness dialog's proceed must not dispatch
      // to the captured node after readiness was lost or the active node changed.
      if (!hydrationReadyForNode(opNodeId)) {
        toast.error('Status data unavailable. Refresh and try again.');
        return Promise.resolve();
      }
      return runStackAction(stackFile, 'update', 'update', 'running', 'Stack updated successfully!', false, opNodeId);
    };
    if (hasUpdateGuard) {
      overlayState.setUpdateReadiness({
        stackName,
        stackFile,
        nodeId: opNodeId,
        proceed: () => {
          overlayState.setUpdateReadiness(null);
          void run();
        },
      });
      return;
    }
    await run();
  };

  // Single entry point for a manual service-scoped update/rebuild (declared-
  // service header, Updates view per-service Apply). Uses the same deploy-
  // feedback session as full-stack Update so progress streams and the health
  // gate is polled; siblings are not intentionally recreated.
  const requestServiceUpdate = async (
    stackFile: string,
    serviceName: string,
    mode: 'update' | 'rebuild' = 'update',
    ignorePolicy = false,
    opNodeIdOverride: number | null = null,
  ): Promise<void> => {
    if (!hydrationReady()) return;
    if (stackListState.isStackBusy(stackFile) || editorState.serviceUpdateInProgress) return;
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    const opNodeId = opNodeIdOverride ?? activeNode?.id ?? null;
    const run = async () => {
      // Final boundary recheck: the readiness dialog's proceed must not dispatch
      // to the captured node after readiness was lost or the active node changed.
      if (!hydrationReadyForNode(opNodeId)) {
        toast.error('Status data unavailable. Refresh and try again.');
        return;
      }
      editorState.setServiceUpdateInProgress({ service: serviceName, mode });
      try {
        await runWithLog({ stackName, action: 'update', nodeId: opNodeId, serviceName }, async (started, ds) => {
          await started;
          const result = await postServiceUpdate({
            nodeId: opNodeId,
            stackName,
            serviceName,
            mode,
            deploySessionId: ds,
            ignorePolicy,
          });
          if (!result.ok) {
            if (openServiceEndpointRefusal(result, stackFile, opNodeId)) {
              return { ok: false as const, errorMessage: 'Protected by Sencho' };
            }
            if (result.policyBlock) {
              // The same dialog and bypass a stack-level block opens: one
              // popup for one refusal, whichever scope raised it.
              overlayState.setPolicyBlock({
                stackName,
                stackFile,
                action: 'update',
                payload: result.policyBlock,
                nodeId: opNodeId,
                serviceName,
              });
              return { ok: false as const, errorMessage: result.policyBlock.error };
            }
            if (result.policyRefusal) {
              toastUpdatePolicyRefusal(result.policyRefusal, {
                nodeId: opNodeId,
                stackName,
                inEditor: true,
                onOpenComposeFile: stackListState.selectedFile === stackFile ? openComposeEditor : undefined,
              });
              return { ok: false as const, errorMessage: result.policyRefusal.message };
            }
            toast.error(result.error);
            return { ok: false as const, errorMessage: result.error };
          }
          const verb = mode === 'rebuild' ? 'rebuilt' : 'updated';
          if (result.healthGateId && result.observing) {
            toast.info(`Service "${serviceName}" ${verb}. Verifying health...`);
          } else {
            toast.success(`Service "${serviceName}" ${verb} successfully!`);
          }
          if (result.recheckWarning) toast.info(result.recheckWarning);
          stackListState.fetchImageUpdates();
          await refreshSelectedContainers(stackName, stackFile);
          stackListState.recordActionSuccess(stackFile);
          return {
            ok: true as const,
            healthGateId: result.observing ? result.healthGateId : null,
            recoveryId: result.recoveryId,
          };
        });
      } finally {
        editorState.setServiceUpdateInProgress(null);
        stackListState.refreshStacks(true);
      }
    };
    if (hasUpdateGuard) {
      overlayState.setUpdateReadiness({
        stackName,
        stackFile,
        nodeId: opNodeId,
        serviceName,
        mode,
        proceed: () => {
          overlayState.setUpdateReadiness(null);
          void run();
        },
      });
      return;
    }
    await run();
  };

  const requestServiceRestore = async (
    stackFile: string,
    serviceName: string,
    recoveryId: string,
  ): Promise<void> => {
    if (!hydrationReady()) return;
    if (stackListState.isStackBusy(stackFile) || editorState.serviceUpdateInProgress) return;
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    const opNodeId = activeNode?.id ?? null;
    editorState.setServiceUpdateInProgress({ service: serviceName, mode: 'update' });
    try {
      await runWithLog({ stackName, action: 'update', nodeId: opNodeId, serviceName }, async (started, ds) => {
        await started;
        const result = await postServiceRestore({
          nodeId: opNodeId,
          stackName,
          serviceName,
          recoveryId,
          deploySessionId: ds,
        });
        if (!result.ok) {
          if (openServiceEndpointRefusal(result, stackFile, opNodeId)) {
            return { ok: false as const, errorMessage: 'Protected by Sencho' };
          }
          toast.error(result.error);
          return { ok: false as const, errorMessage: result.error };
        }
        if (result.healthGateId && result.observing) {
          toast.info(`Service "${serviceName}" restored. Verifying health...`);
        } else {
          toast.success(`Service "${serviceName}" restored successfully!`);
        }
        stackListState.fetchImageUpdates();
        await refreshSelectedContainers(stackName, stackFile);
        stackListState.recordActionSuccess(stackFile);
        return {
          ok: true as const,
          healthGateId: result.observing ? result.healthGateId : null,
          recoveryId: result.recoveryId,
        };
      });
    } finally {
      editorState.setServiceUpdateInProgress(null);
      stackListState.refreshStacks(true);
    }
  };

  const updateStack = async (e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    if (!hydrationReady()) return;
    if (!stackListState.selectedFile) return;
    if (openSelfStackProtectedIfNeeded(stackListState.selectedFile)) return;
    await requestStackUpdate(stackListState.selectedFile);
  };

  const deleteStack = async (pruneVolumes: boolean) => {
    // Final confirmation boundary: the dialog is bound to the node it opened
    // on. A switch to another node (even once it fully hydrates) must block the
    // delete rather than mutating the new node with the old dialog's stack name.
    // The dialog stays open and the toast explains why nothing happened.
    const deleteTarget = overlayState.deleteTarget;
    if (!deleteTarget) return;
    if (!hydrationReadyForNode(deleteTarget.nodeId)) {
      toast.error('Status data unavailable. Refresh and try again.');
      return;
    }
    const stackToDelete = deleteTarget.name;
    const deleteKey = resolveStackFileKey(stackListState.files, stackToDelete);
    const canonicalName = deleteKey.replace(/\.(yml|yaml)$/, '');
    if (stackListState.isStackBusy(deleteKey)) return;
    const opNodeId = deleteTarget.nodeId;
    stackListState.setStackAction(deleteKey, 'delete');
    try {
      const url = pruneVolumes
        ? `/stacks/${stackToDelete}?pruneVolumes=true`
        : `/stacks/${stackToDelete}`;
      const response = await apiFetch(url, { method: 'DELETE', nodeId: opNodeId });
      if (!response.ok) {
        const errText = await response.text();
        if (openProtectedRefusal(errText, response.status, deleteKey, opNodeId)) {
          overlayState.closeDeleteDialog();
          return;
        }
        throw parseStackActionError(errText, 'Failed to delete stack', response.status);
      }
      const { keptVolumes } = await response.json().catch(() => ({})) as { keptVolumes?: string[] };
      if (keptVolumes?.length) {
        toast.warning(`Stack deleted. Volumes kept because they may belong to another project: ${keptVolumes.join(', ')}`);
      } else {
        toast.success('Stack deleted successfully!');
      }
      overlayState.closeDeleteDialog();
      const selected = stackListState.selectedFile;
      const nodeId = activeNode?.id;
      if (nodeId != null && removeNotificationsForStack) {
        removeNotificationsForStack(nodeId, canonicalName);
      }
      // Always clear a deleted selection, even when another top-level view is
      // visible (Resources, Networking, etc.). Leaving that view is gated on
      // the editor being the active surface below.
      if (selected != null && selected.replace(/\.(yml|yaml)$/, '') === canonicalName) {
        resetEditorState();
        if (navState.activeView === 'editor') {
          navState.setActiveView('dashboard');
          onDeletedOpenStack();
        }
      }
      await stackListState.refreshStacks();
    } catch (error) {
      console.error('Failed to delete stack:', error);
      toast.error((error as Error).message || 'Failed to delete stack');
    } finally {
      stackListState.clearStackAction(deleteKey);
    }
  };

  const requestTakeDownStack = (stackName: string) => {
    if (!hydrationReady()) return;
    if (openSelfStackProtectedIfNeeded(
      stackListState.files.find(f => f.replace(/\.(yml|yaml)$/, '') === stackName) ?? stackName,
    )) return;
    overlayState.openTakeDownDialog({ name: stackName, nodeId: activeNode?.id ?? null });
  };

  const takeDownStack = async (removeVolumes: boolean) => {
    // Final confirmation boundary: the dialog is bound to the node it opened
    // on; a switch must block the take down rather than mutating the new node.
    const takeDownTarget = overlayState.takeDownTarget;
    if (!takeDownTarget) return;
    if (!hydrationReadyForNode(takeDownTarget.nodeId)) {
      toast.error('Status data unavailable. Refresh and try again.');
      return;
    }
    const stackToTakeDown = takeDownTarget.name;
    if (removeVolumes && !canOfferVolumeRemoval) {
      toast.error('Volume removal is not supported on this node');
      overlayState.closeTakeDownDialog();
      return;
    }
    const stackFile = resolveStackFileKey(stackListState.files, stackToTakeDown);
    if (stackListState.isStackBusy(stackFile)) return;
    if (openSelfStackProtectedIfNeeded(stackFile)) return;

    const previousStatus = stackListState.stackStatuses[stackFile];
    const startedAt = Date.now();
    const opNodeId = activeNode?.id ?? null;
    stackListState.setStackAction(stackFile, 'down');
    stackListState.setOptimisticStatus(stackFile, 'exited');
    try {
      await runWithLog({ stackName: stackToTakeDown, action: 'down', nodeId: opNodeId }, async (started, ds) => {
        await started;
        try {
          const url = removeVolumes
            ? `/stacks/${stackToTakeDown}/down?removeVolumes=true`
            : `/stacks/${stackToTakeDown}/down`;
          const response = await apiFetch(url, withDeploySession(ds, {
            method: 'POST',
            nodeId: opNodeId,
            body: takeDownTarget.confirmContainers
              && JSON.stringify({ confirmContainers: takeDownTarget.confirmContainers.map((container) => container.id) }),
          }));
          if (!response.ok) {
            const errText = await response.text();
            if (response.status === 409) {
              const inProgress = parseStackOpInProgress(errText);
              if (inProgress) {
                const message = stackOpInProgressMessage(stackToTakeDown, inProgress);
                toast.error(message);
                return { ok: false as const, errorMessage: message };
              }
              const toConfirm = parseTakeDownConfirmation(errText);
              if (toConfirm) {
                overlayState.askTakeDownConfirmation(takeDownTarget, toConfirm);
                return { ok: false as const, errorMessage: 'Nothing was taken down. Confirm the listed containers first.' };
              }
            }
            if (openProtectedRefusal(errText, response.status, stackFile, opNodeId)) {
              overlayState.closeTakeDownDialog();
              return { ok: false as const, errorMessage: 'Protected stack' };
            }
            const actionError = parseStackActionError(errText, 'Take down failed', response.status);
            // The open dialog covers the progress output, so say why here too.
            toast.error(actionError.message);
            recordActionFailureFor(stackFile, stackToTakeDown, 'down', startedAt, actionError.message, false, actionError.failure);
            await refreshSelectedContainers(stackToTakeDown, stackFile);
            return { ok: false as const, errorMessage: actionError.message };
          }
          toast.success('Stack taken down successfully!');
          await refreshSelectedContainers(stackToTakeDown, stackFile);
          stackListState.recordActionSuccess(stackFile);
          overlayState.closeTakeDownDialog();
          return { ok: true as const };
        } catch (err) {
          const message = (err as Error).message || 'Take down failed';
          recordActionFailureFor(stackFile, stackToTakeDown, 'down', startedAt, message, false);
          await refreshSelectedContainers(stackToTakeDown, stackFile);
          return { ok: false as const, errorMessage: message };
        }
      });
    } catch (error) {
      console.error('Failed to take down stack:', error);
      if (previousStatus !== undefined) {
        stackListState.setOptimisticStatus(stackFile, previousStatus as 'running' | 'exited');
      }
      toast.error((error as Error).message || 'Failed to take down stack');
    } finally {
      stackListState.clearStackAction(stackFile);
      stackListState.refreshStacks(true);
    }
  };

  // Guard a navigation that would leave (and discard) a dirty editor: back to
  // the list, Home, or any bottom-tab / hamburger / command-palette
  // destination. When the editor is dirty the navigation is stashed and the
  // unsaved-changes dialog opens; discardAndLoadPending runs it on confirm.
  // When clean it runs immediately. A dialog that is already open keeps the
  // navigation it was opened for: this one is refused, and the operator is told.
  const attemptLeaveEditor = (perform: () => void, onCancel?: () => void) => {
    if (stackListState.selectedFile && hasUnsavedChanges()) {
      if (overlayState.pendingLeaveAction || overlayState.pendingUnsavedLoad) {
        toast.info('Answer the unsaved-changes prompt first; that navigation was not followed.');
        return;
      }
      overlayState.setPendingLeaveAction({ run: perform, onCancel });
      return;
    }
    perform();
  };

  const wouldDiscardOnPopstate = (): boolean => {
    if (!stackListState.selectedFile) return false;
    const parsed = parsePath(window.location.pathname, window.location.search);
    const targetStack = parsed.stackName;
    const targetView = parsed.view;

    if (targetView !== 'editor' || !targetStack || targetStack !== stackListState.selectedFile) {
      return isComposeDirty() || isEnvDirty();
    }
    // Leaving Monaco for stack detail on the same stack.
    if (editorState.editingCompose && parsed.editorTab == null) {
      return isComposeDirty() || isEnvDirty();
    }
    if (
      parsed.editorTab === 'env'
      && editorState.activeTab === 'env'
      && parsed.envFile
    ) {
      const resolved = resolveEnvFilePath(parsed.envFile, editorState.envFiles);
      if (resolved && resolved !== editorState.selectedEnvFile) {
        return isEnvDirty();
      }
    }
    return false;
  };

  const attemptPopstateNavigation = (apply: () => void, onCancel: () => void) => {
    if (wouldDiscardOnPopstate()) {
      overlayState.setPendingLeaveAction({ run: apply, onCancel });
      return;
    }
    apply();
  };

  const cancelPendingUnsavedLoad = () => {
    const cancel = overlayState.pendingLeaveAction?.onCancel;
    overlayState.setPendingUnsavedLoad(null);
    overlayState.setPendingLoadOptions(null);
    overlayState.setPendingUnsavedNode(null);
    overlayState.setPendingLeaveAction(null);
    cancel?.();
  };

  const discardAndLoadPending = () => {
    const leave = overlayState.pendingLeaveAction;
    const target = overlayState.pendingUnsavedLoad;
    const targetNode = overlayState.pendingUnsavedNode;
    const loadOptions = overlayState.pendingLoadOptions;
    editorState.setContent(editorState.originalContent);
    editorState.setEnvContent(editorState.originalEnvContent);
    overlayState.setPendingUnsavedLoad(null);
    overlayState.setPendingLoadOptions(null);
    overlayState.setPendingUnsavedNode(null);
    overlayState.setPendingLeaveAction(null);
    // A stashed navigation takes precedence and finishes the move itself: a
    // "leave editor" one tears down editor state (resetEditorState) and moves
    // the surface, a parked node switch re-queues its destination and switches.
    if (leave) {
      leave.run();
      return;
    }
    if (target === NODE_SWITCH_PENDING_TOKEN) {
      if (targetNode) setActiveNode(targetNode);
      return;
    }
    if (target) {
      const resumeOptions: LoadFileOptions = {
        ...(loadOptions ?? {}),
        skipUnsavedCheck: true,
      };
      if (targetNode) void loadFileOnNode(targetNode, target, resumeOptions);
      else void loadFile(target, resumeOptions);
    }
  };

  const requestDeleteStack = () => {
    if (openSelfStackProtectedIfNeeded(stackListState.selectedFile)) return;
    overlayState.openDeleteDialog({
      name: stackListState.selectedFile ?? '',
      nodeId: activeNode?.id ?? null,
    });
  };

  const executeStackActionByFile = async (
    stackFile: string,
    action: StackAction,
    endpoint: string,
  ) => {
    if (!hydrationReady()) return;
    if (stackListState.isStackBusy(stackFile)) return;
    if (
      (action === 'deploy' || action === 'update' || action === 'stop' || action === 'delete' || action === 'rollback') &&
      openSelfStackProtectedIfNeeded(stackFile)
    ) {
      return;
    }
    // Updates route through the shared update path so the sidebar gets the
    // readiness dialog, the deploy-feedback modal, and the same failure
    // handling as the toolbar.
    if (action === 'update') {
      await requestStackUpdate(stackFile);
      return;
    }
    const stackName = stackFile.replace(/\.(yml|yaml)$/, '');
    const startedAt = Date.now();
    // Bind this sidebar action to the active node now so a policy-block bypass
    // retries on the same node even if the active node changes meanwhile.
    const opNodeId = activeNode?.id ?? null;
    stackListState.setStackAction(stackFile, action);

    if (action === 'stop') {
      stackListState.setOptimisticStatus(stackFile, 'exited');
    } else if (action === 'deploy' || action === 'restart') {
      stackListState.setOptimisticStatus(stackFile, 'running');
    }

    try {
      const response = await apiFetch(`/stacks/${stackName}/${endpoint}`, { method: 'POST', nodeId: opNodeId });
      if (!response.ok) {
        const errText = await response.text();
        if (openProtectedRefusal(errText, response.status, stackFile, opNodeId)) {
          return;
        }
        if (response.status === 409) {
          const inProgress = parseStackOpInProgress(errText);
          if (inProgress) {
            toast.error(stackOpInProgressMessage(stackName, inProgress));
            return;
          }
          if (action === 'deploy') {
            const blockedBy = tryOpenPolicyBlock(errText, stackName, stackFile, action, opNodeId);
            if (blockedBy) {
              toast.error(`Deploy blocked by policy "${blockedBy}"`);
              return;
            }
          }
        }
        throw parseStackActionError(errText, `${action} failed`, response.status);
      }
      toast.success(`Stack ${action}ed successfully!`);
      await refreshSelectedContainers(stackName, stackFile);
      if (action === 'deploy') {
        try {
          const backupRes = await apiFetch(`/stacks/${stackName}/backup`);
          if (backupRes.ok) editorState.setBackupInfo(await backupRes.json());
        } catch {
          /* ignore */
        }
      }
      stackListState.recordActionSuccess(stackFile);
    } catch (error) {
      console.error(`Failed to ${action}:`, error);
      const actionError = error as StackActionError;
      const msg = actionError.message || `Failed to ${action} stack`;
      toast.error(
        action === 'deploy' && actionError.rolledBack === true
          ? `${msg} - automatically restored the previous compose and env files.`
          : msg,
      );
      recordActionFailureFor(stackFile, stackName, action, startedAt, msg, actionError.rolledBack === true, actionError.failure);
      await refreshSelectedContainers(stackName, stackFile);
    } finally {
      stackListState.clearStackAction(stackFile);
      stackListState.refreshStacks(true);
    }
  };

  const checkUpdatesForStack = async (stackName: string) => {
    const loadingId = toast.loading(`Checking ${stackName} for image updates...`);
    try {
      const res = await apiFetch(`/image-updates/refresh/${encodeURIComponent(stackName)}`, { method: 'POST' });
      if (res.ok) {
        const data = await res.json().catch(() => ({})) as { outcome?: unknown; warning?: unknown };
        await stackListState.fetchImageUpdates();
        const warning = typeof data.warning === 'string' ? data.warning : undefined;
        if (data.outcome === 'still_present') {
          toast.info(`${stackName} still has an update available.`);
        } else if (warning && GENERIC_POST_UPDATE_WARNINGS.has(warning)) {
          toast.info(`Could not fully verify update status for ${stackName}.`);
        } else if (warning) {
          toast.info(warning);
        } else {
          toast.success('Image update check complete.');
        }
      } else {
        const data = await res.json().catch(() => ({}));
        toast.error(data.error || 'Failed to check for updates');
      }
    } catch (error) {
      console.error(`Failed to check updates for stack ${stackName}:`, error);
      toast.error('Failed to check for updates');
    } finally {
      toast.dismiss(loadingId);
    }
  };

  const getDisplayName = (stackName: string) => stackName;

  // Adapter wrappers: convert (id, name) signature to overlayState object style
  const openBashModal = useCallback(
    (containerId: string, containerName: string) =>
      overlayState.openBashModal({ id: containerId, name: containerName }),
    [overlayState.openBashModal],
  );
  const closeBashModal = overlayState.closeBashModal;
  const openLogViewer = useCallback(
    (containerId: string, containerName: string) =>
      overlayState.openLogViewer({ id: containerId, name: containerName }),
    [overlayState.openLogViewer],
  );
  const closeLogViewer = overlayState.closeLogViewer;
  const openInspectImage = useCallback(
    (imageId: string, imageRef: string) => {
      const file = stackListState.selectedFile;
      if (!file || activeNode?.id == null) return;
      overlayState.openInspectImage({
        Id: imageId,
        RepoTags: imageRef ? [imageRef] : [],
        usedByStacks: [file.replace(/\.(ya?ml)$/, '')],
        nodeId: activeNode.id,
      });
    },
    [stackListState.selectedFile, activeNode?.id, overlayState.openInspectImage],
  );

  return {
    pendingStackLoadRef,
    pendingLogsRef,
    hasUnsavedChanges,
    getStackMenuVisibility,
    openStackApp,
    resetEditorState,
    refreshSelectedContainers,
    retryContainersLoad,
    refreshGitSourcePending,
    loadFile,
    loadFileForRoute,
    loadFileOnNode,
    applyEditorRouteState,
    navigateToNotification,
    changeEnvFile,
    saveFile,
    saveComposeContent,
    requestSave,
    requestSaveAndDeploy,
    requestSaveAndPullImages,
    handleSaveAndDeploy,
    handleSaveAndPullImages,
    pullStackImages,
    rollbackStack,
    discardChanges,
    openComposeEditor,
    openAuthoredLocation,
    closeComposeEditor,
    scanStackConfig,
    runDeploy,
    deployStack,
    bypassPolicyAndRetry,
    stopStack,
    restartStack,
    serviceAction,
    updateStack,
    requestStackUpdate,
    requestServiceUpdate,
    requestServiceRestore,
    deleteStack,
    attemptLeaveEditor,
    attemptPopstateNavigation,
    cancelPendingUnsavedLoad,
    discardAndLoadPending,
    requestDeleteStack,
    requestTakeDownStack,
    takeDownStack,
    executeStackActionByFile,
    checkUpdatesForStack,
    getDisplayName,
    openBashModal,
    closeBashModal,
    openLogViewer,
    closeLogViewer,
    openInspectImage,
    isSelfStackFile,
    openSelfStackProtectedIfNeeded,
    verifyReapplyEligibility,
  };
}

export type StackActionsHook = ReturnType<typeof useStackActions>;
