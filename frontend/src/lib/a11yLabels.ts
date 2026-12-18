/**
 * Accessible names for buttons that repeat in a list. The row identity goes
 * into the name so a screen reader can tell the rows apart; an empty identity
 * never leaves a trailing space or the word "undefined".
 */

const DEFAULT_MAX = 60;

/** Shorten long free text for use inside an accessible name. */
export function truncateForLabel(text: string, max = DEFAULT_MAX): string {
  // Count code points, not UTF-16 units, so a surrogate pair is never split.
  const chars = Array.from(text.trim());
  return chars.length > max ? `${chars.slice(0, max).join('').trimEnd()}...` : chars.join('');
}

/** "Delete user alice", or just "Delete user" when the row has no readable name. */
export function rowLabel(action: string, identity?: string | null): string {
  const name = (identity ?? '').trim();
  return name ? `${action} ${name}` : action;
}

/**
 * "Copy URL for Deploy storefront", or just "Copy URL" when the row has no readable name
 * (no dangling "for"). A long name is shortened.
 */
export function rowLabelFor(action: string, identity?: string | null): string {
  const name = truncateForLabel(identity ?? '');
  return name ? `${action} for ${name}` : action;
}

/** The container name, or the short id the visible cell falls back to. */
export function containerDisplayName(name: string | null | undefined, id: string): string {
  return (name ?? '').trim() || id.slice(0, 12);
}

/** A snapshot description (up to 500 characters) shortened, or the id when empty. */
export function snapshotDisplayName(description: string | null | undefined, id: string | number): string {
  return truncateForLabel(description ?? '') || String(id);
}

/** "Remove editor role on stack web at node-1", written from the visible row text. */
export function roleAssignmentRemoveLabel(
  role: string,
  resourceType: string,
  resourceId: string,
  nodeLabel?: string | null,
): string {
  const on = `${resourceType} ${resourceId}`.trim();
  const base = on ? `Remove ${role} role on ${on}` : `Remove ${role} role`;
  const node = (nodeLabel ?? '').trim();
  return node ? `${base} at ${node}` : base;
}

/** The rule id with the stack pattern it is scoped to, when the row has one. */
export function ackScopeName(ruleId: string, stackPattern?: string | null): string {
  const pattern = (stackPattern ?? '').trim();
  return pattern ? `${ruleId} on ${pattern}` : ruleId;
}

/** "Details for web-1 on node-2"; the node is left out when it has no name. */
export function containerDetailsLabel(
  name: string | null | undefined,
  id: string,
  nodeName?: string | null,
): string {
  return rowLabel('Details for', ackScopeName(containerDisplayName(name, id), nodeName));
}
