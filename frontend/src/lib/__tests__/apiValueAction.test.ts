import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { apiFetch } from '../api';

function response(status = 200): Response {
  return new Response('{}', { status });
}

let listener: () => void;

beforeEach(() => {
  listener = vi.fn();
  window.addEventListener('sencho:value-action', listener);
});

afterEach(() => {
  window.removeEventListener('sencho:value-action', listener);
  vi.unstubAllGlobals();
});

describe('apiFetch value-action signal', () => {
  it('dispatches after a successful milestone POST', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('/stacks/web/deploy', { method: 'POST' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('dispatches after every supported milestone path', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200)));
    const paths = [
      '/stacks/web/update',
      '/stacks/web/rollback',
      '/stacks/web/backup',
      '/stacks/web/services/api/update',
      '/blueprints/edge/apply',
      '/blueprints/apply-local',
      '/auto-update/execute',
      '/auto-update/execute-checked',
      '/gitops/applications/billing/rollout/authorize',
      '/nodes',
    ];

    for (const path of paths) {
      await apiFetch(path, { method: 'POST' });
    }

    expect(listener).toHaveBeenCalledTimes(paths.length);
  });

  it('does not dispatch for reads, non-milestone writes or campaign actions', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200)));

    await apiFetch('/stacks/web/deploy');
    await apiFetch('/stacks/web/deploy', { method: 'GET' });
    await apiFetch('/stacks/web', { method: 'POST' });
    await apiFetch('/community-support/open-repo', { method: 'POST' });
    await apiFetch('/community-support/self-report', { method: 'POST' });

    expect(listener).not.toHaveBeenCalled();
  });

  it('does not dispatch when the milestone POST is not a 2xx response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(500)));

    await apiFetch('/stacks/web/deploy', { method: 'POST' });

    expect(listener).not.toHaveBeenCalled();
  });
});
