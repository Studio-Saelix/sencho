/**
 * Audit log route summaries and summary resolution.
 *
 * Maps HTTP method + API path patterns to human-readable action descriptions.
 * Supports exact prefix matching and single-segment wildcard (*) matching.
 */

export const AUDIT_ROUTE_SUMMARIES: Record<string, string> = {
  // Stack CRUD
  'POST /stacks': 'Created stack',
  'DELETE /stacks': 'Deleted stack',
  'PUT /stacks/*/env': 'Updated stack env file',
  'PUT /stacks': 'Updated stack file',

  // Stack lifecycle
  'POST /stacks/*/deploy': 'Deployed stack',
  'POST /stacks/*/down': 'Took stack down',
  'POST /stacks/*/start': 'Started stack',
  'POST /stacks/*/stop': 'Stopped stack',
  'POST /stacks/*/restart': 'Restarted stack',

  // Per-service lifecycle (resourceName = stack name; service name is in the path column)
  'POST /stacks/*/services/*/start': 'Started stack service',
  'POST /stacks/*/services/*/stop': 'Stopped stack service',
  'POST /stacks/*/services/*/restart': 'Restarted stack service',

  'POST /stacks/*/update': 'Updated stack images',
  'POST /stacks/*/rollback': 'Rolled back stack',

  // Container operations
  'POST /containers/*/start': 'Started container',
  'POST /containers/*/stop': 'Stopped container',
  'POST /containers/*/restart': 'Restarted container',

  // System operations
  'POST /system/prune': 'Pruned system resources',
  'POST /system/prune/orphans': 'Pruned orphan containers',
  'POST /system/prune/plan': 'Built prune plan',
  'POST /system/prune/system': 'Pruned system resources',
  'POST /system/images/delete': 'Deleted images',
  'POST /system/volumes/delete': 'Deleted volumes',
  'POST /system/networks/delete': 'Deleted networks',
  'POST /system/rollback/generations/*/release': 'Released rollback protection',
  'POST /system/networks': 'Created network',
  'POST /system/console-token': 'Generated console token',
  'POST /system/reapply-compose': 'Triggered compose reapply',
  'POST /system/image-pin-refresh': 'Re-read the Compose image pin',
  'POST /system/rotate-signing-secret': 'Rotated the instance signing secret',

  // Node management
  'POST /nodes': 'Added node',
  'POST /nodes/pilot/re-enroll': 'Regenerated Pilot enrollment in bulk',
  'POST /nodes/*/pilot/migrate/arm': 'Armed assisted Pilot credential migration',
  'POST /nodes/bootstrap/host-key': 'Checked bootstrap host key',
  'POST /nodes/bootstrap/preflight': 'Ran bootstrap preflight',
  'POST /nodes/bootstrap/operations': 'Approved bootstrap plan',
  'POST /nodes/bootstrap/operations/*/retry': 'Approved bootstrap retry',
  'POST /nodes/bootstrap/operations/*/cancel': 'Cancelled bootstrap run',
  'POST /nodes/bootstrap/operations/*/release': 'Released bootstrap server',
  'POST /nodes/bootstrap/operations/*/verify': 'Checked bootstrapped node readiness',
  'PUT /nodes': 'Updated node',
  'DELETE /nodes': 'Deleted node',
  'POST /nodes/*/cordon': 'Cordoned node',
  'POST /nodes/*/uncordon': 'Uncordoned node',
  'DELETE /nodes/*/sealing-key': 'Reset node sealing key pin',
  'POST /nodes/*/sealing-key/confirm': 'Confirmed node sealing key fingerprint',
  'POST /sealed-secrets/*': 'Received a sealed secret from the control instance',
  'DELETE /sealed-secrets/*/*': 'Removed a sealed secret at the control instance\'s request',

  // User management
  'POST /users': 'Created user',
  'DELETE /users': 'Deleted user',
  'PUT /users': 'Updated user',
  'POST /users/*/mfa/reset': 'Reset two-factor authentication',
  'POST /users/*/roles': 'Assigned role',
  'DELETE /users/*/roles': 'Removed role assignment',

  // Per-user interface preferences
  'POST /user-preferences/*/migrate': 'Migrated interface preferences',
  'PUT /user-preferences': 'Updated interface preferences',
  'DELETE /user-preferences': 'Reset interface preferences',

  // Community Support campaign (per-user, browser-first). Summaries never
  // claim a confirmed star.
  'POST /community-support/shown': 'Displayed the Community Support prompt',
  'POST /community-support/later': 'Deferred the Community Support prompt',
  'POST /community-support/dismiss': 'Dismissed the Community Support prompt',
  'POST /community-support/opt-out': 'Opted out of the Community Support campaign',
  'POST /community-support/self-report': 'Self-reported a Community Support star',
  'POST /community-support/open': 'Opened the Community Support campaign manually',
  'POST /community-support/open-repo': 'Opened the Community Support repository',

  // Auth
  'PUT /auth/password': 'Changed password',
  'POST /auth/generate-node-token': 'Generated node token',

  // License
  'POST /license/activate': 'Activated license',
  'POST /license/deactivate': 'Deactivated license',

  // Notifications & Agents
  'POST /agents': 'Updated notification agent',
  'POST /notifications/test': 'Tested notification',
  'POST /notification-routes': 'Created notification route',
  'PUT /notification-routes': 'Updated notification route',
  'DELETE /notification-routes': 'Deleted notification route',
  'POST /notification-routes/*/test': 'Tested notification route',
  'POST /notification-suppression-rules': 'Created notification suppression rule',
  'PUT /notification-suppression-rules': 'Updated notification suppression rule',
  'DELETE /notification-suppression-rules': 'Deleted notification suppression rule',

  // Webhooks
  'POST /webhooks': 'Created webhook',
  'PUT /webhooks': 'Updated webhook',
  'DELETE /webhooks': 'Deleted webhook',

  // Settings
  'POST /settings': 'Updated settings',
  'PATCH /settings': 'Updated settings',

  // Fleet
  'POST /fleet/dismissals/readiness': 'Dismissed a readiness finding',
  'POST /fleet/dismissals/networking': 'Dismissed a networking finding',
  'POST /fleet/dismissals/security': 'Dismissed a security finding',
  'DELETE /fleet/dismissals': 'Restored a dismissed finding',
  'POST /stacks/*/drift/dismissals': 'Dismissed a drift finding',
  'DELETE /stacks/*/drift/dismissals/*': 'Restored a dismissed drift finding',
  'POST /stacks/*/scan-status/rescan': 'Started a rescan of a stack',
  'POST /fleet/snapshots': 'Created fleet backup',
  'DELETE /fleet/snapshots': 'Deleted fleet backup',
  'POST /fleet/snapshots/*/restore': 'Restored fleet backup',
  'POST /fleet/snapshots/*/restore-all': 'Restored fleet backup to all stacks',
  'PUT /fleet/snapshots/*/node-mapping': 'Mapped fleet backup nodes',
  'POST /fleet/nodes/*/update': 'Triggered fleet node update',
  'POST /fleet/nodes/*/reapply-compose': 'Triggered fleet node compose reapply',
  'POST /fleet/update-all': 'Triggered fleet-wide update',
  'POST /fleet/role/reanchor': 'Re-anchored fleet replica',
  'POST /fleet/role/demote': 'Demoted fleet replica to control',

  // Cloud backup
  'PUT /cloud-backup/config': 'Updated cloud backup config',
  'POST /cloud-backup/test': 'Tested cloud backup connection',
  'POST /cloud-backup/provision': 'Provisioned Sencho Snapshot Vault',
  'POST /cloud-backup/upload': 'Uploaded snapshot to cloud',
  'POST /cloud-backup/object/*/import': 'Imported cloud snapshot',
  'POST /cloud-backup/recover': 'Recovered cloud snapshot archive',
  'DELETE /cloud-backup/object': 'Deleted cloud snapshot',

  // SSO
  'PUT /sso/config': 'Updated SSO configuration',
  'DELETE /sso/config': 'Deleted SSO configuration',
  'POST /sso/config/*/test': 'Tested SSO configuration',
  'PUT /sso/auth-mode': 'Updated authentication mode',

  // API tokens
  'POST /api-tokens': 'Created API token',
  'DELETE /api-tokens': 'Revoked API token',

  // Scheduled tasks
  'POST /scheduled-tasks/*/run': 'Triggered scheduled task',
  'POST /scheduled-tasks': 'Created scheduled task',
  'PUT /scheduled-tasks': 'Updated scheduled task',
  'DELETE /scheduled-tasks': 'Deleted scheduled task',
  'PATCH /scheduled-tasks': 'Toggled scheduled task',

  // Registries
  'POST /registries': 'Created registry credential',
  'PUT /registries': 'Updated registry credential',
  'DELETE /registries': 'Deleted registry credential',

  // Public exposure account (hub-only; the token is never in the path or summary)
  'PUT /public-exposure/account': 'Connected Cloudflare account',
  'POST /public-exposure/account/verify': 'Rechecked Cloudflare account',
  'POST /public-exposure/account/dns-check': 'Checked Cloudflare DNS write',
  'DELETE /public-exposure/account': 'Disconnected Cloudflare account',
  'PUT /public-exposure/zones/*': 'Updated public exposure zone',

  // Labels
  'POST /labels': 'Created label',
  'PUT /labels': 'Updated label',
  'DELETE /labels': 'Deleted label',
  'POST /labels/*/action': 'Executed label action',
  'PUT /stacks/*/labels': 'Updated stack labels',

  // Templates
  'POST /templates/deploy': 'Deployed template',

  // Auto-update
  'POST /auto-update/execute': 'Executed auto-update',

  // Blueprints (Federation pin)
  'PUT /blueprints/*/pin': 'Updated blueprint pin',
  'POST /blueprints/*/deployments/*/recheck': 'Rechecked a Blueprint name conflict',

  // Git source SOPS identities
  'POST /stacks/*/git-source/sops-identities': 'Generated Git source age identity',
  'POST /stacks/*/git-source/sops-identities/import': 'Imported Git source age identity',
  'POST /stacks/*/git-source/sops-identities/*/rotate': 'Rotated Git source age identity',
  'DELETE /stacks/*/git-source/sops-identities/*': 'Deleted Git source age identity',

  // Fleet secrets
  'POST /secrets': 'Created secret',
  'PATCH /secrets': 'Updated secret',
  'DELETE /secrets': 'Deleted secret',
  'POST /secrets/*/import-from-stack/preview': 'Previewed secret import',
  'POST /secrets/*/import-from-stack': 'Imported env into secret',
  'POST /secrets/*/reveal-grant': 'Authorized secret reveal',
  'POST /secrets/*/reveal': 'Revealed secret value',
  'POST /secrets/*/replace': 'Replaced secret payload',
  'POST /secrets/*/push/preview': 'Previewed secret push',
  'POST /secrets/*/push': 'Pushed secret',

  // Volume recovery points (node-local; the resource name is the point, volume
  // or operation id, never a path, a key or captured data)
  'POST /recovery/repository': 'Provisioned recovery repository',
  'POST /recovery/storage/points': 'Created a recovery point',
  'POST /recovery/storage/roots/points': 'Created a recovery point of a directory',
  'POST /recovery/points/*/verify': 'Verified recovery point',
  'POST /recovery/points/*/restore': 'Restored recovery point',
  'POST /recovery/points/*/restore/path': 'Restored one path of a recovery point',
  // The three routes of a restore over existing data (a volume or a directory) are worded by
  // `overwriteRouteSummary`, which reads the status and the body.
  'POST /recovery/operations/*/cancel': 'Cancelled recovery operation',
  'POST /recovery/locks/release': 'Released a stale recovery lock',
};

