import path from 'path';

/**
 * The host path a named volume mounts, or null when it mounts none.
 *
 * A volume of Docker's `local` driver created with `o=bind` is a bind of its
 * `device`. Docker still reports a container's use of it as a `volume` mount under
 * its own data root, so only the volume's options name the directory. A relative
 * device is read from `/`, as the daemon reads it.
 */
export function volumeBindDevice(driver: string | undefined, options: unknown): string | null {
  if (driver && driver !== 'local') return null;
  if (!options || typeof options !== 'object') return null;
  const { o, device } = options as { o?: unknown; device?: unknown };
  if (typeof o !== 'string' || typeof device !== 'string' || device === '') return null;
  const binds = o.split(',').some((flag) => flag.trim() === 'bind' || flag.trim() === 'rbind');
  return binds ? path.posix.resolve('/', device) : null;
}
