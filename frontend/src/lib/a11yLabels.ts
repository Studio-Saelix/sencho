/**
 * Accessible names for buttons that repeat in a list. The row identity goes
 * into the name so a screen reader can tell the rows apart; an empty identity
 * never leaves a trailing space or the word "undefined".
 */

const DEFAULT_MAX = 60;

/** Shorten long free text for use inside an accessible name. */
export function truncateForLabel(text: string, max = DEFAULT_MAX): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max).trimEnd()}...` : trimmed;
}

/** "Delete user alice", or just "Delete user" when the row has no readable name. */
export function rowLabel(action: string, identity?: string | null): string {
  const name = (identity ?? '').trim();
  return name ? `${action} ${name}` : action;
}

/** The container name, or the short id the visible cell falls back to. */
export function containerDisplayName(name: string | null | undefined, id: string): string {
  return (name ?? '').trim() || id.slice(0, 12);
}

/** A snapshot description (up to 500 characters) shortened, or the id when empty. */
export function snapshotDisplayName(description: string | null | undefined, id: string | number): string {
  return truncateForLabel(description ?? '') || String(id);
}

/** "Remove editor role on stack web @ node-1", written from the visible row text. */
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
