/**
 * Read a file only if it is a regular file, deciding that and reading the
 * bytes through one descriptor, so the file checked is the file read.
 *
 * The open adds O_NONBLOCK, so a FIFO opens at once instead of waiting for a
 * writer, and is then refused as not regular. With `noFollow`, a link at the
 * final path component is refused at open rather than followed. With
 * `maxBytes`, at most one byte more than the cap is read, so a file that grows
 * after any earlier size check still cannot be read past the cap.
 */
import { promises as fsPromises, constants as fsConstants } from 'fs';

export type RegularFileRead =
  | { status: 'ok'; bytes: Buffer }
  | { status: 'absent' }
  | { status: 'not_regular' }
  | { status: 'too_large' };

export async function readRegularFile(
  filePath: string,
  opts: { noFollow?: boolean; maxBytes?: number } = {},
): Promise<RegularFileRead> {
  const flags = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (opts.noFollow ? fsConstants.O_NOFOLLOW : 0);
  let handle: import('fs/promises').FileHandle;
  try {
    handle = await fsPromises.open(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'absent' };
    // ELOOP: a link refused by O_NOFOLLOW. ENXIO: a socket or device that
    // cannot be opened this way. Neither is a regular file.
    if (code === 'ELOOP' || code === 'ENXIO') return { status: 'not_regular' };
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
