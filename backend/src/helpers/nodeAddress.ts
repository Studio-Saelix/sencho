/**
 * The plain form of a node address, for telling a new address from the same one
 * written differently: letter case, a written-out default port, surrounding
 * spaces and a single trailing slash. Anything else is a different address, and a
 * plain form stays as it is when it goes through here again. Null when the value
 * is not a URL. Keep in step with `frontend/src/lib/nodeAddress.ts`.
 */
export function normalizeNodeAddress(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.search || url.hash ? url.href : url.href.replace(/([^/])\/$/, '$1');
}

export const NODE_TOKEN_REQUIRED_CODE = 'NODE_TOKEN_REQUIRED';
export const NODE_TOKEN_REQUIRED_MESSAGE =
  'The API URL changed. Enter the API token for the new address to save it.';
