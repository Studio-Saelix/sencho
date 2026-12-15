/**
 * What a vulnerability scan can and cannot see, in one place so every surface
 * that could read as "this image is fine" says the same thing.
 *
 * The scanner reads operating system and language packages from image
 * metadata. Software that no package manager describes (a binary compiled in a
 * build stage, vendored code, a statically linked tool) is invisible to it, so
 * zero findings means "none known in what was read", never "none".
 */

export const SCAN_COVERS = 'Covers operating system and language packages read from image metadata.';
export const SCAN_BLIND_SPOTS =
  'Does not see software built from source or copied into the image, such as compiled binaries, vendored code or statically linked tools.';
export const SCAN_COVERAGE_NOTE = `${SCAN_COVERS} ${SCAN_BLIND_SPOTS}`;

/**
 * Whether the scan recognised an operating system in the image. `null` means it
 * read no packages at all (a scratch-style image), so a result with no findings
 * carries no information. `undefined` means the record predates the field.
 */
export function readNoPackages(osInfo: string | null | undefined): boolean {
  return osInfo === null || osInfo === '';
}
