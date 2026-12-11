/**
 * The literal administrative route table.
 *
 * This is the one source of truth for which node routes require a signed-in
 * person session, and which credential may use a gated route. The hub's refusal
 * and mint gates read it, and the node guard is tested against it in
 * `backend/src/__tests__/operator-session-route-coverage.test.ts`.
 *
 * Paths are post-`/api` strip, as the remote proxy sees them. A `:name` segment
 * matches exactly one non-empty path segment. Case, repeated slashes, dot
 * segments and a trailing slash are normalised before matching, because an
 * upstream proxy or a browser may resolve them before the request arrives. The
 * matcher also decodes percent-encoding for classification only; the request is
 * forwarded unchanged.
 *
 * ## Classification basis
 *
 * Person-only means the request does one of these, and each row carries the one
 * that applies:
 *
 *   1. It destroys or overwrites durable data: restore over live data, restore a
 *      path, overwrite files, delete a recovery point.
 *   2. It exports a copy of data for use outside the instance. The exports are
 *      named individually: `GET /recovery/points/:pointId/download`,
 *      `GET /stacks/:stackName/files/content`,
 *      `GET /stacks/:stackName/files/download`,
 *      `GET /stacks/:stackName/files/bulk-download`,
 *      `GET /audit-log/export`, `GET /cloud-backup/object/:keyB64/download`,
 *      `POST /cloud-backup/object/:keyB64/download` and
 *      `POST /cloud-backup/upload/:id`. `PUT /cloud-backup/config` is in the
 *      same set because a token that can repoint the target turns an upload into
 *      an exfiltration path. The cloud import and recover routes,
 *      `POST /cloud-backup/object/:keyB64/import` and
 *      `POST /cloud-backup/recover`, write data back over the instance and are
 *      person-only as restores. `DELETE /cloud-backup/object/:keyB64` destroys
 *      a stored cloud object and is person-only with the destructive group.
 *      The security scan-result projections
 *      `GET /security/scans/:scanId/sarif` and `GET /security/vex/export` are
 *      pinned below as existing permission because they are read projections of
 *      scan results and published policy decisions, not a copy of durable data.
 *   3. It runs a data-destroying maintenance action by hand: a manual retention
 *      run.
 *   4. It changes the node's security posture: the security policy writes and
 *      vulnerability-scanner management.
 *
 * Existing permission, stated plainly: reads that change nothing, export no
 * copy for use outside the instance, and return no credential material keep
 * their role permission even when the response is revealing, such as storage
 * identity or which roots are protected. Creating new durable state, as in a
 * deploy, a volume create or a file write, does not by itself make a route
 * person-only, so those stay at role permission.
 *
 * Separately, and not a stricter shade of person-only: routes whose response
 * carries credential or key material are never delegated at all. They stay
 * instance-local, use `local-user-session`, and refuse a hub operator or API
 * token outright.
 *
 * The backup download is both a read and person-only. It is the row that shows
 * why the export clause is separate from the read clause: an ordinary read is
 * not person-only merely because it returns bytes, but a copy of the backup data
 * leaving the instance is.
 *
 * ## Route notes
 *
 * A gated entry is refused to a machine credential, a background caller and a
 * relayed call. Its `credential` is explicit: `person-only` refuses every API
 * token, grant or no grant; `person-or-granted-token` accepts a Full Admin token
 * an administrator has explicitly enabled for node administration. There is no
 * default, so a new entry has to state which side it is on.
 *
 * The table also records the deliberate existing-permission decisions, so a
 * later change to one of them has to edit this table rather than quietly widen
 * the boundary. `GET /recovery/coverage`, when a branch mounts it, is an
 * existing-permission read: it changes nothing and returns no bytes.
 */
import nodePath from 'path';

export type AdminRouteGuard = 'user-session' | 'local-user-session';

export type AdminRouteDecision = 'gated' | 'existing-permission';

/**
 * Which credential a gated route accepts.
 *
 * `person-only` is the fail-closed side: a signed-in person session is the only
 * credential, and an API token with the node-administration grant is refused.
 * `person-or-granted-token` is the settings, maintenance and diagnostics side:
 * either a person session or a granted Full Admin token may use it.
 */
