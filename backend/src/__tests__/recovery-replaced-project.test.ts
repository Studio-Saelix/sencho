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
  getContainerRun: vi.fn(),
  disableContainerRestart: vi.fn(),
};
vi.mock('../services/DockerController', () => ({ default: { getInstance: () => docker } }));
vi.mock('../services/ComposeService', () => ({
  ComposeProjectClaimError: class ComposeProjectClaimError extends Error { readonly code = 'project_claim_conflict'; },
}));
const deployed = vi.hoisted(() => ({ verdict: 'replace', last: undefined as string | undefined, restored: [] as string[] }));
vi.mock('../services/recoveryEarlierProject', () => ({
  replacementVerdict: () => deployed.verdict,
  lastDeployedProject: () => deployed.last,
  projectFingerprint: (_stack: string, project: string) => project,
  restoreLastDeployedProject: (_node: number, _stack: string, project: string) => { deployed.restored.push(project); },
}));

import { incompleteRollbackNote, rollbackNote } from '../helpers/rollbackNote';
import { LEFT_RUNNING, ReplacedProject } from '../services/recoveryReplacedProject';

const member = (id: string, project: string, over: Record<string, unknown> = {}) =>
  ({ id, name: `${project}-web-1`, fixedName: false, live: true, project, service: 'web', number: '1', own: true, ...over });
