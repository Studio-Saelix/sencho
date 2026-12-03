/**
 * Sencho's own recovery infrastructure is Sencho's own everywhere.
 *
 * The repository volume holds every point this node has taken and the helper
 * image is the only program that can read them. One predicate covers every
 * removal path: the itemized prune plan, the managed sweep, the system prune, the
 * fleet plan and the remove-volume route. These tests pin that predicate and the
 * paths that must consult it, plus the helper's exclusion from crash alerts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Docker from 'dockerode';
import DockerController from '../services/DockerController';
import { NodeRegistry } from '../services/NodeRegistry';
import SelfIdentityService from '../services/SelfIdentityService';
import { classifyDie } from '../services/ContainerLifecycleClassifier';

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getStacks: async () => [],
      getStacksStrict: async () => [],
      getBaseDir: () => '/app/compose',
    }),
  },
}));

/** A daemon with one recovery repository volume, one spare volume and no containers. */
function fakeDocker(volumes: string[], images: Array<{ Id: string; RepoTags?: string[]; Labels?: Record<string, string> }> = []) {
  const removed: string[] = [];
  const removedImages: string[] = [];
  const createdAt = new Date().toISOString();
  const docker = {
    info: async () => ({ ID: 'engine-own' }),
    listVolumes: async () => ({
      Volumes: volumes.map((Name) => ({ Name, Driver: 'local', Labels: {}, CreatedAt: createdAt })),
    }),
    listContainers: async () => [],
    listNetworks: async () => [],
    listImages: async () => images.map((img) => ({ ...img, Containers: 0 })),
    // `docker system df` goes through the modem, not a dockerode helper.
    modem: {
      dial: (_options: unknown, callback: (err: Error | null, data: unknown) => void) => {
        callback(null, {
          Volumes: volumes.map((Name) => ({ Name, UsageData: { RefCount: 0, Size: 10 } })),
          Images: images.map((img) => ({ Id: img.Id, SharedSize: 0 })),
          LayersSize: 0,
        });
      },
    },
    getImage: (id: string) => ({
      remove: async () => { removedImages.push(id); },
    }),
    getVolume: (name: string) => ({
      inspect: async () => ({ Name: name, Driver: 'local', Labels: {}, CreatedAt: createdAt }),
      remove: async () => { removed.push(name); },
    }),
  } as unknown as Docker;
  return { docker, removed, removedImages };
}

let stub: ReturnType<typeof vi.spyOn>;

/**
 * DockerController binds its daemon handle in its constructor, so the stub has to
 * sit on the registry it asks, not on the controller's accessor.
 */
function useDocker(docker: Docker): void {
  stub = vi.spyOn(NodeRegistry.prototype, 'getDocker').mockReturnValue(docker);
}

beforeEach(() => {
  SelfIdentityService.getInstance().resetForTesting();
});

afterEach(() => {
  stub?.mockRestore();
  SelfIdentityService.getInstance().resetForTesting();
});

describe('the own-infrastructure predicate', () => {
  it('treats a registered recovery volume as Sencho\'s own', () => {
    const self = SelfIdentityService.getInstance();
    expect(self.isOwnVolume('sencho-recovery-abc-def-g1')).toBe(false);
    self.registerRecoveryVolume('sencho-recovery-abc-def-g1');
    expect(self.isOwnVolume('sencho-recovery-abc-def-g1')).toBe(true);
    expect(self.getRecoveryVolumeNames()).toEqual(['sencho-recovery-abc-def-g1']);
  });

  it('treats the helper image as Sencho\'s own, by full or short id', () => {
    const self = SelfIdentityService.getInstance();
    const id = 'sha256:' + 'a'.repeat(64);
    expect(self.isOwnImage(id)).toBe(false);
    self.registerRecoveryImage(id);
    expect(self.isOwnImage(id)).toBe(true);
    expect(self.isOwnImage('sha256:' + 'a'.repeat(12))).toBe(true);
    expect(self.isOwnImage('b'.repeat(64))).toBe(false);
  });
});

