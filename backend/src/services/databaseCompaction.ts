import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

/** `system_state` key: present while the database file still has to be compacted. */
export const COMPACT_PENDING = 'database_compact_pending';

/** A rebuild writes the pages and their bookkeeping, so it is given some room above the size of the database. */
const SPACE_MARGIN = 1.1;

/** Ask the next start of the server to compact the database file. */
export function requestCompaction(db: Database.Database): void {
  db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)').run(COMPACT_PENDING, new Date().toISOString());
}

/** The folder SQLite puts its temporary files in, chosen the way SQLite chooses it. */
function sqliteTempDir(): string {
  const candidates = [process.env.SQLITE_TMPDIR, process.env.TMPDIR, '/var/tmp', '/usr/tmp', '/tmp', '.'];
  for (const directory of candidates) {
    if (!directory) continue;
    try {
      if (!fs.statSync(directory).isDirectory()) continue;
      fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      return directory;
    } catch {
      // Not there or not writable, which is what makes SQLite try the next one.
      continue;
    }
  }
  return '.';
}

/** Room for a copy of everything the database holds. Pages that hold nothing are not written. */
export function roomForCopy(db: Database.Database): number {
  const pages = (db.pragma('page_count', { simple: true }) as number) - (db.pragma('freelist_count', { simple: true }) as number);
  return pages * (db.pragma('page_size', { simple: true }) as number) * SPACE_MARGIN;
}

/**
 * The first folder without room for a rebuild, or `null`. A rebuild writes a
 * copy to the temporary folder and then a journal next to the database, each up
 * to the size of what the database holds, and both at once when they share a disk.
 */
function folderWithoutRoom(db: Database.Database): { folder: string; needed: number; free: number } | null {
  const size = roomForCopy(db);
  const data = path.dirname(db.name);
  const temporary = sqliteTempDir();
  const shared = fs.statSync(data).dev === fs.statSync(temporary).dev;
  for (const folder of new Set([data, temporary])) {
    const { bavail, bsize } = fs.statfsSync(folder);
    const needed = shared ? size * 2 : size;
    if (bavail * bsize < needed) return { folder, needed, free: bavail * bsize };
  }
  return null;
}

export const mebibytes = (bytes: number) => Math.ceil(bytes / (1024 * 1024));

/**
 * Compact the database file when that was asked for.
 *
 * Only the server calls this, once, while it starts and before it serves
 * anything: a rebuild locks the whole database, so a command that did it beside
 * a running server would make the server's own writes fail. A rebuild that has
 * no room or fails is left for the next start.
 */
export function compactDatabaseIfRequested(db: Database.Database): void {
  if (db.prepare('SELECT 1 FROM system_state WHERE key = ?').get(COMPACT_PENDING) === undefined) return;
  try {
    const short = folderWithoutRoom(db);
    if (short) {
      console.warn(
        `[Database] Not compacted: ${short.folder} has ${mebibytes(short.free)} MiB free and ${mebibytes(short.needed)} MiB are needed. The next start tries again.`,
      );
      return;
    }
    db.exec('VACUUM');
    db.prepare('DELETE FROM system_state WHERE key = ?').run(COMPACT_PENDING);
  } catch (error) {
    console.warn('[Database] Could not compact; the next start tries again:', (error as { code?: string }).code ?? 'unknown');
  }
}