const replaced = (
  current: string | null, verdict: 'replace' | 'keep' | 'unknown' = 'replace', last: string | undefined = current ?? undefined,
) => {
  Object.assign(deployed, { verdict, last, restored: [] });
  return new ReplacedProject(1, 'app', current, '[]');
};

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
    docker.listProjectMembers.mockResolvedValue([member('web-1', 'app'), member('web-2', 'app', { live: false })]);
    expect(await project.putBack(true)).toBeNull();
    await project.remove();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.removeContainers).not.toHaveBeenCalled();
  });

  it('stops, then removes, only the project this stack was deployed under last', async () => {
    docker.listProjectMembers.mockResolvedValue([
      member('new-1', 'two'), member('other-1', 'staging'), member('else-1', 'elsewhere', { own: false }),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    expect(docker.stopContainer.mock.calls.map(([id]) => id)).toEqual(['new-1']);
    await project.remove();
    expect(docker.removeContainers).toHaveBeenCalledWith(['new-1']);
  });

  it('leaves a project running that the last deploy did not start, and says so', async () => {
    docker.listProjectMembers.mockResolvedValue([
      member('new-1', 'two'), member('kept-1', 'one'), member('kept-2', 'one', { live: false }), member('else-1', 'one', { own: false }),
    ]);
    const project = replaced('one', 'keep');
    await project.stepAside('two');
    const note = `${LEFT_RUNNING} (container ids: kept-1). If nobody needs them, stop or remove them on the host.`;
    expect(await project.leftRunningNote(false)).toBe(note);
    // What ran in the restored project before is the other version again.
    expect(await project.putBack()).toBe(note.replace('kept-1', 'new-1, kept-1'));
    expect(project.changedContainers).toBe(false);
    await project.remove();
    for (const fn of [docker.stopContainer, docker.renameContainer, docker.removeContainers]) expect(fn).not.toHaveBeenCalled();
  });

  it('removes what a failed rollback created beside a project it left running', async () => {
    docker.listProjectMembers.mockResolvedValueOnce([member('kept-1', 'two')]);
    const project = replaced('two', 'keep');
    await project.stepAside('one');
    docker.listProjectMembers.mockResolvedValue([member('kept-1', 'two'), member('made-1', 'one')]);
    expect(await project.putBack()).toContain(LEFT_RUNNING);
    expect(docker.removeContainers.mock.calls).toEqual([[['made-1']]]);
  });

  it('refuses when nothing says whether the last deploy started the running containers', async () => {
    docker.listProjectMembers.mockResolvedValue([member('1a2b3c4d5e6f', 'two'), member('b'.repeat(12), 'two', { live: false })]);
    const project = replaced('two', 'unknown');
    const refusal = await project.stepAside('one').catch((error: Error) => error) as Error;
    expect(refusal).toMatchObject({ code: 'ROLLBACK_PROHIBITED' });
    expect(refusal.message).toContain('(container ids: 1a2b3c4d5e6f). Nothing was changed. If nobody needs them, stop them, with Stop on the stack or on the host, then');
    expect(await project.putBack()).toBeNull();
    expect(rollbackNote({ code: 'ROLLBACK_PROHIBITED', error: refusal.message }, true)).toContain('Nothing was changed');

    // A stopped container still holds a fixed name that the previous version can need.
    docker.listProjectMembers.mockResolvedValue([member('1a2b3c4d5e6f', 'two', { fixedName: true })]);
    const named = await replaced('two', 'unknown').stepAside('one').catch((error: Error) => error) as Error;
    expect(named.message).toContain('remove them on the host, then roll back again.');
    expect(rollbackNote({ code: 'ROLLBACK_PROHIBITED', error: named.message }, true)).toContain('Nothing was changed');

    docker.listProjectMembers.mockResolvedValue([member('new-1', 'two', { live: false })]);
    await expect(replaced('two', 'unknown').stepAside('one')).resolves.toBeUndefined();
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  describe('when the previous version passed the check', () => {
    const KEPT = 'Sencho kept the stopped containers of the replaced version, because ';
    const RESTARTED = 'a container of the previous version restarted or stopped shortly after the start';
    const UNCHECKED = 'it could not check whether the previous version keeps running';
    const running = (over: Record<string, unknown> = {}) => ({ restarts: 2, running: true, endedWell: false, ...over });
    /** The first restored container is now like this. */
    const oldIs = (run: Record<string, unknown> | null) => () => docker.getContainerRun
      .mockImplementation(async (id: string) => (id === 'old-1' ? run : running()));
    const restored = [member('old-1', 'one'), member('old-db', 'one', { service: 'db' })];
    const current = [member('new-1', 'two', { name: 'fixed', fixedName: true }), member('new-db', 'two', { service: 'db', name: 'two-db-1' })];

    /** `after` changes what Docker answers once the check has passed. */
    async function secondLook(after: () => void): Promise<{ project: ReplacedProject; answer: string | null }> {
      vi.useFakeTimers();
      try {
        docker.listProjectMembers.mockResolvedValue([...restored, ...current]);
        docker.getContainerRun.mockResolvedValue(running());
        const project = replaced('two');
        await project.stepAside('one');
        await project.notePassedCheck();
        after();
        const looked = project.removeUnlessRestarting();
        await vi.advanceTimersByTimeAsync(5_000);
        return { project, answer: await looked };
      } finally {
        vi.useRealTimers();
      }
    }

    it('removes the replaced version when nothing restarted since, whatever restarted before', async () => {
      expect((await secondLook(() => undefined)).answer).toBeNull();
      expect(docker.removeContainers.mock.calls).toEqual([[['new-1', 'new-db']]]);
    });

    it('removes it when a one-shot job of the previous version has ended normally', async () => {
      expect((await secondLook(oldIs(running({ running: false, endedWell: true })))).answer).toBeNull();
      expect(docker.removeContainers).toHaveBeenCalledOnce();
    });

    it('marks it before the wait, so that it stays recognizable when Sencho stops during it', async () => {
      vi.useFakeTimers();
      try {
        docker.listProjectMembers.mockResolvedValue(current);
        const project = replaced('two');
        await project.stepAside('one');
        void project.setAside();
        await vi.advanceTimersByTimeAsync(0);
        expect(docker.renameContainer).toHaveBeenCalledTimes(2);
        expect(docker.disableContainerRestart.mock.calls).toEqual([['new-1'], ['new-db']]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['a container restarted', RESTARTED, oldIs(running({ restarts: 3 }))],
      ['a container that restarts ends without an error each time', RESTARTED, oldIs(running({ restarts: 3, running: false, endedWell: true }))],
      ['a container stopped with an error', RESTARTED, oldIs(running({ running: false }))],
      ['a container is gone', RESTARTED, oldIs(null)],
      ['a container cannot be read', UNCHECKED, () => docker.getContainerRun.mockRejectedValue(new Error('no answer'))],
    ])('keeps it, stopped and set aside, when %s', async (_what, why, after) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { project, answer } = await secondLook(after);
      expect(answer).toBe(`${KEPT}${why} (kept container ids: new-1, new-db). If the previous version does not work, `
        + 'stop it first, then deploy the replaced version again. If it works, remove the kept containers on the host. '
        + 'Until they are gone, Sencho does not delete the stack and can refuse to take it down with its volumes.');
      expect(docker.disableContainerRestart.mock.calls).toEqual([['new-1'], ['new-db']]);
      expect(docker.removeContainers).not.toHaveBeenCalled();
      expect(docker.startContainer).not.toHaveBeenCalled();
      expect(docker.renameContainer.mock.calls).toEqual([['new-1', 'fixed-replaced-new-1'], ['new-db', 'two-db-1-replaced-new-db']]);
      expect(incompleteRollbackNote(answer!)).toBe(`The rollback is incomplete. ${KEPT}${why}.`);
      expect(project.changedContainers).toBe(true);
    });

    it('keeps it when the first check could not be noted', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      docker.listProjectMembers.mockResolvedValueOnce(current).mockRejectedValueOnce(new Error('no answer'));
      const project = replaced('two');
      await project.stepAside('one');
      await project.notePassedCheck();
      docker.listProjectMembers.mockResolvedValue([...restored, ...current]);
      vi.useFakeTimers();
      try {
        const looked = project.removeUnlessRestarting();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await looked).toContain(UNCHECKED);
      } finally {
        vi.useRealTimers();
      }
      expect(docker.removeContainers).not.toHaveBeenCalled();
    });

    it('does not wait when no container was replaced', async () => {
      const project = replaced('app');
      await project.stepAside('app');
      await project.notePassedCheck();
      expect(await project.removeUnlessRestarting()).toBeNull();
      expect(docker.listProjectMembers).not.toHaveBeenCalled();
    });
  });

  it('says in a stored note that containers were left running', () => {
    expect(incompleteRollbackNote(`${LEFT_RUNNING} (container ids: kept-1).`))
      .toBe('The rollback is incomplete. Containers from this stack\'s folder still run under another project name.');
  });

  it('refuses, by container id only, when a container of the project deployed last may not be this stack\'s', async () => {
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
    expect(docker.renameContainer).toHaveBeenCalledWith('new-1', 'two-fixed-replaced-new-1');
    // Cut short while it stops, the container keeps the name that Start looks for.
    expect(docker.stopContainer.mock.invocationCallOrder[0]).toBeLessThan(docker.renameContainer.mock.invocationCallOrder[0]);

    docker.listProjectMembers.mockResolvedValueOnce([member('old-1', 'one'), member('new-1', 'two')])
      .mockResolvedValue([member('new-1', 'two')]);
    expect(await project.putBack()).toBe(
      'The containers that the rollback had stopped were started again. Sencho did not check that they keep running.',
    );
    expect(docker.removeContainers).toHaveBeenCalledWith(['old-1']);
    expect(docker.renameContainer).toHaveBeenLastCalledWith('new-1', 'two-fixed');
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['new-1']);
    // The next rollback must still know them as the version to replace.
    expect(deployed.restored).toEqual(['two']);
    expect(project.changedContainers).toBe(true);
  });

  // A hook is a one-time job such as a migration.
  it('stops a pre_start hook that runs in the replaced project, and never starts one again', async () => {
    const hook = { hook: true, number: '' };
    docker.listProjectMembers.mockResolvedValueOnce([
      member('new-1', 'two'), member('hook-new', 'two', hook), member('hook-old', 'one', hook), member('old-1', 'one', { live: false }),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    expect(docker.stopContainer.mock.calls.map(([id]) => id)).toEqual(['new-1', 'hook-new']);

    docker.listProjectMembers.mockResolvedValue([
      member('hook-old', 'one', { ...hook, live: false }), member('hook-copy', 'one', hook), member('old-1', 'one', { live: false }), member('new-1', 'two'),
    ]);
    await project.putBack();
    expect(docker.removeContainers).toHaveBeenCalledWith(['hook-copy']);
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['new-1']);
  });

  it('removes the hook a failed start made in place of an earlier one', async () => {
    const hook = { hook: true, number: '' };
    docker.listProjectMembers.mockResolvedValueOnce([member('hook-old', 'one', { ...hook, live: false }), member('new-1', 'two')]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.listProjectMembers.mockResolvedValue([member('hook-new', 'one', hook), member('new-1', 'two')]);
    await project.putBack();
    expect(docker.removeContainers.mock.calls).toEqual([[['hook-new']]]);
  });

  it('leaves the earlier hooks of the restored project alone when it stops before the start', async () => {
    const hooks = [member('hook-1', 'one', { hook: true, number: '' }), member('hook-2', 'one', { hook: true, number: '', live: false })];
    docker.listProjectMembers.mockResolvedValue([...hooks, member('new-1', 'two')]);
    docker.stopContainer.mockRejectedValueOnce(new Error('timeout'));
    const project = replaced('two');
    await expect(project.stepAside('one')).rejects.toThrow();
    docker.stopContainer.mockClear();
    await project.putBack();
    expect(docker.removeContainers).not.toHaveBeenCalled();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['new-1']);
  });

  it('keeps a previous version that already ran when the rollback fails', async () => {
    docker.listProjectMembers.mockResolvedValue([member('old-1', 'one'), member('new-1', 'two')]);
    const project = replaced('two');
    await project.stepAside('one');
    // It is the other project again, so the answer names it.
    expect(await project.putBack()).toContain(`${LEFT_RUNNING} (container ids: old-1)`);
    expect(docker.removeContainers).not.toHaveBeenCalled();
    expect(docker.startContainer.mock.calls).toEqual([['new-1']]);
  });

  it('leaves a partly present previous version as it was, before it starts the replaced containers', async () => {
    const calls: string[] = [];
    for (const name of ['stopContainer', 'startContainer', 'removeContainers'] as const) {
      docker[name].mockImplementation(async (id: string | string[]) => { calls.push(`${name} ${id}`); return []; });
    }
    docker.listProjectMembers.mockResolvedValueOnce([
      member('db-old', 'one', { service: 'db' }), member('job-old', 'one', { service: 'job', live: false }), member('new-1', 'two'),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    calls.length = 0;
    docker.listProjectMembers.mockResolvedValue([
      member('db-new', 'one', { service: 'db' }), member('job-new', 'one', { service: 'job' }),
      member('web-new', 'one'), member('web-2', 'one', { number: '2', live: false }), member('new-1', 'two'),
    ]);
    await project.putBack();
    expect(calls).toEqual(['removeContainers web-new,web-2', 'stopContainer job-new', 'startContainer new-1']);
  });

  it('removes a half-made copy of a container that is still there, and starts one that Compose stopped', async () => {
    docker.listProjectMembers.mockResolvedValueOnce([
      member('db-old', 'one', { service: 'db' }), member('api-old', 'one', { service: 'api' }),
      member('mq-old', 'one', { service: 'mq' }), member('new-1', 'two'),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.stopContainer.mockClear();
    docker.listProjectMembers.mockResolvedValue([
      member('db-old', 'one', { service: 'db' }), member('db-copy', 'one', { service: 'db', live: false }),
      member('api-old', 'one', { service: 'api', live: false }), member('api-copy', 'one', { service: 'api', live: false }),
      member('mq-new', 'one', { service: 'mq', live: false }), member('new-1', 'two'),
    ]);
    await project.putBack();
    expect(docker.removeContainers.mock.calls).toEqual([[['db-copy', 'api-copy']]]);
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['new-1', 'mq-new', 'api-old', 'db-old']);
    // It can still be stopping, which nothing in the listing shows.
    expect(docker.stopContainer.mock.calls).toEqual([['db-old']]);
  });

  it('tells a leftover container from the one that ran, when both have the same number', async () => {
    docker.listProjectMembers.mockResolvedValueOnce([
      member('db-left', 'one', { service: 'db', live: false }), member('db-old', 'one', { service: 'db' }),
      member('api-left', 'one', { service: 'api', live: false }), member('api-old', 'one', { service: 'api' }), member('new-1', 'two'),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.stopContainer.mockClear();
    docker.listProjectMembers.mockResolvedValue([
      member('db-left', 'one', { service: 'db', live: false }), member('db-old', 'one', { service: 'db', live: false }),
      member('api-left', 'one', { service: 'api' }), member('api-new', 'one', { service: 'api' }), member('new-1', 'two'),
    ]);
    await project.putBack();
    expect(docker.removeContainers).not.toHaveBeenCalled();
    expect(docker.stopContainer.mock.calls).toEqual([['api-left']]);
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['new-1', 'db-old']);
  });

  it('starts again what needs another container first, for as long as a pass starts something', async () => {
    const running = new Set<string>();
    const needs: Record<string, string> = { proxy: 'torrent', torrent: 'vpn', 'old-app': 'old-vpn' };
    docker.startContainer.mockImplementation(async (id: string) => {
      if (needs[id] && !running.has(needs[id])) throw new Error('cannot join network of a non running container');
      running.add(id);
    });
    const restored = [member('old-vpn', 'one', { service: 'vpn' }), member('old-app', 'one', { service: 'app' })];
    const current = ['vpn', 'torrent', 'proxy'].map((id) => member(id, 'two', { service: id }));
    docker.listProjectMembers.mockResolvedValueOnce([...restored, ...current]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.listProjectMembers.mockResolvedValue([...restored.map((one) => ({ ...one, live: false })), ...current]);
    expect(await project.putBack()).toMatch(/^The containers that the rollback had stopped were started again\./);
    expect([...running].sort()).toEqual(['old-app', 'old-vpn', 'proxy', 'torrent', 'vpn']);
  });

  it('gives up on a container that nothing makes start, and names it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    docker.listProjectMembers.mockResolvedValue([member('web-1', 'two'), member('db-1', 'two', { service: 'db' })]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.startContainer.mockImplementation(async (id: string) => { if (id === 'web-1') throw new Error('port is taken'); });
    expect(await project.putBack()).toBe('Some containers that the rollback had stopped could not be started again (container ids: web-1).');
    expect(docker.startContainer.mock.calls.map(([id]) => id)).toEqual(['db-1', 'web-1', 'web-1']);
  });

  it('says what it could not undo in the restored project', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    docker.listProjectMembers.mockResolvedValueOnce([
      member('job-1', 'one', { service: 'job', live: false }), member('db-1', 'one', { service: 'db' }), member('new-1', 'two'),
    ]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.listProjectMembers.mockResolvedValue([
      member('job-1', 'one', { service: 'job' }), member('db-1', 'one', { service: 'db', live: false }), member('made-1', 'one'), member('new-1', 'two'),
    ]);
    docker.removeContainers.mockResolvedValue([{ id: 'made-1', success: false, error: 'refused' }]);
    docker.stopContainer.mockRejectedValue(new Error('no answer'));
    docker.startContainer.mockImplementation(async (id: string) => { if (id === 'db-1') throw new Error('no answer'); });
    expect(await project.putBack()).toBe(
      'Some containers that the rollback had started could not be stopped or removed (container ids: made-1, job-1). '
      + 'Some containers that the rollback had stopped could not be started again (container ids: db-1).',
    );
  });

  it('says so when it cannot look at what the rollback started', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    docker.listProjectMembers.mockResolvedValueOnce([member('new-1', 'two')]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.listProjectMembers.mockRejectedValue(new Error('no answer'));
    expect(await project.putBack()).toMatch(/^Sencho could not check which containers the rollback had started, .* were started again\./);
    expect(docker.startContainer).toHaveBeenCalledWith('new-1');
  });

  it('removes a copy that the engine finishes only after the start has failed', async () => {
    vi.useFakeTimers();
    try {
      docker.listProjectMembers.mockResolvedValue([member('db-old', 'one', { service: 'db' }), member('new-1', 'two')]);
      const project = replaced('two');
      await project.stepAside('one');
      setTimeout(() => docker.listProjectMembers.mockResolvedValue([
        member('db-old', 'one', { service: 'db' }), member('db-copy', 'one', { service: 'db', live: false }), member('new-1', 'two'),
      ]), 1000);
      const undone = project.putBack(true);
      await vi.advanceTimersByTimeAsync(5000);
      await undone;
      expect(docker.removeContainers.mock.calls).toEqual([[['db-copy']]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that a container could not be renamed, not stopped, when only the rename fails', async () => {
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'two', { name: 'fixed', fixedName: true })]);
    docker.renameContainer.mockRejectedValue(Object.assign(new Error('in use'), { statusCode: 409 }));
    await expect(replaced('two').stepAside('one')).rejects.toThrow('Docker could not rename container new-1 (status 409)');
    expect(docker.stopContainer).toHaveBeenCalledOnce();
  });

  it('starts a container again even when it cannot have its name back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'two', { name: 'fixed', fixedName: true })]);
    const project = replaced('two');
    await project.stepAside('one');
    docker.renameContainer.mockRejectedValue(new Error('in use'));
    expect(await project.putBack()).toContain('were started again');
    expect(docker.startContainer).toHaveBeenCalledWith('new-1');
  });

  it('does not claim that crashed containers were started again', async () => {
    docker.listProjectMembers.mockResolvedValue([member('new-1', 'two', { live: false })]);
    const project = replaced('two');
    await project.stepAside('one');
    expect(await project.putBack()).toBeNull();
    expect(docker.startContainer).not.toHaveBeenCalled();
  });

  it.each([
    ['a third name was saved', 'three', 'keep'],
    ['the name of the previous version was saved back', 'one', 'replace'],
  ] as const)('names the version deployed last when %s', async (_why, current, verdict) => {
    docker.listProjectMembers.mockResolvedValue([member('last-1', 'two'), member('hand-1', 'staging'), member('else-1', 'two', { own: false })]);
    const project = replaced(current, verdict, 'two');
    await project.stepAside('one');
    expect(await project.leftRunningNote(false)).toContain('(container ids: last-1)');
    expect(await project.leftRunningNote(true)).toContain('(container ids: last-1, hand-1)');
    expect(docker.stopContainer).not.toHaveBeenCalled();

    docker.listProjectMembers.mockResolvedValue([member('last-1', 'two'), member('made-1', 'one', { live: false })]);
    expect(await project.putBack()).toContain('(container ids: last-1)');
    expect(docker.removeContainers).toHaveBeenCalledWith(['made-1']);
    expect(deployed.restored).toEqual(['two']);
  });

  it('names a copy started by hand only when asked for every copy', async () => {
    docker.listProjectMembers.mockResolvedValue([member('web-1', 'app'), member('hand-1', 'staging')]);
    const project = replaced('app');
    await project.stepAside('app');
    expect(await project.leftRunningNote(false)).toBeNull();
    expect(await project.leftRunningNote(true)).toContain('(container ids: hand-1)');
    expect(await project.putBack()).toContain('(container ids: hand-1)');
  });

  it('says so when it cannot look for containers that still run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const project = replaced('app');
    await project.stepAside('app');
    docker.listProjectMembers.mockRejectedValue(new Error('no answer'));
    expect(await project.leftRunningNote(true)).toContain('could not check whether');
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
