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
 * Every gated row carries exactly one `reason` from a closed list. The list is
 * the written definition; a new effect has to join it rather than arrive as a
 * one-off note.
 *
 *   1. `destroys-recovery-data`: it destroys or overwrites recovery data or a
 *      restore target — restore over live data, restore a path, overwrite files,
 *      delete a recovery point, or delete a stored cloud object that may be the
 *      only copy.
 *   2. `exports-customer-data`: it exports a copy of the customer's data for use
 *      outside the instance, such as a backup, a volume point, stack file bytes,
 *      the audit log, a cloud archive, or the cloud target config and upload
 *      that choose and move a copy. The rows are named individually:
 *      `GET /recovery/points/:pointId/download`,
 *      `GET /stacks/:stackName/files/content` (with one machine exception:
 *      the hub's background read of a stack's `.blueprint.json` marker),
 *      `GET /stacks/:stackName/files/download`,
 *      `GET /stacks/:stackName/files/bulk-download`, `GET /audit-log/export`,
 *      `GET /cloud-backup/object/:keyB64/download` and its POST form,
 *      `POST /cloud-backup/upload/:id` and `PUT /cloud-backup/config`. The
 *      cloud import and recover routes,
 *      `POST /cloud-backup/object/:keyB64/import` and
 *      `POST /cloud-backup/recover`, write data back over the instance and are
 *      in the destructive group instead. `DELETE /cloud-backup/object/:keyB64`
 *      destroys a stored copy and is also in the destructive group.
 *   3. `recovery-custody`: it changes who holds recovery data or how long it is
 *      kept, or writes the repository that holds it: retention settings,
 *      repository setup and a repository-wide check. The four repository-write
 *      rows, `POST /recovery/storage/points`,
 *      `POST /recovery/storage/roots/points`,
 *      `POST /recovery/repository/check` and
 *      `POST /recovery/points/:pointId/verify`, stay person-only by owner
 *      decision: point creation consumes repository quota, and verifying a point
 *      runs the same repository-wide check under the same repository lock as
 *      the repository check, so a long-lived token must not drive any of them.
 *      That is a recorded decision, not an oversight.
 *   4. `in-flight-restore-control`: it resolves a restore intent, cancels an
 *      operation or releases a lock.
 *   5. `security-posture`: security policy writes and vulnerability-scanner
 *      management.
 *   6. `instance-local`: user management and anything carrying credential or key
 *      material. Every `/users` row, including the reads, is here: a hub
 *      operator may not touch local accounts even though a read changes nothing.
 *   7. `ordinary-maintenance`: replaceable Docker resource cleanup and ordinary
 *      administration. The maintenance carve-out is explicit: the six `/system`
 *      destruction routes, `POST /system/volumes/delete`,
 *      `POST /system/images/delete`, `POST /system/prune/orphans`,
 *      `POST /system/prune/system`, `POST /system/networks/delete` and
 *      `POST /system/rollback/generations/:id/release`, destroy resources.
 *      Containers, images, networks and rollback generations are replaceable,
 *      and deleting an unused volume is maintenance in the same class, so those
 *      six stay `person-or-granted-token` even though they look destructive.
 *      `POST /system/networks` creates a network, and settings and diagnostics
 *      change no recovery data and export no copy, so they carry the same
 *      reason.
 *
 * Existing permission, stated plainly: reads that change nothing, export no
 * copy of the customer's data for use outside the instance, and return no
 * credential material keep their role permission even when the response is
 * revealing, such as storage identity or which roots are protected. Local user
 * management is the exception: `/users` and `/users/:id/roles` are reads, but
 * they belong to the instance, so every `/users` row is `instance-local` and is
 * refused to a hub operator or an API token. Creating new durable state, as in a
 * deploy, a volume create or a file write, does not by itself make a route
 * person-only, so those stay at role permission.
 *
 * Security scan-result exports are the deliberate exception:
 * `GET /security/scans/:scanId/sarif` and `GET /security/vex/export` are read
 * projections of scan results and published policy decisions rather than a copy
 * of backup or volume-point data, so they stay at existing permission. Each
 * carries the `exports-customer-data` row reason so it cannot be read apart from
 * the export clause, and the decision to keep it permitted is stated here.
 *
 * The backup download is both a read and person-only. It is the row that shows
 * why the export clause is separate from the read clause: an ordinary read is
 * not person-only merely because it returns bytes, but a copy of the backup data
 * leaving the instance is.
 *
 * `auto_upload` is written only inside `PUT /cloud-backup/config`, which is
 * person-only, so a token cannot arm a scheduled upload. The scheduled upload
 * and the scheduled retention of cloud objects are background paths and are
 * unchanged; only the request routes are gated.
 *
 * Separately, and not a stricter shade of person-only: routes whose response
 * carries credential or key material are never delegated at all. They stay
 * instance-local and refuse a hub operator or API token outright.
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