export type AdminRouteCredential = 'person-only' | 'person-or-granted-token';

interface AdminRouteBase {
  /** Method the route is mounted with. `HEAD` is matched as `GET`. */
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Post-`/api` path pattern. */
  path: string;
  /** Why the route is in the table, in one plain sentence. */
  note: string;
}

export interface ExistingPermissionAdminRouteEntry extends AdminRouteBase {
  decision: 'existing-permission';
  guard?: undefined;
  credential?: undefined;
}

export interface GatedAdminRouteEntry extends AdminRouteBase {
  decision: 'gated';
  guard: AdminRouteGuard;
  credential: AdminRouteCredential;
}

export type AdminRouteEntry = ExistingPermissionAdminRouteEntry | GatedAdminRouteEntry;

/**
 * Every route whose authority is a person session, plus the recovery routes
 * that deliberately keep the existing permission check.
 *
 * Settings, maintenance and diagnostics are `person-or-granted-token`: the
 * grant was built for them.
 *
 * Destructive recovery and security writes are `person-only`, grant or no
 * grant:
 *   - recovery repository writes and repository checks
 *   - retention settings and retention execution
 *   - recovery point creation, restore, path restore, overwrite and download
 *   - recovery intent resolution, operation cancellation and lock release
 *   - every security policy write, including the scanner install and update
 *     routes
 *
 * Deliberately not gated:
 *   - the read-only overwrite preview
 *   - recovery metadata and path browsing
 *   - point verification, which only writes integrity evidence
 */
