import type { Request } from 'express';

/**
 * The path and query this hop requests.
 *
 * Shared by the proxy's `pathRewrite` and by assertion request binding: the
 * assertion must name the exact bytes the node will receive, and deriving that
 * a second way inside the minting code is how the two sides silently diverge.
 */
export function hopPath(path: string, req: Request): string {
  const requested = `/api${path}`;
  const [pathname, ...rest] = requested.split('?');
  // The identity hop already decided this query, including whether the remote is
  // being asked to filter to its own node. Apply it whole so the generic strip
  // below cannot undo that decision.
  if (req.gitopsIdentity !== undefined) {
    return pathname + (req.gitopsIdentity.query ? `?${req.gitopsIdentity.query}` : '');
  }
  // A configured node URL may carry a query of its own, which comes first.
  const configured = req.proxyTarget ? new URL(req.proxyTarget.apiUrl).search.slice(1) : '';
  const qs = [configured, rest.join('?')].filter(Boolean).join('&');
  if (!qs.includes('nodeId=')) return configured ? `${pathname}?${qs}` : requested;
  // The remote has no record of this instance's node ids and must treat the
  // request as local. This affects endpoints like EventSource
  // /api/containers/:id/logs that pass nodeId as a query param.
  const params = new URLSearchParams(qs);
  params.delete('nodeId');
  // Hub-synthesized only; a caller must never smuggle one to a remote.
  params.delete('gitopsLocalTarget');
  const newQs = params.toString();
  return pathname + (newQs ? `?${newQs}` : '');
}