describe('prune paths', () => {
  it('never lists the repository volume in an itemized prune plan', async () => {
    const self = SelfIdentityService.getInstance();
    self.registerRecoveryVolume('sencho-recovery-abc-def-g1');
    const fake = fakeDocker(['sencho-recovery-abc-def-g1', 'spare_volume']);
    useDocker(fake.docker);

    const plan = await DockerController.getInstance(1).buildPrunePlan(['volumes'], 'all', [], 1);
    expect(plan.items.map((item) => item.id)).toEqual(['spare_volume']);
  });

  it('keeps the repository volume through a managed sweep', async () => {
    const self = SelfIdentityService.getInstance();
    self.registerRecoveryVolume('sencho-recovery-abc-def-g1');
    // Managed scope needs a compose project label to consider a volume at all.
    const fake = fakeDocker(['sencho-recovery-abc-def-g1']);
    useDocker(fake.docker);

    const result = await DockerController.getInstance(1).pruneManagedOnly('volumes', [], undefined);
    expect(result.success).toBe(true);
    expect(fake.removed).toEqual([]);
  });

  it('refuses a labelled repository volume even when this process never registered it', async () => {
    // A downgraded build skips the recovery startup that registers the volume, so
    // the label has to be enough on its own.
    const fake = fakeDocker(['sencho-recovery-labelled-g1']);
    useDocker({
      ...(fake.docker as unknown as Record<string, unknown>),
      getVolume: (name: string) => ({
        inspect: async () => ({
          Name: name,
          Driver: 'local',
          Labels: { 'dev.sencho.recovery.repository': 'repository-1' },
          CreatedAt: new Date().toISOString(),
        }),
        remove: async () => { fake.removed.push(name); },
      }),
    } as unknown as Docker);
    await expect(DockerController.getInstance(1).removeVolume('sencho-recovery-labelled-g1'))
      .rejects.toThrow(/recovery points/);
    expect(fake.removed).toEqual([]);
  });

  it('never offers a labelled repository volume to the itemized plan', async () => {
    const fake = fakeDocker(['sencho-recovery-labelled-g1', 'ordinary'], []);
    useDocker({
      ...(fake.docker as unknown as Record<string, unknown>),
      listVolumes: async () => ({
        Volumes: [
          { Name: 'sencho-recovery-labelled-g1', Driver: 'local', Labels: { 'dev.sencho.recovery.repository': 'r' }, CreatedAt: new Date().toISOString() },
          { Name: 'ordinary', Driver: 'local', Labels: {}, CreatedAt: new Date().toISOString() },
        ],
      }),
    } as unknown as Docker);
    const plan = await DockerController.getInstance(1).buildPrunePlan(['volumes'], 'all', [], 1);
    expect(plan.items.map((item) => item.id)).toEqual(['ordinary']);
  });

  it('never removes the recovery helper image in an enumerated image prune', async () => {
    const helperId = 'sha256:' + 'a'.repeat(64);
    SelfIdentityService.getInstance().registerRecoveryImage(helperId);
    const fake = fakeDocker([], [{ Id: helperId, RepoTags: ['sencho/sencho-recovery-helper@sha256:' + 'a'.repeat(64)] }]);
    useDocker(fake.docker);
    await DockerController.getInstance(1).pruneSystem('images', undefined, () => false);
    expect(fake.removedImages).toEqual([]);
  });

  it('never removes the recovery helper image in a dangling prune with no hold predicate', async () => {
    const helperId = 'sha256:' + 'a'.repeat(64);
    const otherId = 'sha256:' + 'b'.repeat(64);
    SelfIdentityService.getInstance().registerRecoveryImage(helperId);
    const fake = fakeDocker([], [
      { Id: helperId, RepoTags: [] },
      { Id: otherId, RepoTags: [] },
    ]);
    useDocker(fake.docker);

    const result = await DockerController.getInstance(1).pruneDanglingImages();

    // The helper is dangling and unreferenced, exactly what a prune removes;
    // the registration is the only thing that keeps it.
    expect(fake.removedImages).toEqual([otherId]);
    expect(result.success).toBe(true);
  });

  it('keeps a labelled helper image before its id was ever registered', async () => {
    const helperId = 'sha256:' + 'c'.repeat(64);
    const fake = fakeDocker([], [{
      Id: helperId,
      RepoTags: [],
      Labels: { 'dev.sencho.recovery.helper': '1' },
    }]);
    useDocker(fake.docker);

    await DockerController.getInstance(1).pruneDanglingImages();

    // Registration is best effort and can fail after a pull. The durable image
    // label is the guard that does not depend on it.
    expect(fake.removedImages).toEqual([]);
  });

  it('revalidates a dangling candidate that became tagged before removal', async () => {
    const imageId = 'sha256:' + 'd'.repeat(64);
    const fake = fakeDocker([], [{ Id: imageId, RepoTags: [] }]);
    const base = fake.docker as unknown as { listImages: () => Promise<unknown> };
    let listed = 0;
    base.listImages = async () => {
      listed += 1;
      return [{ Id: imageId, RepoTags: listed === 1 ? [] : ['app:latest'], Containers: 0 }];
    };
    useDocker(fake.docker);

    await DockerController.getInstance(1).pruneDanglingImages();

    // The candidate was dangling when listed and tagged by the time removal
    // started. A forced removal would strip the new tag.
    expect(fake.removedImages).toEqual([]);
  });

  it('keeps a labelled helper image in a managed image prune', async () => {
    const helperId = 'sha256:' + 'e'.repeat(64);
    const fake = fakeDocker([], [{
      Id: helperId,
      RepoTags: ['sencho/sencho-recovery-helper@sha256:' + 'e'.repeat(64)],
      Labels: {
        'dev.sencho.recovery.helper': '1',
        'com.docker.compose.project': 'stack-dir',
      },
    }]);
    useDocker(fake.docker);

    await DockerController.getInstance(1).pruneManagedOnly('images', ['stack-dir'], undefined);

    expect(fake.removedImages).toEqual([]);
  });

  it('refuses to remove the repository volume through the plain remove path', async () => {
    const self = SelfIdentityService.getInstance();
    self.registerRecoveryVolume('sencho-recovery-abc-def-g1');
    const fake = fakeDocker(['sencho-recovery-abc-def-g1', 'ordinary']);
    useDocker(fake.docker);

    await expect(DockerController.getInstance(1).removeVolume('sencho-recovery-abc-def-g1'))
      .rejects.toThrow(/belongs to Sencho/);
    expect(fake.removed).toEqual([]);
    // An ordinary volume still goes through.
    await DockerController.getInstance(1).removeVolume('ordinary');
    expect(fake.removed).toContain('ordinary');
  });
});

describe('crash alerts', () => {
  it('never classifies a helper exit as a crash, whatever the exit code', () => {
    expect(classifyDie({ at: 1_000, exitCode: 137 }, { helperContainer: true })).toBe('intentional');
    expect(classifyDie({ at: 1_000, exitCode: 1 }, { helperContainer: true })).toBe('intentional');
    expect(classifyDie({ at: 1_000, exitCode: 1 }, {})).toBe('crash');
  });
});