export const ADMIN_ROUTE_TABLE: readonly AdminRouteEntry[] = [
  // --- Operational settings -------------------------------------------------
  { method: 'POST', path: '/settings', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Operational settings write.' },
  { method: 'PATCH', path: '/settings', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Bulk operational settings write.' },

  // --- User management (instance-local) -------------------------------------
  { method: 'GET', path: '/users', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Lists local accounts.' },
  { method: 'POST', path: '/users', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Creates a local account.' },
  { method: 'PUT', path: '/users/:id', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Changes a local account.' },
  { method: 'DELETE', path: '/users/:id', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Deletes a local account.' },
  { method: 'POST', path: '/users/:id/mfa/reset', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Resets a local account second factor.' },
  { method: 'GET', path: '/users/:id/roles', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Reads local role assignments.' },
  { method: 'POST', path: '/users/:id/roles', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Grants a local role assignment.' },
  { method: 'DELETE', path: '/users/:id/roles/:assignId', decision: 'gated', guard: 'local-user-session', credential: 'person-only', note: 'Revokes a local role assignment.' },

  // --- Maintenance mutations ------------------------------------------------
  { method: 'POST', path: '/system/prune/orphans', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Prunes orphaned resources.' },
  { method: 'POST', path: '/system/prune/system', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Prunes the system image store.' },
  { method: 'POST', path: '/system/images/delete', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Deletes an image.' },
  { method: 'POST', path: '/system/rollback/generations/:id/release', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Releases a rollback generation.' },
  { method: 'POST', path: '/system/volumes/delete', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Deletes a volume.' },
  { method: 'POST', path: '/system/networks/delete', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Deletes a network.' },
  { method: 'POST', path: '/system/networks', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Creates a network.' },

  // --- Diagnostics ----------------------------------------------------------
  { method: 'GET', path: '/diagnostics', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Reads node diagnostics.' },
  { method: 'GET', path: '/diagnostics/environment', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', note: 'Reads the node environment report.' },

  // --- Recovery: person-only destructive writes and exfiltration-reach reads -
  { method: 'POST', path: '/recovery/repository', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Provisioning or replacing the recovery repository is a repository write.' },
  { method: 'POST', path: '/recovery/repository/check', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'A repository-wide check is a repository write and takes the repository lock.' },
  { method: 'PUT', path: '/recovery/settings', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Retention settings decide which points are deleted, so this is gated as a repository write.' },
  { method: 'POST', path: '/recovery/retention/execute', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'A retention run deletes points, so a token must not start one.' },
  { method: 'POST', path: '/recovery/storage/points', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Creating a point consumes repository space.' },
  { method: 'POST', path: '/recovery/storage/roots/points', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Creating a directory point consumes repository space.' },
  { method: 'POST', path: '/recovery/points/:pointId/restore', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Restoring a point is destructive to the target data.' },
  { method: 'POST', path: '/recovery/points/:pointId/restore/path', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Restoring one path is the same destructive restore authority.' },
  { method: 'GET', path: '/recovery/points/:pointId/download', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'A backup download is exfiltration reach for a long-lived token even though it is a read.' },
  { method: 'POST', path: '/recovery/points/:pointId/overwrite', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'An overwrite replaces the live volume or directory.' },
  { method: 'POST', path: '/recovery/restores/:intentId/resolve', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Resolving an overwrite completes or rolls back the overwrite.' },
  { method: 'POST', path: '/recovery/operations/:id/cancel', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'A token must not start or stop a restore.' },
  { method: 'POST', path: '/recovery/locks/release', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Releasing a stale volume lock reopens review of a possibly half-written restore.' },

  // --- Recovery: deliberately left on the existing permission --------------
  { method: 'GET', path: '/recovery/node', decision: 'existing-permission', note: 'Node recovery metadata read.' },
  { method: 'GET', path: '/recovery/repository', decision: 'existing-permission', note: 'Repository status read.' },
  { method: 'GET', path: '/recovery/maintenance', decision: 'existing-permission', note: 'Maintenance status read.' },
  { method: 'GET', path: '/recovery/settings', decision: 'existing-permission', note: 'Retention settings read.' },
  { method: 'GET', path: '/recovery/retention/plan', decision: 'existing-permission', note: 'Retention plan preview, which changes nothing.' },
  { method: 'GET', path: '/recovery/storage', decision: 'existing-permission', note: 'Storage coverage read.' },
  { method: 'GET', path: '/recovery/storage/:storageId/points', decision: 'existing-permission', note: 'Point listing read.' },
  { method: 'POST', path: '/recovery/points/:pointId/verify', decision: 'existing-permission', note: 'Verification writes integrity evidence only and does not delete or restore data.' },
  { method: 'GET', path: '/recovery/points/:pointId/browse', decision: 'existing-permission', note: 'Browse returns metadata and path listings, never file contents. A token can browse but cannot download or restore.' },
  { method: 'POST', path: '/recovery/points/:pointId/overwrite/preview', decision: 'existing-permission', note: 'The overwrite preview is read-only: no row, no Docker mutation and no writing helper, so it stays on the existing permission.' },
  { method: 'GET', path: '/recovery/operations/:id', decision: 'existing-permission', note: 'Operation status read.' },

  // --- Stack files, audit export and cloud backup: person-only egress/restores -
  { method: 'GET', path: '/stacks/:stackName/files/content', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Reads file bytes out of a stack; the response is a copy of data leaving the instance.' },
  { method: 'GET', path: '/stacks/:stackName/files/download', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Downloads file bytes out of a stack; the response is a copy of data leaving the instance.' },
  { method: 'GET', path: '/stacks/:stackName/files/bulk-download', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Packages selected stack files into an archive and sends it out of the instance.' },
  { method: 'GET', path: '/audit-log/export', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Exports the audit log as a file; the response is a copy of data leaving the instance.' },
  { method: 'GET', path: '/cloud-backup/object/:keyB64/download', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Downloads a cloud backup archive; the response is a copy of data leaving the instance.' },
  { method: 'POST', path: '/cloud-backup/object/:keyB64/download', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Downloads and decrypts a cloud backup archive; the response is a copy of data leaving the instance.' },
  { method: 'POST', path: '/cloud-backup/object/:keyB64/import', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Imports a cloud archive back into this instance; this is a restore over live state.' },
  { method: 'POST', path: '/cloud-backup/recover', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Recovers another installation\'s cloud archive; this is a restore over live state.' },
  { method: 'POST', path: '/cloud-backup/upload/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Sends a local backup to the configured cloud target; this is data leaving the instance.' },
  { method: 'PUT', path: '/cloud-backup/config', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Names the cloud target and can set auto_upload; a token that can repoint it turns upload into exfiltration.' },
  { method: 'DELETE', path: '/cloud-backup/object/:keyB64', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Deletes a stored cloud backup object; it may be the only copy, so this destroys durable data.' },

  // --- Allow side: ordinary reads and non-egress writes ----------------------
  { method: 'GET', path: '/stacks/:stackName/files', decision: 'existing-permission', note: 'Lists stack files and metadata; returns no file bytes.' },
  { method: 'POST', path: '/stacks/:stackName/backup', decision: 'existing-permission', note: 'Creates a stack backup archive on the node; it moves no data out of the instance.' },
  { method: 'GET', path: '/stacks/:stackName/backup', decision: 'existing-permission', note: 'Returns stack backup metadata, not bytes or an archive.' },
  { method: 'POST', path: '/cloud-backup/test', decision: 'existing-permission', note: 'Checks connectivity to the configured target; it moves no data and writes nothing.' },
  { method: 'POST', path: '/cloud-backup/provision', decision: 'existing-permission', note: 'Provisions the vendor-issued Sencho Cloud vault and switches the active provider; it cannot name an endpoint and moves no data.' },
  { method: 'GET', path: '/cloud-backup/usage', decision: 'existing-permission', note: 'Reads cloud usage; it exports no copy and returns no credential material.' },
  { method: 'GET', path: '/cloud-backup/snapshots', decision: 'existing-permission', note: 'Lists cloud snapshots; it exports no copy and returns no credential material.' },
  { method: 'GET', path: '/cloud-backup/recovery-archives', decision: 'existing-permission', note: 'Lists recovery archives; it exports no copy and returns no credential material.' },
  { method: 'GET', path: '/cloud-backup/status/:id', decision: 'existing-permission', note: 'Reads upload status; it exports no copy and returns no credential material.' },

  // --- Security reads that stay on the existing permission -------------------
  { method: 'GET', path: '/security/policies', decision: 'existing-permission', note: 'Reads the scan policies as they stand; changes nothing and returns no credential material.' },
  { method: 'GET', path: '/security/scans', decision: 'existing-permission', note: 'Lists scan results; exports no copy for use outside the instance.' },
  { method: 'GET', path: '/security/scans/:scanId', decision: 'existing-permission', note: 'Reads one scan result; exports no copy for use outside the instance.' },
  { method: 'GET', path: '/security/scans/:scanId/sarif', decision: 'existing-permission', note: 'Projects one scan result as SARIF; a read projection of scan results, not a copy of durable backup data.' },
  { method: 'GET', path: '/security/vex/export', decision: 'existing-permission', note: 'Projects the published policy decisions as OpenVEX; changes nothing and exports no durable data copy.' },

  // --- Security policy writes outside recovery, all person-only --------------
  { method: 'PUT', path: '/security/trivy-auto-update', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes the scanner update policy.' },
  { method: 'PUT', path: '/security/cve-intel-enabled', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes outbound vulnerability intelligence policy.' },
  { method: 'PUT', path: '/security/deploy-block-honor-suppressions', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes whether accepted findings may stop blocking a deploy.' },
  { method: 'PUT', path: '/security/evidence-policy', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes what the pre-deploy gate may do when evidence is missing.' },
  { method: 'PUT', path: '/security/pre-deploy-scan-advisory', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes the pre-deploy security advisory policy.' },
  { method: 'POST', path: '/security/policies', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Creates a scan policy.' },
  { method: 'PUT', path: '/security/policies/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes a scan policy.' },
  { method: 'DELETE', path: '/security/policies/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Deletes a scan policy.' },
  { method: 'POST', path: '/security/suppressions', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Accepts a vulnerability risk.' },
  { method: 'PUT', path: '/security/suppressions/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes a vulnerability risk acceptance.' },
  { method: 'DELETE', path: '/security/suppressions/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Withdraws a vulnerability risk acceptance.' },
  { method: 'POST', path: '/security/misconfig-acks', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Acknowledges a misconfiguration finding.' },
  { method: 'PUT', path: '/security/misconfig-acks/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Changes a misconfiguration acknowledgement.' },
  { method: 'DELETE', path: '/security/misconfig-acks/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Withdraws a misconfiguration acknowledgement.' },
  { method: 'POST', path: '/security/trivy-install', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Installs the vulnerability scanner on this node, which is a security write.' },
  { method: 'DELETE', path: '/security/trivy-install', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Removes the vulnerability scanner from this node, which is a security write.' },
  { method: 'POST', path: '/security/trivy-update', decision: 'gated', guard: 'user-session', credential: 'person-only', note: 'Updates the vulnerability scanner on this node, which is a security write.' },
];

const ROUTE_MATCHERS = ADMIN_ROUTE_TABLE.map((entry) => {
  const segments = entry.path.split('/').filter(Boolean);
  const pattern = segments
    .map((segment) => (segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return { entry, regex: new RegExp(`^/${pattern}$`, 'i') };
});

/** Resolve repeated slashes and dot segments the way a proxy in front would. */
export function normalizeAdminRoutePath(requestPath: string): string {
  const normalized = nodePath.posix.normalize(requestPath.replace(/\/{2,}/g, '/'));
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function routeVerb(method: string): string {
  const upper = method.toUpperCase();
  return upper === 'HEAD' ? 'GET' : upper;
}

/**
 * The literal table entry for this method and path, gated or not.
 *
 * Percent-encoding is decoded for the classification only. The request itself
 * is never rewritten: the hub refuses a gated route before the hop and passes a
 * legitimate request through with its original bytes. Without this, an encoded
 * form such as `/%72ecovery/points/1/restore` would not be classified at the
 * hub, and a 0.98.5 node has no session backstop of its own.
 */
export function adminRouteFor(method: string, requestPath: string): AdminRouteEntry | undefined {
  if (typeof method !== 'string' || typeof requestPath !== 'string') return undefined;
  const verb = routeVerb(method);
  const candidates = [normalizeAdminRoutePath(requestPath)];
  try {
    const decoded = normalizeAdminRoutePath(decodeURIComponent(requestPath));
    if (!candidates.includes(decoded)) candidates.push(decoded);
  } catch {
    // A malformed escape is not a decoded path; match only the raw form.
  }
  return ROUTE_MATCHERS.find(({ entry, regex }) => (
    entry.method === verb && candidates.some((candidate) => regex.test(candidate))
  ))?.entry;
}

/**
 * The post-`/api` path of a request, whether it came through the hub (already
 * stripped) or reached a node route handler (where `originalUrl` still carries
 * the mount prefix). The query is dropped before matching.
 */
export function adminRoutePathForRequest(req: {
  originalUrl?: string;
  baseUrl?: string;
  path?: string;
}): string {
  const raw = req.originalUrl ?? `${req.baseUrl ?? ''}${req.path ?? ''}`;
  const withoutQuery = raw.split('?')[0];
  return normalizeAdminRoutePath(withoutQuery.replace(/^\/api(?=\/|$)/, '') || '/');
}

/** Whether this request is one of the session-gated node administration routes. */
export function isSessionGatedAdminRoute(method: string, requestPath: string): boolean {
  return adminRouteFor(method, requestPath)?.decision === 'gated';
}

/** Whether a gated route accepts a granted API token as well as a person. */
export function isGrantedTokenAdminRoute(method: string, requestPath: string): boolean {
  const entry = adminRouteFor(method, requestPath);
  return entry?.decision === 'gated' && entry.credential === 'person-or-granted-token';
}

/** Whether a gated route is person-only, refusing every API token. */
export function isPersonOnlyAdminRoute(method: string, requestPath: string): boolean {
  const entry = adminRouteFor(method, requestPath);
  return entry?.decision === 'gated' && entry.credential === 'person-only';
}

/** The gated entries only. */
export const SESSION_GATED_ADMIN_ROUTES: readonly GatedAdminRouteEntry[] =
  ADMIN_ROUTE_TABLE.filter((entry): entry is GatedAdminRouteEntry => entry.decision === 'gated');

/** The person-only entries only. */
export const PERSON_ONLY_ADMIN_ROUTES: readonly GatedAdminRouteEntry[] =
  SESSION_GATED_ADMIN_ROUTES.filter((entry) => entry.credential === 'person-only');
