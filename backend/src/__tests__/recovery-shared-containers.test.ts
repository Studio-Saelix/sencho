/**
 * Containers that several unsettled restores hold at once.
 *
 * Each restore settles by itself. A container another unsettled restore still
 * needs stopped is left to that one, however the first is settled, and the last
 * restore that holds it starts it with the policy it had before any of them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { container, delayContainerCall, fakeDocker, gate, scriptedHelper, type FakeContainer } from './__helpers__/overwriteFixture';
import type { RestoreIntentPhase } from '../services/recovery/types';
import type { FsTargetPaths } from '../services/recovery/fsTargets';

let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let repositories: typeof import('../services/recovery/repositories');
let points: typeof import('../services/recovery/recoveryPoints');
let intents: typeof import('../services/recovery/restoreIntents');
let fence: typeof import('../services/recovery/restoreFence');
let overwrite: typeof import('../services/recovery/overwriteRestore');
let SelfIdentityService: typeof import('../services/SelfIdentityService').default;
let tmpDir: string;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  repositories = await import('../services/recovery/repositories');
  points = await import('../services/recovery/recoveryPoints');
  intents = await import('../services/recovery/restoreIntents');
  fence = await import('../services/recovery/restoreFence');
  overwrite = await import('../services/recovery/overwriteRestore');
  SelfIdentityService = (await import('../services/SelfIdentityService')).default;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  const db = recoveryDbModule.recoveryDb();
  for (const table of ['recovery_restore_fence_members', 'recovery_restore_intents', 'recovery_point_holds',
    'recovery_locks', 'recovery_operations', 'recovery_point_verifications', 'recovery_points',
    'recovery_repositories', 'recovery_storage_dependents', 'recovery_storage_identities']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  fence.resetRestoreFenceWarningForTests();
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

const ALWAYS = { Name: 'always' };
const PINNED = { Name: 'no' };

/** A daemon with one running container per entry, which mounts the volumes named for it. */
function daemon(mounted: Record<string, string[]>) {
  const containers = Object.entries(mounted).map(([Id, volumes]) => container({
    Id, Mounts: volumes.map((Name) => ({ Type: 'volume', Name })),
  }));
  return fakeDocker({ volumes: [...new Set(Object.values(mounted).flat())].map((name) => ({ name })), containers });
}

type Daemon = ReturnType<typeof daemon>;

let admitted = 0;

/**
 * An overwrite of `volume` as the next start finds it in `phase`, with its fence over `holds` as Docker showed them then.
 * With `targetPaths` it overwrites that host directory, and `volume` is its `fs:` key.
 */
async function heldRestore(fake: Daemon, volume: string, holds: string[], phase: RestoreIntentPhase, targetPaths?: FsTargetPaths): Promise<string> {
  const db = recoveryDbModule.recoveryDb();
  db.exec(`
    INSERT OR IGNORE INTO recovery_storage_identities
      (id, authority_id, owner_node_key, kind, locator, storage_key, generation, generation_token, state, first_seen_at, last_seen_at)
      VALUES ('s1', 'a', 'docker-engine:a', 'named_volume', 'any', 'k', 1, 'token-1', 'current', 1, 1);
    INSERT OR IGNORE INTO recovery_repositories (id, authority_id, owner_node_key, kind, locator, failure_domain, created_at)
      VALUES ('r1', 'a', 'docker-engine:a', 'local_volume', 'repo', 'same_failure_domain', 1);
  `);
  const operationId = randomUUID();
  db.prepare(`INSERT INTO recovery_operations (id, idempotency_key, kind, actor, transport, state, process_epoch, created_at, updated_at)
    VALUES (?, ?, 'restore', 'admin', 'local', 'completion_unknown', 'old', 1, 1)`).run(operationId, randomUUID());
  const pointId = randomUUID();
  db.prepare(`INSERT INTO recovery_points
    (id, schema_version, storage_id, storage_generation, kind, repository_id, snapshot_id, status, consistency,
     capture_json, trigger_kind, actor, source_operation_id, source_node_key, engine_id, capability_version, started_at, completed_at)
    VALUES (?, 3, 's1', 1, 'root', 'r1', 'snap', 'succeeded', 'crash_consistent_live',
      '{"fileCount":1,"byteCount":1,"skippedCount":0}', 'manual', 'admin', ?, 'docker-engine:a', 'restic', 1, 1, 2)`)
    .run(pointId, operationId);
  admitted += 1;
  const intent = intents.RestoreIntentStore.getInstance().recordOverwrite({
    operationId, pointId, targetVolume: volume, targetPaths, actor: 'admin', processEpoch: 'old',
    stagingVolume: `staging-${admitted}`, expectedGenerationToken: 'token-1',
  }, admitted);
  const store = fence.RestoreFenceStore.getInstance();
  store.recordMembers(intent.id, holds.map((id) => asSeen(fake.containers.get(id)!)));
  await fence.applyRestoreFence(intent.id, fake.docker, store.listMembers(intent.id));
  db.prepare('UPDATE recovery_restore_intents SET phase = ? WHERE id = ?').run(phase, intent.id);
  return intent.id;
}

