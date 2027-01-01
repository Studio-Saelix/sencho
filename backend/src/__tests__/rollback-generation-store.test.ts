/**
 * Unit tests for RollbackGenerationStore: capture staging, checksum verify,
 * restore round-trip, mid-capture failure isolation, and managed-set tombstones.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import path from 'path';
import os from 'os';
import { promises as fsPromises } from 'fs';
import { randomUUID } from 'crypto';

const mockState = { composeDir: '', composeDirs: new Map<number, string>() };

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getComposeDir: (nodeId?: number) => mockState.composeDirs.get(nodeId ?? 1) ?? mockState.composeDir,
      getDefaultNodeId: () => 1,
    }),
  },
}));

vi.mock('../utils/debug', () => ({
  isDebugEnabled: () => false,
}));

vi.mock('../services/DockerController', () => ({
  default: { getInstance: () => ({ listBindSources: async () => [] }) },
}));

import { RollbackGenerationStore } from '../services/RollbackGenerationStore';
import { MountedFiles } from '../services/mountedFiles';
import type { ResolvedRollbackInventory } from '../types/rollbackGeneration';

const NODE = 1;

/**
 * Make the first write of `rel` fail, after the files restored before it have
 * been published. Only the first, so the revert that follows can write it back.
 */
async function failWriteOf(rel: string): Promise<void> {
  const { FileSystemService } = await import('../services/FileSystemService');
  const realWrite = FileSystemService.prototype.writeStackFile;
  let failed = false;
  vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
    this: InstanceType<typeof FileSystemService>,
    stack,
    relPath,
    content,
    opts,
  ) {
    if (relPath === rel && !failed) {
      failed = true;
      throw new Error('injected write failure');
    }
    return realWrite.call(this, stack, relPath, content, opts);
  });
}

/**
 * Make the first staged write of `name` fail to apply its permission bits, as a
 * filesystem that refuses chmod would (`EPERM`) or as a failing disk would
 * (any other code). The mode rides with the bytes in one
 * staged write, so the restore of a private entry fails before it publishes.
 */
function failFirstStagedChmod(name: string, code = 'EPERM'): void {
  let failed = false;
  const realOpen = fsPromises.open.bind(fsPromises);
  vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
    const fh = await realOpen(...args);
    if (failed || !path.basename(String(args[0])).startsWith(`${name}.sencho-tmp`)) return fh;
    fh.chmod = (async () => {
      failed = true;
      throw Object.assign(new Error(`chmod failed: ${code}`), { code });
    }) as typeof fh.chmod;
    return fh;
  }) as typeof fsPromises.open);
}

function inventoryFor(
  stackName: string,
  files: Array<{
    relativePath: string;
    absolutePath: string | null;
    kind?: ResolvedRollbackInventory['entries'][number]['dependencyKind'];
    sensitivity?: ResolvedRollbackInventory['entries'][number]['sensitivity'];
  }>,
): ResolvedRollbackInventory {
  return {
    entries: files.map((f) => ({
      relativePath: f.relativePath,
      dependencyKind: f.kind ?? 'compose-root',
      provenance: 'authored' as const,
      sensitivity: f.sensitivity ?? 'low',
      absolutePath: f.absolutePath,
    })),
    invocation: {
      composeArgsPrefix: [],
      projectDirectory: null,
      projectName: stackName,
      explicitComposeFiles: files.map((f) => f.relativePath).filter((p) => !p.includes('/')),
      meshEnabled: false,
      meshOverrideRelativePath: null,
    },
    git: null,
    appliedDeploySpec: null,
    lastAppliedContentHash: null,
    manifestState: null,
    manifestGeneration: null,
    coverageRefusal: null,
    recoveryRefusal: null,
    uncapturedInputs: [],
    uncapturedRelativePaths: [],
    ownedUncapturedRelativePaths: [],
    applicationDataPaths: [],
    applicationDataPathPrefixes: [],
    dynamicApplicationDataSources: [],
    unparsedComposeSources: [],
  };
}

