/**
 * The containers a rollback sets aside when the version it restores runs under
 * another Compose project: what is refused, what is put back, and that a
 * decrypted name never reaches a message or a log.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const docker = {
  listProjectMembers: vi.fn(),
  assertNoDockerEndpointContainers: vi.fn(),
  renameContainer: vi.fn(),
  stopContainer: vi.fn(),
  startContainer: vi.fn(),
  removeContainers: vi.fn(),
};
vi.mock('../services/DockerController', () => ({ default: { getInstance: () => docker } }));
vi.mock('../services/ComposeService', () => ({
  ComposeProjectClaimError: class ComposeProjectClaimError extends Error { readonly code = 'project_claim_conflict'; },
}));

import { ReplacedProject } from '../services/recoveryReplacedProject';

const member = (id: string, project: string, over: Record<string, unknown> = {}) =>
  ({ id, name: `${project}-web-1`, fixedName: false, live: true, project, own: true, ...over });
const replaced = (current: string | null) => new ReplacedProject(1, 'app', current, 'abc123');

describe('ReplacedProject', () => {
  beforeEach(() => {
    for (const fn of Object.values(docker)) fn.mockReset().mockResolvedValue(undefined);
    docker.removeContainers.mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('touches nothing when both versions select the same project', async () => {
    const project = replaced('app');
    await project.stepAside('app');
    expect(docker.listProjectMembers).not.toHaveBeenCalled();
    expect(await project.putBack()).toBeNull();
    await project.remove();
    expect(docker.removeContainers).not.toHaveBeenCalled();
  });

  it('stops, then removes, only the current project of this stack', async () => {
    docker.listProjectMembers.mockResolvedValue([
      member('new-1', 'two'), member('other-1', 'staging'), member('else-1', 'elsewhere', { own: false }),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    expect(docker.stopContainer.mock.calls.map(([id]) => id)).toEqual(['new-1']);
    await project.remove();
    expect(docker.removeContainers).toHaveBeenCalledWith(['new-1']);
  });

  it('replaces what the capture recorded under an earlier project, and only that', async () => {
    docker.listProjectMembers.mockResolvedValue([
      member('new-1', 'two'), member('old-1', 'one'), member('old-2', 'one', { own: false }), member('older-1', 'zero'),
    ]);
    const project = new ReplacedProject(1, 'app', 'two', 'abc123', new Set(['old-1', 'old-2', 'new-1']));
    await project.stepAside('two');
    expect(docker.stopContainer.mock.calls.map(([id]) => id)).toEqual(['old-1']);
    expect(await project.putBack()).toContain('started again');
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['old-1']);
    expect(docker.removeContainers).not.toHaveBeenCalled();
  });

  it('refuses, by container id only, when a container of the current project may not be this stack\'s', async () => {
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'secretname'), member('foreign-1', 'secretname', { own: false })]);
    const refusal = await replaced('secretname').stepAside('one').catch((error: Error) => error);
    expect(refusal).toMatchObject({ code: 'project_claim_conflict' });
    expect((refusal as Error).message).toContain('foreign-1');
    expect((refusal as Error).message).not.toContain('secretname');
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  it('refuses when the current project cannot be read and this stack runs under another one', async () => {
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'two')]);
    await expect(replaced(null).stepAside('one')).rejects.toMatchObject({ code: 'project_claim_conflict' });
    docker.listProjectMembers.mockResolvedValue([member('old-1', 'one'), member('else-1', 'two', { own: false })]);
    await expect(replaced(null).stepAside('one')).resolves.toBeUndefined();
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  it('checks the Docker endpoint before stopping anything', async () => {
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'two')]);
    docker.assertNoDockerEndpointContainers.mockRejectedValue(new Error('carries the Docker connection'));
    await expect(replaced('two').stepAside('one')).rejects.toThrow('carries the Docker connection');
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  it('removes what a failed rollback created, then restores names and starts what ran', async () => {
    docker.listProjectMembers.mockResolvedValueOnce([
      member('new-1', 'two', { name: 'two-fixed', fixedName: true }), member('new-2', 'two', { live: false }),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    expect(docker.renameContainer).toHaveBeenCalledWith('new-1', 'two-fixed-replaced-abc123');

    docker.listProjectMembers.mockResolvedValueOnce([member('old-1', 'one'), member('new-1', 'two')]);
    expect(await project.putBack()).toContain('started again');
    expect(docker.removeContainers).toHaveBeenCalledWith(['old-1']);
    expect(docker.renameContainer).toHaveBeenLastCalledWith('new-1', 'two-fixed');
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['new-1']);
  });

  it('keeps a previous version that already ran when the rollback fails', async () => {
    docker.listProjectMembers.mockResolvedValue([member('old-1', 'one'), member('new-1', 'two')]);
    const project = replaced('two');
    await project.stepAside('one');
    await project.putBack();
    expect(docker.removeContainers).not.toHaveBeenCalled();
    expect(docker.startContainer).toHaveBeenCalledWith('new-1');
  });

  it('keeps a decrypted project name out of Docker errors, on the way in and back', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const quoting = Object.assign(new Error('container name "/secretname-web-1" is in use'), { statusCode: 409 });
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'secretname')]);
    docker.stopContainer.mockRejectedValue(quoting);
    docker.startContainer.mockRejectedValue(quoting);
    const project = replaced('secretname');
    await expect(project.stepAside('one')).rejects.toThrow('Docker could not stop container new-1 (status 409)');
    expect(await project.putBack()).toContain('could not be started again (container ids: new-1)');
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secretname');
  });
});