const asSeen = (item: FakeContainer) => ({
  containerId: item.Id, containerName: `stack-${item.Id}-1`, stackName: 'stack', projectName: 'stack',
  restartPolicy: item.HostConfig.RestartPolicy, wasRunning: item.State === 'running',
});

/** What a settlement runs with. Every swap in these cases rolls back; `onSwap` sees each step first. */
function deps(fake: Daemon, onSwap: (volume: string, action: string) => void = () => undefined) {
  const { helper } = scriptedHelper({ swapAnswers: [
    { action: 'status', exitCode: 0, status: 'moving_incoming' },
    { action: 'rollback', exitCode: 0, status: 'rolled_back' },
  ] });
  const run = helper.run.bind(helper);
  vi.spyOn(helper, 'run').mockImplementation(async (spec) => {
    if (spec.profile === 'swap') onSwap(JSON.stringify(spec.mounts), spec.cmd[2]);
    return run(spec);
  });
  return {
    nodeId: 1, nodeName: 'node-one', transport: 'local', docker: fake.docker, runner: () => helper,
    points: points.RecoveryPointStore.getInstance(),
    repositories: repositories.RecoveryRepositoryStore.getInstance(),
    intents: intents.RestoreIntentStore.getInstance(),
    fence: fence.RestoreFenceStore.getInstance(),
    ownerNodeKey: 'docker-engine:a', knownStackNames: [], actor: 'admin',
    authorizeStack: () => true, authorizeGlobal: () => true,
  };
}

const phaseOf = (id: string) => intents.RestoreIntentStore.getInstance().get(id)?.phase;
const seen = (fake: Daemon, id: string) => {
  const item = fake.containers.get(id)!;
  return { state: item.State, policy: item.HostConfig.RestartPolicy };
};
const RUNNING = { state: 'running', policy: ALWAYS };
const STOPPED = { state: 'exited', policy: PINNED };

