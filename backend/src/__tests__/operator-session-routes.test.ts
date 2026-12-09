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