describe('RollbackGenerationStore', () => {
  let composeDir: string;
  let dataDir: string;
  let originalDataDir: string | undefined;

  beforeEach(async () => {
    composeDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-compose-'));
    dataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-data-'));
    mockState.composeDir = composeDir;
    mockState.composeDirs = new Map([[1, composeDir]]);
    originalDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
  });

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    await fsPromises.rm(composeDir, { recursive: true, force: true });
    await fsPromises.rm(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('captures and restores a nested path round-trip', async () => {
    const stackName = 'web';
    const stackDir = path.join(composeDir, stackName);
    const nestedRel = 'includes/base.yaml';
    await fsPromises.mkdir(path.join(stackDir, 'includes'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: a\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, nestedRel), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      { relativePath: nestedRel, absolutePath: path.join(stackDir, nestedRel), kind: 'include' },
    ]);

    const manifest = await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inv,
      operationKind: 'manual_backup',
    });

    expect(manifest.managedRelativePaths).toEqual(['compose.yaml', nestedRel].sort((a, b) => a.localeCompare(b)));
    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    await expect(fsPromises.access(path.join(genDir, 'generation.json'))).resolves.toBeUndefined();
    await expect(fsPromises.access(path.join(genDir, 'files', nestedRel))).resolves.toBeUndefined();

    // Mutate live files, then restore
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: { mutated: {} }\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, nestedRel), 'services: { mutated: true }\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, [
      'compose.yaml',
      nestedRel,
    ]);

    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe(
      'services:\n  app:\n    image: a\n',
    );
    expect(await fsPromises.readFile(path.join(stackDir, nestedRel), 'utf8')).toBe('services: {}\n');
  });

  describe('declaration set bracket', () => {
    async function twoLayerGeneration(stackName: string): Promise<{ stackDir: string; generationId: string }> {
      const stackDir = path.join(composeDir, stackName);
      await fsPromises.mkdir(stackDir, { recursive: true });
      await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  web: {}\n', 'utf8');
      await fsPromises.writeFile(path.join(stackDir, 'aux.yaml'), 'services:\n  db: {}\n', 'utf8');
      const generationId = randomUUID();
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inventoryFor(stackName, [
          { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
          { relativePath: 'aux.yaml', absolutePath: path.join(stackDir, 'aux.yaml') },
        ]),
        operationKind: 'manual_backup',
      });
      await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  web: {}\n  db: {}\n', 'utf8');
      await fsPromises.writeFile(path.join(stackDir, 'aux.yaml'), 'services: {}\n', 'utf8');
      return { stackDir, generationId };
    }

    it('is open while a restore rewrites the layers and until the transaction is committed', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-restore';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      const realWrite = FileSystemService.prototype.writeStackFile;
      const seen: Array<number | null> = [];
      vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
        this: InstanceType<typeof FileSystemService>,
        ...args: Parameters<typeof realWrite>
      ) {
        seen.push(fsSvc.declarationSetEpoch(stackName));
        return realWrite.apply(this, args);
      });

      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);

      expect(seen).toEqual([null, null]);
      // The Git side is restored after compose and the probe, so the files and
      // the applied file list still disagree once the layers are written.
      expect(fsSvc.declarationSetEpoch(stackName)).toBeNull();

      await RollbackGenerationStore.commitRestoreTransaction(NODE, stackName, generationId);
      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('is whole again when a restored transaction is reverted by reconciliation', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-reconcile';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);

      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);
      expect(fsSvc.declarationSetEpoch(stackName)).toBeNull();

      await expect(RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId)).resolves.toBe(true);
      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('is whole once the transaction is committed even when removing the snapshot fails', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-commit-cleanup';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);
      expect(RollbackGenerationStore.isRestoreInFlight(NODE, stackName, generationId)).toBe(true);

      const realRm = fsPromises.rm.bind(fsPromises);
      vi.spyOn(fsPromises, 'rm').mockImplementation(async (target, ...rest) => {
        if (String(target).endsWith('pre-restore')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return realRm(target, ...rest);
      });
      await expect(RollbackGenerationStore.commitRestoreTransaction(NODE, stackName, generationId)).rejects.toThrow('busy');

      expect(RollbackGenerationStore.isRestoreInFlight(NODE, stackName, generationId)).toBe(false);
      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('stays open for the revert when the intent cannot be removed at commit', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-commit-intent';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);

      const realRm = fsPromises.rm.bind(fsPromises);
      const rm = vi.spyOn(fsPromises, 'rm').mockImplementation(async (target, ...rest) => {
        if (String(target).endsWith('restore-intent.json')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        return realRm(target, ...rest);
      });
      await expect(RollbackGenerationStore.commitRestoreTransaction(NODE, stackName, generationId)).rejects.toThrow('read-only');
      expect(RollbackGenerationStore.isRestoreInFlight(NODE, stackName, generationId)).toBe(true);
      expect(fsSvc.declarationSetEpoch(stackName)).toBeNull();

      rm.mockRestore();
      await expect(RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId)).resolves.toBe(true);
      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('is not in flight when the intent cannot be written', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-intent-write';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      const realWrite = fsPromises.writeFile.bind(fsPromises);
      vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (target, ...rest) => {
        if (String(target).endsWith('restore-intent.json')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return realWrite(target, ...rest);
      });

      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']),
      ).rejects.toThrow('no space');

      expect(RollbackGenerationStore.isRestoreInFlight(NODE, stackName, generationId)).toBe(false);
      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('is whole when reconciliation finds the intent already gone', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-intent-gone';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);
      const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
      await fsPromises.rm(path.join(genDir, 'restore-intent.json'));

      await expect(RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId)).resolves.toBe(false);
      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('stays unknown when the restore intent cannot be read', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-intent-corrupt';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);
      const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
      await fsPromises.writeFile(path.join(genDir, 'restore-intent.json'), '{not json', 'utf8');

      await expect(RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId)).rejects.toThrow('Corrupt');
      expect(RollbackGenerationStore.isRestoreInFlight(NODE, stackName, generationId)).toBe(false);
      expect(fsSvc.declarationSetEpoch(stackName)).toBeNull();
    });

    it('is whole again when a failed restore is reverted', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-revert';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      const realWrite = FileSystemService.prototype.writeStackFile;
      let calls = 0;
      vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
        this: InstanceType<typeof FileSystemService>,
        ...args: Parameters<typeof realWrite>
      ) {
        calls += 1;
        if (calls === 2) throw new Error('disk full');
        return realWrite.apply(this, args);
      });

      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']),
      ).rejects.toThrow('disk full');

      expect(fsSvc.declarationSetEpoch(stackName)).not.toBeNull();
    });

    it('stays unknown when a failed restore cannot be reverted', async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      const stackName = 'bracket-stuck';
      const { generationId } = await twoLayerGeneration(stackName);
      const fsSvc = FileSystemService.getInstance(NODE);
      const realWrite = FileSystemService.prototype.writeStackFile;
      let calls = 0;
      vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
        this: InstanceType<typeof FileSystemService>,
        ...args: Parameters<typeof realWrite>
      ) {
        calls += 1;
        if (calls >= 2) throw new Error('disk full');
        return realWrite.apply(this, args);
      });
      vi.spyOn(console, 'error').mockImplementation(() => { /* silence the revert failure log */ });

      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']),
      ).rejects.toMatchObject({ restoreRevertFailed: true });

      expect(fsSvc.declarationSetEpoch(stackName)).toBeNull();
    });
  });

  it('keeps a live application-data path that the generation records as a tombstone', async () => {
    const stackName = 'protected';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'sub'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      {
        relativePath: 'sub/data.env',
        absolutePath: null,
        kind: 'env_file',
        sensitivity: 'medium',
      },
    ]);
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inv,
    });

    // The file appears after capture, but the live project uses the same path
    // as application data. The managed-role tombstone must not delete it.
    await fsPromises.writeFile(path.join(stackDir, 'sub', 'data.env'), 'TOKEN=application-data\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', 'sub/data.env'],
      undefined,
      false,
      false,
      ['sub/data.env'],
    );

    expect(await fsPromises.readFile(path.join(stackDir, 'sub', 'data.env'), 'utf8')).toBe(
      'TOKEN=application-data\n',
    );
  });

  it('deletes nothing when live ownership is unclear', async () => {
    const stackName = 'unclear';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'sub'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      {
        relativePath: 'sub/data.env',
        absolutePath: null,
        kind: 'env_file',
        sensitivity: 'medium',
      },
    ]);
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inv,
    });

    await fsPromises.writeFile(path.join(stackDir, 'sub', 'data.env'), 'TOKEN=application-data\n', 'utf8');

    // An unparsed live compose source can name any path, including this
    // tombstoned one. The safe rule is the dynamic-source rule: write what the
    // generation holds and delete nothing.
    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', 'sub/data.env'],
      undefined,
      false,
      true,
    );

    expect(await fsPromises.readFile(path.join(stackDir, 'sub', 'data.env'), 'utf8')).toBe(
      'TOKEN=application-data\n',
    );
  });

  it('does not delete a managed path beneath a protected directory', async () => {
    const stackName = 'dirbind';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'data'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      { relativePath: 'data/app.env', absolutePath: null, kind: 'env_file' },
      { relativePath: 'database.env', absolutePath: null, kind: 'env_file' },
    ]);
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inv,
    });

    await fsPromises.writeFile(path.join(stackDir, 'data', 'app.env'), 'TOKEN=application-data\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'database.env'), 'TOKEN=stale\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', 'data/app.env', 'database.env'],
      undefined,
      false,
      false,
      [],
      ['data'],
    );

    // A directory bind mounts everything beneath it, so a managed file there
    // is data. A sibling prefix such as `database.env` is not a descendant and
    // is still removed.
    expect(await fsPromises.readFile(path.join(stackDir, 'data', 'app.env'), 'utf8')).toBe(
      'TOKEN=application-data\n',
    );
    await expect(fsPromises.stat(path.join(stackDir, 'database.env'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('leaves no final generation dir when capture fails mid-write', async () => {
    const stackName = 'failcap';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.mkdir(path.join(stackDir, 'configs'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'configs', 'app.conf'), 'ok\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      {
        relativePath: 'configs/app.conf',
        absolutePath: path.join(stackDir, 'configs', 'app.conf'),
        kind: 'config',
        sensitivity: 'high',
      },
    ]);

    const realWriteFile = fsPromises.writeFile.bind(fsPromises);
    const writeSpy = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (file, data, options) => {
      const normalized = path.normalize(String(file));
      if (normalized.includes(`${path.sep}configs${path.sep}app.conf`) && normalized.includes('staging-')) {
        throw new Error('disk full during capture');
      }
      return realWriteFile(file, data, options);
    });

    try {
      await expect(
        RollbackGenerationStore.captureGeneration({
          nodeId: NODE,
          stackName,
          generationId,
          inventory: inv,
        }),
      ).rejects.toThrow(/disk full during capture/);

      const finalDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
      await expect(fsPromises.access(finalDir)).rejects.toMatchObject({ code: 'ENOENT' });

      const gensRoot = RollbackGenerationStore.getGenerationsRoot(NODE, stackName);
      let leftoverStaging = false;
      try {
        const entries = await fsPromises.readdir(gensRoot);
        leftoverStaging = entries.some((e) => e.startsWith('staging-'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      expect(leftoverStaging).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('refuses restore when a checksum is corrupt before mutating live files', async () => {
    const stackName = 'corrupt';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    const original = 'services:\n  app:\n    image: good\n';
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), original, 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    await fsPromises.writeFile(path.join(genDir, 'files', 'compose.yaml'), 'services: { tampered: true }\n', 'utf8');

    const liveMutated = 'services: { live: true }\n';
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), liveMutated, 'utf8');

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml']),
    ).rejects.toThrow(/Checksum mismatch/);

    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe(liveMutated);
  });

  it('tombstones post-capture managed additions and leaves unrelated files', async () => {
    const stackName = 'tomb';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'configs'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'configs', 'app.conf'), 'v1\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        {
          relativePath: 'configs/app.conf',
          absolutePath: path.join(stackDir, 'configs', 'app.conf'),
          kind: 'config',
          sensitivity: 'high',
        },
      ]),
    });

    // Post-capture addition inside the managed discovery set
    await fsPromises.writeFile(path.join(stackDir, 'configs', 'extra.conf'), 'new\n', 'utf8');
    // Unrelated file outside managed discovery
    await fsPromises.writeFile(path.join(stackDir, 'README.md'), 'keep me\n', 'utf8');
    // Mutate a present managed file
    await fsPromises.writeFile(path.join(stackDir, 'configs', 'app.conf'), 'v2\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, [
      'compose.yaml',
      'configs/app.conf',
      'configs/extra.conf',
    ]);

    expect(await fsPromises.readFile(path.join(stackDir, 'configs', 'app.conf'), 'utf8')).toBe('v1\n');
    await expect(fsPromises.access(path.join(stackDir, 'configs', 'extra.conf'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fsPromises.readFile(path.join(stackDir, 'README.md'), 'utf8')).toBe('keep me\n');
  });

  it('encrypts medium sensitivity entries and refuses symlink escapes', async () => {
    const stackName = 'secure';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, '.env'), 'SECRET=1\n', 'utf8');

    const outside = path.join(composeDir, 'outside-secret.txt');
    await fsPromises.writeFile(outside, 'escaped\n', 'utf8');
    const linkPath = path.join(stackDir, 'escape.link');
    let symlinkOk = true;
    try {
      await fsPromises.symlink(outside, linkPath);
    } catch {
      symlinkOk = false;
    }

    if (symlinkOk) {
      await expect(
        RollbackGenerationStore.captureGeneration({
          nodeId: NODE,
          stackName,
          generationId: randomUUID(),
          inventory: inventoryFor(stackName, [
            { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
            {
              relativePath: 'escape.link',
              absolutePath: linkPath,
              kind: 'other',
              sensitivity: 'low',
            },
          ]),
        }),
      ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
    }

    const generationId = randomUUID();
    const manifest = await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        {
          relativePath: '.env',
          absolutePath: path.join(stackDir, '.env'),
          kind: 'interpolation-env',
          sensitivity: 'medium',
        },
      ]),
    });
    const envEntry = manifest.entries.find((e) => e.relativePath === '.env');
    expect(envEntry?.encrypted).toBe(true);
    expect(envEntry?.state).toBe('present');
  });
  it('reverts an interrupted multi-file restore from pre-restore snapshot', async () => {
    const stackName = 'tx';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'includes'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'OLD_BASE\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'includes/base.yaml'), 'OLD_INC\n', 'utf8');
    await fsPromises.chmod(path.join(stackDir, 'includes/base.yaml'), 0o640);

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      { relativePath: 'includes/base.yaml', absolutePath: path.join(stackDir, 'includes/base.yaml'), kind: 'include' },
    ]);
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inv,
      operationKind: 'manual_backup',
    });

    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'NEW_BASE\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'includes/base.yaml'), 'NEW_INC\n', 'utf8');

    const { FileSystemService } = await import('../services/FileSystemService');
    const originalWrite = FileSystemService.prototype.writeStackFile;
    let n = 0;
    vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
      this: InstanceType<typeof FileSystemService>,
      stack,
      rel,
      content,
      opts,
    ) {
      n += 1;
      if (n === 2) throw new Error('injected write failure');
      return originalWrite.call(this, stack, rel, content, opts);
    });

    const previousUmask = process.umask(0o022);
    try {
      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'includes/base.yaml']),
      ).rejects.toThrow(/injected write failure/);
    } finally {
      process.umask(previousUmask);
    }

    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('NEW_BASE\n');
    expect(await fsPromises.readFile(path.join(stackDir, 'includes/base.yaml'), 'utf8')).toBe('NEW_INC\n');
    if (process.platform !== 'win32') {
      // The revert restores each preimage through the same staged write, so the
      // captured mode comes back with the bytes instead of the umask's.
      expect((await fsPromises.stat(path.join(stackDir, 'includes/base.yaml'))).mode & 0o777).toBe(0o640);
    }

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    await expect(fsPromises.access(path.join(genDir, 'restore-intent.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restores the prior bytes and mode of an in-stack link target when a restore fails', async () => {
    if (process.platform === 'win32') return;

    const stackName = 'linkwrite';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'app.env'), 'MARK=captured\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      // The env file comes first, so it is restored before compose.yaml fails.
      inventory: inventoryFor(stackName, [
        {
          relativePath: 'app.env',
          absolutePath: path.join(stackDir, 'app.env'),
          kind: 'env_file',
          sensitivity: 'medium',
        },
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    // Before restore, an operator swaps the managed env file for a link that
    // stays inside the stack. The restore write follows the link, so the bytes
    // that change are the target's, and the next file then fails to restore,
    // which is the failure this has to survive.
    const targetPath = path.join(stackDir, 'target.env');
    await fsPromises.rm(path.join(stackDir, 'app.env'));
    await fsPromises.writeFile(targetPath, 'MARK=before-restore\n', 'utf8');
    await fsPromises.chmod(targetPath, 0o600);
    await fsPromises.symlink('target.env', path.join(stackDir, 'app.env'));

    // The env file is restored first, through the link, and compose.yaml then
    // fails, so the target's bytes have been replaced when the revert starts.
    await failWriteOf('compose.yaml');
    // The preimage target is owner-only. The promotion of the restored bytes
    // must carry that mode, not the process umask's creation mode.
    const previousUmask = process.umask(0o022);
    try {
      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['app.env', 'compose.yaml']),
      ).rejects.toThrow(/injected write failure/);
    } finally {
      process.umask(previousUmask);
    }

    // The revert has to put the target's own bytes and mode back, not just
    // leave the link alone, and the link itself is still the operator's.
    expect(await fsPromises.readFile(targetPath, 'utf8')).toBe('MARK=before-restore\n');
    expect((await fsPromises.stat(targetPath)).mode & 0o777).toBe(0o600);
    expect((await fsPromises.lstat(path.join(stackDir, 'app.env'))).isSymbolicLink()).toBe(true);
    expect(await fsPromises.readlink(path.join(stackDir, 'app.env'))).toBe('target.env');

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    // Bytes, link and mode are all back, so there is no longer a restore
    // half-applied and the snapshot is not needed for a retry.
    await expect(fsPromises.access(path.join(genDir, 'restore-intent.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      RollbackGenerationStore.hasPendingRestoreIntent(NODE, stackName, generationId),
    ).resolves.toBe(false);
  });

  it('restores a sensitive entry behind an in-stack link into the link target, no wider than it was captured', async () => {
    if (process.platform === 'win32') return;

    const stackName = 'linksensitive';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'app.env'), 'MARK=captured\n', 'utf8');
    await fsPromises.chmod(path.join(stackDir, 'app.env'), 0o600);

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        {
          relativePath: 'app.env',
          absolutePath: path.join(stackDir, 'app.env'),
          kind: 'env_file',
          sensitivity: 'medium',
        },
      ]),
    });

    // The managed env file has become a link that stays inside the stack, to a
    // target that is readable by others.
    const targetPath = path.join(stackDir, 'target.env');
    await fsPromises.rm(path.join(stackDir, 'app.env'));
    await fsPromises.writeFile(targetPath, 'MARK=before-restore\n', 'utf8');
    await fsPromises.chmod(targetPath, 0o644);
    await fsPromises.symlink('target.env', path.join(stackDir, 'app.env'));

    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['app.env']);

    // The mode rides with the bytes on the staged target, so the sensitive
    // content is as private as at capture and the link is still the operator's.
    expect(await fsPromises.readFile(targetPath, 'utf8')).toBe('MARK=captured\n');
    expect((await fsPromises.stat(targetPath)).mode & 0o777).toBe(0o600);
    expect((await fsPromises.lstat(path.join(stackDir, 'app.env'))).isSymbolicLink()).toBe(true);
  });

  it('keeps the snapshot and intent when the compensation cannot restore a private mode, then retries', async () => {
    if (process.platform === 'win32') return;

    const stackName = 'linkmodefail';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'app.env'), 'MARK=captured\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'last.env'), 'LAST=captured\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        ...['app.env', 'last.env'].map((relativePath) => ({
          relativePath,
          absolutePath: path.join(stackDir, relativePath),
          kind: 'env_file' as const,
          sensitivity: 'medium' as const,
        })),
      ]),
    });
    await fsPromises.writeFile(path.join(stackDir, 'last.env'), 'LAST=before-restore\n', 'utf8');

    const targetPath = path.join(stackDir, 'target.env');
    await fsPromises.rm(path.join(stackDir, 'app.env'));
    await fsPromises.writeFile(targetPath, 'MARK=before-restore\n', 'utf8');
    await fsPromises.chmod(targetPath, 0o600);
    await fsPromises.symlink('target.env', path.join(stackDir, 'app.env'));

    // The target is restored, and then the system refuses every mode. The
    // restore fails on the last file, and the revert's write for the target
    // fails the same way, so the revert cannot complete.
    let writes = 0;
    const fsModule = await import('fs');
    const originalOpen = fsModule.promises.open;
    const openSpy = vi.spyOn(fsModule.promises, 'open').mockImplementation(async (...args) => {
      const fh = await originalOpen.apply(fsModule.promises, args as Parameters<typeof originalOpen>);
      if (/(target|last)\.env\.sencho-tmp-/.test(String(args[0])) && (writes += 1) > 1) {
        (fh as unknown as { chmod: () => Promise<void> }).chmod = () =>
          Promise.reject(Object.assign(new Error('injected permission failure'), { code: 'EPERM' }));
      }
      return fh;
    });

    const previousUmask = process.umask(0o022);
    let failure: unknown = null;
    try {
      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'app.env', 'last.env'], undefined, false, false, [], [], { mounted: new MountedFiles() });
    } catch (e) {
      failure = e;
    } finally {
      process.umask(previousUmask);
    }

    // The mode application fails before the preimage bytes are promoted, so the
    // revert cannot claim completeness: the caller classifies the failure as
    // post-mutation, and the durable evidence stays for the retry.
    expect(failure).toMatchObject({ code: 'RESTORE_CHMOD_FAILED', restoreRevertFailed: true });

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    await expect(
      RollbackGenerationStore.hasPendingRestoreIntent(NODE, stackName, generationId),
    ).resolves.toBe(true);
    await expect(fsPromises.access(path.join(genDir, 'pre-restore', 'index.json'))).resolves.toBeUndefined();

    openSpy.mockRestore();

    // Startup reconciliation owns the retry: it replays the same snapshot and
    // only then drops the intent.
    await expect(
      RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId),
    ).resolves.toBe(true);
    const afterRetry = await fsPromises.open(targetPath, 'r');
    try {
      expect(await afterRetry.readFile('utf8')).toBe('MARK=before-restore\n');
      expect((await afterRetry.stat()).mode & 0o777).toBe(0o600);
    } finally {
      await afterRetry.close();
    }
    expect((await fsPromises.lstat(path.join(stackDir, 'app.env'))).isSymbolicLink()).toBe(true);
    expect(await fsPromises.readlink(path.join(stackDir, 'app.env'))).toBe('target.env');
    await expect(
      RollbackGenerationStore.hasPendingRestoreIntent(NODE, stackName, generationId),
    ).resolves.toBe(false);
  });

  it('puts a vanished link back before restoring the bytes it carried', async () => {
    const stackName = 'linkgone';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'app.env'), 'MARK=captured\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      // The env file comes first, so it is restored before compose.yaml fails.
      inventory: inventoryFor(stackName, [
        {
          relativePath: 'app.env',
          absolutePath: path.join(stackDir, 'app.env'),
          kind: 'env_file',
          sensitivity: 'medium',
        },
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    // The managed env file becomes a link to a target with its own bytes.
    await fsPromises.rm(path.join(stackDir, 'app.env'));
    await fsPromises.writeFile(path.join(stackDir, 'target.env'), 'MARK=before-restore\n', 'utf8');
    await fsPromises.symlink('target.env', path.join(stackDir, 'app.env'));

    // The env file is restored first, through the link, then the link is
    // removed and compose.yaml fails, which is the window a revert has to
    // survive.
    const { FileSystemService } = await import('../services/FileSystemService');
    let linkRemoved = false;
    let composeFailed = false;
    const realWrite = FileSystemService.prototype.writeStackFile;
    vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(
      async function (this: InstanceType<typeof FileSystemService>, stack, rel, content, opts) {
        if (rel === 'compose.yaml' && !composeFailed) {
          composeFailed = true;
          throw new Error('injected write failure');
        }
        const result = await realWrite.call(this, stack, rel, content, opts);
        // Once, so the revert's own write is left alone.
        if (rel === 'app.env' && !linkRemoved) {
          linkRemoved = true;
          await fsPromises.rm(path.join(stackDir, 'app.env'), { force: true });
        }
        return result;
      },
    );

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['app.env', 'compose.yaml']),
    ).rejects.toThrow(/injected write failure/);

    // The bytes belong to the target, so a revert that dropped the link first
    // would leave them in a plain file and the target still mutated.
    expect((await fsPromises.lstat(path.join(stackDir, 'app.env'))).isSymbolicLink()).toBe(true);
    expect(await fsPromises.readlink(path.join(stackDir, 'app.env'))).toBe('target.env');
    expect(await fsPromises.readFile(path.join(stackDir, 'target.env'), 'utf8')).toBe('MARK=before-restore\n');
  });

  it('does not write the preimage through a link the operator has replaced', async () => {
    const stackName = 'linkreplaced';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'app.env'), 'MARK=captured\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      // The env file comes first, so it is restored before compose.yaml fails.
      inventory: inventoryFor(stackName, [
        {
          relativePath: 'app.env',
          absolutePath: path.join(stackDir, 'app.env'),
          kind: 'env_file',
          sensitivity: 'medium',
        },
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await fsPromises.rm(path.join(stackDir, 'app.env'));
    await fsPromises.writeFile(path.join(stackDir, 'target.env'), 'MARK=before-restore\n', 'utf8');
    await fsPromises.symlink('target.env', path.join(stackDir, 'app.env'));

    const { FileSystemService } = await import('../services/FileSystemService');
    let swapDone = false;
    let composeFailed = false;
    const realWrite = FileSystemService.prototype.writeStackFile;
    vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(
      async function (this: InstanceType<typeof FileSystemService>, stack, rel, content, opts) {
        // The env file is restored first, through the link; the operator then
        // swaps the link and compose.yaml fails once.
        if (rel === 'compose.yaml' && !composeFailed) {
          composeFailed = true;
          throw new Error('injected write failure');
        }
        const result = await realWrite.call(this, stack, rel, content, opts);
        if (rel === 'app.env' && !swapDone) {
          swapDone = true;
          await fsPromises.rm(path.join(stackDir, 'app.env'), { force: true });
          await fsPromises.writeFile(path.join(stackDir, 'other.env'), 'MARK=operator\n', 'utf8');
          await fsPromises.symlink('other.env', path.join(stackDir, 'app.env'));
        }
        return result;
      },
    );

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['app.env', 'compose.yaml']),
    ).rejects.toThrow(/injected write failure/);

    // The revert restores the link the snapshot recorded, so the bytes land
    // back on the target the restore changed. Writing through the replacement
    // would instead clobber a file the operator created.
    expect(await fsPromises.readlink(path.join(stackDir, 'app.env'))).toBe('target.env');
    expect(await fsPromises.readFile(path.join(stackDir, 'target.env'), 'utf8')).toBe('MARK=before-restore\n');
    expect(await fsPromises.readFile(path.join(stackDir, 'other.env'), 'utf8')).toBe('MARK=operator\n');
  });

