/**
 * How an authored image reference behaves: a moving tag, a digest pin, or
 * nothing at all.
 *
 * Its own leaf module because the two readers that need it sit on opposite sides
 * of the Compose project context: digest-snapshot capture imports the context
 * itself, while the deploy gate's candidate resolver must not pull that whole
 * graph in just to answer a regex question.
 */
export type ImageReferenceKind = 'moving_tag' | 'digest_pinned' | 'none';

/**
 * Whether a reference is written as an image ID, whole or shortened. It then
 * names an image the node holds. On the containerd image store a build, a commit,
 * an import or a load can also create a tag with this text, and so can a pull:
 * Compose asks the registry for `library/sha256:<hex>`, which a mirror can answer.
 * Docker reads a whole ID as the ID first but a shortened one as the tag first, and
 * the tag stays, so whatever Docker finds counts only when `isIdOfImage` holds.
 * Trivy always reads the tag first, so `TrivyService` checks which image a scan of
 * an ID read.
 */
export function isImageId(ref: string): boolean {
  return ref.startsWith('sha256:');
}

/** Whether `ref`, written as an image ID, is the ID of the image Docker knows as `id`, whole or shortened. */
export function isIdOfImage(ref: string, id: string): boolean {
  return id.startsWith(ref);
}

const DIGEST_PIN_PATTERN = /@sha256:[a-f0-9]{64}$/i;

export function classifyReferenceKind(declaredImageRef: string | null): ImageReferenceKind {
  if (!declaredImageRef) return 'none';
  if (DIGEST_PIN_PATTERN.test(declaredImageRef)) return 'digest_pinned';
  return 'moving_tag';
}