// Pre-sorted at module load: most specific patterns (by segment count) first.
const SORTED_PATTERNS = Object.entries(AUDIT_ROUTE_SUMMARIES)
  .sort((a, b) => b[0].split('/').length - a[0].split('/').length);

/** What the routes of a restore over existing data are called, by what the request did. */
const OVERWRITE_ROUTE_WORDING = {
  preview: { done: 'Previewed a restore over the existing data', not: 'Preview of a restore over the existing data' },
  overwrite: { done: 'Started a restore over the existing data', not: 'Restore over the existing data' },
  // A resolve is worded by its action, because `release_fence` accepts an
  // unproven volume and the log is how that is reviewed; it must not read like a
  // retry. An action the body does not carry (a refused request, or one a hub
  // forwarded to a remote node without reading it) gets the neutral wording.
  retry: { done: 'Retried a restore over the existing data', not: 'Retry of a restore over the existing data' },
  release_fence: { done: 'Released the fence of a restore over the existing data', not: 'Release of a restore fence' },
  resolve: { done: 'Resolved a restore over the existing data', not: 'Resolve of a restore over the existing data' },
} as const;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The three routes of a restore over existing data, worded by what the
 * request did: a preview changes nothing, an admitted overwrite has started but
 * not finished, and a request that was not served says so with its status
 * (`refused` for a 4xx, `failed` for a 5xx) instead of claiming the action. A
 * trailing slash is the same route to the router, so it is the same here. Null for
 * every other route, which uses the table above.
 */
