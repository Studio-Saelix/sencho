/**
 * The route set a node gates with `requireUserSession`. The hub fails closed on
 * exactly these routes when a node does not enforce operator sessions, and
 * leaves every other route (reads included) alone.
 */
import { describe, expect, it } from 'vitest';
import {
  isOperatorSessionAdminRoute,
  operatorSessionsCacheKey,
  operatorSessionsRefusalMessage,
} from '../helpers/operatorSessionRoutes';
import {
  ADMIN_ROUTE_TABLE,
  adminRouteFor,
  PERSON_ONLY_ADMIN_ROUTES,
  SESSION_GATED_ADMIN_ROUTES,
  type AdminRouteReason,
} from '../services/operatorAssertion/sessionGatedAdminRoutes';

describe('isOperatorSessionAdminRoute', () => {
  it('matches the node-local settings writes', () => {
    expect(isOperatorSessionAdminRoute('POST', '/settings')).toBe(true);
    expect(isOperatorSessionAdminRoute('PATCH', '/settings')).toBe(true);
    expect(isOperatorSessionAdminRoute('POST', '/settings/')).toBe(true);
    expect(isOperatorSessionAdminRoute('POST', '/SETTINGS')).toBe(true);
    expect(isOperatorSessionAdminRoute('GET', '/settings')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/git-sources/polling')).toBe(false);
  });

  it('matches every users route, including the reads', () => {
    expect(isOperatorSessionAdminRoute('GET', '/users')).toBe(true);
    expect(isOperatorSessionAdminRoute('GET', '/users/7/roles')).toBe(true);
    expect(isOperatorSessionAdminRoute('POST', '/users/7/mfa/reset')).toBe(true);
    expect(isOperatorSessionAdminRoute('DELETE', '/users/7/roles/3')).toBe(true);
    expect(isOperatorSessionAdminRoute('GET', '/users-extra')).toBe(false);
  });

  it('matches maintenance mutations but leaves plan, estimate and reads alone', () => {
    for (const path of [
      '/system/prune/orphans',
      '/system/prune/system',
      '/system/images/delete',
      '/system/rollback/generations/9/release',
      '/system/volumes/delete',
      '/system/networks/delete',
      '/system/networks',
      '/system/networks/',
    ]) {
      expect(isOperatorSessionAdminRoute('POST', path), path).toBe(true);
    }

    expect(isOperatorSessionAdminRoute('POST', '/system/prune/plan')).toBe(false);
    expect(isOperatorSessionAdminRoute('POST', '/system/prune/estimate')).toBe(false);
    expect(isOperatorSessionAdminRoute('POST', '/system/internal/prune/system')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/system/orphans')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/system/resources')).toBe(false);
    expect(isOperatorSessionAdminRoute('POST', '/system/console-token')).toBe(false);
  });

  it('matches diagnostics and the environment report, and nothing else', () => {
    expect(isOperatorSessionAdminRoute('GET', '/diagnostics')).toBe(true);
    expect(isOperatorSessionAdminRoute('GET', '/diagnostics/')).toBe(true);
    expect(isOperatorSessionAdminRoute('HEAD', '/diagnostics')).toBe(true);
    expect(isOperatorSessionAdminRoute('GET', '/diagnostics/environment')).toBe(true);
    expect(isOperatorSessionAdminRoute('POST', '/diagnostics/environment')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/diagnostics/extra')).toBe(false);
  });

  it('matches the destructive recovery routes and leaves the deliberate reads alone', () => {
    for (const [method, path] of [
      ['POST', '/recovery/repository'],
      ['POST', '/recovery/repository/check'],
      ['PUT', '/recovery/settings'],
      ['POST', '/recovery/retention/execute'],
      ['POST', '/recovery/storage/points'],
      ['POST', '/recovery/storage/roots/points'],
      ['POST', '/recovery/points/5b1c/restore'],
      ['POST', '/recovery/points/5b1c/restore/path'],
      ['GET', '/recovery/points/5b1c/download'],
      ['POST', '/recovery/points/5b1c/overwrite'],
      ['POST', '/recovery/restores/3f4a/resolve'],
      ['POST', '/recovery/operations/8f5f/cancel'],
      ['POST', '/recovery/locks/release'],
    ]) {
      expect(isOperatorSessionAdminRoute(method, path), `${method} ${path}`).toBe(true);
    }

    // The preview is read-only and browse returns metadata and paths, not
    // contents, so both keep the existing permission. A token can browse but
    // cannot download or restore.
    expect(isOperatorSessionAdminRoute('POST', '/recovery/points/5b1c/overwrite/preview')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/recovery/points/5b1c/browse')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/recovery/repository')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/recovery/storage/abc/points')).toBe(false);
    expect(isOperatorSessionAdminRoute('POST', '/recovery/points/5b1c/verify')).toBe(false);
  });

  it('matches security policy writes but not scans or status reads', () => {
    for (const [method, path] of [
      ['PUT', '/security/trivy-auto-update'],
      ['PUT', '/security/cve-intel-enabled'],
      ['PUT', '/security/deploy-block-honor-suppressions'],
      ['PUT', '/security/evidence-policy'],
      ['PUT', '/security/pre-deploy-scan-advisory'],
      ['POST', '/security/policies'],
      ['PUT', '/security/policies/7'],
      ['DELETE', '/security/policies/7'],
      ['POST', '/security/suppressions'],
      ['PUT', '/security/suppressions/7'],
      ['DELETE', '/security/suppressions/7'],
      ['POST', '/security/misconfig-acks'],
      ['PUT', '/security/misconfig-acks/7'],
      ['DELETE', '/security/misconfig-acks/7'],
      ['POST', '/security/trivy-install'],
      ['DELETE', '/security/trivy-install'],
      ['POST', '/security/trivy-update'],
    ]) {
      expect(isOperatorSessionAdminRoute(method, path), `${method} ${path}`).toBe(true);
    }

    expect(isOperatorSessionAdminRoute('GET', '/security/policies')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/security/suppressions')).toBe(false);
    expect(isOperatorSessionAdminRoute('POST', '/security/scan')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/security/trivy-status')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/security/trivy-update-check')).toBe(false);

    // The allow side is pinned explicitly, not left implicit.
    for (const path of [
      '/security/policies',
      '/security/scans',
      '/security/scans/42',
      '/security/scans/42/sarif',
      '/security/vex/export',
    ]) {
      expect(adminRouteFor('GET', path)?.decision, path).toBe('existing-permission');
    }
  });

  it('keeps the literal table and the classifier in agreement, with one entry per route', () => {
    const keys = new Set<string>();
    for (const entry of ADMIN_ROUTE_TABLE) {
      const key = `${entry.method} ${entry.path}`;
      expect(keys.has(key), `duplicate table entry ${key}`).toBe(false);
      keys.add(key);
      expect(isOperatorSessionAdminRoute(entry.method, entry.path), key)
        .toBe(entry.decision === 'gated');
      if (entry.decision === 'gated') {
        expect(entry.guard, key).toBeDefined();
        // Every gated entry states its credential side explicitly; none may
        // rely on an absent field reading as the permissive side.
        expect(['person-only', 'person-or-granted-token'], key).toContain(entry.credential);
        const reasons: AdminRouteReason[] = [
          'destroys-recovery-data', 'exports-customer-data', 'recovery-custody',
          'in-flight-restore-control', 'security-posture', 'instance-local',
          'ordinary-maintenance',
        ];
        expect(reasons, key).toContain(entry.reason);
      } else {
        expect(entry.guard, key).toBeUndefined();
        expect(entry.credential, key).toBeUndefined();
        // An existing-permission row carries no reason, except the two
        // scan-result exports the header names as the deliberate exception.
        if (entry.reason !== undefined) {
          const exportException = entry.reason === 'exports-customer-data'
            && (entry.path === '/security/scans/:scanId/sarif' || entry.path === '/security/vex/export');
          expect(exportException, `${key} carries unexpected reason ${entry.reason}`).toBe(true);
        }
      }
    }
    expect(SESSION_GATED_ADMIN_ROUTES.every((entry) => entry.decision === 'gated')).toBe(true);
    expect(PERSON_ONLY_ADMIN_ROUTES.every((entry) => entry.credential === 'person-only')).toBe(true);
  });

  it('gives every gated row exactly one reason and no route outside the table one', () => {
    const reasons: AdminRouteReason[] = [
      'destroys-recovery-data', 'exports-customer-data', 'recovery-custody',
      'in-flight-restore-control', 'security-posture', 'instance-local',
      'ordinary-maintenance',
    ];
    const gated = ADMIN_ROUTE_TABLE.filter((entry) => entry.decision === 'gated');
    expect(gated.length).toBe(SESSION_GATED_ADMIN_ROUTES.length);
    for (const entry of gated) {
      const key = `${entry.method} ${entry.path}`;
      expect(Object.prototype.hasOwnProperty.call(entry, 'reason'), key).toBe(true);
      expect(reasons, key).toContain(entry.reason);
      expect(typeof entry.reason, key).toBe('string');
    }

    // The two scan-result exports carry the export reason while staying on the
    // existing permission, as the header exception says.
    expect(adminRouteFor('GET', '/security/scans/42/sarif')?.reason).toBe('exports-customer-data');
    expect(adminRouteFor('GET', '/security/vex/export')?.reason).toBe('exports-customer-data');

    // A route outside the table classifies to no entry, so it has no reason.
    for (const [method, path] of [
      ['GET', '/settings'],
      ['GET', '/system/prune/plan'],
      ['POST', '/stacks'],
      ['GET', '/diagnostics/extra'],
      ['GET', '/users-extra'],
    ]) {
      expect(adminRouteFor(method, path), `${method} ${path}`).toBeUndefined();
    }
  });

  it('classifies destructive recovery, security and egress as person-only', () => {
    for (const entry of SESSION_GATED_ADMIN_ROUTES) {
      const granted = entry.guard === 'user-session'
        && (entry.path === '/settings'
          || entry.path.startsWith('/system/')
          || entry.path === '/diagnostics'
          || entry.path === '/diagnostics/environment');
      expect(entry.credential, `${entry.method} ${entry.path}`)
        .toBe(granted ? 'person-or-granted-token' : 'person-only');
    }
    // The three scanner routes the release audit named are in the table now.
    for (const [method, path] of [
      ['POST', '/security/trivy-install'],
      ['DELETE', '/security/trivy-install'],
      ['POST', '/security/trivy-update'],
    ]) {
      expect(PERSON_ONLY_ADMIN_ROUTES.some((entry) => entry.method === method && entry.path === path), `${method} ${path}`)
        .toBe(true);
    }
  });

  it('leaves stack, container, fleet and volume reads alone', () => {
    expect(isOperatorSessionAdminRoute('GET', '/stacks')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/containers')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/fleet/overview')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/volumes')).toBe(false);
  });

  it('leaves hub-only endpoints and hub-local node routes alone', () => {
    expect(isOperatorSessionAdminRoute('GET', '/secrets')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/api-tokens')).toBe(false);
    expect(isOperatorSessionAdminRoute('POST', '/nodes')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/nodes/12/meta')).toBe(false);
  });

  it('normalizes repeated slashes and dot segments before matching', () => {
    expect(isOperatorSessionAdminRoute('POST', '/users/../settings')).toBe(true);
    expect(isOperatorSessionAdminRoute('POST', '//settings')).toBe(true);
    expect(isOperatorSessionAdminRoute('POST', '/system/./prune//system')).toBe(true);
    expect(isOperatorSessionAdminRoute('GET', '/users/../stacks')).toBe(false);
    expect(isOperatorSessionAdminRoute('GET', '/diagnostics/../users')).toBe(true);
  });

  it('offers the node UI only to a proxy-mode node', () => {
    const proxy = operatorSessionsRefusalMessage('edge-1', 'proxy');
    expect(proxy).toContain('edge-1');
    expect(proxy).toContain("node's own UI");
    const pilot = operatorSessionsRefusalMessage('pilot-1', 'pilot_agent');
    expect(pilot).toContain('pilot-1');
    expect(pilot).toMatch(/upgrade/i);
    expect(pilot).not.toContain('own UI');
  });

  it('keys the capability cache by target without the credential', () => {
    const base = { apiUrl: 'http://127.0.0.1:1852', trustedLoopback: false };
    const key = operatorSessionsCacheKey(7, base);
    expect(key).toContain('operator-sessions:7:');
    expect(operatorSessionsCacheKey(7, { ...base, apiUrl: 'http://127.0.0.1:1853' })).not.toBe(key);
    expect(operatorSessionsCacheKey(7, { ...base, trustedLoopback: true })).not.toBe(key);
    expect(operatorSessionsCacheKey(8, base)).not.toBe(key);
    // The credential is not part of the target identity: /api/meta is public,
    // so a changed credential alone must keep the same key.
    const withOtherCredential = { ...base, apiToken: 'other-credential' };
    expect(operatorSessionsCacheKey(7, withOtherCredential)).toBe(key);
    expect(key).not.toContain('other-credential');
  });
});
