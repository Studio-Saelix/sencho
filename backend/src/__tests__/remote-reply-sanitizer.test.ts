import { describe, expect, it } from 'vitest';
import { sanitizeReasonText, sanitizeRemoteReply } from '../helpers/remoteReply';

describe('remote reply sanitizer', () => {
  it.each([
    '/srv/private/compose/stack/.env',
    '/home/operator/compose/stack/compose.yaml',
    'ENOENT: no such file or directory, open "/var/lib/compose/stack/.env"',
    '\\\\fileserver\\share\\compose\\.env',
    'file:///srv/private/compose/stack/.env',
    'C:\\compose\\stack\\.env',
    'C:/compose/stack/.env',
    '../secrets/compose/.env',
  ])('strips a host path form: %s', value => {
    const safe = sanitizeReasonText(value);
    expect(safe).not.toContain(value);
    expect(safe).toContain('[path]');
  });

  it('keeps the actionable sentence around a stripped path', () => {
    const safe = sanitizeReasonText(
      'Sencho could not read the env file "/srv/private/compose/stack/.env" the way Docker Compose does.',
    );
    expect(safe).toContain('could not read the env file');
    expect(safe).not.toContain('/srv/private');
  });

  it.each([
    ['open /home/alice/stacks/web/.env: no such file', 'alice/stacks/web/.env'],
    ['open /Users/alice/stacks/web/.env: no such file', 'alice/stacks/web/.env'],
    ['open C:\\Users\\alice\\stacks\\web\\.env: no such file', 'alice\\stacks\\web\\.env'],
    ['open file:///home/alice/stacks/web/.env: no such file', 'alice/stacks/web/.env'],
  ])('replaces the whole unquoted host path and keeps the tail: %s', (raw, privateTail) => {
    const safe = sanitizeReasonText(raw);
    expect(safe).toBe('open [path]: no such file');
    expect(safe).not.toContain(privateTail);
  });

  it('keeps a legitimate refused-start message instead of rewriting it', () => {
    const raw = 'Stack "web" was refused by Compose: service "api" could not start because its port is already allocated.';
    expect(sanitizeReasonText(raw)).toBe(raw);
    expect(sanitizeReasonText(raw)).not.toContain('image update check');
  });

  it('keeps a long but safe message instead of replacing it', () => {
    const raw = `Compose refused the stack: ${'the requested container name is already in use. '.repeat(20)}`.trim();
    expect(sanitizeReasonText(raw)).toBe(raw);
  });

  it('leaves a registry request path and an ordinary image reference alone', () => {
    expect(sanitizeReasonText('Registry GET /v2/library/nginx/manifests/latest failed: 401'))
      .toBe('Registry GET /v2/library/nginx/manifests/latest failed: 401');
    expect(sanitizeReasonText('ghcr.io/acme/api:v1 is unavailable'))
      .toBe('ghcr.io/acme/api:v1 is unavailable');
  });

  it('redacts credentials while keeping the message', () => {
    const safe = sanitizeReasonText('Pull failed for https://user:secret@registry.example.com/v2/app');
    expect(safe).not.toContain('secret');
    expect(safe).toContain('Pull failed for');
  });

  it('walks every string in a reply, including nested and array fields', () => {
    const reply = {
      detail: { lastError: 'Read "/srv/private/compose/a/.env" failed' },
      services: [{ service: 'app', lastError: 'Read "/home/ops/compose/b/.env" failed' }],
      warning: 'Compose refused to start.',
    };
    sanitizeRemoteReply(reply);
    const text = JSON.stringify(reply);
    expect(text).not.toContain('/srv/private');
    expect(text).not.toContain('/home/ops');
    expect(reply.warning).toBe('Compose refused to start.');
    expect(text).toContain('[path]');
  });
});