function overwriteRouteSummary(normalized: string, statusCode: number | undefined, body: unknown): string | null {
  let wording: { done: string; not: string };
  let id: string;
  const point = /^recovery\/points\/([^/]+)\/overwrite(\/preview)?\/?$/.exec(normalized);
  const resolve = /^recovery\/restores\/([^/]+)\/resolve\/?$/.exec(normalized);
  if (point) {
    wording = point[2] ? OVERWRITE_ROUTE_WORDING.preview : OVERWRITE_ROUTE_WORDING.overwrite;
    id = point[1];
  } else if (resolve) {
    const action = body && typeof body === 'object' ? (body as { action?: unknown }).action : undefined;
    wording = action === 'retry' || action === 'release_fence'
      ? OVERWRITE_ROUTE_WORDING[action]
      : OVERWRITE_ROUTE_WORDING.resolve;
    id = resolve[1];
  } else {
    return null;
  }
  let summary = wording.done;
  if (typeof statusCode === 'number' && statusCode >= 400) {
    const verdict = statusCode >= 500 ? 'failed' : 'refused';
    summary = `${wording.not} ${verdict} (${statusCode})`;
  }
  return `${summary}: ${safeDecode(id)}`;
}

/**
 * Resolve a human-readable summary for an audit log entry.
 *
 * The routes of a restore over existing data are worded first, from the
 * status and the request body (`overwriteRouteSummary`). Every other route tries
 * wildcard patterns (most specific by segment count), then falls back to prefix
 * matching, and returns a generic method+path string if nothing matches. `body`
 * is whatever the request parsed to; it is undefined for a request a hub
 * forwarded to a remote node without reading it.
 */
