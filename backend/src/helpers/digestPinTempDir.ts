import fs from 'fs';
import os from 'os';
import path from 'path';

export const DIGEST_PIN_TEMP_PREFIX = 'sencho-digest-pins-';
/** The compose layer a render adds to read the project's default platform. */
export const PLATFORM_LAYER_TEMP_PREFIX = 'sencho-platform-layer-';
const DIGEST_PIN_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

/** Remove the entries of the system temp dir that start with `prefix` and were last changed before `cutoff`. */
export async function sweepTempDirs(prefix: string, cutoff: number): Promise<void> {
  const tmp = os.tmpdir();
  let entries: string[];
  try {
    entries = await fs.promises.readdir(tmp);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const full = path.join(tmp, entry);
    try {
      const stat = await fs.promises.stat(full);
      if (stat.mtimeMs < cutoff) {
        await fs.promises.rm(full, { recursive: true, force: true });
      }
    } catch {
      // best effort
    }
  }
}

/**
 * Remove leftover generated-layer temp dirs older than one hour. Healthy
 * deploys delete the directory in a finally; a crash between mkdtemp and
 * that cleanup leaks it until the next boot.
 */
export async function sweepStaleDigestPinDirs(): Promise<void> {
  for (const prefix of [DIGEST_PIN_TEMP_PREFIX, PLATFORM_LAYER_TEMP_PREFIX]) {
    await sweepTempDirs(prefix, Date.now() - DIGEST_PIN_TEMP_MAX_AGE_MS);
  }
}
