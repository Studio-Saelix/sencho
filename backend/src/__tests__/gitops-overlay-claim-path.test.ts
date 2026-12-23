import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isStackDecryptOverlayPath } from '../services/gitops/sops/overlay';

// Every overlay here counts as recorded, so these cases isolate the path and
// folder rules. The record itself is covered in stack-decrypt-overlay-records.
vi.mock('../services/DatabaseService', () => ({
  DatabaseService: { getInstance: () => ({ hasStackDecryptOverlay: () => true }) },
}));

// The project-claim guard accepts a running container whose recorded Compose
// working folder is this stack's own decrypt overlay. These cases run against
// a real directory tree, so links and folders that still exist are real too.
describe('isStackDecryptOverlayPath', () => {
  const OP = '98540e09-f2d1-405b-b383-04de45050184';
  let root: string;
  let dataDir: string;
  let secrets: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-claim-')));
    dataDir = path.join(root, 'data');
    secrets = path.join(dataDir, 'git-secrets');
    fs.mkdirSync(path.join(secrets, '1', 'shop'), { recursive: true });
    previousDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('accepts this stack\'s overlay after the deploy removed it', () => {
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(true);
  });

  it('accepts this stack\'s overlay when its node folder is gone too', () => {
    fs.rmSync(path.join(secrets, '1'), { recursive: true });
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(true);
  });

  it('accepts this stack\'s overlay while it still exists', () => {
    const dir = path.join(secrets, '1', 'shop', OP);
    fs.mkdirSync(dir);
    expect(isStackDecryptOverlayPath(dir, 1, 'shop')).toBe(true);
  });

  it('refuses when the node folder is a file', () => {
    fs.rmSync(path.join(secrets, '1'), { recursive: true });
    fs.writeFileSync(path.join(secrets, '1'), 'not a folder');
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(false);
  });

  it('refuses when the node folder is a link', () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.renameSync(path.join(secrets, '1'), elsewhere);
    fs.symlinkSync(elsewhere, path.join(secrets, '1'));
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('fails closed, and logs the cause, when a part cannot be inspected', () => {
    const stackDir = path.join(secrets, '1', 'shop');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fs.chmodSync(stackDir, 0o000);
    try {
      expect(isStackDecryptOverlayPath(path.join(stackDir, OP), 1, 'shop')).toBe(false);
      expect(warn.mock.calls.some(([first]) => String(first).includes('Could not inspect a decrypt folder'))).toBe(true);
    } finally {
      fs.chmodSync(stackDir, 0o700);
      warn.mockRestore();
    }
  });

  it('keeps matching the configured area, and logs why, when its resolved form cannot be read', () => {
    const realpath = fs.realpathSync;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === secrets) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return realpath(target);
    }) as typeof fs.realpathSync);
    try {
      expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(true);
      expect(warn.mock.calls.some(([first]) => String(first).includes('Could not resolve the git-secrets area'))).toBe(true);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('says nothing when the git-secrets area does not exist yet', () => {
    fs.rmSync(secrets, { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('accepts the resolved overlay path when the data folder is reached through a link', () => {
    const linkedData = path.join(root, 'linked-data');
    fs.symlinkSync(dataDir, linkedData);
    process.env.DATA_DIR = linkedData;
    // Compose records the resolved working folder, not the linked one.
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(true);
    expect(isStackDecryptOverlayPath(path.join(linkedData, 'git-secrets', '1', 'shop', OP), 1, 'shop')).toBe(true);
  });

  it.each([
    ['another stack', () => path.join(secrets, '1', 'copy', OP)],
    ['another node', () => path.join(secrets, '2', 'shop', OP)],
    ['a leaf that is not an operation id', () => path.join(secrets, '1', 'shop', 'not-a-uuid')],
    ['a folder below another stack\'s overlay', () => path.join(secrets, '1', 'copy', OP, 'app')],
    ['a folder below another node\'s overlay', () => path.join(secrets, '2', 'shop', OP, 'app')],
    ['a folder below a leaf that is not an operation id', () => path.join(secrets, '1', 'shop', 'not-a-uuid', 'app')],
    ['a dot segment below an overlay', () => `${secrets}/1/shop/${OP}/app/../../${OP}`],
    ['the stack folder itself', () => path.join(secrets, '1', 'shop')],
    ['a dot segment', () => `${secrets}/1/copy/../shop/${OP}`],
    ['a current-folder segment', () => `${secrets}/1/./shop/${OP}`],
    ['a doubled separator', () => `${secrets}/1//shop/${OP}`],
    ['a trailing separator', () => `${secrets}/1/shop/${OP}/`],
    ['a relative path', () => path.join('git-secrets', '1', 'shop', OP)],
    ['a lookalike secrets folder', () => path.join(dataDir, 'git-secrets-old', '1', 'shop', OP)],
  ])('refuses %s', (_label, candidate) => {
    expect(isStackDecryptOverlayPath(candidate(), 1, 'shop')).toBe(false);
  });

  it('refuses a path through a link to the overlay area', () => {
    const lookalike = path.join(root, 'elsewhere');
    fs.symlinkSync(secrets, lookalike);
    expect(isStackDecryptOverlayPath(path.join(lookalike, '1', 'shop', OP), 1, 'shop')).toBe(false);
  });

  it('refuses an overlay leaf that is a link to another folder', () => {
    const foreign = path.join(root, 'foreign');
    fs.mkdirSync(foreign);
    fs.symlinkSync(foreign, path.join(secrets, '1', 'shop', OP));
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(false);
  });

  it('refuses an overlay whose stack folder is a link', () => {
    const foreign = path.join(root, 'foreign-stack');
    fs.mkdirSync(foreign);
    fs.symlinkSync(foreign, path.join(secrets, '1', 'linked'));
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'linked', OP), 1, 'linked')).toBe(false);
  });

  it('refuses an overlay leaf that is a file', () => {
    fs.writeFileSync(path.join(secrets, '1', 'shop', OP), 'x');
    expect(isStackDecryptOverlayPath(path.join(secrets, '1', 'shop', OP), 1, 'shop')).toBe(false);
  });

  // A Git source with a context directory makes that folder, below the
  // overlay, the working folder Compose records.
  it('accepts a folder below the stack\'s own overlay, present or removed', () => {
    const nested = path.join(secrets, '1', 'shop', OP, 'deploy', 'app');
    expect(isStackDecryptOverlayPath(nested, 1, 'shop')).toBe(true);
    fs.mkdirSync(nested, { recursive: true });
    expect(isStackDecryptOverlayPath(nested, 1, 'shop')).toBe(true);
  });

  it('refuses a folder below an overlay when a part of it is a link or a file', () => {
    const overlay = path.join(secrets, '1', 'shop', OP);
    const foreign = path.join(root, 'foreign-below');
    fs.mkdirSync(path.join(foreign, 'app'), { recursive: true });
    fs.mkdirSync(overlay);
    fs.symlinkSync(foreign, path.join(overlay, 'linked'));
    fs.writeFileSync(path.join(overlay, 'file'), 'x');
    expect(isStackDecryptOverlayPath(path.join(overlay, 'linked'), 1, 'shop')).toBe(false);
    expect(isStackDecryptOverlayPath(path.join(overlay, 'linked', 'app'), 1, 'shop')).toBe(false);
    expect(isStackDecryptOverlayPath(path.join(overlay, 'file'), 1, 'shop')).toBe(false);
  });

  it.each([
    ['a node id that is not a positive integer', 0, 'shop'],
    ['an invalid stack name', 1, '..'],
  ])('refuses %s', (_label, nodeId, stackName) => {
    expect(isStackDecryptOverlayPath(path.join(secrets, String(nodeId), stackName, OP), nodeId, stackName)).toBe(false);
  });
});
