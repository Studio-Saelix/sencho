/**
 * Which containers count as a stack's version before a project rename, and what
 * a rollback says about them. The runs against a real engine are in
 * docker-integration/rollback-compose-project-name.test.ts.
 */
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
  ({ id, name: id, fixedName: false, live: true, project, own: true, ...over });
const ids = async (stack = 'app') => {
  const found = await earlier.findEarlierVersion(1, stack);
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

  it('forgets the names with the stack, and stores none of them', () => {
    earlier.recordDeployedProject(1, 'app', 'secretname');
    expect(db.getDeployedProjects(1, 'app')).toHaveLength(1);
    expect(JSON.stringify(db.getDeployedProjects(1, 'app'))).not.toContain('secretname');
    db.deleteStackUpdateRecoveryGenerations(1, 'app');
    expect(db.getDeployedProjects(1, 'app')).toEqual([]);
  });
});

describe('usesProjectVolume', () => {
  it.each([
    ['one named after the project', { Type: 'volume', Name: 'app_data' }, true],
    ['an anonymous one', { Type: 'volume', Name: 'a'.repeat(64) }, true],
    ['one with a name of its own', { Type: 'volume', Name: 'shared' }, false],
    ['a folder of the host', { Type: 'bind', Name: undefined }, false],
  ])('%s', (_what, mount, expected) => {
    expect(earlier.usesProjectVolume([mount], 'app')).toBe(expected);
  });
});

describe('what a rollback says', () => {
  it('claims that a version was not touched only when all of it still runs', () => {
    expect(earlier.earlierVersionRefusal({ left: 2, ran: 2 })).toMatch(/was not touched and still runs .* nothing was changed/);
    const part = earlier.earlierVersionRefusal({ left: 1, ran: 2 });
    expect(part).toContain('1 of the 2 containers');
    expect(part).not.toContain('was not touched');
  });

  it('does not claim that the new version is gone when it is not', () => {
    const left = { left: 1, ran: 1 };
    expect(earlier.earlierVersionLeftRunning(left, [])).toContain('The containers of the new version were removed.');
    expect(earlier.earlierVersionLeftRunning(left, ['abc'])).toContain('could not be removed (container ids: abc)');
    expect(earlier.earlierVersionLeftRunning(left, null)).toContain('it removed none');
  });
});
