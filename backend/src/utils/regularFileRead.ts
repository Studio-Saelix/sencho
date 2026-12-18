import { promises as fsPromises, constants as fsConstants } from 'fs';

export type RegularFileRead =
  | { status: 'ok'; bytes: Buffer }
  | { status: 'absent' }
  | { status: 'not_regular' }
  | { status: 'too_large' };

/**
 * Read a file only if it is a regular file. One descriptor decides that and
 * reads the bytes, so the file checked is the file read; a path the process
 * cannot open at all is judged by a stat of the path, and never read.
 *
 * The open adds O_NONBLOCK, so a FIFO opens at once instead of waiting for a
 * writer, and is then reported as `not_regular`; O_NOCTTY keeps a terminal from
 * becoming this process's controlling one. With `noFollow`, a link as the final
 * path component is reported as `not_regular` (parent components are still
 * followed). With `maxBytes`, at most one byte more than the cap is read, so a
 * file that grows after the size check is reported as `too_large`; without it
 * the whole file is read. A missing file is `absent`.
 *
 * A path that cannot be opened because of permissions (EACCES, EPERM) or a
 * missing driver (ENODEV) is `not_regular` when its type, read with `lstat`
 * under `noFollow` and `stat` otherwise, is not a regular file, and `absent`
 * when it is gone by then; an unreadable regular file throws the open error.
 * Every other open failure is thrown, including ENOTDIR and a link loop that
 * is followed or sits in a parent directory.
 */
export async function readRegularFile(
  filePath: string,
  opts: { noFollow?: boolean; maxBytes?: number } = {},
): Promise<RegularFileRead> {
  const flags = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOCTTY
    | (opts.noFollow ? fsConstants.O_NOFOLLOW : 0);
  let handle: import('fs/promises').FileHandle;
  try {
    handle = await fsPromises.open(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'absent' };
    // ENXIO is a socket, or a device that cannot be opened this way.
    if (code === 'ENXIO') return { status: 'not_regular' };
    // Under O_NOFOLLOW, ELOOP is the final link itself, or a loop in a parent
    // directory; only the first means "not a regular file".
    // A directory or device this process may not open can still be classified
    // by its type, which a stat gives without opening it; only an unreadable
    // regular file is an error.
    const classifiable = (code === 'ELOOP' && opts.noFollow) || code === 'EACCES' || code === 'EPERM' || code === 'ENODEV';
    if (classifiable) {
      let stat: import('fs').Stats;
      try {
        stat = await (opts.noFollow ? fsPromises.lstat(filePath) : fsPromises.stat(filePath));
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' };
        throw err;
      }
      if (!stat.isFile()) return { status: 'not_regular' };
    }
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { status: 'not_regular' };
    if (opts.maxBytes === undefined) return { status: 'ok', bytes: await handle.readFile() };
    if (stat.size > opts.maxBytes) return { status: 'too_large' };
    const buffer = Buffer.alloc(opts.maxBytes + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > opts.maxBytes) return { status: 'too_large' };
    return { status: 'ok', bytes: buffer.subarray(0, filled) };
  } finally {
    await handle.close();
  }
}
