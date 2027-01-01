/**
 * Which containers count as a stack's version before a project rename, and what
 * a rollback says about them. The runs against a real engine are in
 * docker-integration/rollback-compose-project-name.test.ts.
 */
import { setAsideName } from '../helpers/setAsideContainer';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMember } from '../services/DockerController';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

const { docker } = vi.hoisted(() => ({
  docker: { listProjectMembers: vi.fn(), getLegacyOrphanContainersByStack: vi.fn(), removeContainers: vi.fn() },
}));
vi.mock('../services/DockerController', () => ({ default: { getInstance: () => docker } }));

let tmpDir: string;
let earlier: typeof import('../services/recoveryEarlierProject');
let db: import('../services/DatabaseService').DatabaseService;

const member = (id: string, project: string, over: Partial<ProjectMember> = {}): ProjectMember =>
  ({ id, name: id, fixedName: false, live: true, project, service: 'web', number: '1', own: true, ...over });
const ids = async (stack = 'app') => {
  const own = (await docker.listProjectMembers()).filter((m: ProjectMember) => m.own);
  const found = await earlier.findEarlierVersion(1, stack, own);
  return found && [...found.ids];
};

beforeAll(async () => {
  tmpDir = await setupTestDb();
  earlier = await import('../services/recoveryEarlierProject');
  db = (await import('../services/DatabaseService')).DatabaseService.getInstance();
});
afterAll(() => cleanupTestDb(tmpDir));
beforeEach(() => {
  vi.resetAllMocks();
  db.deleteStackUpdateRecoveryGenerations(1, 'app');
  docker.getLegacyOrphanContainersByStack.mockResolvedValue([]);
});

describe('removeSetAside', () => {
  const aside = (id: string, project: string, over: Partial<ProjectMember> = {}) =>
    member(id, project, { name: setAsideName(`${project}-web-1`, 'abcdef0123456789'), live: false, ...over });

  it('removes only the stopped containers a rollback kept of the project that is deployed', async () => {
    docker.removeContainers.mockResolvedValue([]);
    docker.listProjectMembers.mockResolvedValue([
      aside('kept', 'two'), aside('other', 'one'), aside('started again', 'two', { live: true }), aside('foreign', 'two', { own: false }),
      member('stopped', 'two', { live: false }), member('named alike', 'two', { name: 'web-replaced-by-hand', live: false }),
    ]);
    await earlier.removeSetAside(1, 'app', 'two');
    expect(docker.removeContainers.mock.calls).toEqual([[['kept']]]);
  });

  it('lets the deploy go on, without the project name in the log, when that fails', async () => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    docker.listProjectMembers.mockResolvedValue([aside('kept', 'secretname')]);
    docker.removeContainers.mockResolvedValue([{ id: 'kept', success: false, error: 'secretname-web-1 is busy' }]);
    await expect(earlier.removeSetAside(1, 'app', 'secretname')).resolves.toBeUndefined();
    expect(JSON.stringify(logged.mock.calls)).toContain('1 of 1 could not be removed');
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secretname');
  });
});

describe('findEarlierVersion', () => {
  it('ignores a project that Sencho did not deploy the stack under', async () => {
    docker.listProjectMembers.mockResolvedValue([member('s1', 'staging')]);
    expect(await ids()).toBeNull();
    earlier.recordDeployedProject(1, 'app', 'one');
    expect(await ids()).toBeNull();
    earlier.recordDeployedProject(1, 'other', 'staging');
    expect(await ids()).toBeNull();
  });

  it('takes the running version, then the one deployed last, with every container of it', async () => {
    for (const name of ['one', 'two', 'three']) earlier.recordDeployedProject(1, 'app', name);
    docker.listProjectMembers.mockResolvedValue([
      member('a1', 'one'), member('b1', 'two'), member('b2', 'two', { live: false }),
      member('b3', 'two', { own: false }), member('c1', 'three', { live: false }), member('s1', 'staging'),
    ]);
    expect(await ids()).toEqual(['b1', 'b2']);
    earlier.recordDeployedProject(1, 'app', 'one');
    expect(await ids()).toEqual(['a1']);
  });

  it('knows the stack name of a stack deployed before names were recorded', async () => {
    docker.getLegacyOrphanContainersByStack.mockResolvedValue([{ Id: 'a1' }]);
    docker.listProjectMembers.mockResolvedValue([member('a1', 'app'), member('a2', 'app'), member('s1', 'staging')]);
    expect(await ids()).toEqual(['a1', 'a2']);
  });

  it('takes all of a project when only some of its containers hold a name of the stack', async () => {
    docker.getLegacyOrphanContainersByStack.mockResolvedValue([{ Id: 'w1' }]);
    docker.listProjectMembers.mockResolvedValue([member('w1', 'old'), member('d1', 'old'), member('s1', 'staging')]);
    expect(await earlier.findEarlierVersion(1, 'app', await docker.listProjectMembers())).toMatchObject({ fingerprint: expect.any(String) });
    expect(await ids()).toEqual(['w1', 'd1']);
    docker.listProjectMembers.mockResolvedValue([member('w1', 'old'), member('s1', 'staging')]);
    expect(await earlier.findEarlierVersion(1, 'app', await docker.listProjectMembers())).toEqual({ ids: new Set(['w1']), fingerprint: null });
  });

  it('forgets the names with the stack, and stores none of them', () => {
    earlier.recordDeployedProject(1, 'app', 'secretname');
    expect(db.getDeployedProjects(1, 'app')).toHaveLength(1);
    expect(JSON.stringify(db.getDeployedProjects(1, 'app'))).not.toContain('secretname');
    db.deleteStackUpdateRecoveryGenerations(1, 'app');
    expect(db.getDeployedProjects(1, 'app')).toEqual([]);
  });
});

