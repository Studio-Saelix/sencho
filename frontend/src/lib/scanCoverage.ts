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

export type PackageCoverage = 'read' | 'none' | 'unknown';

interface CoverageFields {
  os_info?: string | null;
  /** Boolean from a summary, 0/1 from a stored scan row, null or absent when not known. */
  packages_read?: boolean | number | null;
}

/**
 * What the scan says it read. `read`: it read operating system or language
 * packages. `none`: it reported that it read no packages (a binary copied onto an
 * empty base). `unknown`: the record does not say, as when an older node omits the
 * fields. An older record that names an operating system counts as `read`.
 * Only `read` can support a clean result; the other two never render as a pass.
 */
export function packageCoverage(scan: CoverageFields): PackageCoverage {
  const flag = scan.packages_read;
  if (flag === true || flag === 1) return 'read';
  if (flag === false || flag === 0) return 'none';
  return typeof scan.os_info === 'string' && scan.os_info !== '' ? 'read' : 'unknown';
}