it('refuses to recreate a managed link whose parent now leaves the stack', async () => {
    const stackName = 'linkparent';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'config'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'config', 'app.env'), 'A=1\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'config', 'target.env'), 'A=before\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        {
          relativePath: 'config/app.env',
          absolutePath: path.join(stackDir, 'config', 'app.env'),
          kind: 'env_file',
          sensitivity: 'medium',
        },
      ]),
    });

    // The managed env file becomes a link inside the stack, so the snapshot
    // records its bytes and its target.
    await fsPromises.rm(path.join(stackDir, 'config', 'app.env'));
    await fsPromises.symlink('target.env', path.join(stackDir, 'config', 'app.env'));

    const outside = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-outside-'));
    // The restore itself succeeds and leaves the intent plus the pre-restore
    // snapshot on disk, which is the state startup reconciliation finds.
    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'config/app.env']);
    expect(await RollbackGenerationStore.hasPendingRestoreIntent(NODE, stackName, generationId)).toBe(true);

    // The whole parent directory is replaced by a link out of the stack while
    // the process was down, so the recorded link can no longer be put back
    // where it belongs.
    await fsPromises.rename(path.join(stackDir, 'config'), path.join(composeDir, `${stackName}-config-moved`));
    await fsPromises.symlink(outside, path.join(stackDir, 'config'));

    await expect(
      RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId),
    ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });

    // Nothing may be created through the escaped parent.
    expect(await fsPromises.readdir(outside)).toEqual([]);
    await fsPromises.rm(outside, { recursive: true, force: true });
    await fsPromises.rm(path.join(composeDir, `${stackName}-config-moved`), { recursive: true, force: true });
  });