describe('usesOtherVolume', () => {
  const named = new Set(['app-data', 'app_data']);
  it.each([
    ['one the files name', { Type: 'volume', Name: 'app-data' }, false],
    ['one the files do not name', { Type: 'volume', Name: 'old-data' }, true],
    ['an anonymous one', { Type: 'volume', Name: 'a'.repeat(64) }, true],
    ['a folder of the host', { Type: 'bind', Name: undefined }, false],
  ])('%s', (_what, mount, expected) => {
    expect(earlier.usesOtherVolume([mount], named)).toBe(expected);
  });

  it('assumes another volume when the files could not be read', () => {
    expect(earlier.usesOtherVolume([{ Type: 'volume', Name: 'app-data' }], null)).toBe(true);
    expect(earlier.usesOtherVolume([], null)).toBe(false);
  });
});

describe('replacementVerdict', () => {
  const verdict = (project: string, atCapture: string[] | null) => earlier.replacementVerdict(
    1, 'app', project, atCapture && earlier.projectsAtCapture('app', atCapture.map((name) => member(name, name))),
  );

  it('replaces only the project deployed last that had no containers when the point was taken', () => {
    for (const name of ['one', 'two']) earlier.recordDeployedProject(1, 'app', name);
    expect(verdict('two', ['one'])).toBe('replace');
    expect(verdict('two', ['one', 'two'])).toBe('keep');
    expect(verdict('one', ['two'])).toBe('keep');
    expect(verdict('staging', [])).toBe('keep');
  });

  it('does not know without either record', () => {
    expect(verdict('two', ['one'])).toBe('unknown');
    earlier.recordDeployedProject(1, 'app', 'two');
    expect(verdict('two', null)).toBe('unknown');
  });

  it('stores no project name in the recovery point', () => {
    expect(earlier.projectsAtCapture('app', [member('a1', 'secretname')])).not.toContain('secretname');
  });
});

describe('removeRenamedVersion', () => {
  const row = (atCapture: string[] | null) => ({
    node_id: 1,
    stack_name: 'app',
    earlier_project: null,
    projects_at_capture: atCapture && earlier.projectsAtCapture('app', atCapture.map((name) => member(name, name))),
  }) as unknown as Parameters<typeof earlier.removeRenamedVersion>[0];

  it('removes the project deployed last only when it had no containers as the point was taken', async () => {
    for (const name of ['one', 'two']) earlier.recordDeployedProject(1, 'app', name);
    docker.listProjectMembers.mockResolvedValue([member('a1', 'one'), member('b1', 'two')]);
    docker.removeContainers.mockResolvedValue([]);
    expect(await earlier.removeRenamedVersion(row(['one', 'two']))).toBeNull();
    expect(await earlier.removeRenamedVersion(row(null))).toBeNull();
    expect(docker.removeContainers).not.toHaveBeenCalled();
    expect(await earlier.removeRenamedVersion(row(['one']))).toEqual([]);
    expect(docker.removeContainers).toHaveBeenCalledWith(['b1']);
  });
});

describe('showsHiddenProject', () => {
  it.each([
    ['the image Compose built', 'secretname-web', 'secretname', true],
    ['its digest', 'secretname-web@sha256:abc', 'secretname', true],
    ['another image', 'nginx:1.27', 'secretname', false],
    ['a name the files show', 'app-web', 'app', false],
    ['no image name', null, 'secretname', false],
  ])('%s', (_what, name, project, expected) => {
    expect(earlier.showsHiddenProject(name, project, new Set(['app']))).toBe(expected);
  });
});

describe('what a rollback says', () => {
  it('claims that a version was not touched only when all of it still runs', () => {
    expect(earlier.earlierVersionRefusal({ left: 2, ran: 2 })).toMatch(/was not touched and still runs .* nothing was changed/);
    const part = earlier.earlierVersionRefusal({ left: 1, ran: 2 });
    expect(part).toContain('1 of the 2 containers');
    expect(part).not.toContain('was not touched');
  });

  it('does not take a leftover pre_start hook for a container of the earlier version', async () => {
    const row = { node_id: 1, stack_name: 'app', earlier_project: JSON.stringify({ fingerprint: earlier.projectFingerprint('app', 'one'), running: 1 }) };
    const left = (...members: ProjectMember[]) => {
      docker.listProjectMembers.mockResolvedValue(members);
      return earlier.earlierVersionLeft(row as Parameters<typeof earlier.earlierVersionLeft>[0]);
    };
    expect(await left(member('hook', 'one', { hook: true }))).toBeNull();
    expect(await left(member('hook', 'one', { hook: true }), member('web', 'one'))).toEqual({ left: 1, ran: 1 });
  });

  it('does not claim that the new version is gone when it is not', () => {
    const left = { left: 1, ran: 1 };
    expect(earlier.earlierVersionLeftRunning(left, [])).toContain('The containers of the new version were removed.');
    expect(earlier.earlierVersionLeftRunning(left, ['abc'])).toContain('could not be removed (container ids: abc)');
    expect(earlier.earlierVersionLeftRunning(left, null)).toContain('it removed none');
  });
});
