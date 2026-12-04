import { describe, expect, it } from 'vitest';
import { CLIENT_SAFE_LAST_ERROR, clientSafeLastError, clientSafeText } from '../helpers/clientSafeReason';

describe('clientSafeLastError', () => {
  it.each([
    '/srv/private/compose/stack/.env',
    '/home/operator/compose/stack/compose.yaml',
    'ENOENT: no such file or directory, open "/var/lib/compose/stack/.env"',
    '\\\\fileserver\\share\\compose\\.env',
    'file:///srv/private/compose/stack/.env',
    'C:\\compose\\stack\\.env',
    'C:/compose/stack/.env',
  ])('replaces a host path form: %s', value => {
    expect(clientSafeLastError(value)).toBe(CLIENT_SAFE_LAST_ERROR);
  });

  it('leaves ordinary slash-leading request text alone', () => {
    const value = 'Registry GET /v2/library/nginx/manifests/latest failed: 401';
    expect(clientSafeLastError(value)).toBe(value);
  });

  it('applies the same rule to an arbitrary message string', () => {
    expect(clientSafeText('Update completed')).toBe('Update completed');
    expect(clientSafeText('   ')).toBe('   ');
    expect(clientSafeText('Update finished. /srv/private/compose/update/.env'))
      .toBe(CLIENT_SAFE_LAST_ERROR);
  });

  it('leaves a bounded safe reason unchanged and trims it', () => {
    const value = '  Registry unreachable for ghcr.io/acme/api:v1  ';
    expect(clientSafeLastError(value)).toBe(value.trim());
  });

  it('replaces an overlong reason and an empty one becomes null', () => {
    expect(clientSafeLastError('x'.repeat(401))).toBe(CLIENT_SAFE_LAST_ERROR);
    expect(clientSafeLastError('')).toBeNull();
    expect(clientSafeLastError(null)).toBeNull();
  });
});