it('leaves an external file alone when the recorded link is reconciled elsewhere', async () => {
    const stackName = 'linkexternal';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(path.join(stackDir, 'config'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'config', 'app.env'), 'A=1\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'config', 'target.env'), 'A=before\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        {
          relativePath: 'config/app.env',
          absolutePath: path.join(stackDir, 'config', 'app.env'),
          kind: 'env_file',
          sensitivity: 'medium',
        },
      ]),
    });

    await fsPromises.rm(path.join(stackDir, 'config', 'app.env'));
    await fsPromises.symlink('target.env', path.join(stackDir, 'config', 'app.env'));

    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'config/app.env']);
    expect(await RollbackGenerationStore.hasPendingRestoreIntent(NODE, stackName, generationId)).toBe(true);

    // The parent becomes a link to a folder that holds a differently pointed
    // link at the managed name. Containment has to be settled before that link
    // is read or removed, or reconciliation would delete a file outside the
    // stack on its way to refusing.
    const outside = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-outside-'));
    const outsideTarget = path.join(outside, 'elsewhere.env');
    await fsPromises.writeFile(outsideTarget, 'OPERATOR=1\n', 'utf8');
    await fsPromises.symlink('elsewhere.env', path.join(outside, 'app.env'));
    await fsPromises.rename(path.join(stackDir, 'config'), path.join(composeDir, `${stackName}-config-moved`));
    await fsPromises.symlink(outside, path.join(stackDir, 'config'));

    await expect(
      RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId),
    ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });

    expect((await fsPromises.lstat(path.join(outside, 'app.env'))).isSymbolicLink()).toBe(true);
    expect(await fsPromises.readFile(outsideTarget, 'utf8')).toBe('OPERATOR=1\n');
    await fsPromises.rm(outside, { recursive: true, force: true });
    await fsPromises.rm(path.join(composeDir, `${stackName}-config-moved`), { recursive: true, force: true });
  });

