import { useEffect, useRef } from 'react';
import BashExecModal from '../BashExecModal';
import { toast } from '@/components/ui/toast-store';
import { PolicyBlockDialog } from '../stack/PolicyBlockDialog';
import { DockerEndpointProtectedDialog } from '../stack/DockerEndpointProtectedDialog';
import { PreDeployScanDialog } from '../stack/PreDeployScanDialog';
import { MissingExternalNetworksDialog } from '../stack/MissingExternalNetworksDialog';
import { UpdateReadinessDialog } from '../stack/UpdateReadinessDialog';
import { SelfStackProtectedDialog } from '../stack/SelfStackProtectedDialog';
import { LocalUpdateConfirmDialog } from '../FleetView/LocalUpdateConfirmDialog';
import { ReconnectingOverlay } from '../FleetView/ReconnectingOverlay';
import { DeleteStackDialog, type VolumePreservationOnDelete } from './DeleteStackDialog';
import { TakeDownStackDialog } from './TakeDownStackDialog';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';
import { StackAlertSheet } from '../StackAlertSheet';
import { GitSourcePanel } from '../stack/GitSourcePanel';
import { LogViewer } from '../LogViewer';
import { ImageDetailsSheet } from '../resources/ImageDetailsSheet';
import { VulnerabilityScanSheet } from '../VulnerabilityScanSheet';
import { ComposeDiffPreviewDialog } from '@/components/ComposeDiffPreviewDialog';
import { resolveComposeDiffActionLabel } from '@/components/resolveComposeDiffActionLabel';
import type { OverlayState } from './hooks/useOverlayState';
import type { StackActionsHook } from './hooks/useStackActions';
import type { PermissionAction } from '@/context/AuthContext';
import type { useComposeReapplyAction, ComposeReapplyTarget } from '../FleetView/hooks/useComposeReapplyAction';
import type { StackAction } from './EditorView';
import { resolveStackFileKey } from './hooks/resolveStackFileKey';

interface ShellOverlaysProps {
  overlayState: OverlayState;
  stackActions: StackActionsHook;
  /** Filename-keyed busy map from stack list state (not the stackActions hook). */
  stackActionMap: Record<string, StackAction>;
  /** Stack filenames for resolveStackFileKey (overlay holds bare names). */
  stackFiles: string[];
  isDarkMode: boolean;
  isAdmin: boolean;
  can: (action: PermissionAction, resourceType?: string, resourceId?: string, nodeId?: number | null) => boolean;
  selectedFile: string | null;
  stackName: string;
  activeNodeId: number | null;
  gitSourceOpen: boolean;
  setGitSourceOpen: (open: boolean) => void;
  canSelfUpdate: boolean;
  /** The active node when the caller may reapply Sencho from its Compose configuration, else null. */
  reapplySelfTarget: ComposeReapplyTarget | null;
  /** The stack file the editor has selected, so a handoff confirm is bound to it. */
  activeStackFile: string | null;
  /** True when the selected stack is the Sencho instance on this node. */
  isSelfStackSelected: boolean;
  composeReapply: ReturnType<typeof useComposeReapplyAction>;
  canSaveAndReapply: boolean;
  canOfferVolumeRemoval: boolean;
  deleteVolumePreservation: VolumePreservationOnDelete;
  onOpenFleetNodeUpdates: () => void;
  /** Open the Policies tab on the node a policy block was raised against (null: the active node). */
  onOpenPolicySettings: (nodeId: number | null) => boolean;
  /** Ref-backed readiness check, evaluated at confirmation time so a dialog
   *  opened while ready cannot dispatch after a node switch or failed refresh. */
  hydrationReady: () => boolean;
}

