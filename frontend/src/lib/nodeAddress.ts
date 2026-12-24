/**
 * The plain form of a node address, for telling a new address from the same one
 * written differently: letter case, a written-out default port, surrounding
 * spaces and a single trailing slash. Anything else is a different address, and a
 * plain form stays as it is when it goes through here again. Null when the value
 * is not a URL. Keep in step with `backend/src/helpers/nodeAddress.ts`.
 */
function normalizeNodeAddress(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.search || url.hash ? url.href : url.href.replace(/([^/])\/$/, '$1');
}

/** Whether two spellings name the same node address. */
export function isSameNodeAddress(a: string, b: string): boolean {
  if (a === b) return true;
  const plain = normalizeNodeAddress(a);
  return plain !== null && plain === normalizeNodeAddress(b);
}
