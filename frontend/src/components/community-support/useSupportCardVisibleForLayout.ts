import { useCommunitySupportOptional } from '@/context/CommunitySupportContext';
import { useDeployFeedback } from '@/context/DeployFeedbackContext';
import { isCommunitySupportCardVisible } from '@/lib/communitySupport';

/**
 * Whether the global card is on screen, for any layout that must reserve room
 * for it. Tolerates a missing campaign provider so shell tests render.
 */
export function useSupportCardVisibleForLayout(): boolean {
  const support = useCommunitySupportOptional();
  const { panelState } = useDeployFeedback();
  const operationSuppressed = panelState.isOpen
    && (panelState.status === 'preparing'
      || panelState.status === 'streaming'
      || panelState.status === 'failed');
  return support !== undefined
    && isCommunitySupportCardVisible({
      state: support.state,
      error: support.error,
      operationSuppressed,
    });
}