describe('restores that hold the same container', () => {
  it.each([['first', 'second'], ['second', 'first']])('settles the %s at boot and leaves the shared container to the %s', async (first) => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-b'], c3: ['volume-a'] });
    // The later restore found c1 stopped and pinned, so only the earlier one knows what it was before.
    const a = await heldRestore(fake, 'volume-a', ['c1', 'c3'], 'swapping');
    const b = await heldRestore(fake, 'volume-b', ['c1', 'c2'], 'swapping');
    if (first === 'second') recoveryDbModule.recoveryDb().prepare('UPDATE recovery_restore_intents SET created_at = 0 WHERE id = ?').run(b);
    const beside: string[] = [];
    const onSwap = (volume: string) => {
      for (const item of fake.containers.values()) {
        if (item.State === 'running' && item.Mounts.some((mount) => volume.includes(mount.Name))) beside.push(`${item.Id} beside ${volume}`);
      }
    };
    await expect(overwrite.reconcileOverwriteIntentsAtStartup(deps(fake, onSwap))).resolves.toEqual({ rolledBack: 2, committed: 0, unknown: 0 });
    expect(beside).toEqual([]);
    expect([phaseOf(a), phaseOf(b)]).toEqual(['rolled_back', 'rolled_back']);
    expect(['c1', 'c2', 'c3'].map((id) => seen(fake, id))).toEqual([RUNNING, RUNNING, RUNNING]);
    expect(fake.calls.filter((call) => call === 'start:c1')).toHaveLength(1);
  });

  it.each([
    ['retry', RUNNING],
    // Accepting the data starts nothing: the policy is back, and a person starts it.
    ['release_fence', { state: 'exited', policy: ALWAYS }],
  ] as const)('keeps it stopped beside a restore parked as unproven, until %s settles that one', async (action, after) => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c3: ['volume-a'] });
    const a = await heldRestore(fake, 'volume-a', ['c1', 'c3'], 'materializing');
    const parked = await heldRestore(fake, 'volume-b', ['c1'], 'completion_unknown');
    await overwrite.reconcileOverwriteIntentsAtStartup(deps(fake));
    expect(phaseOf(a)).toBe('rolled_back');
    expect(intents.RestoreIntentStore.getInstance().get(a)).toMatchObject({ fenceState: 'released', outcomeClass: null });
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    // Nobody else holds this one.
    expect(seen(fake, 'c3')).toEqual(RUNNING);
    // A later boot changes nothing about it.
    await overwrite.reconcileOverwriteIntentsAtStartup(deps(fake));
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    expect(fence.RestoreFenceStore.getInstance().isStackFenced('stack')).toBe(true);

    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: parked, action });
    expect(seen(fake, 'c1')).toEqual(after);
  });

  it.each(['retry', 'release_fence'] as const)('starts nothing down a chain of three when the first is settled with %s', async (action) => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-b', 'volume-c'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await heldRestore(fake, 'volume-b', ['c1', 'c2'], 'swapping');
    const c = await heldRestore(fake, 'volume-c', ['c2'], 'swapping');
    const settle = (intentId: string, how: 'retry' | 'release_fence') => overwrite.resolveOverwriteIntent(deps(fake), { intentId, action: how });
    await settle(a, action);
    expect([seen(fake, 'c1'), seen(fake, 'c2')]).toEqual([STOPPED, STOPPED]);
    await settle(b, 'retry');
    // c1 is only held by B now. It was running, but a person who accepted A's data starts it.
    expect([seen(fake, 'c1'), seen(fake, 'c2')]).toEqual([action === 'retry' ? RUNNING : { state: 'exited', policy: ALWAYS }, STOPPED]);
    await settle(c, 'retry');
    expect(seen(fake, 'c2')).toEqual(RUNNING);
  });

  it('keeps the data as accepted once an accept has let a container go, and lets the accept finish', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-a'] });
    const b = await heldRestore(fake, 'volume-b', ['c1'], 'swapping');
    const a = await heldRestore(fake, 'volume-a', ['c1', 'c2'], 'completion_unknown');
    // The accept leaves c1 to B, then Docker does not answer about c2.
    const hung = gate();
    const entered = gate();
    delayContainerCall(fake, 'inspect', 'c2', hung.promise, entered.open);
    const accepted = overwrite.resolveOverwriteIntent(deps(fake), { intentId: a, action: 'release_fence' });
    await entered.promise;

    // What the next start finds, and what a person can still ask for.
    await overwrite.reconcileOverwriteIntentsAtStartup(deps(fake));
    expect(phaseOf(b)).toBe('rolled_back');
    expect([seen(fake, 'c1'), seen(fake, 'c2')]).toEqual([RUNNING, STOPPED]);
    const steps: string[] = [];
    const onSwap = (_volume: string, action: string) => {
      steps.push(action);
      if (action !== 'status') throw new Error('moves data');
    };
    await expect(overwrite.resolveOverwriteIntent(deps(fake, onSwap), { intentId: a, action: 'retry' }))
      .resolves.toEqual({ outcome: 'unknown' });
    expect(steps).toEqual(['status']);
    expect(fence.RestoreFenceStore.getInstance().isVolumeFenced('volume-a')).toBe(true);

    hung.open();
    await expect(accepted).resolves.toEqual({ outcome: 'fence_released' });
    expect(seen(fake, 'c2')).toEqual({ state: 'exited', policy: ALWAYS });
  });

  it.each(['completion_unknown', 'swapping'] as const)('finishes an accept that is sent again, and retry then rolls nothing back (%s)', async (phase) => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-a'] });
    await heldRestore(fake, 'volume-b', ['c1'], 'completion_unknown');
    const a = await heldRestore(fake, 'volume-a', ['c1', 'c2'], phase);
    const steps: string[] = [];
    const send = (action: 'retry' | 'release_fence') => overwrite.resolveOverwriteIntent(
      deps(fake, (_volume, step) => { steps.push(step); }), { intentId: a, action },
    );
    // Docker does not answer about c2 at first, so the accept lets go of c1 alone.
    const answering = fake.docker.getContainer;
    const refuse = Promise.reject(new Error('daemon gone'));
    refuse.catch(() => undefined);
    delayContainerCall(fake, 'inspect', 'c2', refuse, () => undefined);
    await expect(send('release_fence')).rejects.toMatchObject({ errorClass: 'fence_unavailable' });
    fake.docker.getContainer = answering;
    await expect(send('retry')).resolves.toEqual({ outcome: 'unknown' });
    expect(seen(fake, 'c2')).toEqual(STOPPED);

    await expect(send('release_fence')).resolves.toEqual({ outcome: 'fence_released' });
    expect(intents.RestoreIntentStore.getInstance().get(a)).toMatchObject({ phase: 'completion_unknown', fenceState: 'released' });
    expect([seen(fake, 'c1'), seen(fake, 'c2')]).toEqual([STOPPED, { state: 'exited', policy: ALWAYS }]);
    await expect(send('retry')).resolves.toEqual({ outcome: 'unknown' });
    expect(new Set(steps)).toEqual(new Set(['status']));
  });

  it('does not wait for a restore that settled and only owes its release', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'committed');
    const b = await heldRestore(fake, 'volume-b', ['c1'], 'swapping');
    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: b, action: 'retry' });
    // B only ever saw it stopped; A's own release knows better.
    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: a, action: 'retry' });
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it('gives the policy back when two settled restores both failed to release it', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    await heldRestore(fake, 'volume-a', ['c1'], 'rolled_back');
    await heldRestore(fake, 'volume-b', ['c1'], 'rolled_back');
    await overwrite.reconcileOverwriteIntentsAtStartup(deps(fake));
    expect(seen(fake, 'c1')).toEqual(RUNNING);
    expect(fence.RestoreFenceStore.getInstance().liveFencedVolumeNames()).toEqual([]);
  });

  it('leaves the start to a settled restore that owes it when the data of another is accepted', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'rolled_back');
    const b = await heldRestore(fake, 'volume-b', ['c1'], 'completion_unknown');
    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: b, action: 'release_fence' });
    expect(seen(fake, 'c1')).toEqual({ state: 'exited', policy: ALWAYS });
    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: a, action: 'retry' });
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it.each([
    ['mounts its volume', true, STOPPED],
    ['mounts nothing of it', false, RUNNING],
  ])('goes by the mounts of a container the other restore has no record of, which %s', async (_label, shares, expected) => {
    const fake = daemon({ c1: shares ? ['volume-a', 'volume-b'] : ['volume-a'], c2: ['volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await heldRestore(fake, 'volume-b', ['c2'], 'swapping');
    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: a, action: 'retry' });
    expect(seen(fake, 'c1')).toEqual(expected);
    await overwrite.resolveOverwriteIntent(deps(fake), { intentId: b, action: 'retry' });
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it('leaves the fence owed when Docker does not say what such a container mounts', async () => {
    const fake = daemon({ c1: ['volume-a'], c2: ['volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    await heldRestore(fake, 'volume-b', ['c2'], 'swapping');
    const refuse = Promise.reject(new Error('daemon gone'));
    refuse.catch(() => undefined);
    delayContainerCall(fake, 'inspect', 'c1', refuse, () => undefined);
    await overwrite.reconcileOverwriteIntent(deps(fake), intents.RestoreIntentStore.getInstance().get(a)!);
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    expect(intents.RestoreIntentStore.getInstance().get(a)?.fenceState).toBe('release_failed');
  });
});

describe('a fence that goes up while another restore releases', () => {
  /** A restore about to put its fence up: admitted, with what Docker showed at admission. */
  async function admittedRestore(fake: Daemon, volume: string, holds: string[]): Promise<string> {
    const id = await heldRestore(fake, volume, [], 'fenced');
    fence.RestoreFenceStore.getInstance().setFenceState(id, 'none');
    fence.RestoreFenceStore.getInstance().recordMembers(id, holds.map((held) => asSeen(fake.containers.get(held)!)));
    return id;
  }

  it('waits for the start under way, and then stops that container itself', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await admittedRestore(fake, 'volume-b', ['c1']);
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'start', 'c1', hold.promise, entered.open);
    const release = fence.releaseRestoreFence(a, fake.docker, { restart: true });
    await entered.promise;
    const store = fence.RestoreFenceStore.getInstance();
    const applied = fence.applyRestoreFence(b, fake.docker, store.listMembers(b));
    hold.open();
    await Promise.all([release, applied]);
    expect(fake.calls.slice(-3)).toEqual(['start:c1', 'update:c1', 'stop:c1']);
    expect(seen(fake, 'c1')).toEqual(STOPPED);
  });

  it('does not start it when the fence goes up while its mounts are looked at', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-c'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    // Its record says nothing about c1, so the mounts of c1 are read.
    await heldRestore(fake, 'volume-c', ['c2'], 'swapping');
    const b = await admittedRestore(fake, 'volume-b', ['c1']);
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'inspect', 'c1', hold.promise, entered.open);
    const release = fence.releaseRestoreFence(a, fake.docker, { restart: true });
    await entered.promise;
    fence.RestoreFenceStore.getInstance().setFenceState(b, 'held');
    hold.open();
    await release;
    expect(fake.calls).not.toContain('start:c1');
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    expect(fence.RestoreFenceStore.getInstance().listMembers(b)).toMatchObject([{ restartPolicy: ALWAYS, wasRunning: true, releasedAt: null }]);
  });

  it('leaves it to a restore with no record of it whose fence goes up while its mounts are looked at', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-c'], c3: ['volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    await heldRestore(fake, 'volume-c', ['c2'], 'swapping');
    const b = await admittedRestore(fake, 'volume-b', ['c3']);
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'inspect', 'c1', hold.promise, entered.open);
    const release = fence.releaseRestoreFence(a, fake.docker, { restart: true });
    await entered.promise;
    fence.RestoreFenceStore.getInstance().setFenceState(b, 'held');
    hold.open();
    await release;
    expect(fake.calls).not.toContain('start:c1');
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    expect(fence.RestoreFenceStore.getInstance().getMember(b, 'c1')).toMatchObject({ restartPolicy: ALWAYS, wasRunning: true, releasedAt: null });
  });

  it.each(['has settled', 'has let it go'])('gives it back itself when the other restore %s while its mounts are looked at', async (how) => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-b'] });
    const looked = asSeen(fake.containers.get('c1')!);
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await heldRestore(fake, 'volume-b', ['c2'], 'completion_unknown');
    const store = fence.RestoreFenceStore.getInstance();
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'inspect', 'c1', hold.promise, entered.open);
    const release = fence.releaseRestoreFence(a, fake.docker, { restart: true });
    await entered.promise;
    if (how === 'has settled') {
      store.setFenceState(b, 'released');
    } else {
      store.recordMembers(b, [looked]);
      store.markMemberReleased(b, 'c1', 7);
    }
    hold.open();
    await release;
    expect(seen(fake, 'c1')).toEqual(RUNNING);
    expect(store.getMember(b, 'c1')?.releasedAt).toBe(how === 'has settled' ? undefined : 7);
  });

  it.each([true, false])('tells a restore that has only recorded it what it was before (restart: %s)', async (restart) => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await admittedRestore(fake, 'volume-b', ['c1']);
    const store = fence.RestoreFenceStore.getInstance();
    expect(store.getMember(b, 'c1')).toMatchObject({ restartPolicy: PINNED, wasRunning: false });
    await fence.releaseRestoreFence(a, fake.docker, { restart });
    // After an accept a person starts it, so the other restore does not.
    expect(store.getMember(b, 'c1')).toMatchObject({ restartPolicy: ALWAYS, wasRunning: restart, releasedAt: null });
  });

  it('releases it once when two restores let go of it at the same time', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'rolled_back');
    const b = await heldRestore(fake, 'volume-b', ['c1'], 'rolled_back');
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'start', 'c1', hold.promise, entered.open);
    const first = fence.releaseRestoreFence(b, fake.docker, { restart: true });
    await entered.promise;
    const second = fence.releaseRestoreFence(a, fake.docker, { restart: true });
    hold.open();
    await Promise.all([first, second]);
    expect(seen(fake, 'c1')).toEqual(RUNNING);
    expect(fake.calls.filter((call) => call === 'start:c1')).toHaveLength(1);
  });

  it('also gives back a container that is handed to it while it releases another', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c3: ['volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'swapping');
    // This one has no record of c1, and learns of it only when the other restore lets go.
    const b = await heldRestore(fake, 'volume-b', ['c3'], 'swapping');
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'start', 'c3', hold.promise, entered.open);
    const first = fence.releaseRestoreFence(b, fake.docker, { restart: true });
    await entered.promise;
    await fence.releaseRestoreFence(a, fake.docker, { restart: true });
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    hold.open();
    await first;
    expect([seen(fake, 'c1'), seen(fake, 'c3')]).toEqual([RUNNING, RUNNING]);
  });

  it('keeps a claim that arrives while its own release reads what the container mounts', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-c'] });
    const settled = await heldRestore(fake, 'volume-a', ['c1'], 'rolled_back');
    const later = await heldRestore(fake, 'volume-b', ['c1'], 'completion_unknown');
    await heldRestore(fake, 'volume-c', ['c2'], 'swapping');
    const hold = gate();
    const entered = gate();
    delayContainerCall(fake, 'inspect', 'c1', hold.promise, entered.open);
    const first = fence.releaseRestoreFence(later, fake.docker, { restart: true });
    await entered.promise;
    // Only this one knows what c1 was, and it leaves c1 to the one above.
    const second = fence.releaseRestoreFence(settled, fake.docker, { restart: true });
    await new Promise((resolve) => { setImmediate(resolve); });
    hold.open();
    await Promise.all([first, second]);
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it('knows what the container was when the next start finds the record not yet refreshed', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    // Admitted while c1 was stopped and pinned by the other restore.
    const b = await admittedRestore(fake, 'volume-b', ['c1']);
    await fence.releaseRestoreFence(a, fake.docker, { restart: true });
    expect(seen(fake, 'c1')).toEqual(RUNNING);
    fence.RestoreFenceStore.getInstance().setFenceState(b, 'held');
    await overwrite.reconcileOverwriteIntentsAtStartup(deps(fake));
    expect(phaseOf(b)).toBe('rolled_back');
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it('leaves a running container alone when its record is from before another restore let it go', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    // The admission looks at c1, the other restore gives it back, and then the admission records what it saw.
    const looked = asSeen(fake.containers.get('c1')!);
    await fence.releaseRestoreFence(a, fake.docker, { restart: true });
    const b = await admittedRestore(fake, 'volume-b', []);
    fence.RestoreFenceStore.getInstance().recordMembers(b, [looked]);
    // The next start finds the fence up and the record not yet refreshed.
    fence.RestoreFenceStore.getInstance().setFenceState(b, 'held');
    await overwrite.reconcileOverwriteIntentsAtStartup(deps(fake));
    expect(phaseOf(b)).toBe('rolled_back');
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it('keeps what was handed over when the fence refreshes what it recorded', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await admittedRestore(fake, 'volume-b', ['c1']);
    const store = fence.RestoreFenceStore.getInstance();
    store.setFenceState(b, 'held');
    await fence.releaseRestoreFence(a, fake.docker, { restart: true });
    // Docker shows it stopped and pinned, by the restore that let go of it.
    store.recordMembers(b, [asSeen(fake.containers.get('c1')!)]);
    expect(store.listMembers(b)).toMatchObject([{ restartPolicy: ALWAYS, wasRunning: true }]);
    await fence.releaseRestoreFence(b, fake.docker, { restart: true });
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it('gives back what was handed over when the fence is given up before it stopped anything', async () => {
    const fake = daemon({ c1: ['volume-a', 'volume-b'], c2: ['volume-b'] });
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await admittedRestore(fake, 'volume-b', ['c1', 'c2']);
    fence.RestoreFenceStore.getInstance().setFenceState(b, 'held');
    await fence.releaseRestoreFence(a, fake.docker, { restart: true });
    expect(seen(fake, 'c1')).toEqual(STOPPED);
    // An operator stopped this one since the restore was admitted: it stays so.
    fake.containers.get('c2')!.State = 'exited';
    fence.abandonRestoreFence(b);
    await expect(overwrite.rollbackIntent(deps(fake), b)).resolves.toBe('rolled_back');
    expect(seen(fake, 'c1')).toEqual(RUNNING);
    expect(seen(fake, 'c2').state).toBe('exited');
    expect(fake.calls).not.toContain('update:c2');
    expect(fence.RestoreFenceStore.getInstance().liveFencedVolumeNames()).toEqual([]);
  });
});

describe('a container a directory restore has no record of', () => {
  const DIRECTORY = '/srv/app/data';
  const paths: FsTargetPaths = { senchoPath: DIRECTORY, hostPath: DIRECTORY, aliases: [] };
  const bind = (Source: string, RW = true) => ({ Type: 'bind', Source, RW });
  const volume = (Name: string) => ({ Type: 'volume', Name });

  /** Settle a volume restore that stopped c1 beside a directory restore, and say how c1 is left. */
  async function settleBeside(mount: { Type: string }, setUp: (fake: Daemon) => void = () => undefined) {
    const fake = daemon({ c1: ['volume-a'], c2: [] });
    fake.containers.get('c1')!.Mounts.push(mount as never);
    const devices: Record<string, string> = { 'on-directory': DIRECTORY, 'on-parent': '/srv/app', elsewhere: '/srv/other' };
    const listed = [{ Name: 'volume-a' }, { Name: 'plain' }, ...Object.entries(devices).map(([Name, device]) => ({
      Name, Options: { type: 'none', o: 'bind', device },
    }))].map((entry) => ({ Driver: 'local', Options: null, ...entry }));
    vi.spyOn(fake.docker, 'listVolumes').mockResolvedValue({ Volumes: listed, Warnings: [] } as never);
    vi.spyOn(SelfIdentityService.getInstance(), 'getBindMounts').mockResolvedValue(null);
    const a = await heldRestore(fake, 'volume-a', ['c1'], 'completion_unknown');
    const b = await heldRestore(fake, 'fs:directory-key', ['c2'], 'completion_unknown', paths);
    setUp(fake);
    await fence.releaseRestoreFence(a, fake.docker, { restart: true });
    return { fake, b, left: seen(fake, 'c1') };
  }

  it.each([
    ['binds the directory', bind(DIRECTORY), STOPPED],
    ['binds a path inside it', bind(`${DIRECTORY}/db`, false), STOPPED],
    ['binds a parent it can write', bind('/srv/app'), STOPPED],
    ['binds a parent read-only', bind('/srv/app', false), RUNNING],
    ['binds another directory', bind('/srv/other'), RUNNING],
    ['reaches the directory through a named volume', volume('on-directory'), STOPPED],
    ['reaches a parent through a named volume', volume('on-parent'), STOPPED],
    ['mounts a volume Docker does not list', volume('unlisted'), STOPPED],
    ['mounts a named volume on another directory', volume('elsewhere'), RUNNING],
    ['mounts a plain volume', volume('plain'), RUNNING],
  ])('goes by the mounts of one that %s', async (_label, mount, expected) => {
    const { fake, b, left } = await settleBeside(mount);
    expect(left).toEqual(expected);
    // The directory restore gives back what was left to it.
    await fence.releaseRestoreFence(b, fake.docker, { restart: true });
    expect(seen(fake, 'c1')).toEqual(RUNNING);
  });

  it.each([
    ['the volumes of the node', volume('plain'), (fake: Daemon) => {
      vi.spyOn(fake.docker, 'listVolumes').mockRejectedValue(new Error('daemon gone'));
    }],
    ['its own mounts', bind('/srv/other'), () => {
      vi.spyOn(SelfIdentityService.getInstance(), 'getBindMounts').mockRejectedValue(new Error('inspect failed'));
    }],
    ['the paths of the restore', bind('/srv/other'), () => {
      recoveryDbModule.recoveryDb().prepare('UPDATE recovery_restore_intents SET target_paths_json = NULL').run();
    }],
  ])('leaves it stopped when Sencho cannot read %s', async (_label, mount, setUp) => {
    expect((await settleBeside(mount, setUp)).left).toEqual(STOPPED);
  });
});
