/** Which containers the version record of a stack is about. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { listContainers, listProjectMembers, getDeployedProjects } = vi.hoisted(() => ({
  listContainers: vi.fn(), listProjectMembers: vi.fn(), getDeployedProjects: vi.fn(),
}));
vi.mock('../services/DockerController', () => ({
  default: { getInstance: () => ({ getDocker: () => ({ listContainers }), listProjectMembers }) },
}));
vi.mock('../services/DatabaseService', () => ({ DatabaseService: { getInstance: () => ({ getDeployedProjects }) } }));
vi.mock('../services/recoveryEarlierProject', () => ({
  projectFingerprint: (stackName: string, project: string) => `${stackName}/${project}`,
}));

import { listStackContainers } from '../services/gitops/stackVersion';

const container = (id: string, project: string, { name = `${project}-web-1`, state = 'running', oneOff = false, hook = false } = {}) => ({
  Id: id,
  Names: [`/${name}`],
  State: state,
  ImageID: 'sha256:image',
  Labels: {
    'com.docker.compose.project': project,
    'com.docker.compose.service': 'web',
    ...(oneOff ? { 'com.docker.compose.oneoff': 'True' } : {}),
    ...(hook ? { 'com.docker.compose.hook': 'pre_start' } : {}),
  },
});
const listed = async (containers: unknown[]) => {
  listContainers.mockResolvedValue(containers);
  return (await listStackContainers(1, 'shop')).map(({ id }) => id);
};

describe('listStackContainers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDeployedProjects.mockReturnValue(['shop/store', 'shop/store-next']);
    listProjectMembers.mockResolvedValue([]);
  });

  it('finds them under the project deployed last, whatever its name', async () => {
    expect(await listed([container('new', 'store-next'), container('other', 'blog')])).toEqual(['new']);
    expect(listProjectMembers).not.toHaveBeenCalled();
  });

  it('counts one under an earlier name only when the stack started it', async () => {
    listProjectMembers.mockResolvedValue([{ id: 'old', own: true }, { id: 'foreign', own: false }]);
    expect(await listed([container('new', 'store-next'), container('old', 'store'), container('foreign', 'store')]))
      .toEqual(['new', 'old']);
  });

  it('takes the name of the stack when no deploy was recorded', async () => {
    getDeployedProjects.mockReturnValue([]);
    expect(await listed([container('own', 'shop'), container('other', 'store')])).toEqual(['own']);
  });

  it('leaves out one-off containers, those of hooks and those a rollback set aside', async () => {
    const aside = { name: 'store-next-web-1-replaced-abcdef012345' };
    expect(await listed([
      container('new', 'store-next'),
      container('task', 'store-next', { oneOff: true }),
      container('hook', 'store-next', { hook: true, state: 'exited' }),
      container('kept', 'store-next', { ...aside, state: 'exited' }),
      container('dead', 'store-next', { ...aside, state: 'dead' }),
    ])).toEqual(['new']);
    // Started again, it runs with the stack, so the version is not proven.
    expect(await listed([container('new', 'store-next'), container('kept', 'store-next', aside)])).toEqual(['new', 'kept']);
  });
});
