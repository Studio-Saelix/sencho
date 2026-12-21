import type { Request } from 'express';
import { promises as fsp } from 'fs';
import path from 'path';
import { BLUEPRINT_MARKER_FILENAME } from './blueprintMarker';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { isDebugEnabled } from '../utils/debug';

type MarkerRequest = Pick<Request, 'machineAuthScope' | 'hubBackgroundCall' | 'headers' | 'query'>;

/**
 * The one machine read the person-only stack file content route admits: the
 * hub's background read of a stack's Blueprint marker. The hub reads that file
 * with the node credential alone to check stack ownership and drift before it
 * updates or repairs a Blueprint on a remote node, so refusing it leaves every
 * deployed Blueprint on a remote node impossible to update.
 *
 * Every condition must hold, and each is checked on its own even where today's
 * auth middleware makes one imply another. A node credential with no forwarded
 * role, on a route the hub background allowlist names, is a hub background
 * call: an interactive proxy hop always carries the actor's role, and a
 * verified operator assertion clears both the machine scope and the background
 * flag. The path is compared as a literal string after query decoding, with no
 * normalisation, so a dot segment, a trailing slash, another case or a
 * marker-named file in a subdirectory does not match. A rootId names another
 * file root, so only the stack-source root qualifies.
 *
 * What the read returns is the marker itself: Blueprint and generation ids, a
 * revision, a timestamp and, with environment file delivery, the delivered
 * file paths and their digests. The same credential already deploys this
 * stack and reads its environment files through the env route.
 */
export function isHubBlueprintMarkerRequest(req: MarkerRequest, relPath: string): boolean {
  return req.machineAuthScope === 'node_proxy'
    && req.hubBackgroundCall === true
    && req.headers[PROXY_ROLE_HEADER] === undefined
    && req.query.rootId === undefined
    && relPath === BLUEPRINT_MARKER_FILENAME;
}

/**
 * Whether the request is the hub's marker read and the marker is a plain file
 * or absent. A marker that is a link or a directory when this check runs is
 * refused: the stack file read follows a link that stays inside the stack, so
 * without the check the exception would return whatever file the link names.
 * The check and the later open are separate steps, so a marker swapped for an
 * in-stack link between them is still followed. That adds no reach: the same
 * credential deploys this stack and reads its environment files through the
 * env route. A dangling link is a link too, so the hub reports the marker as
 * unreadable rather than absent until someone removes it. An absent marker is admitted, so the hub hears the
 * node's own not-found answer. Any other lstat failure refuses the exception,
 * and the person-session guard then answers; the cause is logged in debug mode
 * because that refusal does not name it.
 */
export async function admitsHubBlueprintMarkerRead(
  req: MarkerRequest,
  relPath: string,
  baseDir: string,
  stackName: string,
): Promise<boolean> {
  if (!isHubBlueprintMarkerRequest(req, relPath)) return false;
  const base = path.resolve(baseDir);
  const stackDir = path.resolve(base, stackName);
  if (!stackDir.startsWith(base + path.sep)) return false;
  try {
    const stat = await fsp.lstat(path.join(stackDir, BLUEPRINT_MARKER_FILENAME));
    if (stat.isFile()) return true;
    if (isDebugEnabled()) console.warn('[Blueprint marker read] marker is not a plain file:', stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'directory' : 'other');
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true;
    if (isDebugEnabled()) console.warn('[Blueprint marker read] marker stat failed:', code ?? 'unknown');
    return false;
  }
}
