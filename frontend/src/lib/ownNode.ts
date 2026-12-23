import type { ApiFetchOptions } from '@/lib/api';
import type { Node } from '@/context/NodeContext';

/**
 * The id a request to this instance itself must name, or null when a request
 * that names no node already reaches it. Such a request goes to the default
 * node, so with a remote default it would be answered by, or refused for, that
 * node instead.
 */
export function namedOwnNodeId(nodes: Node[]): number | null {
  if (!nodes.some(n => n.is_default && n.type === 'remote')) return null;
  return nodes.find(n => n.type === 'local')?.id ?? null;
}

/** The `apiFetch` options that address this instance, given `namedOwnNodeId`. */
export function ownNodeTarget(ownNodeId: number | null): Pick<ApiFetchOptions, 'localOnly' | 'nodeId'> {
  return ownNodeId === null ? { localOnly: true } : { nodeId: ownNodeId };
}
