/**
 * Compacting the database file is asked for once and done by the server while
 * it starts. A command that opens the same database never does it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

let dataDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let compaction: typeof import('../services/databaseCompaction');
let resetPassword: typeof import('../cli/resetPassword').resetPassword;

const database = (): Database.Database => DatabaseService.getInstance().getDb();
const pending = () => DatabaseService.getInstance().getSystemState(compaction.COMPACT_PENDING) !== null;
const pragma = (name: string) => database().pragma(name, { simple: true }) as number;
const freePages = () => pragma('freelist_count');
const usedBytes = () => (pragma('page_count') - freePages()) * pragma('page_size');

beforeAll(async () => {
  dataDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  compaction = await import('../services/databaseCompaction');
  ({ resetPassword } = await import('../cli/resetPassword'));
});
afterAll(() => cleanupTestDb(dataDir));

beforeEach(() => {
  // Leave pages behind for a rebuild to drop.
  database().exec('CREATE TABLE filler (text TEXT)');
  const insert = database().prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < 200; i++) insert.run('x'.repeat(4000));
  database().exec('DROP TABLE filler');
  compaction.requestCompaction(database());
});
afterEach(() => vi.restoreAllMocks());

describe('database compaction', () => {
  it('compacts once when it was asked for', () => {
    expect(freePages()).toBeGreaterThan(0);
    compaction.compactDatabaseIfRequested(database());
    expect(freePages()).toBe(0);
    expect(pending()).toBe(false);

    const exec = vi.spyOn(database(), 'exec');
    compaction.compactDatabaseIfRequested(database());
    expect(exec).not.toHaveBeenCalled();
  });

  it('is never done by a command that opens the database', async () => {
    database().close();
    (DatabaseService as unknown as { instance?: unknown }).instance = undefined;
    const result = await resetPassword('nobody', 'long-enough-password');
    expect(result.message).toBe('User not found: nobody');
    expect(pending()).toBe(true);
    expect(freePages()).toBeGreaterThan(0);
  });

  it('is done by the server before anything else uses the database', () => {
    const source = fs.readFileSync(path.join(__dirname, '../bootstrap/startup.ts'), 'utf8');
    const start = source.slice(source.indexOf('export async function startServer'));
    expect(start.indexOf('compactDatabaseIfRequested(')).toBeGreaterThan(0);
    expect(start.indexOf('compactDatabaseIfRequested(')).toBeLessThan(start.indexOf('reconcilePilotComposeDir('));
  });

  it('does not start without room for it, and tries again on the next start', () => {
    const real = fs.statfsSync;
    // Room for one copy only, on the disk that holds both folders.
    vi.spyOn(fs, 'statfsSync').mockImplementation(((folder: string) => ({ ...real(folder), bsize: 1, bavail: usedBytes() * 1.5 })) as never);
    vi.stubEnv('SQLITE_TMPDIR', dataDir);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    compaction.compactDatabaseIfRequested(database());
    expect(warn.mock.calls.flat().join(' ')).toContain('are needed. The next start tries again.');
    expect(freePages()).toBeGreaterThan(0);
    expect(pending()).toBe(true);

    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    compaction.compactDatabaseIfRequested(database());
    expect(pending()).toBe(false);
  });

  it('asks only for the room that the stored data needs', () => {
    database().exec('CREATE TABLE filler (data BLOB); INSERT INTO filler VALUES (zeroblob(40000000)); DROP TABLE filler');
    const room = usedBytes() * 2.5;
    expect(room).toBeLessThan(pragma('page_count') * pragma('page_size'));
    const real = fs.statfsSync;
    vi.spyOn(fs, 'statfsSync').mockImplementation(((folder: string) => ({ ...real(folder), bsize: 1, bavail: room })) as never);
    compaction.compactDatabaseIfRequested(database());
    expect(pending()).toBe(false);
    expect(freePages()).toBe(0);
  });

  it('leaves a rebuild that fails for the next start', () => {
    const exec = database().exec.bind(database());
    vi.spyOn(database(), 'exec').mockImplementation((source: string) => {
      if (source === 'VACUUM') throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return exec(source);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    compaction.compactDatabaseIfRequested(database());
    expect(warn.mock.calls.flat().join(' ')).toContain('SQLITE_BUSY');
    expect(pending()).toBe(true);
  });
});
