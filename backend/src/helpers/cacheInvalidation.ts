import { CacheService } from '../services/CacheService';
import { StackFileRootsService } from '../services/StackFileRootsService';
import { invalidateNodeNetworkingAggregate } from '../services/network/networkingAggregateCache';
import { stackReadinessSummaryKey } from '../services/readiness/stackReadinessSummary';
import { clearRouteKeyCacheForNode } from '../services/senchoRouteKeyCache';
import { OPERATOR_SESSIONS_CACHE_NAMESPACE } from './operatorSessionRoutes';
import { OP_ASSERTION_V2_CACHE_NAMESPACE } from '../services/operatorAssertion/capability';

export const REMOTE_META_NAMESPACE = 'remote-meta';

/**
 * Drop the per-node caches affected by a stack or container mutation so the
 * next dashboard poll shows fresh state instead of stale reads.
 *
 * Also drops every `project-name-map` entry since stack writes (create,
 * delete, rename, compose edits) can reshape the on-disk layout used to
 * build them, and the file-root allowlists for the node so a stack deleted and
 * recreated under the same name cannot serve the old stack's roots.
 */
export function invalidateNodeCaches(nodeId: number): void {
  const cache = CacheService.getInstance();
  cache.invalidate(`stats:${nodeId}`);
  cache.invalidate(`stack-statuses:${nodeId}`);
  // Update and rollback verdicts are computed from the stack's on-disk state and
  // its stored rows, so a deploy, edit, or delete invalidates them the same way
  // it invalidates the statuses above. Without this the rollup keeps serving
  // pre-mutation verdicts for its full TTL.
  cache.invalidate(stackReadinessSummaryKey(nodeId));
  // The map is cached per requested stack list, so a stack write must drop the
  // whole namespace rather than one constant key.
  cache.invalidateNamespace('project-name-map');
  // Stack and container mutations (create/delete/edit/deploy/rename/prune),
  // auto-created externals during deploy, and network create/delete all reshape
  // the networking aggregate; drop the memo (every variant) so the next read
  // reflects the change immediately.
  invalidateNodeNetworkingAggregate(nodeId);
  StackFileRootsService.invalidateNode(nodeId);
  // Routing keys come from the same Compose model, so a save, deploy, or label
  // edit must not leave a stale key set behind for the alert about it.
  clearRouteKeyCacheForNode(nodeId);
}

/**
 * Drop the cached `/api/meta` response for a remote node. Triggered on pilot
 * tunnel reconnect so the next request rebuilds capabilities and version
 * through the live loopback bridge instead of waiting for the TTL.
 *
 * Also clears the operator-sessions capability answers. They are keyed by the
 * exact hop target rather than by node id, so clearing the whole namespace is
 * how a connection test or a completed update makes every target re-ask.
 */
export function invalidateRemoteMetaCache(nodeId: number): void {
  const cache = CacheService.getInstance();
  cache.invalidate(`${REMOTE_META_NAMESPACE}:${nodeId}`);
  cache.invalidateNamespace(OPERATOR_SESSIONS_CACHE_NAMESPACE);
  // The version 2 assertion answer is keyed by the exact hop target too.
  cache.invalidateNamespace(OP_ASSERTION_V2_CACHE_NAMESPACE);
}