/**
 * The closed reason list. Every gated row carries exactly one; an
 * existing-permission row carries none, except the two scan-result exports the
 * header names as a deliberate exception, which carry `exports-customer-data`
 * so the exception is read together with the clause. A new effect has to join
 * this list, which is what keeps the written definition and the rows from
 * drifting apart.
 */
export type AdminRouteReason =
  | 'destroys-recovery-data'
  | 'exports-customer-data'
  | 'recovery-custody'
  | 'in-flight-restore-control'
  | 'security-posture'
  | 'instance-local'
  | 'ordinary-maintenance';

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
  /**
   * Absent except for the scan-result export exception named in the header,
   * which carries `exports-customer-data` so the row is read with the clause.
   */
  reason?: AdminRouteReason;
}

export interface GatedAdminRouteEntry extends AdminRouteBase {
  decision: 'gated';
  guard: AdminRouteGuard;
  credential: AdminRouteCredential;
  reason: AdminRouteReason;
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
 *   - recovery repository writes, repository checks and point verification,
 *     which is a repository-wide check that names a point
 *   - retention settings and retention execution
 *   - recovery point creation, restore, path restore, overwrite and download
 *   - recovery intent resolution, operation cancellation and lock release
 *   - every security policy write, including the scanner install and update
 *     routes
 *
 * Deliberately not gated:
 *   - the read-only overwrite preview
 *   - recovery metadata and path browsing
 */
export const ADMIN_ROUTE_TABLE: readonly AdminRouteEntry[] = [
  // --- Operational settings -------------------------------------------------
  { method: 'POST', path: '/settings', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Operational settings write.' },
  { method: 'PATCH', path: '/settings', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Bulk operational settings write.' },

  // --- User management (instance-local) -------------------------------------
  { method: 'GET', path: '/users', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Lists local accounts.' },
  { method: 'POST', path: '/users', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Creates a local account.' },
  { method: 'PUT', path: '/users/:id', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Changes a local account.' },
  { method: 'DELETE', path: '/users/:id', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Deletes a local account.' },
  { method: 'POST', path: '/users/:id/mfa/reset', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Resets a local account second factor.' },
  { method: 'GET', path: '/users/:id/roles', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Reads local role assignments.' },
  { method: 'POST', path: '/users/:id/roles', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Grants a local role assignment.' },
  { method: 'DELETE', path: '/users/:id/roles/:assignId', decision: 'gated', guard: 'local-user-session', credential: 'person-only', reason: 'instance-local', note: 'Revokes a local role assignment.' },

  // --- Maintenance mutations ------------------------------------------------
  { method: 'POST', path: '/system/prune/orphans', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Prunes orphaned resources.' },
  { method: 'POST', path: '/system/prune/system', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Prunes the system image store.' },
  { method: 'POST', path: '/system/images/delete', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Deletes an image.' },
  { method: 'POST', path: '/system/rollback/generations/:id/release', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Releases a rollback generation.' },
  { method: 'POST', path: '/system/volumes/delete', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Deletes a volume.' },
  { method: 'POST', path: '/system/networks/delete', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Deletes a network.' },
  { method: 'POST', path: '/system/networks', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Creates a network.' },

  // --- Diagnostics ----------------------------------------------------------
  { method: 'GET', path: '/diagnostics', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Reads node diagnostics.' },
  { method: 'GET', path: '/diagnostics/environment', decision: 'gated', guard: 'user-session', credential: 'person-or-granted-token', reason: 'ordinary-maintenance', note: 'Reads the node environment report.' },

  // --- Recovery: person-only destructive writes and exfiltration-reach reads -
  { method: 'POST', path: '/recovery/repository', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'recovery-custody', note: 'Provisioning or replacing the recovery repository is a repository write.' },
  { method: 'POST', path: '/recovery/repository/check', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'recovery-custody', note: 'A repository-wide check is a repository write and takes the repository lock.' },
  { method: 'POST', path: '/recovery/points/:pointId/verify', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'recovery-custody', note: 'Verifying one point runs the same repository-wide check and takes the same repository lock as the repository check.' },
  { method: 'PUT', path: '/recovery/settings', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'recovery-custody', note: 'Retention settings decide which points are deleted, so this is gated as a repository write.' },
  { method: 'POST', path: '/recovery/retention/execute', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'A retention run deletes points, so a token must not start one.' },
  { method: 'POST', path: '/recovery/storage/points', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'recovery-custody', note: 'Creating a point consumes repository space.' },
  { method: 'POST', path: '/recovery/storage/roots/points', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'recovery-custody', note: 'Creating a directory point consumes repository space.' },
  { method: 'POST', path: '/recovery/points/:pointId/restore', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'Restoring a point is destructive to the target data.' },
  { method: 'POST', path: '/recovery/points/:pointId/restore/path', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'Restoring one path is the same destructive restore authority.' },
  { method: 'GET', path: '/recovery/points/:pointId/download', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'A backup download is exfiltration reach for a long-lived token even though it is a read.' },
  { method: 'POST', path: '/recovery/points/:pointId/overwrite', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'An overwrite replaces the live volume or directory.' },
  { method: 'POST', path: '/recovery/restores/:intentId/resolve', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'in-flight-restore-control', note: 'Resolving an overwrite completes or rolls back the overwrite.' },
  { method: 'POST', path: '/recovery/operations/:id/cancel', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'in-flight-restore-control', note: 'A token must not start or stop a restore.' },
  { method: 'POST', path: '/recovery/locks/release', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'in-flight-restore-control', note: 'Releasing a stale volume lock reopens review of a possibly half-written restore.' },

  // --- Recovery: deliberately left on the existing permission --------------
  { method: 'GET', path: '/recovery/node', decision: 'existing-permission', note: 'Node recovery metadata read.' },
  { method: 'GET', path: '/recovery/repository', decision: 'existing-permission', note: 'Repository status read.' },
  { method: 'GET', path: '/recovery/maintenance', decision: 'existing-permission', note: 'Maintenance status read.' },
  { method: 'GET', path: '/recovery/settings', decision: 'existing-permission', note: 'Retention settings read.' },
  { method: 'GET', path: '/recovery/retention/plan', decision: 'existing-permission', note: 'Retention plan preview, which changes nothing.' },
  { method: 'GET', path: '/recovery/storage', decision: 'existing-permission', note: 'Storage coverage read.' },
  { method: 'GET', path: '/recovery/storage/:storageId/points', decision: 'existing-permission', note: 'Point listing read.' },
  { method: 'GET', path: '/recovery/points/:pointId/browse', decision: 'existing-permission', note: 'Browse returns metadata and path listings, never file contents. A token can browse but cannot download or restore.' },
  { method: 'POST', path: '/recovery/points/:pointId/overwrite/preview', decision: 'existing-permission', note: 'The overwrite preview is read-only: no row, no Docker mutation and no writing helper, so it stays on the existing permission.' },
  { method: 'GET', path: '/recovery/operations/:id', decision: 'existing-permission', note: 'Operation status read.' },

  // --- Stack files, audit export and cloud backup: person-only egress/restores -
  { method: 'GET', path: '/stacks/:stackName/files/content', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Reads file bytes out of a stack; the response is a copy of data leaving the instance. One machine exception: the hub\'s background read of the stack-source `.blueprint.json` marker, admitted only for the node credential with no forwarded role, the exact marker path and no rootId.' },
  { method: 'GET', path: '/stacks/:stackName/files/download', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Downloads file bytes out of a stack; the response is a copy of data leaving the instance.' },
  { method: 'GET', path: '/stacks/:stackName/files/bulk-download', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Packages selected stack files into an archive and sends it out of the instance.' },
  { method: 'GET', path: '/audit-log/export', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Exports the audit log as a file; the response is a copy of data leaving the instance.' },
  { method: 'GET', path: '/cloud-backup/object/:keyB64/download', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Downloads a cloud backup archive; the response is a copy of data leaving the instance.' },
  { method: 'POST', path: '/cloud-backup/object/:keyB64/download', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Downloads and decrypts a cloud backup archive; the response is a copy of data leaving the instance.' },
  { method: 'POST', path: '/cloud-backup/object/:keyB64/import', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'Imports a cloud archive back into this instance; this is a restore over live state.' },
  { method: 'POST', path: '/cloud-backup/recover', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'Recovers another installation\'s cloud archive; this is a restore over live state.' },
  { method: 'POST', path: '/cloud-backup/upload/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Sends a local backup to the configured cloud target; this is data leaving the instance.' },
  { method: 'PUT', path: '/cloud-backup/config', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'exports-customer-data', note: 'Names the cloud target and can set auto_upload; a token that can repoint it turns upload into exfiltration.' },
  { method: 'DELETE', path: '/cloud-backup/object/:keyB64', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'destroys-recovery-data', note: 'Deletes a stored cloud backup object; it may be the only copy, so this destroys durable data.' },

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

  // --- Security scan work that stays on the existing permission ------------
  { method: 'POST', path: '/security/scan', decision: 'existing-permission', note: 'Runs a scan and writes its results; it changes no security policy and exports no customer data copy.' },
  { method: 'POST', path: '/security/scan/stack', decision: 'existing-permission', note: 'Runs a stack scan and writes its results; it changes no security policy and exports no customer data copy.' },
  { method: 'POST', path: '/security/scan-node', decision: 'existing-permission', note: 'Runs a node scan and writes its results; it changes no security policy and exports no customer data copy.' },
  { method: 'POST', path: '/security/sbom', decision: 'existing-permission', note: 'Generates an SBOM from a scan request; it changes no security policy and exports no customer data copy.' },

  // --- Security reads that stay on the existing permission -------------------
  { method: 'GET', path: '/security/policies', decision: 'existing-permission', note: 'Reads the scan policies as they stand; changes nothing and returns no credential material.' },
  { method: 'GET', path: '/security/scans', decision: 'existing-permission', note: 'Lists scan results; exports no copy for use outside the instance.' },
  { method: 'GET', path: '/security/scans/:scanId', decision: 'existing-permission', note: 'Reads one scan result; exports no copy for use outside the instance.' },
  { method: 'GET', path: '/security/scans/:scanId/sarif', decision: 'existing-permission', reason: 'exports-customer-data', note: 'Projects one scan result as SARIF; a read projection of scan results, not a copy of durable backup data, so it stays permitted as the header exception.' },
  { method: 'GET', path: '/security/vex/export', decision: 'existing-permission', reason: 'exports-customer-data', note: 'Projects the published policy decisions as OpenVEX; it changes nothing and exports no durable data copy, so it stays permitted as the header exception.' },

  // --- Security policy writes outside recovery, all person-only --------------
  { method: 'PUT', path: '/security/trivy-auto-update', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes the scanner update policy.' },
  { method: 'PUT', path: '/security/cve-intel-enabled', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes outbound vulnerability intelligence policy.' },
  { method: 'PUT', path: '/security/deploy-block-honor-suppressions', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes whether accepted findings may stop blocking a deploy.' },
  { method: 'PUT', path: '/security/evidence-policy', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes what the pre-deploy gate may do when evidence is missing.' },
  { method: 'PUT', path: '/security/pre-deploy-scan-advisory', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes the pre-deploy security advisory policy.' },
  { method: 'POST', path: '/security/policies', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Creates a scan policy.' },
  { method: 'PUT', path: '/security/policies/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes a scan policy.' },
  { method: 'DELETE', path: '/security/policies/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Deletes a scan policy.' },
  { method: 'POST', path: '/security/suppressions', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Accepts a vulnerability risk.' },
  { method: 'PUT', path: '/security/suppressions/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes a vulnerability risk acceptance.' },
  { method: 'DELETE', path: '/security/suppressions/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Withdraws a vulnerability risk acceptance.' },
  { method: 'POST', path: '/security/misconfig-acks', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Acknowledges a misconfiguration finding.' },
  { method: 'PUT', path: '/security/misconfig-acks/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Changes a misconfiguration acknowledgement.' },
  { method: 'DELETE', path: '/security/misconfig-acks/:id', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Withdraws a misconfiguration acknowledgement.' },
  { method: 'POST', path: '/security/trivy-install', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Installs the vulnerability scanner on this node, which is a security write.' },
  { method: 'DELETE', path: '/security/trivy-install', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Removes the vulnerability scanner from this node, which is a security write.' },
  { method: 'POST', path: '/security/trivy-update', decision: 'gated', guard: 'user-session', credential: 'person-only', reason: 'security-posture', note: 'Updates the vulnerability scanner on this node, which is a security write.' },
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
