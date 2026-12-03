/**
 * Managed-scope image attribution shared by the prune plan, estimate and
 * immediate prune. Ownership comes only from the image's own Compose project
 * label or from containers of a requested stack that this plan removes.
 * Repository-name sharing is not ownership and never makes an image eligible.
 */

export type ManagedImageReason = 'label' | 'becomes-free';

export type ManagedImageClassification =
  | { eligible: true; reason: ManagedImageReason; stackName?: string }
  | { eligible: false };

export interface ManagedContainerForAttribution {
  Image?: string;
  ImageID?: string;
  stack: string;
}

/**
 * Classify a free or becomes-free image under managed scope.
 * Caller must already filter self, held, and non-free (except becomesFree path).
 *
 * resolveStack is resolveContainerStack-equivalent for the image's labels.
 */
export function classifyManagedImageCandidate(input: {
  imageId: string;
  labels: Record<string, string> | undefined;
  becomesFree: boolean;
  unmanagedImageIds: Set<string>;
  resolveStack: (labels: Record<string, string> | undefined) => string | null;
}): ManagedImageClassification {
  const { imageId, labels, becomesFree, unmanagedImageIds, resolveStack } = input;

  if (unmanagedImageIds.has(imageId)) return { eligible: false };

  const projectPresent = Boolean(labels?.['com.docker.compose.project']);
  const stackFromLabels = resolveStack(labels);

  // A present project label that does not resolve to a requested stack is
  // foreign or ambiguous, never eligible.
  if (projectPresent && !stackFromLabels) return { eligible: false };

  if (stackFromLabels) {
    return { eligible: true, reason: 'label', stackName: stackFromLabels };
  }

  if (becomesFree) {
    return { eligible: true, reason: 'becomes-free' };
  }

  return { eligible: false };
}

export function managedImagePlanReason(reason: ManagedImageReason): string {
  if (reason === 'becomes-free') {
    return 'Image becomes unused after planned container removal';
  }
  return 'Image is not used by any container';
}