export function getAuditSummary(method: string, apiPath: string, statusCode?: number, body?: unknown): string {
  const normalized = apiPath.replace(/^\//, '');
  const overwrite = method === 'POST' ? overwriteRouteSummary(normalized, statusCode, body) : null;
  if (overwrite) return overwrite;
  if (statusCode === 202 && method === 'POST' && normalized.startsWith('public-exposure/account/dns-check')) {
    return 'Cloudflare DNS write check did not finish (202)';
  }
  // Do not claim a successful action when the request was rejected, blocked,
  // or conflict-resolved. Per-user preference writes carry machine codes in
  // the response body, so the status code is the only honest signal here.
  if (typeof statusCode === 'number' && statusCode >= 400) {
    if (normalized.startsWith('user-preferences')) {
      let kind = 'Update';
      if (normalized.includes('/migrate')) kind = 'Migration';
      else if (method === 'GET') kind = 'Read';
      else if (method === 'DELETE') kind = 'Reset';
      return `${kind} of interface preferences failed (${statusCode})`;
    }
    if (normalized.startsWith('community-support/')) {
      const outcome = statusCode >= 500 ? 'failed' : 'refused';
      return `Community Support action ${outcome} (${statusCode})`;
    }
    if (method === 'POST' && normalized.startsWith('system/prune/system')) {
      if (statusCode === 409) return 'Prune blocked: plan stale';
      if (statusCode === 400) return 'Prune request rejected';
      return `Prune failed (${statusCode})`;
    }
    if (method === 'POST' && normalized.startsWith('nodes/bootstrap/')) {
      if (normalized.startsWith('nodes/bootstrap/host-key')) return `Bootstrap host key check failed (${statusCode})`;
      if (normalized.startsWith('nodes/bootstrap/preflight')) return `Bootstrap preflight failed (${statusCode})`;
      if (/^nodes\/bootstrap\/operations\/[^/]+\/retry/.test(normalized)) return `Bootstrap retry refused (${statusCode})`;
      if (/^nodes\/bootstrap\/operations\/[^/]+\/cancel/.test(normalized)) return `Bootstrap cancel refused (${statusCode})`;
      if (/^nodes\/bootstrap\/operations\/[^/]+\/release/.test(normalized)) return `Bootstrap release refused (${statusCode})`;
      if (/^nodes\/bootstrap\/operations\/[^/]+\/verify/.test(normalized)) return `Bootstrap readiness check refused (${statusCode})`;
      if (normalized.startsWith('nodes/bootstrap/operations')) return `Bootstrap plan approval refused (${statusCode})`;
    }
    if (normalized.startsWith('public-exposure/')) {
      const outcome = statusCode >= 500 ? 'failed' : 'refused';
      if (normalized.startsWith('public-exposure/account/verify')) return `Cloudflare account recheck ${outcome} (${statusCode})`;
      if (normalized.startsWith('public-exposure/account/dns-check')) return `Cloudflare DNS write check ${outcome} (${statusCode})`;
      if (normalized.startsWith('public-exposure/zones')) return `Public exposure zone update ${outcome} (${statusCode})`;
      if (method === 'DELETE') return `Cloudflare account disconnect ${outcome} (${statusCode})`;
      if (method === 'PUT') return `Cloudflare account connection ${outcome} (${statusCode})`;
    }
    if (method === 'POST' && normalized.startsWith('system/prune/plan')) {
      return `Prune plan failed (${statusCode})`;
    }
    if (method === 'POST' && normalized.startsWith('system/rotate-signing-secret')) {
      const outcome = statusCode >= 500 ? 'failed' : 'refused';
      return `Signing secret rotation ${outcome} (${statusCode})`;
    }
    if (normalized.startsWith('sealed-secrets/') && (method === 'POST' || method === 'DELETE')) {
      const outcome = statusCode >= 500 ? 'failed' : 'refused';
      return method === 'POST'
        ? `Sealed secret from the control instance ${outcome} (${statusCode})`
        : `Sealed secret removal ${outcome} (${statusCode})`;
    }
    const sealingKeyOutcome = statusCode >= 500 ? 'failed' : 'refused';
    if (method === 'POST' && /^nodes\/[^/]+\/sealing-key\/confirm\/?$/.test(normalized)) {
      return `Node sealing key confirmation ${sealingKeyOutcome} (${statusCode})`;
    }
    if (method === 'DELETE' && /^nodes\/[^/]+\/sealing-key\/?$/.test(normalized)) {
      return `Node sealing key pin reset ${sealingKeyOutcome} (${statusCode})`;
    }
  }
  const normalizedSegments = normalized.split('/');

  for (const [pattern, summary] of SORTED_PATTERNS) {
    const spaceIdx = pattern.indexOf(' ');
    const pMethod = pattern.slice(0, spaceIdx);
    const pPath = pattern.slice(spaceIdx + 1).replace(/^\//, '');
    if (method !== pMethod) continue;

    const patternSegments = pPath.split('/');
    const hasWildcard = patternSegments.includes('*');

    if (hasWildcard) {
      // Wildcard matching: pattern segments must not exceed actual segments
      if (patternSegments.length > normalizedSegments.length) continue;
      let match = true;
      let resourceName = '';
      for (let i = 0; i < patternSegments.length; i++) {
        if (patternSegments[i] === '*') {
          resourceName = resourceName || normalizedSegments[i];
        } else if (patternSegments[i] !== normalizedSegments[i]) {
          match = false;
          break;
        }
      }
      if (match) {
        return resourceName ? `${summary}: ${decodeURIComponent(resourceName)}` : summary;
      }
    } else {
      // Prefix matching (original behavior)
      if (normalized.startsWith(pPath)) {
        const rest = normalized.slice(pPath.length).replace(/^\//, '');
        const resourceName = rest.split('/')[0];
        return resourceName ? `${summary}: ${decodeURIComponent(resourceName)}` : summary;
      }
    }
  }
  return `${method} /api/${normalized}`;
}