export function ShellOverlays({
  overlayState,
  stackActions,
  stackActionMap,
  stackFiles,
  isDarkMode,
  isAdmin,
  can,
  selectedFile,
  stackName,
  activeNodeId,
  gitSourceOpen,
  setGitSourceOpen,
  canSelfUpdate,
  reapplySelfTarget,
  activeStackFile,
  isSelfStackSelected,
  composeReapply,
  canSaveAndReapply,
  canOfferVolumeRemoval,
  deleteVolumePreservation,
  onOpenFleetNodeUpdates,
  onOpenPolicySettings,
  hydrationReady,
}: ShellOverlaysProps) {
  const {
    deleteDialogOpen, closeDeleteDialog, deleteTarget,
    takeDownDialogOpen, closeTakeDownDialog, takeDownTarget,
    pendingUnsavedLoad, pendingLeaveAction,
    bashModalOpen, selectedContainer,
    logViewerOpen, logContainer,
    inspectImage, closeInspectImage,
    stackMonitor, closeStackMonitor,
    policyBlock, setPolicyBlock, policyBypassing,
    updateReadiness, setUpdateReadiness,
    preDeployAdvisory,
    missingExternalNetworks, setMissingExternalNetworks,
    selfStackProtectedOpen,
    selfStackProtectedContext, closeSelfStackProtected,
    dockerEndpointProtected, setDockerEndpointProtected,
    composeReapplyCapture, setComposeReapplyCapture,
    stackMisconfigScanId, setStackMisconfigScanId,
    diffPreview, setDiffPreview, diffPreviewConfirming, setDiffPreviewConfirming,
  } = overlayState;

  // The Reapply confirm acts on the active node, so a node switch closes it
  // rather than leaving a dialog that now targets a different Sencho. The same
  // holds for the protected dialog opened because Reapply is unavailable: its
  // copy names a node, so it must not survive a switch to another one.
  const dialogNodeId = reapplySelfTarget?.nodeId ?? activeNodeId ?? null;
  const shownForNodeId = useRef(dialogNodeId);
  useEffect(() => {
    if (shownForNodeId.current === dialogNodeId) return;
    shownForNodeId.current = dialogNodeId;
    closeSelfStackProtected();
  }, [dialogNodeId, closeSelfStackProtected]);

  // The refusal handlers capture the node and stack they targeted; a later
  // node or stack switch must not retarget the safe replacement preview.
  const refusalContextCurrent = dockerEndpointProtected !== null
    && dockerEndpointProtected.nodeId !== null
    && dockerEndpointProtected.nodeId === (reapplySelfTarget?.nodeId ?? null)
    && dockerEndpointProtected.stackFile !== null
    && dockerEndpointProtected.stackFile === activeStackFile;
  const refusalContextStale = dockerEndpointProtected !== null
    && dockerEndpointProtected.nodeId !== null
    && reapplySelfTarget !== null
    && (dockerEndpointProtected.nodeId !== reapplySelfTarget.nodeId
      || dockerEndpointProtected.stackFile !== activeStackFile);

  const isDeleteConfirming =
    deleteTarget != null &&
    stackActionMap[resolveStackFileKey(stackFiles, deleteTarget.name)] === 'delete';
  const isTakeDownConfirming =
    takeDownTarget != null &&
    stackActionMap[resolveStackFileKey(stackFiles, takeDownTarget.name)] === 'down';
  const sheetImage = inspectImage && inspectImage.nodeId === activeNodeId
    ? inspectImage
    : null;
  const inspectCrumb = sheetImage
    ? [sheetImage.usedByStacks[0] || 'Stack', sheetImage.RepoTags[0] || 'Image']
    : undefined;

  return (
    <>
      <DeleteStackDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => { if (!open) closeDeleteDialog(); }}
        stackName={deleteTarget?.name ?? null}
        volumePreservation={deleteVolumePreservation}
        onConfirm={stackActions.deleteStack}
        confirming={isDeleteConfirming}
      />

      <TakeDownStackDialog
        open={takeDownDialogOpen}
        onOpenChange={(open) => { if (!open) closeTakeDownDialog(); }}
        stackName={takeDownTarget?.name ?? null}
        showVolumeOption={canOfferVolumeRemoval}
        confirmContainers={takeDownTarget?.confirmContainers}
        onConfirm={stackActions.takeDownStack}
        confirming={isTakeDownConfirming}
      />

      <SelfStackProtectedDialog
        open={selfStackProtectedOpen}
        onOpenChange={(open) => { if (!open) closeSelfStackProtected(); }}
        unavailable={selfStackProtectedContext}
        onReapply={reapplySelfTarget ? async () => {
          // Same readiness and single-flight checks as the Save & Reapply
          // confirm. Returning a promise is what keeps the dialog open: readiness
          // loss says so and sends nothing, and the confirm can be retried.
          if (!hydrationReady()) {
            toast.error('Status data unavailable. Refresh and try again.');
            return;
          }
          // This dialog can have been open on an answer that has since gone
          // stale. A refusal flips it to the named one in place.
          if (!(await stackActions.verifyReapplyEligibility())) return;
          closeSelfStackProtected();
          if (composeReapply.dispatching) return;
          void composeReapply.runReapply(reapplySelfTarget);
        } : undefined}
        canOpenFleetUpdates={canSelfUpdate}
        onOpenFleetUpdates={onOpenFleetNodeUpdates}
      />

      <LocalUpdateConfirmDialog
        open={composeReapplyCapture !== null}
        mode="reapply"
        nodeType={composeReapplyCapture?.nodeType ?? 'local'}
        nodeId={composeReapplyCapture?.nodeId ?? null}
        nodeName={composeReapplyCapture?.nodeName ?? null}
        allowEndpointProviderOnly
        initialScope={composeReapplyCapture?.initialScope ?? 'none'}
        onOpenChange={(open) => {
          if (!open) setComposeReapplyCapture(null);
        }}
        onConfirm={(choice) => {
          // Readiness loss keeps the dialog open with the confirmation blocked;
          // the capture is only cleared on an actual dispatch.
          if (!hydrationReady()) return;
          const capture = composeReapplyCapture;
          setComposeReapplyCapture(null);
          if (!capture || composeReapply.dispatching) return;
          void composeReapply.runReapply({
            nodeId: capture.nodeId,
            type: capture.nodeType,
            name: capture.nodeName,
          }, choice);
        }}
      />

      <DockerEndpointProtectedDialog
        open={dockerEndpointProtected !== null}
        onOpenChange={(open) => { if (!open) setDockerEndpointProtected(null); }}
        message={dockerEndpointProtected?.message ?? ''}
        reason={dockerEndpointProtected?.reason ?? null}
        service={dockerEndpointProtected?.service ?? null}
        nodeId={dockerEndpointProtected?.nodeId ?? null}
        nodeName={dockerEndpointProtected?.nodeName ?? null}
        canRecreate={refusalContextCurrent}
        isSelfStackSelected={isSelfStackSelected}
        contextMoved={refusalContextStale}
        onRecreate={async () => {
          const refusal = dockerEndpointProtected;
          if (!refusal || refusal.nodeId === null || !refusal.stackFile) return;
          if (!hydrationReady()) {
            toast.error('Status data unavailable. Refresh and try again.');
            return;
          }
          if (composeReapply.dispatching) return;
          const eligible = await stackActions.verifyReapplyEligibility();
          setDockerEndpointProtected(null);
          if (!eligible) return;
          // Open the same preview the editor uses, for the node and stack that
          // were refused, with endpoint-only preselected.
          setComposeReapplyCapture({
            nodeId: refusal.nodeId,
            nodeType: refusal.nodeType ?? 'local',
            nodeName: refusal.nodeName ?? 'this node',
            stackFile: refusal.stackFile,
            initialScope: 'only',
          });
        }}
      />

      {composeReapply.reconnecting && (
        <ReconnectingOverlay
          preUpdateStartedAt={composeReapply.preUpdateStartedAt}
          mode="reapply"
        />
      )}

      <UnsavedChangesDialog
        open={!!pendingUnsavedLoad || !!pendingLeaveAction}
        onCancel={stackActions.cancelPendingUnsavedLoad}
        onConfirm={stackActions.discardAndLoadPending}
      />

      {/* Bash Exec Modal */}
      {selectedContainer && (
        <BashExecModal
          isOpen={bashModalOpen}
          onClose={stackActions.closeBashModal}
          containerId={selectedContainer.id}
          containerName={selectedContainer.name}
        />
      )}

      {/* LogViewer Modal */}
      {logContainer && (
        <LogViewer
          isOpen={logViewerOpen}
          onClose={stackActions.closeLogViewer}
          containerId={logContainer.id}
          containerName={logContainer.name}
        />
      )}

      <ImageDetailsSheet
        image={sheetImage}
        onClose={closeInspectImage}
        crumb={inspectCrumb}
      />

      {/* Stack monitor (alerts + auto-heal as tabs) */}
      <StackAlertSheet
        open={stackMonitor !== null}
        onOpenChange={(open) => { if (!open) closeStackMonitor(); }}
        stackName={stackMonitor?.stackName ?? ''}
        initialTab={stackMonitor?.tab ?? 'alerts'}
        initialService={stackMonitor?.serviceName}
      />

      {/* Pre-update readiness check */}
      <UpdateReadinessDialog
        open={updateReadiness !== null}
        stackName={updateReadiness?.stackName ?? ''}
        nodeId={updateReadiness?.nodeId ?? null}
        serviceName={updateReadiness?.serviceName}
        mode={updateReadiness?.mode}
        onCancel={() => setUpdateReadiness(null)}
        onProceed={() => updateReadiness?.proceed()}
        onOpenComposeFile={stackActions.openComposeEditor}
        onProceedService={updateReadiness?.stackFile
          ? (service) => {
            // The shared handler closes this dialog and opens that service's
            // readiness, so the blocked stack never becomes an ad-hoc update.
            const stackFile = updateReadiness.stackFile;
            setUpdateReadiness(null);
            void stackActions.requestServiceUpdate(stackFile, service);
          }
          : undefined}
      />

      {/* Pre-deploy scan advisory (visibility only; never blocks) */}
      <PreDeployScanDialog
        open={preDeployAdvisory !== null}
        stackName={preDeployAdvisory?.stackName ?? ''}
        images={preDeployAdvisory?.images ?? []}
        onCancel={() => preDeployAdvisory?.cancel()}
        onDeploy={() => preDeployAdvisory?.proceed()}
      />

      <MissingExternalNetworksDialog
        open={missingExternalNetworks !== null}
        payload={missingExternalNetworks?.payload ?? null}
        isAdmin={isAdmin}
        creating={missingExternalNetworks?.creating ?? false}
        onCancel={() => {
          missingExternalNetworks?.cancel();
          setMissingExternalNetworks(null);
        }}
        onOpenNetworking={() => {
          missingExternalNetworks?.openNetworking();
          setMissingExternalNetworks(null);
        }}
        onCreateAndContinue={() => {
          void missingExternalNetworks?.createAndContinue();
        }}
      />

      {/* Pre-deploy policy block */}
      <PolicyBlockDialog
        open={policyBlock !== null}
        payload={policyBlock?.payload ?? null}
        stackName={policyBlock?.stackName ?? ''}
        canBypass={isAdmin}
        action={policyBlock?.action ?? 'deploy'}
        canEditSettings={isAdmin}
        bypassing={policyBypassing}
        onClose={() => setPolicyBlock(null)}
        onOpenSettings={() => onOpenPolicySettings(policyBlock?.nodeId ?? null)}
        onBypass={stackActions.bypassPolicyAndRetry}
      />

      {/* Git Source Panel */}
      {stackName && (
        <GitSourcePanel
          open={gitSourceOpen}
          onOpenChange={setGitSourceOpen}
          stackName={stackName}
          canEdit={can('stack:edit', 'stack', stackName, activeNodeId)}
          canDeploy={can('stack:deploy', 'stack', stackName, activeNodeId)}
          isDarkMode={isDarkMode}
          onSourceChanged={stackActions.refreshGitSourcePending}
        />
      )}

      {/* Stack config misconfig scan results */}
      <VulnerabilityScanSheet
        scanId={stackMisconfigScanId}
        onClose={() => setStackMisconfigScanId(null)}
        canManageSuppressions={can('stack:edit')}
      />

      {/* Compose diff preview */}
      <ComposeDiffPreviewDialog
        open={diffPreview !== null}
        onOpenChange={(open) => { if (!open && !diffPreviewConfirming) setDiffPreview(null); }}
        stackName={selectedFile ? selectedFile.replace(/\.(yml|yaml)$/, '') : ''}
        fileName={diffPreview?.fileName ?? ''}
        language={diffPreview?.language ?? 'yaml'}
        original={diffPreview?.original ?? ''}
        modified={diffPreview?.modified ?? ''}
        actionLabel={resolveComposeDiffActionLabel(diffPreview?.mode, canSaveAndReapply)}
        confirming={diffPreviewConfirming}
        isDarkMode={isDarkMode}
        onConfirm={async () => {
          const snapshot = diffPreview;
          setDiffPreviewConfirming(true);
          try {
            if (snapshot?.mode === 'save-and-deploy') {
              // Recheck before the PUT: Save & Deploy from the diff preview must
              // not write the file while status evidence is not authoritative.
              if (!hydrationReady()) {
                toast.error('Status data unavailable. Refresh and try again.');
                return;
              }
              const saved = await stackActions.saveFile();
              // afterSave: this path saved before deploying too, so a deploy that
              // skips is a split outcome here as well.
              if (saved) await stackActions.deployStack(undefined, { afterSave: true });
            } else if (snapshot?.mode === 'save-and-pull-images') {
              // Same readiness contract as Save & Deploy: this writes the file
              // first, so it must not proceed while status evidence is not
              // authoritative.
              if (!hydrationReady()) {
                toast.error('Status data unavailable. Refresh and try again.');
                return;
              }
              const saved = await stackActions.saveFile();
              // afterSave: the diff-preview path saves before pulling too, so a
              // pull that skips is a split outcome here as well.
              if (saved) await stackActions.pullStackImages(undefined, { afterSave: true });
            } else if (snapshot?.onConfirm) {
              await snapshot.onConfirm();
            } else {
              // Plain Save is never gated by status readiness.
              await stackActions.saveFile();
            }
          } finally {
            setDiffPreviewConfirming(false);
            setDiffPreview(null);
          }
        }}
      />

    </>
  );
}
