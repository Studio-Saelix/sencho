/**
 * Build the outbound headers for a request one Sencho sends to another on
 * behalf of an outside caller. Copy by allowlist: a header crosses the hop only
 * when the receiving route needs it, so a new inbound header is dropped until
 * someone decides otherwise.
 */

// Credentials, client identity, node selection and message framing belong to
// the sending hop. Listing one of these cannot make it cross.
const NEVER_FORWARDED = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'host', 'x-node-id', 'x-real-ip', 'forwarded',
  'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect',
  'content-length', 'content-encoding',
]);

// Forwarding headers and the whole Sencho trust namespace, which the receiver
// honours on machine auth: only the sending instance may set those.
const NEVER_FORWARDED_PREFIXES = ['x-forwarded-', 'x-sencho-'];

export function pickForwardableHeaders(
  headers: Record<string, string | string[] | undefined>,
  allow: readonly string[],
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const listed of allow) {
    const name = listed.toLowerCase();
    if (NEVER_FORWARDED.has(name) || NEVER_FORWARDED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const value = headers[name];
    const first = Array.isArray(value) ? value[0] : value;
    if (first) picked[name] = first;
  }
  return picked;
}