it('restores a snapshotted Git manifesto on compensate path helper', async () => {
    const stackName = 'gitman';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const managedDir = path.join(dataDir, 'git-managed', '1', stackName);
    await fsPromises.mkdir(managedDir, { recursive: true });
    const priorManifest = {
      manifestVersion: 3,
      state: 'active',
      repo: { url: 'https://example.com/r.git', branch: 'main' },
      resolvedRevision: { commitSha: 'abc1234' },
      project: {
        root: '.',
        composeFiles: ['compose.yaml'],
        projectName: stackName,
        effectiveProjectDir: null,
        invocation: ['-f', 'compose.yaml'],
      },
      inputs: [],
      buildContexts: [],
      counts: { total: 0, refused: 0 },
      refusals: [],
      generation: { appliedDir: 'generations/prior', previousDir: null },
    };
    await fsPromises.writeFile(
      path.join(managedDir, 'manifest.v1.json'),
      JSON.stringify(priorManifest),
      'utf8',
    );

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
    ]);
    inv.git = {
      repoUrl: 'https://example.com/r.git',
      branch: 'main',
      commitSha: 'abc1234',
      manifestVersion: 3,
    };
    const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
    const readSpy = vi.spyOn(GitProjectManifestService.getInstance(), 'readManifest')
      .mockResolvedValue(priorManifest as never);
    let genDir = '';
    try {
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inv,
      });

      genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
      const snap = await fsPromises.readFile(path.join(genDir, 'git-manifest.v1.json'), 'utf8');
      expect(JSON.parse(snap).resolvedRevision.commitSha).toBe('abc1234');
    } finally {
      readSpy.mockRestore();
    }
    const newer = { ...priorManifest, resolvedRevision: { commitSha: 'ffffff' } };
    await fsPromises.writeFile(path.join(managedDir, 'manifest.v1.json'), JSON.stringify(newer), 'utf8');

    const captured = JSON.parse(await fsPromises.readFile(path.join(genDir, 'generation.json'), 'utf8'));
    await RollbackGenerationStore.restoreCapturedGitManifest(stackName, genDir, captured);
    const restored = JSON.parse(await fsPromises.readFile(path.join(managedDir, 'manifest.v1.json'), 'utf8'));
    expect(restored.resolvedRevision.commitSha).toBe('abc1234');
  });

  it('does not snapshot a corrupt Git manifesto into the generation', async () => {
    const stackName = 'nocorrupt';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
    ]);
    inv.git = {
      repoUrl: 'https://example.com/r.git',
      branch: 'main',
      commitSha: 'abc',
      manifestVersion: 3,
    };
    const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
    const readSpy = vi.spyOn(GitProjectManifestService.getInstance(), 'readManifest')
      .mockResolvedValue({ corrupt: 'identity mismatch' });
    try {
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inv,
      });
      const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
      await expect(fsPromises.access(path.join(genDir, 'git-manifest.v1.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const captured = JSON.parse(await fsPromises.readFile(path.join(genDir, 'generation.json'), 'utf8'));
      expect(captured.priorRecords.gitManifestCaptured).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('clears post-capture manifesto for first-apply preimage', async () => {
    const stackName = 'firstapply';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const inv = inventoryFor(stackName, [
      { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
    ]);
    inv.git = {
      repoUrl: 'https://example.com/r.git',
      branch: 'main',
      commitSha: '',
      manifestVersion: null,
    };
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inv,
    });

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    const captured = JSON.parse(await fsPromises.readFile(path.join(genDir, 'generation.json'), 'utf8'));
    expect(captured.priorRecords.gitManifestCaptured).toBe(false);

    const managedDir = path.join(dataDir, 'git-managed', '1', stackName);
    await fsPromises.mkdir(managedDir, { recursive: true });
    await fsPromises.writeFile(path.join(managedDir, 'manifest.v1.json'), '{"manifestVersion":3}\n', 'utf8');

    await RollbackGenerationStore.restoreCapturedGitManifest(stackName, genDir, captured);
    await expect(fsPromises.access(path.join(managedDir, 'manifest.v1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not clear live manifesto for legacy generations without a snapshot', async () => {
    const stackName = 'legacygen';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    const captured = JSON.parse(await fsPromises.readFile(path.join(genDir, 'generation.json'), 'utf8'));
    delete captured.priorRecords.gitManifestCaptured;
    captured.git = {
      repoUrl: 'https://example.com/r.git',
      branch: 'main',
      commitSha: 'abc',
      manifestVersion: 3,
    };
    await fsPromises.writeFile(path.join(genDir, 'generation.json'), JSON.stringify(captured), 'utf8');

    const managedDir = path.join(dataDir, 'git-managed', '1', stackName);
    await fsPromises.mkdir(managedDir, { recursive: true });
    await fsPromises.writeFile(path.join(managedDir, 'manifest.v1.json'), '{"keep":true}\n', 'utf8');

    await RollbackGenerationStore.restoreCapturedGitManifest(stackName, genDir, captured);
    expect(await fsPromises.readFile(path.join(managedDir, 'manifest.v1.json'), 'utf8')).toBe('{"keep":true}\n');
  });

  it('refuses restore when a managed file path is currently a directory', async () => {
    const stackName = 'dircollide';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'OLD\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await fsPromises.rm(path.join(stackDir, 'compose.yaml'));
    await fsPromises.mkdir(path.join(stackDir, 'compose.yaml'), { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml', 'sentinel.txt'), 'keep-me\n', 'utf8');

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml']),
    ).rejects.toMatchObject({ code: 'DIRECTORY_COLLISION' });

    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml', 'sentinel.txt'), 'utf8')).toBe('keep-me\n');
  });

  it.skipIf(process.platform === 'win32')('rejects a managed file replaced by a fifo without a writer', async () => {
    const stackName = 'fiforestore';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, '.env'), 'MARK=captured\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        { relativePath: '.env', absolutePath: path.join(stackDir, '.env'), kind: 'interpolation-env' },
      ]),
    });

    await fsPromises.rm(path.join(stackDir, '.env'));
    execFileSync('mkfifo', [path.join(stackDir, '.env')]);

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['.env', 'compose.yaml']),
    ).rejects.toMatchObject({ code: 'DIRECTORY_COLLISION' });

    const fifo = await fsPromises.lstat(path.join(stackDir, '.env'));
    expect(fifo.isFIFO()).toBe(true);
    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('services: {}\n');
  }, 3_000);

  it.skipIf(process.platform === 'win32')('rejects a delete-only fifo without a writer', async () => {
    const stackName = 'fifodelete';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    execFileSync('mkfifo', [path.join(stackDir, 'discovered.fifo')]);

    await expect(
      RollbackGenerationStore.restoreGeneration(
        NODE,
        stackName,
        generationId,
        ['compose.yaml', 'discovered.fifo'],
      ),
    ).rejects.toMatchObject({ code: 'DIRECTORY_COLLISION' });

    expect((await fsPromises.lstat(path.join(stackDir, 'discovered.fifo'))).isFIFO()).toBe(true);
    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('services: {}\n');
  }, 3_000);

  it.skipIf(process.platform === 'win32')('rejects a managed path replaced by a symlink to an in-stack fifo', async () => {
    const stackName = 'fifolink';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, '.env'), 'MARK=captured\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        { relativePath: '.env', absolutePath: path.join(stackDir, '.env'), kind: 'interpolation-env' },
      ]),
    });

    const fifo = path.join(stackDir, 'pipe.fifo');
    execFileSync('mkfifo', [fifo]);
    await fsPromises.rm(path.join(stackDir, '.env'));
    await fsPromises.symlink(fifo, path.join(stackDir, '.env'));

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['.env']),
    ).rejects.toMatchObject({ code: 'DIRECTORY_COLLISION' });

    expect((await fsPromises.lstat(path.join(stackDir, '.env'))).isSymbolicLink()).toBe(true);
    expect((await fsPromises.lstat(fifo)).isFIFO()).toBe(true);
    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('services: {}\n');
  }, 3_000);

  it('restores a legitimate file whose name ends with .sencho-tombstone (index-based snapshot)', async () => {
    const stackName = 'tombname';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    const special = 'config.sencho-tombstone';
    await fsPromises.writeFile(path.join(stackDir, special), 'KEEP_ME\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        { relativePath: special, absolutePath: path.join(stackDir, special), kind: 'other' },
      ]),
    });

    await fsPromises.writeFile(path.join(stackDir, special), 'CHANGED\n', 'utf8');
    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', special],
    );

    expect(await fsPromises.readFile(path.join(stackDir, special), 'utf8')).toBe('KEEP_ME\n');
  });

  it('captures POSIX mode and restores it on generation restore', async () => {
    if (process.platform === 'win32') return;

    const stackName = 'modes';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    const scriptPath = path.join(stackDir, 'entrypoint.sh');
    await fsPromises.writeFile(scriptPath, '#!/bin/sh\necho hi\n', 'utf8');
    await fsPromises.chmod(scriptPath, 0o755);
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const generationId = randomUUID();
    const manifest = await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        { relativePath: 'entrypoint.sh', absolutePath: scriptPath, kind: 'other' },
      ]),
    });
    const entry = manifest.entries.find((e) => e.relativePath === 'entrypoint.sh');
    expect(entry?.mode).toBe(0o755);

    await fsPromises.chmod(scriptPath, 0o644);
    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', 'entrypoint.sh'],
    );
    const st = await fsPromises.stat(scriptPath);
    expect(st.mode & 0o777).toBe(0o755);
  });

  describe('a restore that cannot hand the file back to its group', () => {
    const posixOnly = process.platform === 'win32' ? it.skip : it;

    /**
     * The staging file lands in a group other than the target's and the chown
     * is refused, as a non-root process would see it. With `sameGroup` the
     * group matches and only the user differs, which the process can live with.
     */
    function refuseHandOver(sameGroup = false): void {
      const realOpen = fsPromises.open.bind(fsPromises);
      vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
        const fh = await realOpen(...args);
        if (!String(args[0]).includes('sencho-tmp')) return fh;
        fh.chown = (async () => {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }) as typeof fh.chown;
        const realStat = fh.stat.bind(fh);
        fh.stat = (async (...statArgs: Parameters<typeof fh.stat>) => {
          const st = await realStat(...statArgs);
          return sameGroup ? { ...st, uid: Number(st.uid) + 1 } : { ...st, gid: Number(st.gid) + 1 };
        }) as typeof fh.stat;
        return fh;
      }) as typeof fsPromises.open);
    }

    async function captured(stackName: string): Promise<{ stackDir: string; generationId: string; file: string }> {
      const stackDir = path.join(composeDir, stackName);
      await fsPromises.mkdir(stackDir, { recursive: true });
      const file = path.join(stackDir, 'compose.yaml');
      await fsPromises.writeFile(file, 'OLD\n', 'utf8');
      await fsPromises.chmod(file, 0o640);
      const generationId = randomUUID();
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inventoryFor(stackName, [{ relativePath: 'compose.yaml', absolutePath: file }]),
        operationKind: 'manual_backup',
      });
      await fsPromises.writeFile(file, 'NEW\n', 'utf8');
      await fsPromises.chmod(file, 0o640);
      return { stackDir, generationId, file };
    }

    posixOnly('restores the captured mode without the group bits', async () => {
      const { generationId, file } = await captured('restore-refused');
      refuseHandOver();
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-refused', generationId, ['compose.yaml']);

      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o600);
    });

    posixOnly('restores the captured mode when the file is already in the group', async () => {
      const { generationId, file } = await captured('restore-same-group');
      refuseHandOver(true);
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-same-group', generationId, ['compose.yaml']);

      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o640);
    });

    posixOnly('restores a world-readable mode with only the group bits dropped', async () => {
      const { generationId, file } = await captured('restore-world');
      // The captured mode is the one in the generation; the file now differs.
      const genDir = RollbackGenerationStore.getGenerationDir(NODE, 'restore-world', generationId);
      const manifestPath = path.join(genDir, 'generation.json');
      const manifest = JSON.parse(await fsPromises.readFile(manifestPath, 'utf8'));
      manifest.entries[0].mode = 0o644;
      await fsPromises.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
      await fsPromises.chmod(file, 0o664);
      refuseHandOver();
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-world', generationId, ['compose.yaml']);

      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o604);
    });

    /** A process that is not root can give a file only to a group it is in. */
    function refuseForeignGroups(): void {
      const ownGid = process.getgid?.() ?? 0;
      const realOpen = fsPromises.open.bind(fsPromises);
      vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
        const fh = await realOpen(...args);
        if (!String(args[0]).includes('sencho-tmp')) return fh;
        const realChown = fh.chown.bind(fh);
        fh.chown = (async (uid: number, gid: number) => {
          if (gid !== ownGid) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          return realChown(uid, gid);
        }) as typeof fh.chown;
        return fh;
      }) as typeof fsPromises.open);
    }

    /** The permission bits of an open descriptor, so a later write to the path does not follow a check by path. */
    async function permissionBitsOf(file: string): Promise<number> {
      const handle = await fsPromises.open(file, 'r');
      try {
        return (await handle.stat()).mode & 0o777;
      } finally {
        await handle.close();
      }
    }

    /** Edit the captured entry of compose.yaml in place, as if it had been captured with another owner. */
    async function editCapturedEntry(
      stackName: string,
      generationId: string,
      edit: (entry: { uid?: number; gid?: number; mode: number | null }) => void,
    ): Promise<void> {
      const manifestPath = path.join(RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId), 'generation.json');
      const manifest = JSON.parse(await fsPromises.readFile(manifestPath, 'utf8'));
      edit(manifest.entries[0]);
      await fsPromises.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
    }

    posixOnly('records the owner and group of a captured file in the manifest', async () => {
      const stackName = 'capture-owner';
      const stackDir = path.join(composeDir, stackName);
      await fsPromises.mkdir(stackDir, { recursive: true });
      const file = path.join(stackDir, 'compose.yaml');
      await fsPromises.writeFile(file, 'OLD\n', 'utf8');
      const manifest = await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId: randomUUID(),
        inventory: inventoryFor(stackName, [{ relativePath: 'compose.yaml', absolutePath: file }]),
        operationKind: 'manual_backup',
      });
      const st = await fsPromises.stat(file);
      expect(manifest.entries[0]).toMatchObject({ uid: st.uid, gid: st.gid });
    });

    posixOnly('does not publish group bits when the live file was deleted and the group cannot be kept', async () => {
      const { generationId, file } = await captured('restore-deleted');
      // Captured in a group the process is not in; the live file is gone, so
      // there is no group on disk to judge the bits against.
      const ownGid = process.getgid?.() ?? 0;
      await editCapturedEntry('restore-deleted', generationId, (entry) => { entry.gid = ownGid + 1; });
      await fsPromises.rm(file);
      refuseForeignGroups();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-deleted', generationId, ['compose.yaml']);

      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o600);
      expect(warn.mock.calls.flat().join(' ')).toContain('its group permissions are dropped');
    });

    posixOnly('stays group-safe on a second restore, when the live file already belongs to the process group', async () => {
      const { generationId, file } = await captured('restore-twice');
      const ownGid = process.getgid?.() ?? 0;
      await editCapturedEntry('restore-twice', generationId, (entry) => { entry.gid = ownGid + 1; });
      refuseForeignGroups();
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-twice', generationId, ['compose.yaml']);
      expect(await permissionBitsOf(file)).toBe(0o600);

      // The first restore left the live file in the process group. Judged
      // against that group, the second would hand the captured bits back.
      await fsPromises.writeFile(file, 'NEWER\n', 'utf8');
      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-twice', generationId, ['compose.yaml']);

      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o600);
    });

    posixOnly('stays group-safe when a save moved the live file to the process group before the restore', async () => {
      const { generationId, file } = await captured('restore-after-save');
      const ownGid = process.getgid?.() ?? 0;
      await editCapturedEntry('restore-after-save', generationId, (entry) => { entry.gid = ownGid + 1; });
      refuseForeignGroups();
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });
      // A non-root save of the same file: owned by the process, group bits dropped.
      const { FileSystemService } = await import('../services/FileSystemService');
      await FileSystemService.getInstance(NODE).writeStackFile('restore-after-save', 'compose.yaml', 'SAVED\n', { mode: 0o600 });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-after-save', generationId, ['compose.yaml']);

      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o600);
    });

    posixOnly('keeps the captured group bits when the captured group is the process\'s, even for a deleted file', async () => {
      const { generationId, file } = await captured('restore-deleted-held');
      await fsPromises.rm(file);
      refuseForeignGroups();
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-deleted-held', generationId, ['compose.yaml']);

      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o640);
    });

    posixOnly('restores a generation captured before owners were kept over the file it replaces', async () => {
      const { generationId, file } = await captured('restore-legacy');
      await editCapturedEntry('restore-legacy', generationId, (entry) => { delete entry.uid; delete entry.gid; });

      await RollbackGenerationStore.restoreGeneration(NODE, 'restore-legacy', generationId, ['compose.yaml']);

      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o640);
    });

    it.each([
      ['only a uid', (entry: { uid?: number; gid?: number }) => { delete entry.gid; }],
      ['a negative id', (entry: { uid?: number; gid?: number }) => { entry.gid = -1; }],
      ['a fractional id', (entry: { uid?: number; gid?: number }) => { entry.uid = 1.5; }],
    ])('refuses a generation manifest with an invalid owner (%s) before writing anything', async (_label, tamper) => {
      if (process.platform === 'win32') return;
      const { generationId, file } = await captured('restore-invalid-owner');
      await editCapturedEntry('restore-invalid-owner', generationId, tamper);

      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, 'restore-invalid-owner', generationId, ['compose.yaml']),
      ).rejects.toThrow(/invalid owner/);
      expect(await fsPromises.readFile(file, 'utf8')).toBe('NEW\n');
    });

    /**
     * A restore of two files that fails on its second write and so reverts from
     * the pre-restore snapshot. The snapshot entry of `tamperedRel` is edited in
     * place before the revert reads it: to give the preimage a group other than
     * the live file's (which is what a restore leaves behind when it could not
     * hand the file over, since the live file then belongs to the process), or
     * to corrupt the recorded owner.
     */
    async function failedRestoreWithTamperedIndex(
      stackName: string,
      tamper: (entry: { uid?: number; gid?: number }) => void,
      tamperedRel = 'compose.yaml',
    ): Promise<{ file: string; aux: string; generationId: string; outcome: Promise<unknown> }> {
      const stackDir = path.join(composeDir, stackName);
      await fsPromises.mkdir(stackDir, { recursive: true });
      const file = path.join(stackDir, 'compose.yaml');
      const aux = path.join(stackDir, 'aux.yaml');
      await fsPromises.writeFile(file, 'OLD\n', 'utf8');
      await fsPromises.writeFile(aux, 'OLD_AUX\n', 'utf8');
      const generationId = randomUUID();
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inventoryFor(stackName, [
          { relativePath: 'compose.yaml', absolutePath: file },
          { relativePath: 'aux.yaml', absolutePath: aux, kind: 'include' },
        ]),
        operationKind: 'manual_backup',
      });
      await fsPromises.writeFile(file, 'NEW\n', 'utf8');
      await fsPromises.chmod(file, 0o640);
      await fsPromises.writeFile(aux, 'NEW_AUX\n', 'utf8');

      const { FileSystemService } = await import('../services/FileSystemService');
      const originalWrite = FileSystemService.prototype.writeStackFile;
      const indexPath = path.join(
        RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId),
        'pre-restore',
        'index.json',
      );
      let writes = 0;
      vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
        this: InstanceType<typeof FileSystemService>,
        stack,
        rel,
        content,
        opts,
      ) {
        writes += 1;
        if (writes === 2) {
          const index = JSON.parse(await fsPromises.readFile(indexPath, 'utf8'));
          for (const entry of index.entries) {
            if (entry.relativePath === tamperedRel) tamper(entry);
          }
          await fsPromises.writeFile(indexPath, JSON.stringify(index), 'utf8');
          throw new Error('injected write failure');
        }
        return originalWrite.call(this, stack, rel, content, opts);
      });
      // A process that is not root can give a file only to a group it is in.
      const ownGid = process.getgid?.() ?? 0;
      const realOpen = fsPromises.open.bind(fsPromises);
      vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
        const fh = await realOpen(...args);
        if (!String(args[0]).includes('sencho-tmp')) return fh;
        const realChown = fh.chown.bind(fh);
        fh.chown = (async (uid: number, gid: number) => {
          if (gid !== ownGid) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          return realChown(uid, gid);
        }) as typeof fh.chown;
        return fh;
      }) as typeof fsPromises.open);
      vi.spyOn(console, 'warn').mockImplementation(() => { /* the fallback is logged */ });

      const outcome = RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'aux.yaml']);
      await outcome.catch(() => undefined);
      return { file, aux, generationId, outcome };
    }

    const withPreimageGroup = (stackName: string, preimageGid: number) =>
      failedRestoreWithTamperedIndex(stackName, (entry) => { entry.gid = preimageGid; });

    posixOnly('puts a file back without group bits for a group the preimage did not have', async () => {
      const ownGid = process.getgid?.() ?? 0;
      const { file, outcome } = await withPreimageGroup('revert-refused', ownGid + 1);

      await expect(outcome).rejects.toThrow(/injected write failure/);
      expect(await fsPromises.readFile(file, 'utf8')).toBe('NEW\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o600);
    });

    posixOnly('puts a file back with its group bits when the preimage group is the process\'s', async () => {
      const ownGid = process.getgid?.() ?? 0;
      const { file, outcome } = await withPreimageGroup('revert-held', ownGid);

      await expect(outcome).rejects.toThrow(/injected write failure/);
      expect(await fsPromises.readFile(file, 'utf8')).toBe('NEW\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o640);
    });

    it.each([
      ['uid', (entry: { uid?: number; gid?: number }) => { delete entry.uid; }],
      ['gid', (entry: { uid?: number; gid?: number }) => { delete entry.gid; }],
      ['a negative id', (entry: { uid?: number; gid?: number }) => { entry.gid = -1; }],
      ['a fractional id', (entry: { uid?: number; gid?: number }) => { entry.uid = 1.5; }],
    ])('refuses a pre-restore index with an invalid owner (%s) before putting anything back', async (_label, tamper) => {
      if (process.platform === 'win32') return;
      const error = vi.spyOn(console, 'error').mockImplementation(() => { /* the failed revert is logged */ });
      const { file, aux, generationId, outcome } = await failedRestoreWithTamperedIndex('revert-invalid-owner', tamper, 'aux.yaml');

      // The restore wrote compose.yaml and failed on aux.yaml. The revert
      // reports why it stopped and put nothing back, not even the entry with
      // a sound owner that comes before the bad one, and the snapshot is kept
      // for a retry once the index is repaired.
      await expect(outcome).rejects.toMatchObject({ restoreRevertFailed: true });
      expect(error.mock.calls.flat().join(' ')).toContain('invalid owner');
      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect(await fsPromises.readFile(aux, 'utf8')).toBe('NEW_AUX\n');
      await expect(
        RollbackGenerationStore.hasPendingRestoreIntent(NODE, 'revert-invalid-owner', generationId),
      ).resolves.toBe(true);
    });

    posixOnly('reverts against the live file\'s group when the snapshot recorded no owner', async () => {
      const { file, outcome } = await failedRestoreWithTamperedIndex('revert-no-owner', (entry) => {
        delete entry.uid;
        delete entry.gid;
      });

      // An index written before owners were kept: the mode and bytes come back
      // as before, judged against the group the live file has.
      await expect(outcome).rejects.toThrow(/injected write failure/);
      expect(await fsPromises.readFile(file, 'utf8')).toBe('NEW\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o640);
    });

    posixOnly('keeps a non-sensitive file\'s bytes when its captured mode is refused', async () => {
      const stackName = 'restore-mode-refused';
      const stackDir = path.join(composeDir, stackName);
      await fsPromises.mkdir(stackDir, { recursive: true });
      const file = path.join(stackDir, 'compose.yaml');
      await fsPromises.writeFile(file, 'OLD\n', 'utf8');
      await fsPromises.chmod(file, 0o640);
      const generationId = randomUUID();
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inventoryFor(stackName, [{ relativePath: 'compose.yaml', absolutePath: file }]),
        operationKind: 'manual_backup',
      });
      await fsPromises.writeFile(file, 'NEW\n', 'utf8');
      await fsPromises.chmod(file, 0o644);
      failFirstStagedChmod('compose.yaml');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* the refused mode is logged */ });

      await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml']);

      // The mode is best effort for a non-sensitive file: the bytes still come
      // back, the refusal is logged with the file it concerned.
      expect(await fsPromises.readFile(file, 'utf8')).toBe('OLD\n');
      expect(warn.mock.calls.flat().join(' ')).toContain('"compose.yaml"');
    });

    posixOnly('fails the restore instead of publishing without the mode when the chmod hits an I/O error', async () => {
      const stackName = 'restore-mode-io';
      const stackDir = path.join(composeDir, stackName);
      await fsPromises.mkdir(stackDir, { recursive: true });
      const file = path.join(stackDir, 'compose.yaml');
      await fsPromises.writeFile(file, 'OLD\n', 'utf8');
      await fsPromises.chmod(file, 0o640);
      const generationId = randomUUID();
      await RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName,
        generationId,
        inventory: inventoryFor(stackName, [{ relativePath: 'compose.yaml', absolutePath: file }]),
        operationKind: 'manual_backup',
      });
      await fsPromises.writeFile(file, 'NEW\n', 'utf8');
      await fsPromises.chmod(file, 0o644);
      failFirstStagedChmod('compose.yaml', 'EIO');

      // A refused mode is best effort for a non-sensitive file; a disk error is not.
      await expect(
        RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml']),
      ).rejects.toMatchObject({ code: 'EIO' });
      expect(await fsPromises.readFile(file, 'utf8')).toBe('NEW\n');
      expect((await fsPromises.stat(file)).mode & 0o777).toBe(0o644);
    });
  });

  it('reverts an interrupted restore that deleted a post-capture file via index absent entries', async () => {
    const stackName = 'absenttx';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'OLD\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'NEW\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'extra.yml'), 'EXTRA\n', 'utf8');

    const { FileSystemService } = await import('../services/FileSystemService');
    const originalWrite = FileSystemService.prototype.writeStackFile;
    vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
      this: InstanceType<typeof FileSystemService>,
      stack,
      rel,
      content,
    ) {
      if (rel === 'compose.yaml') throw new Error('injected write failure');
      return originalWrite.call(this, stack, rel, content);
    });

    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'extra.yml']),
    ).rejects.toThrow(/injected write failure/);

    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('NEW\n');
    expect(await fsPromises.readFile(path.join(stackDir, 'extra.yml'), 'utf8')).toBe('EXTRA\n');
  });

  it('marks a failed mid-write restore whose own revert did not land', async () => {
    const stackName = 'revertfailed';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'OLD\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'NEW\n', 'utf8');

    const { FileSystemService } = await import('../services/FileSystemService');
    const originalWrite = FileSystemService.prototype.writeStackFile;
    vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (
      this: InstanceType<typeof FileSystemService>,
      stack,
      rel,
      content,
    ) {
      if (rel === 'compose.yaml') throw new Error('injected write failure');
      return originalWrite.call(this, stack, rel, content);
    });
    vi.spyOn(
      RollbackGenerationStore as unknown as {
        revertFromPreRestoreSnapshot: (...args: unknown[]) => Promise<void>;
      },
      'revertFromPreRestoreSnapshot',
    ).mockRejectedValue(new Error('injected revert failure'));

    // The live files may now be a mix of the generation and the pre-restore
    // state, so the failure carries that fact for the caller's classification.
    await expect(
      RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml']),
    ).rejects.toMatchObject({ restoreRevertFailed: true });
  });

  it('encrypts sensitive pre-restore snapshots and restores them from ciphertext', async () => {
    const stackName = 'presensitive';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, '.env'), 'CAPTURED=1\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        {
          relativePath: '.env',
          absolutePath: path.join(stackDir, '.env'),
          kind: 'interpolation-env',
          sensitivity: 'medium',
        },
      ]),
    });

    await fsPromises.writeFile(path.join(stackDir, '.env'), 'SUPERSECRET=live\n', 'utf8');
    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', '.env'],
      undefined, false, false, [], [], { mounted: new MountedFiles() },
    );

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    const blobsDir = path.join(genDir, 'pre-restore', 'blobs');
    const blobNames = await fsPromises.readdir(blobsDir);
    expect(blobNames.length).toBeGreaterThan(0);
    for (const name of blobNames) {
      const blob = await fsPromises.readFile(path.join(blobsDir, name));
      expect(blob.toString('utf8')).not.toContain('SUPERSECRET');
      expect(blob.toString('utf8')).not.toContain('CAPTURED=1');
    }
    const index = JSON.parse(
      await fsPromises.readFile(path.join(genDir, 'pre-restore', 'index.json'), 'utf8'),
    ) as { entries: Array<{ relativePath: string; encrypted?: boolean; blobId?: string }> };
    const envEntry = index.entries.find((e) => e.relativePath === '.env');
    expect(envEntry?.encrypted).toBe(true);
    expect(envEntry?.blobId).toBeTruthy();
    const envBlob = await fsPromises.readFile(path.join(blobsDir, envEntry!.blobId!), 'utf8');
    expect(envBlob.startsWith('enc:')).toBe(true);
    expect(envBlob).not.toContain('SUPERSECRET');

    await RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId);
    expect(await fsPromises.readFile(path.join(stackDir, '.env'), 'utf8')).toBe('SUPERSECRET=live\n');
  });

  it('persists runtime image identity on an existing generation', async () => {
    const stackName = 'imgid';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await RollbackGenerationStore.attachImages(NODE, stackName, generationId, [{
      serviceName: 'web',
      imageId: 'sha256:abc',
      repoDigest: 'nginx@sha256:digest',
      platform: 'linux/amd64',
      declaredImageRef: 'nginx:latest',
    }]);

    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    const manifest = JSON.parse(
      await fsPromises.readFile(path.join(genDir, 'generation.json'), 'utf8'),
    ) as { images: Array<{ serviceName: string; imageId: string; repoDigest: string; platform: string }> };
    expect(manifest.images).toEqual([{
      serviceName: 'web',
      imageId: 'sha256:abc',
      repoDigest: 'nginx@sha256:digest',
      platform: 'linux/amd64',
      declaredImageRef: 'nginx:latest',
    }]);
  });

  it('does not recursively delete a directory created after an absent-file snapshot', async () => {
    const stackName = 'dirrace';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'OLD\n', 'utf8');

    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await RollbackGenerationStore.restoreGeneration(
      NODE,
      stackName,
      generationId,
      ['compose.yaml', 'scratch'],
    );

    const scratchDir = path.join(stackDir, 'scratch');
    await fsPromises.mkdir(scratchDir, { recursive: true });
    await fsPromises.writeFile(path.join(scratchDir, 'keep.txt'), 'unrelated\n', 'utf8');

    await expect(
      RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId),
    ).rejects.toMatchObject({ code: 'DIRECTORY_COLLISION' });

    expect(await fsPromises.readFile(path.join(scratchDir, 'keep.txt'), 'utf8')).toBe('unrelated\n');
    const genDir = RollbackGenerationStore.getGenerationDir(NODE, stackName, generationId);
    await expect(fsPromises.access(path.join(genDir, 'restore-intent.json'))).resolves.toBeUndefined();
  });
});

