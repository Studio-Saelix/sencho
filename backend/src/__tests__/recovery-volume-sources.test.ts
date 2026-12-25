/**
 * Which volumes can be protected, what depends on one, and whether anything is
 * using it.
 *
 * The dependent set is the input to every authorization decision, so the tests
 * that matter most here are the ones where a dependent would otherwise be missed:
 * an external volume a stopped stack still declares, a Compose project whose name
 * differs from the stack directory, and a stack whose model cannot be rendered at
 * all (which must fail closed, not narrow).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type Docker from 'dockerode';
import { errorMessageForLog } from '../utils/safeLog';
import { FileSystemService } from '../services/FileSystemService';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { stackLabels } from './__helpers__/composeLabels';

const renderResults = new Map<string, { rendered: string | null; stderr: string; timedOut: boolean }>();

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: () => ({
      renderConfig: async (stackName: string) => {
        const result = renderResults.get(stackName);
        if (!result) return { rendered: null, stderr: 'no configuration file found', timedOut: false };
        return result;
      },
    }),
  },
}));

let tmpDir: string;
let volumeSources: typeof import('../services/recovery/volumeSources');
let storageIdentity: typeof import('../services/recovery/storageIdentity');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');

const ENGINE = 'docker-engine:volume-sources';

function modelWithVolume(projectName: string, volumeName: string): string {
  return JSON.stringify({
    name: projectName,
    services: { web: { name: 'web', image: 'nginx', storageMounts: [] } },
    networks: {},
    volumes: { data: { name: volumeName, external: false, internal: false } },
  });
}

function containerFixtures() {
  return [
    {
      Id: 'c1',
      State: 'running',
      Labels: stackLabels('stack-dir', 'db', 'myproject'),
      Mounts: [{ Type: 'volume', Name: 'shared_data' }],
    },
    {
      Id: 'c2',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'other' },
      Mounts: [{ Type: 'volume', Name: 'shared_data' }],
    },
    {
      Id: 'c3',
      State: 'paused',
      Labels: { 'com.docker.compose.project': 'other' },
      Mounts: [{ Type: 'volume', Name: 'paused_vol' }],
    },
    {
      Id: 'c4',
      State: 'restarting',
      Labels: {},
      Mounts: [{ Type: 'volume', Name: 'restarting_vol' }],
    },
  ];
}

function fakeDocker(volumes: Array<Record<string, unknown>> = []) {
  return {
    listVolumes: async () => ({ Volumes: volumes }),
    listContainers: async () => containerFixtures(),
    getVolume: (name: string) => ({
      inspect: async () => {
        const found = volumes.find((v) => v.Name === name);
        if (!found) throw Object.assign(new Error('no such volume'), { statusCode: 404 });
        return found;
      },
    }),
  } as unknown as Docker;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  volumeSources = await import('../services/recovery/volumeSources');
  storageIdentity = await import('../services/recovery/storageIdentity');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  // A stack whose Compose `name:` differs from its directory name.
  fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'stack-dir'), { recursive: true });
  fs.writeFileSync(
    path.join(process.env.COMPOSE_DIR as string, 'stack-dir', 'docker-compose.yml'),
    'name: myproject\nservices:\n  db:\n    image: postgres\n',
  );
  // A known stack whose render fails for a reason other than its compose file
  // being absent.
  fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'broken'), { recursive: true });
  fs.writeFileSync(
    path.join(process.env.COMPOSE_DIR as string, 'broken', 'docker-compose.yml'),
    'services:\n  web:\n    image: nginx\n',
  );
});

afterAll(async () => {
  await cleanupTestDb(tmpDir);
});

beforeEach(() => {
  renderResults.clear();
  recoveryDbModule.recoveryDb().prepare('DELETE FROM recovery_storage_dependents').run();
  recoveryDbModule.recoveryDb().prepare('DELETE FROM recovery_storage_identities').run();
});

describe('volume eligibility', () => {
  const base = {
    driver: 'local',
    options: undefined,
    labels: {} as Record<string, string>,
    isOwnVolume: () => false,
  };

  it('reads a changed creation time as a recreated volume, and a foreign token as no evidence', () => {
    const token = '2026-10-31T10:00:00Z|63:42';
    expect(volumeSources.generationTokenMatchesVolume(token, '2026-10-31T10:00:00Z')).toBe(true);
    expect(volumeSources.generationTokenMatchesVolume(token, '2026-10-31T11:30:00Z')).toBe(false);
    expect(volumeSources.generationTokenMatchesVolume('unknown|63:42', null)).toBe(true);
    expect(volumeSources.generationTokenMatchesVolume('unknown|63:42', '2026-10-31T11:30:00Z')).toBe(false);
    // The same instant printed in another zone is the same volume.
    expect(volumeSources.generationTokenMatchesVolume(token, '2026-10-31T06:00:00-04:00')).toBe(true);
    // A token this adapter did not mint says nothing about the volume.
    expect(volumeSources.generationTokenMatchesVolume('t1', '2026-10-31T11:30:00Z')).toBe(true);
  });

  it('accepts a plain named volume with the local driver', () => {
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'app_data' })).toBeNull();
  });

  it('refuses each ineligible kind with its own reason', () => {
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'sencho-recovery-abc-g1' })).toBe('reserved_name');
    // The repository volume carries both the label and the reserved prefix, and it
    // says what it is rather than only that its name is reserved.
    expect(volumeSources.classifyVolumeEligibility({
      ...base, name: 'sencho-recovery-abc-g1', labels: { 'dev.sencho.recovery.repository': 'r1' },
    })).toBe('repository_volume');
    expect(volumeSources.classifyVolumeEligibility({
      ...base, name: 'repo', labels: { 'dev.sencho.recovery.repository': 'r1' },
    })).toBe('repository_volume');
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'app_data', isOwnVolume: () => true })).toBe('sencho_volume');
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'a'.repeat(64) })).toBe('anonymous_volume');
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'nfs_data', driver: 'nfs' })).toBe('non_local_driver');
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'bind_data', options: { type: 'none', o: 'bind' } })).toBe('driver_options');
  });

  it('refuses a secret volume first, by label or reserved name, whatever else is true of it', () => {
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'app_tok', labels: { 'io.sencho.secret': '' } })).toBe('secret_volume');
    expect(volumeSources.classifyVolumeEligibility({ ...base, name: 'sencho_edge_secret' })).toBe('secret_volume');
    // Ahead of the repository label and Sencho's own volumes.
    expect(volumeSources.classifyVolumeEligibility({
      ...base, name: 'repo', labels: { 'io.sencho.secret': 'x', 'dev.sencho.recovery.repository': 'r1' }, isOwnVolume: () => true,
    })).toBe('secret_volume');
    expect(volumeSources.describeIneligible('secret_volume')).toMatch(/never captured or restored/);
  });

  it('lists a secret volume as ineligible instead of omitting it', async () => {
    const sources = await volumeSources.listVolumeSources(fakeDocker([
      { Name: 'sencho_edge_secret', Driver: 'local', Labels: { 'io.sencho.secret': 'edge-tunnel-run-token' } },
      { Name: 'ok', Driver: 'local', Labels: {} },
    ]), () => false);
    expect(sources.map((s) => s.volumeName)).toEqual(['sencho_edge_secret', 'ok']);
    expect(sources[0]).toMatchObject({ eligible: false, ineligibleReason: 'secret_volume' });
  });

  it('keeps a missing reserved secret volume refused as a secret, not as missing', async () => {
    const missing = {
      getVolume: () => ({ inspect: async () => { throw Object.assign(new Error('no such volume'), { statusCode: 404 }); } }),
    } as unknown as Pick<Docker, 'getVolume'>;
    const described = await volumeSources.describeStoredLocator({ docker: missing, ownerNodeKey: 'docker-engine:a', locator: 'sencho_edge_secret' });
    expect(described).toMatchObject({ eligible: false, ineligibleReason: 'secret_volume' });
    const other = await volumeSources.describeStoredLocator({ docker: missing, ownerNodeKey: 'docker-engine:a', locator: 'gone' });
    expect(other.ineligibleReason).toBe('volume_missing');
  });

  it('never omits a volume from the listing', async () => {
    const sources = await volumeSources.listVolumeSources(fakeDocker([
      { Name: 'ok', Driver: 'local', Labels: {}, CreatedAt: '2026-01-01T00:00:00Z' },
      { Name: 'nfs', Driver: 'nfs', Labels: {} },
      // Docker reports the zero time for some volumes; it is not a creation time.
      { Name: 'unknown_time', Driver: 'local', Labels: {}, CreatedAt: '0001-01-01T00:00:00Z' },
    ]), () => false);
    expect(sources.map((s) => s.volumeName)).toEqual(['ok', 'nfs', 'unknown_time']);
    expect(sources[0]).toMatchObject({ eligible: true, createdAt: '2026-01-01T00:00:00Z' });
    expect(sources[1]).toMatchObject({ eligible: false, ineligibleReason: 'non_local_driver' });
    expect(sources[2].createdAt).toBeNull();
  });
});

describe('generation token and in-use observation', () => {
  it('builds the token from the creation time and the root identity', async () => {
    const runner = {
      run: async (spec: { onStdoutLine?: (line: string) => void }) => {
        spec.onStdoutLine?.(JSON.stringify({ dev: 63, ino: 42, uid: 999, gid: 999, mode: 16877 }));
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      },
    };
    const token = await volumeSources.probeGenerationToken({
      runner: runner as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner,
      operationId: 'op',
      volumeName: 'data',
      createdAt: '2026-01-01T00:00:00Z',
    });
    expect(token).toBe('2026-01-01T00:00:00Z|63:42');
  });

  it('changes the token when either half changes', async () => {
    const probe = (ino: number) => ({
      run: async (spec: { onStdoutLine?: (line: string) => void }) => {
        spec.onStdoutLine?.(JSON.stringify({ dev: 63, ino, uid: 0, gid: 0, mode: 16877 }));
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      },
    }) as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
    const createdAt = '2026-01-01T00:00:00Z';
    const first = await volumeSources.probeGenerationToken({ runner: probe(1), operationId: 'o', volumeName: 'd', createdAt });
    const recreated = await volumeSources.probeGenerationToken({ runner: probe(2), operationId: 'o', volumeName: 'd', createdAt });
    expect(first).not.toBe(recreated);
  });

  it('refuses to invent a token when the probe fails', async () => {
    const runner = {
      run: async () => ({ exitCode: 1, stderrTail: 'no such file', aborted: false, killed: false }),
    } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
    await expect(volumeSources.probeGenerationToken({
      runner, operationId: 'o', volumeName: 'd', createdAt: null,
    })).rejects.toMatchObject({ errorClass: 'identity_unknown' });
  });

  it('counts running, paused and restarting containers as in use', async () => {
    const docker = fakeDocker();
    expect(await volumeSources.observeVolumeInUse(docker, 'shared_data')).toMatchObject({ inUse: true });
    expect(await volumeSources.observeVolumeInUse(docker, 'paused_vol')).toMatchObject({ inUse: true });
    expect(await volumeSources.observeVolumeInUse(docker, 'restarting_vol')).toMatchObject({ inUse: true });
    expect(await volumeSources.observeVolumeInUse(docker, 'nobody_mounts_me')).toMatchObject({ inUse: false });
  });

  it('labels a capture by what was observed at both checks', () => {
    const idle = { inUse: false, liveContainers: [] };
    const busy = { inUse: true, liveContainers: ['c1'] };
    expect(volumeSources.consistencyFromObservations(idle, idle)).toBe('crash_consistent_stopped');
    expect(volumeSources.consistencyFromObservations(idle, busy)).toBe('crash_consistent_live');
    expect(volumeSources.consistencyFromObservations(busy, idle)).toBe('crash_consistent_live');
    expect(volumeSources.consistencyFromObservations(null, idle)).toBe('unknown');
    expect(volumeSources.consistencyFromObservations(idle, null)).toBe('unknown');
  });
});

describe('known stacks', () => {
  it('fails closed when the compose directory cannot be listed', async () => {
    // `getStacks` swallows this failure as an empty list, which would let the
    // dependent set narrow. The strict listing must be the one recovery asks.
    const swallowed = vi.spyOn(FileSystemService.prototype, 'getStacks').mockResolvedValue([]);
    const strict = vi.spyOn(FileSystemService.prototype, 'getStacksStrict')
      .mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    try {
      await expect(volumeSources.knownStacksFor(1)).rejects.toMatchObject({ errorClass: 'identity_unknown' });
    } finally {
      swallowed.mockRestore();
      strict.mockRestore();
    }
  });

  it('returns the stacks the strict listing found', async () => {
    const strict = vi.spyOn(FileSystemService.prototype, 'getStacksStrict').mockResolvedValue(['stack-dir']);
    try {
      expect(await volumeSources.knownStacksFor(1)).toEqual(['stack-dir']);
    } finally {
      strict.mockRestore();
    }
  });
});

describe('stack render', () => {
  it('treats a missing env_file as unrenderable, not as a stack with no compose file', async () => {
    // Compose reports the same "no such file" for an env_file, include or extends
    // target. A known stack keeps its directory and its compose file, so it must
    // stay in the dependent set as unrenderable.
    renderResults.set('stack-dir', {
      rendered: null,
      stderr: 'env file /srv/compose/stack-dir/.env not found: stat /srv/compose/stack-dir/.env: no such file or directory',
      timedOut: false,
    });
    expect(await volumeSources.renderStackModel(1, 'stack-dir')).toBe('unrenderable');
  });

  it('answers absent only when the compose file itself is gone', async () => {
    renderResults.set('gone-stack', { rendered: null, stderr: 'no configuration file provided', timedOut: false });
    expect(await volumeSources.renderStackModel(1, 'gone-stack')).toBeNull();
  });
});

describe('dependents', () => {
  it('finds a container, the volume label, and a stack whose project name differs from its directory', async () => {
    renderResults.set('stack-dir', { rendered: modelWithVolume('myproject', 'shared_data'), stderr: '', timedOut: false });
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: ['stack-dir'],
      volumeName: 'shared_data',
      volumeLabels: { 'com.docker.compose.project': 'myproject' },
      render: true,
      docker: fakeDocker(),
    });
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind !== 'resolved') return;
    // The project name resolves to the stack directory, not the project name; the
    // service comes from the container and the label-only row reads as unknown.
    const stacks = new Set(resolution.dependents.map((d) => d.stackName));
    expect([...stacks]).toEqual(['stack-dir']);
    expect(resolution.dependents).toContainEqual({ stackName: 'stack-dir', serviceName: 'db' });
    expect(resolution.mountedByContainer).toBe(true);
    // Everything here was found now, so the current list is the same set.
    expect(resolution.current).toEqual(resolution.dependents);
  });

  it('does not let a reused stack name claim a deleted stack volume by its label', async () => {
    // The volume keeps the deleted stack's project label. A new stack with the
    // same name declares no such volume, has no container, and no recorded row
    // survives the delete, so nothing depends on it now.
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: ['reused'],
      volumeName: 'deleted_data',
      volumeLabels: { 'com.docker.compose.project': 'reused' },
      render: false,
      docker: { listContainers: async () => [] } as unknown as Docker,
    });
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind !== 'resolved') return;
    expect(resolution.dependents).toEqual([]);
    expect(resolution.current).toEqual([]);
  });

  it('covers an external volume declared by a stopped stack', async () => {
    renderResults.set('stopped-stack', { rendered: modelWithVolume('stopped', 'shared_external'), stderr: '', timedOut: false });
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: ['stopped-stack'],
      volumeName: 'shared_external',
      volumeLabels: {},
      render: true,
      // No container mounts it at all.
      docker: { listContainers: async () => [] } as unknown as Docker,
    });
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind !== 'resolved') return;
    expect(resolution.dependents).toEqual([{ stackName: 'stopped-stack', serviceName: null }]);
    // A rendered model declaring the volume is a current dependent.
    expect(resolution.current).toEqual([{ stackName: 'stopped-stack', serviceName: null }]);
    expect(resolution.mountedByContainer).toBe(false);
  });

  it('fails closed when a stack model cannot be rendered', async () => {
    renderResults.set('broken', { rendered: null, stderr: 'syntax error', timedOut: false });
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: ['broken'],
      volumeName: 'anything',
      volumeLabels: {},
      render: true,
      docker: { listContainers: async () => [] } as unknown as Docker,
    });
    expect(resolution.kind).toBe('unrenderable');
    if (resolution.kind !== 'unrenderable') return;
    expect(resolution.stackName).toBe('broken');
  });

  it('does not render when the caller is only listing', async () => {
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: ['broken'],
      volumeName: 'a_volume',
      volumeLabels: {},
      render: false,
      docker: fakeDocker(),
    });
    // No render, so an unrenderable stack cannot fail the listing.
    expect(resolution.kind).toBe('resolved');
  });

  it('includes the dependents recorded at the last observation', async () => {
    storageIdentity.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: ENGINE,
      kind: 'named_volume',
      locator: 'recorded_vol',
      generationToken: 't1',
      dependents: [{ stackName: 'was-using-it', serviceName: null }],
    });
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: [],
      volumeName: 'recorded_vol',
      volumeLabels: {},
      render: false,
      docker: { listContainers: async () => [] } as unknown as Docker,
    });
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind !== 'resolved') return;
    expect(resolution.dependents).toEqual([{ stackName: 'was-using-it', serviceName: null }]);
    // A recorded row is not a dependent today: nothing found now names the volume.
    expect(resolution.current).toEqual([]);
  });

  it('keeps recorded rows out of the current list when a model cannot be rendered', async () => {
    storageIdentity.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: ENGINE,
      kind: 'named_volume',
      locator: 'recorded_broken',
      generationToken: 't1',
      dependents: [{ stackName: 'deleted-stack', serviceName: null }],
    });
    renderResults.set('broken', { rendered: null, stderr: 'syntax error', timedOut: false });
    const resolution = await volumeSources.resolveVolumeDependents({
      nodeId: 1,
      ownerNodeKey: ENGINE,
      knownStackNames: ['broken'],
      volumeName: 'recorded_broken',
      volumeLabels: { 'com.docker.compose.project': 'deleted-stack' },
      render: true,
      docker: { listContainers: async () => [] } as unknown as Docker,
    });
    expect(resolution.kind).toBe('unrenderable');
    expect(resolution.dependents).toEqual([{ stackName: 'deleted-stack', serviceName: null }]);
    // The label names a project no known stack runs under, so it is not current either.
    expect(resolution.current).toEqual([]);
  });
});

describe('the check of saved volume declarations', () => {
  const declares = (volumeName: string) => ({ rendered: modelWithVolume('myproject', volumeName), stderr: '', timedOut: false });
  const save = (volumeName: string, dependents: Array<{ stackName: string; serviceName: string | null }>): string => (
    storageIdentity.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: volumeName, generationToken: 'g1', dependents,
    }).storageKey
  );
  const saved = (storageKey: string) => storageIdentity.StorageIdentityStore.getInstance().listDependents(storageKey);
  const check = () => volumeSources.checkRecordedVolumeDeclarations(1);

  beforeEach(() => {
    recoveryDbModule.recoveryDb().prepare("DELETE FROM system_state WHERE key = 'recovery_volume_declarations_checked'").run();
  });

  it('keeps a declaration the Compose file confirms, removes one it does not, and leaves rows from containers', async () => {
    renderResults.set('stack-dir', declares('declared_data'));
    const declared = save('declared_data', [{ stackName: 'stack-dir', serviceName: null }]);
    const undeclared = save('other_data', [
      { stackName: 'stack-dir', serviceName: null },
      { stackName: 'stack-dir', serviceName: 'db' },
    ]);
    expect(await check()).toBe(1);
    expect(saved(declared)).toEqual([{ stackName: 'stack-dir', serviceName: null }]);
    expect(saved(undeclared)).toEqual([{ stackName: 'stack-dir', serviceName: 'db' }]);
  });

  it('runs once: a declaration saved afterwards is not compared again', async () => {
    renderResults.set('stack-dir', declares('declared_data'));
    expect(await check()).toBe(0);
    const later = save('later_data', [{ stackName: 'stack-dir', serviceName: null }]);
    expect(await check()).toBe(0);
    expect(saved(later)).toHaveLength(1);
  });

  it('keeps the declaration of a stack that does not render, and checks it at the next start', async () => {
    renderResults.set('broken', { rendered: null, stderr: 'yaml: line 3: did not find expected key', timedOut: false });
    const key = save('other_data', [{ stackName: 'broken', serviceName: null }]);
    expect(await check()).toBe(0);
    expect(saved(key)).toHaveLength(1);
    renderResults.set('broken', declares('declared_data'));
    expect(await check()).toBe(1);
    expect(saved(key)).toEqual([]);
  });
});

describe('the probe report', () => {
  const BASE = { dev: 1, ino: 2, uid: 0, gid: 0, mode: 16877, free: 5 };

  it('keeps an unlisted work directory set apart from an empty one', () => {
    expect(volumeSources.parseProbeReport(JSON.stringify(BASE))).toMatchObject({ workDirs: null });
    expect(volumeSources.parseProbeReport(JSON.stringify({ ...BASE, work_dirs: [] }))).toMatchObject({ workDirs: [] });
    expect(volumeSources.parseProbeReport(JSON.stringify({ ...BASE, work_dirs: ['.sencho-restore-a'] })))
      .toMatchObject({ workDirs: ['.sencho-restore-a'] });
  });

  it('rejects a work directory list that is not an array of names', () => {
    expect(volumeSources.parseProbeReport(JSON.stringify({ ...BASE, work_dirs: '.sencho-restore-a' }))).toBeNull();
    expect(volumeSources.parseProbeReport(JSON.stringify({ ...BASE, work_dirs: [1] }))).toBeNull();
  });

  it('keeps the probe\'s own refusal as the log cause and the fixed sentence for the API', async () => {
    const runner = {
      run: async (spec: { onStdoutLine?: (line: string) => void }) => {
        spec.onStdoutLine?.(JSON.stringify({ error: 'open /data: permission denied' }));
        return { exitCode: 1, stderrTail: '', aborted: false, killed: false };
      },
    } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
    const failure = await volumeSources.probeVolumeReport({
      runner, operationId: 'o', volumeName: 'd', listWorkDirs: true,
    }).catch((err: unknown) => err);
    expect(failure).toMatchObject({
      errorClass: 'identity_unknown',
      detail: 'The storage identity could not be established.',
    });
    expect(errorMessageForLog(failure)).toContain('open /data: permission denied');
  });
});
