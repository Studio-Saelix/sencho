/**
 * Tests for `readRegularFile`, which the encrypted-env guard, the Blueprint
 * delivery bundle and delivered-file removal use to read a file through one
 * descriptor: only if it is regular, never past a cap, and never waiting on a
 * FIFO. Real files in a scratch dir.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readRegularFile } from '../utils/regularFileRead';
import { withUnixSocketAt } from './helpers/unixSocketFixture';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'regular-read-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const at = (name: string) => path.join(dir, name);

async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timed out'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timed out'>((resolve) => { timer = setTimeout(() => resolve('timed out'), ms); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

describe('readRegularFile', () => {
  it('reads a regular file, with and without a cap', async () => {
    fs.writeFileSync(at('plain.env'), 'A=1\n');
    expect(await readRegularFile(at('plain.env'))).toEqual({ status: 'ok', bytes: Buffer.from('A=1\n') });
    expect(await readRegularFile(at('plain.env'), { maxBytes: 4 })).toEqual({ status: 'ok', bytes: Buffer.from('A=1\n') });
  });

  it('refuses one byte past the cap, and reads an empty file under a zero cap', async () => {
    fs.writeFileSync(at('five.env'), 'A=12\n');
    expect(await readRegularFile(at('five.env'), { maxBytes: 4 })).toEqual({ status: 'too_large' });
    fs.writeFileSync(at('empty.env'), '');
    expect(await readRegularFile(at('empty.env'), { maxBytes: 0 })).toEqual({ status: 'ok', bytes: Buffer.alloc(0) });
    expect(await readRegularFile(at('five.env'), { maxBytes: 0 })).toEqual({ status: 'too_large' });
  });

  it('answers absent for a missing path', async () => {
    expect(await readRegularFile(at('missing.env'))).toEqual({ status: 'absent' });
  });

  it('classifies a FIFO as not regular without waiting for a writer', async () => {
    await new Promise<void>((resolve, reject) => execFile('mkfifo', [at('pipe.env')], (err) => (err ? reject(err) : resolve())));
    expect(await within(readRegularFile(at('pipe.env')), 2000)).toEqual({ status: 'not_regular' });
  });

  it('classifies a socket and a directory as not regular', async () => {
    await withUnixSocketAt(at('sock.env'), async () => {
      expect(await readRegularFile(at('sock.env'))).toEqual({ status: 'not_regular' });
    });
    fs.mkdirSync(at('dir.env'));
    expect(await readRegularFile(at('dir.env'))).toEqual({ status: 'not_regular' });
  });

  it('follows a link unless noFollow; a link loop is not regular with noFollow and throws ELOOP when followed', async () => {
    fs.writeFileSync(at('target.env'), 'T=1\n');
    fs.symlinkSync('target.env', at('link.env'));
    expect(await readRegularFile(at('link.env'))).toEqual({ status: 'ok', bytes: Buffer.from('T=1\n') });
    expect(await readRegularFile(at('link.env'), { noFollow: true })).toEqual({ status: 'not_regular' });
    fs.symlinkSync('loop.env', at('loop.env'));
    expect(await readRegularFile(at('loop.env'), { noFollow: true })).toEqual({ status: 'not_regular' });
    await expect(readRegularFile(at('loop.env'))).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('throws for a loop in a parent directory even with noFollow', async () => {
    fs.symlinkSync('ploop', at('ploop'));
    await expect(readRegularFile(path.join(at('ploop'), 'x.env'), { noFollow: true })).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('throws an open failure that is not a missing file or a special file (ENOTDIR)', async () => {
    fs.writeFileSync(at('notdir'), 'x');
    await expect(readRegularFile(path.join(at('notdir'), 'child.env'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('classifies a directory it may not open as not regular, and throws for an unreadable regular file', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    fs.mkdirSync(at('locked.env'));
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
      if (String(target).endsWith('locked.env')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return realOpen(target, flags, mode);
    });
    try {
      expect(await readRegularFile(at('locked.env'))).toEqual({ status: 'not_regular' });
      fs.writeFileSync(at('locked-file.env'), 'x');
      open.mockImplementation(async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); });
      await expect(readRegularFile(at('locked-file.env'))).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      open.mockRestore();
    }
  });

  it('classifies by type on EPERM and ENODEV the same way as on EACCES', async () => {
    fs.mkdirSync(at('eperm-dir.env'));
    fs.mkdirSync(at('enodev-dir.env'));
    fs.writeFileSync(at('enodev-file.env'), 'x');
    for (const [name, code, expected] of [
      ['eperm-dir.env', 'EPERM', { status: 'not_regular' }],
      ['enodev-dir.env', 'ENODEV', { status: 'not_regular' }],
      ['enodev-file.env', 'ENODEV', null],
    ] as const) {
      const open = vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error(code), { code }));
      try {
        if (expected) expect(await readRegularFile(at(name))).toEqual(expected);
        else await expect(readRegularFile(at(name))).rejects.toMatchObject({ code });
      } finally {
        open.mockRestore();
      }
    }
  });

  it('closes the descriptor when stat or read fails after the open', async () => {
    fs.writeFileSync(at('fails-after-open.env'), 'A=1\n');
    const realOpen = fs.promises.open.bind(fs.promises);
    let closed = 0;
    for (const failing of ['stat', 'read'] as const) {
      const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
        const handle = await realOpen(target, flags, mode);
        const realClose = handle.close.bind(handle);
        handle.close = async () => { closed += 1; return realClose(); };
        if (failing === 'stat') handle.stat = (async () => { throw new Error('stat failed'); }) as typeof handle.stat;
        else handle.read = (async () => { throw new Error('read failed'); }) as typeof handle.read;
        return handle;
      });
      try {
        await expect(readRegularFile(at('fails-after-open.env'), { maxBytes: 64 })).rejects.toThrow(`${failing} failed`);
      } finally {
        open.mockRestore();
      }
    }
    expect(closed).toBe(2);
  });

  it('answers absent when a file it may not open is gone before its type is read', async () => {
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    try {
      expect(await readRegularFile(at('vanished.env'))).toEqual({ status: 'absent' });
    } finally {
      open.mockRestore();
    }
  });

  it('closes the descriptor on every outcome that opened one', async () => {
    fs.writeFileSync(at('close-ok.env'), 'A=1\n');
    fs.writeFileSync(at('close-big.env'), 'A=12345\n');
    fs.mkdirSync(at('close-dir.env'));
    const realOpen = fs.promises.open.bind(fs.promises);
    let opened = 0;
    let closed = 0;
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      opened += 1;
      const realClose = handle.close.bind(handle);
      handle.close = async () => { closed += 1; return realClose(); };
      return handle;
    });
    try {
      await readRegularFile(at('close-ok.env'), { maxBytes: 64 });
      await readRegularFile(at('close-big.env'), { maxBytes: 2 });
      await readRegularFile(at('close-dir.env'));
      await readRegularFile(at('close-ok.env'));
    } finally {
      open.mockRestore();
    }
    expect(opened).toBe(4);
    expect(closed).toBe(4);
  });
});
