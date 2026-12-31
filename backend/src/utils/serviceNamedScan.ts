/**
 * A scan stored under the service that runs the image, such as
 * `(image of service web in stack app)`, because the image takes its name from
 * an encrypted value. No image reference starts with a parenthesis. The row
 * backs a decision of the deploy policy; the image itself is listed under the
 * scans that carry its own name.
 */
const SERVICE_NAMED_SCAN_PREFIX = '(';

/** SQLite LIKE pattern matching the `image_ref` of every such scan. */
export const SERVICE_NAMED_SCAN_SQL_LIKE = `${SERVICE_NAMED_SCAN_PREFIX}%`;

export function isServiceNamedScan(imageRef: string): boolean {
  return imageRef.startsWith(SERVICE_NAMED_SCAN_PREFIX);
}