describe('RollbackGenerationStore uncaptured paths', () => {
  let composeDir: string;
  let dataDir: string;
  let originalDataDir: string | undefined;

  beforeEach(async () => {
    composeDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-compose-'));
    dataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-data-'));
    mockState.composeDir = composeDir;
    mockState.composeDirs = new Map([[1, composeDir]]);
    originalDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
  });

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    await fsPromises.rm(composeDir, { recursive: true, force: true });
    await fsPromises.rm(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function captureWithExcludedEnv(stackName: string): Promise<{ stackDir: string; generationId: string }> {
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    const shared = path.join(composeDir, 'shared.env');
    await fsPromises.writeFile(shared, 'A=1\n', 'utf8');
    await fsPromises.symlink(shared, path.join(stackDir, '.env'));

    const generationId = randomUUID();
    const inventory = {
      ...inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
      uncapturedInputs: ['.env links outside the stack directory and is not captured'],
      uncapturedRelativePaths: ['.env'],
    };
    const manifest = await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory,
    });
    expect(manifest.uncapturedRelativePaths).toEqual(['.env']);
    expect(manifest.entries.map((e) => e.relativePath)).toEqual(['compose.yaml']);
    return { stackDir, generationId };
  }

  it('persists the excluded paths on the verified generation', async () => {
    const { generationId } = await captureWithExcludedEnv('persist');

    const read = await RollbackGenerationStore.readVerifiedGeneration(NODE, 'persist', generationId);

    expect(read.uncapturedRelativePaths).toEqual(['.env']);
  });

  it('does not delete a real file that replaced an excluded link when it restores', async () => {
    const { stackDir, generationId } = await captureWithExcludedEnv('keep');
    await fsPromises.rm(path.join(stackDir, '.env'));
    await fsPromises.writeFile(path.join(stackDir, '.env'), 'NEW=2\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {x: {}}\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, 'keep', generationId, ['compose.yaml', '.env']);

    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('services: {}\n');
    expect(await fsPromises.readFile(path.join(stackDir, '.env'), 'utf8')).toBe('NEW=2\n');
  });

  it('keeps a real file that replaced a data link even when no input was noted', async () => {
    const stackName = 'datalink';
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: {
        ...inventoryFor(stackName, [
          { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
        ]),
        uncapturedInputs: [],
        uncapturedRelativePaths: ['config.json'],
      },
    });
    await fsPromises.writeFile(path.join(stackDir, 'config.json'), '{"keep":true}\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'config.json']);

    expect(await fsPromises.readFile(path.join(stackDir, 'config.json'), 'utf8')).toBe('{"keep":true}\n');
  });

  it('does not delete a live file the caller discovered when the generation has uncaptured inputs', async () => {
    const { stackDir, generationId } = await captureWithExcludedEnv('discovered');
    const genJson = path.join(RollbackGenerationStore.getGenerationDir(NODE, 'discovered', generationId), 'generation.json');
    const withNote = JSON.parse(await fsPromises.readFile(genJson, 'utf8'));
    expect(withNote.uncapturedInputs).toHaveLength(1);
    await fsPromises.writeFile(path.join(stackDir, 'app.env'), 'SECRET=1\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, 'discovered', generationId, ['compose.yaml', 'app.env']);

    expect(await fsPromises.readFile(path.join(stackDir, 'app.env'), 'utf8')).toBe('SECRET=1\n');
  });

  it('rejects a generation manifest whose uncaptured list is malformed', async () => {
    const { generationId } = await captureWithExcludedEnv('malformed');
    const genJson = path.join(RollbackGenerationStore.getGenerationDir(NODE, 'malformed', generationId), 'generation.json');
    const broken = JSON.parse(await fsPromises.readFile(genJson, 'utf8'));
    broken.uncapturedRelativePaths = '.env';
    await fsPromises.writeFile(genJson, JSON.stringify(broken), 'utf8');

    await expect(RollbackGenerationStore.readVerifiedGeneration(NODE, 'malformed', generationId))
      .rejects.toThrow(/malformed uncaptured list/);
  });

  it('rejects a generation manifest whose dynamic application-data list is malformed', async () => {
    const { generationId } = await captureWithExcludedEnv('malformed-dynamic');
    const genJson = path.join(
      RollbackGenerationStore.getGenerationDir(NODE, 'malformed-dynamic', generationId),
      'generation.json',
    );
    const broken = JSON.parse(await fsPromises.readFile(genJson, 'utf8'));
    broken.dynamicApplicationDataSources = {};
    await fsPromises.writeFile(genJson, JSON.stringify(broken), 'utf8');

    // A malformed safety field must not read as "no dynamic sources" and then
    // license deletes the field was meant to prevent.
    await expect(RollbackGenerationStore.readVerifiedGeneration(NODE, 'malformed-dynamic', generationId))
      .rejects.toThrow(/malformed uncaptured list/);
  });

  it('still deletes a file discovered after capture when the generation is complete', async () => {
    const stackDir = path.join(composeDir, 'complete');
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName: 'complete',
      generationId,
      inventory: inventoryFor('complete', [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });
    await fsPromises.writeFile(path.join(stackDir, 'extra.env'), 'X=1\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, 'complete', generationId, ['compose.yaml', 'extra.env']);

    await expect(fsPromises.access(path.join(stackDir, 'extra.env'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('RollbackGenerationStore with a linked compose directory', () => {
  let realDir: string;
  let linkDir: string;
  let dataDir: string;
  let originalDataDir: string | undefined;

  beforeEach(async () => {
    realDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-realroot-'));
    linkDir = `${realDir}-link`;
    await fsPromises.symlink(realDir, linkDir);
    dataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-data-'));
    mockState.composeDir = linkDir;
    mockState.composeDirs = new Map([[1, linkDir]]);
    originalDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
  });

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    await fsPromises.rm(linkDir, { force: true });
    await fsPromises.rm(realDir, { recursive: true, force: true });
    await fsPromises.rm(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('captures a plain stack when the compose directory is itself a link', async () => {
    const stackDir = path.join(linkDir, 'plain');
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');

    const manifest = await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName: 'plain',
      generationId: randomUUID(),
      inventory: inventoryFor('plain', [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    expect(manifest.entries.map((e) => e.relativePath)).toEqual(['compose.yaml']);
  });

  it('restores and reconciles a generation captured under the linked compose directory', async () => {
    const stackName = 'linkedrestore';
    const stackDir = path.join(realDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n', 'utf8');
    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: NODE,
      stackName,
      generationId,
      inventory: inventoryFor(stackName, [
        { relativePath: 'compose.yaml', absolutePath: path.join(stackDir, 'compose.yaml') },
      ]),
    });

    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  web: {}\n', 'utf8');
    await fsPromises.writeFile(path.join(stackDir, 'later.txt'), 'added after capture\n', 'utf8');

    await RollbackGenerationStore.restoreGeneration(NODE, stackName, generationId, ['compose.yaml', 'later.txt']);

    // The capture is only admissible if its restore actually runs, so the
    // physical path of every file must clear the real stack root, not the
    // lexical one that the compose-directory link makes different.
    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe('services: {}\n');
    await expect(fsPromises.access(path.join(stackDir, 'later.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    // A compose up or health failure after a successful restore reverts it from
    // the same snapshot, which resolves paths the same way.
    expect(await RollbackGenerationStore.reconcileInterruptedRestore(NODE, stackName, generationId)).toBe(true);
    expect(await fsPromises.readFile(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe(
      'services:\n  web: {}\n',
    );
    expect(await fsPromises.readFile(path.join(stackDir, 'later.txt'), 'utf8')).toBe('added after capture\n');
  });

  it('still refuses a stack directory that links to another location', async () => {
    const elsewhere = path.join(realDir, 'elsewhere');
    await fsPromises.mkdir(elsewhere, { recursive: true });
    await fsPromises.writeFile(path.join(elsewhere, 'compose.yaml'), 'services: {}\n', 'utf8');
    await fsPromises.symlink(elsewhere, path.join(realDir, 'moved'));

    await expect(
      RollbackGenerationStore.captureGeneration({
        nodeId: NODE,
        stackName: 'moved',
        generationId: randomUUID(),
        inventory: inventoryFor('moved', [
          { relativePath: 'compose.yaml', absolutePath: path.join(linkDir, 'moved', 'compose.yaml') },
        ]),
      }),
    ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
  });
});
