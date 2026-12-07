/**
 * Reproducible recovery-repository benchmark for 10, 100 and 1,000 points.
 *
 * It creates a temporary SQLite database through the real recovery schema,
 * seeds points across several storages with holds and many historical
 * verifications, and prints JSON with query plans, file sizes, read timings and
 * the retention plan build. It is not a CI gate: a person runs it and puts the
 * numbers in a review.
 *
 *   cd backend
 *   npx ts-node --transpile-only scripts/recovery-benchmark.ts
 *
 * With Docker and a pinned `SENCHO_RECOVERY_HELPER_IMAGE`, it also runs one real
 * forget/prune in the helper image and samples the container's peak CPU, memory
 * and tmpfs use. Without either it says so and skips that part.
 *
 * The tight-disk and interrupted-restore paths are covered by the existing
 * integration suites named under `existingCoverage`; this script cites them
 * rather than re-running Docker journeys for every dataset size.
 */
import { execFileSync } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { applyRecoverySchema } from '../src/services/recovery/schema';
import {
  LATEST_VERIFICATION_ALL_SQL,
  latestVerificationChunkSql,
  readLatestVerifications,
} from '../src/services/recovery/latestVerifications';
import { pointFromRow, type RecoveryPointRow } from '../src/services/recovery/recoveryPoints';
import {
  DEFAULT_RETENTION_POLICY,
  evaluateRetentionPlan,
  type RetentionPointEvidence,
  type RetentionStorageEvidence,
} from '../src/services/recovery/retention';
import type { IntegrityVerification, RecoveryPoint, RecoveryPointHold } from '../src/services/recovery/types';

const SIZES = [10, 100, 1_000];
const STORAGES = 5;
const VERIFICATIONS_PER_POINT = 120;
const NOW = Date.UTC(2026, 0, 1);
const DAY = 24 * 60 * 60 * 1000;

interface SeedResult {
  pointIds: string[];
  repositoryId: string;
  storageKeys: string[];
}

interface FileSizes {
  dbBytes: number;
  walBytes: number;
  pageCount: number;
  pageSize: number;
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function sizesOf(db: Database.Database, dbPath: string): FileSizes {
  return {
    dbBytes: fileSize(dbPath),
    walBytes: fileSize(`${dbPath}-wal`),
    pageCount: db.pragma('page_count', { simple: true }) as number,
    pageSize: db.pragma('page_size', { simple: true }) as number,
  };
}

function seed(db: Database.Database, pointCount: number): SeedResult {
  const repositoryId = 'repo-bench';
  db.exec(`
    INSERT INTO recovery_storage_identities
      (id, authority_id, owner_node_key, kind, locator, storage_key, generation, generation_token, state, first_seen_at, last_seen_at)
    VALUES ${Array.from({ length: STORAGES }, (_, index) =>
    `('s${index}', 'a', 'docker-engine:bench', 'named_volume', 'data-${index}', 'sk-${index}', 1, 't-${index}', 'current', 1, 1)`).join(',')};
    INSERT INTO recovery_repositories (id, authority_id, owner_node_key, kind, locator, failure_domain, created_at)
      VALUES ('${repositoryId}', 'a', 'docker-engine:bench', 'local_volume', 'repo-bench', 'same_failure_domain', 1);
  `);

  const insertPoint = db.prepare(`
    INSERT INTO recovery_points
      (id, schema_version, storage_id, storage_generation, kind, path_scope, repository_id, snapshot_id, status,
       consistency, capture_json, exclusions_json, trigger_kind, actor, source_operation_id, source_node_key,
       engine_id, capability_version, started_at, completed_at)
    VALUES (?, 1, ?, 1, ?, ?, ?, ?, 'succeeded', 'crash_consistent_stopped', ?, '[]', 'manual', 'admin',
      ?, 'docker-engine:bench', 'restic', 1, ?, ?)
  `);
  const insertVerification = db.prepare(`
    INSERT INTO recovery_point_verifications (id, point_id, method, result, verified_at, operation_id)
    VALUES (?, ?, 'engine_check_metadata', ?, ?, NULL)
  `);
  const insertHold = db.prepare(`
    INSERT INTO recovery_point_holds (point_id, holder_kind, holder_ref, created_at)
    VALUES (?, 'last_known_good', ?, ?)
  `);
  const capture = JSON.stringify({ fileCount: 100, byteCount: 11_000_000, skippedCount: 0 });
  const pointIds: string[] = [];
  const storageKeys: string[] = [];

  db.transaction(() => {
    for (let index = 0; index < pointCount; index += 1) {
      const storageIndex = index % STORAGES;
      const pointId = `p${String(index).padStart(6, '0')}`;
      const kind = index % 10 === 0 ? 'path' : 'root';
      const pathScope = kind === 'path' ? `dir-${index}` : null;
      const completedAt = NOW - (index + 1) * DAY;
      pointIds.push(pointId);
      if (!storageKeys.includes(`sk-${storageIndex}`)) storageKeys.push(`sk-${storageIndex}`);
      insertPoint.run(
        pointId, `s${storageIndex}`, kind, pathScope, repositoryId, `snap-${pointId}`,
        capture, `op-${pointId}`, completedAt - 1_000, completedAt,
      );
      // One row per repository check: 120 checks per point, newest last. Every
      // point but the first of a storage ends on a mismatch, so the retention
      // plan keeps it and the biggest cost is the read, not a deletion decision.
      const results: Array<'verified' | 'mismatch' | 'error'> = [];
      for (let n = 0; n < VERIFICATIONS_PER_POINT; n += 1) {
        if (n === VERIFICATIONS_PER_POINT - 1) {
          results.push(index % 100 === 0 ? 'verified' : 'mismatch');
        } else if (n % 7 === 0) {
          results.push('error');
        } else if (n % 5 === 0) {
          results.push('mismatch');
        } else {
          results.push('verified');
        }
      }
      for (let n = 0; n < VERIFICATIONS_PER_POINT; n += 1) {
        insertVerification.run(
          `v-${pointId}-${String(n).padStart(3, '0')}`,
          pointId,
          results[n],
          NOW - (VERIFICATIONS_PER_POINT - n) * DAY,
        );
      }
      if (index % 100 === 0) insertHold.run(pointId, `bench-${storageIndex}`, NOW);
    }
  })();

  return { pointIds, repositoryId, storageKeys };
}

function countRows(map: Map<string, IntegrityVerification[]>): number {
  let rows = 0;
  for (const value of map.values()) rows += value.length;
  return rows;
}

/**
 * The bytes a `GET /storage/:storageId/points` answer would carry. The new shape
 * keeps only the latest check per point; the old one carried every row.
 */
function serializedPointPayloadBytes(
  points: readonly RecoveryPoint[],
  verificationsByPoint: Map<string, IntegrityVerification[]>,
  latestOnly: boolean,
): number {
  const payload = {
    storage: { id: 's0', kind: 'named_volume', locator: 'data-0', generation: 1, state: 'current' },
    points: points.map((point) => (latestOnly
      ? { point, latestVerification: verificationsByPoint.get(point.id)?.[0] ?? null }
      : { point, verifications: verificationsByPoint.get(point.id) ?? [] })),
  };
  return Buffer.byteLength(JSON.stringify(payload));
}

interface HeapDelta {
  bytes: number;
  gcExposed: boolean;
}

const gc = (globalThis as unknown as { gc?: () => void }).gc;

/** A heap delta after a forced collection when V8 exposes `global.gc()`. */
function measureHeap(run: () => void): HeapDelta {
  gc?.();
  const before = process.memoryUsage().heapUsed;
  run();
  gc?.();
  const after = process.memoryUsage().heapUsed;
  return { bytes: Math.max(0, after - before), gcExposed: typeof gc === 'function' };
}

/** The old read exactly as it was: one IN over every point, no bind-limit chunking. */
function oldSingleStatementVerificationsForPoints(db: Database.Database, pointIds: readonly string[]): Map<string, IntegrityVerification[]> {
  const out = new Map<string, IntegrityVerification[]>();
  const placeholders = pointIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, point_id, method, result, verified_at, operation_id
    FROM recovery_point_verifications WHERE point_id IN (${placeholders})
    ORDER BY verified_at, id
  `).all(...pointIds) as Array<{
    id: string; point_id: string; method: IntegrityVerification['method']; result: IntegrityVerification['result'];
    verified_at: number; operation_id: string | null;
  }>;
  for (const row of rows) {
    const list = out.get(row.point_id) ?? [];
    list.push({
      id: row.id, pointId: row.point_id, method: row.method, result: row.result,
      verifiedAt: row.verified_at, operationId: row.operation_id,
    });
    out.set(row.point_id, list);
  }
  return out;
}

/** The old read, chunked at SQLite's 999-bind limit so it can run at 1,000 points. */
function oldVerificationsForPoints(db: Database.Database, pointIds: readonly string[]): Map<string, IntegrityVerification[]> {
  const out = new Map<string, IntegrityVerification[]>();
  const chunk = 999;
  for (let start = 0; start < pointIds.length; start += chunk) {
    const ids = pointIds.slice(start, start + chunk);
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, point_id, method, result, verified_at, operation_id
      FROM recovery_point_verifications WHERE point_id IN (${placeholders})
      ORDER BY verified_at, id
    `).all(...ids) as Array<{
      id: string; point_id: string; method: IntegrityVerification['method']; result: IntegrityVerification['result'];
      verified_at: number; operation_id: string | null;
    }>;
    for (const row of rows) {
      const list = out.get(row.point_id) ?? [];
      list.push({
        id: row.id, pointId: row.point_id, method: row.method, result: row.result,
        verifiedAt: row.verified_at, operationId: row.operation_id,
      });
      out.set(row.point_id, list);
    }
  }
  return out;
}

interface EvidenceRead {
  activeRepositoryId: string;
  storages: RetentionStorageEvidence[];
  ms: number;
}

/** The same reads `retentionPlan.readEvidence` performs, kept in one transaction. */
function readRetentionEvidence(db: Database.Database): EvidenceRead {
  const started = performance.now();
  const activeRepositoryId = 'repo-bench';
  const storageRows = db.prepare(`
    SELECT id, storage_key, kind, locator, generation, state
    FROM recovery_storage_identities ORDER BY storage_key, generation
  `).all() as Array<{ id: string; storage_key: string; kind: 'named_volume' | 'bind_root'; locator: string; generation: number; state: 'current' | 'superseded' }>;
  const pointRows = db.prepare('SELECT * FROM recovery_points ORDER BY started_at, id').all() as RecoveryPointRow[];
  const holdRows = db.prepare(`
    SELECT point_id, holder_kind, holder_ref, created_at FROM recovery_point_holds
  `).all() as Array<{ point_id: string; holder_kind: RecoveryPointHold['holderKind']; holder_ref: string; created_at: number }>;
  const verificationRows = db.prepare(LATEST_VERIFICATION_ALL_SQL).all() as Array<{
    id: string; point_id: string; method: IntegrityVerification['method']; result: IntegrityVerification['result'];
    verified_at: number; operation_id: string | null;
  }>;
  const forgottenIds = new Set((db.prepare('SELECT point_id FROM recovery_forgotten_points').all() as Array<{ point_id: string }>)
    .map((row) => row.point_id));

  const storageById = new Map(storageRows.map((row) => [row.id, row]));
  const pointsByKey = new Map<string, RecoveryPoint[]>();
  for (const row of pointRows) {
    const storage = storageById.get(row.storage_id);
    if (!storage) continue;
    const list = pointsByKey.get(storage.storage_key) ?? [];
    list.push(pointFromRow(row));
    pointsByKey.set(storage.storage_key, list);
  }
  const holdsByPoint = new Map<string, RecoveryPointHold[]>();
  for (const row of holdRows) {
    const list = holdsByPoint.get(row.point_id) ?? [];
    list.push({ pointId: row.point_id, holderKind: row.holder_kind, holderRef: row.holder_ref, createdAt: row.created_at });
    holdsByPoint.set(row.point_id, list);
  }
  const verificationsByPoint = new Map<string, IntegrityVerification[]>();
  for (const row of verificationRows) {
    verificationsByPoint.set(row.point_id, [{
      id: row.id, pointId: row.point_id, method: row.method, result: row.result,
      verifiedAt: row.verified_at, operationId: row.operation_id,
    }]);
  }

  const storages: RetentionStorageEvidence[] = [];
  for (const [storageKey, points] of pointsByKey) {
    const rows = storageRows.filter((row) => row.storage_key === storageKey);
    const current = rows.find((row) => row.state === 'current') ?? rows[0];
    const evidence: RetentionPointEvidence[] = points.map((point) => ({
      point,
      holds: holdsByPoint.get(point.id) ?? [],
      verifications: verificationsByPoint.get(point.id) ?? [],
      references: [],
      retired: forgottenIds.has(point.id),
    }));
    storages.push({
      storageKey,
      kind: current.kind,
      locator: current.locator,
      storageIds: rows.map((row) => row.id),
      currentStorageId: current.id,
      currentGeneration: current.generation,
      points: evidence,
    });
  }
  return { activeRepositoryId, storages, ms: performance.now() - started };
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[index];
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function explain(db: Database.Database, sql: string, binds: unknown[] = []): string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as Array<{ detail: string }>).map((row) => row.detail);
}

async function benchmarkSize(pointCount: number, root: string): Promise<Record<string, unknown>> {
  const dir = fs.mkdtempSync(path.join(root, `points-${pointCount}-`));
  const dbPath = path.join(dir, 'recovery.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  applyRecoverySchema(db);
  const seedResult = seed(db, pointCount);
  const afterSeed = sizesOf(db, dbPath);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const afterSeedCheckpoint = sizesOf(db, dbPath);
  const ids = seedResult.pointIds;

  const latest = readLatestVerifications(db, ids);
  if (latest.size !== pointCount) throw new Error(`expected ${pointCount} latest rows, got ${latest.size}`);
  for (const value of latest.values()) if (value.length !== 1) throw new Error('a point returned more than one latest row');
  const afterLatestRead = sizesOf(db, dbPath);

  const transactionTimes: number[] = [];
  const transactionIterations = pointCount >= 1_000 ? 30 : 100;
  for (let index = 0; index < transactionIterations; index += 1) {
    const started = performance.now();
    db.transaction(() => readLatestVerifications(db, ids))();
    transactionTimes.push(performance.now() - started);
  }

  const latestTimes: number[] = [];
  const oldChunkedTimes: number[] = [];
  const iterations = pointCount >= 1_000 ? 20 : 60;
  for (let index = 0; index < iterations; index += 1) {
    let started = performance.now();
    readLatestVerifications(db, ids);
    latestTimes.push(performance.now() - started);
    started = performance.now();
    oldVerificationsForPoints(db, ids);
    oldChunkedTimes.push(performance.now() - started);
  }

  let oldSingleStatementAvgMs: number | null = null;
  let oldSingleStatementError: string | null = null;
  try {
    const times: number[] = [];
    for (let index = 0; index < iterations; index += 1) {
      const started = performance.now();
      oldSingleStatementVerificationsForPoints(db, ids);
      times.push(performance.now() - started);
    }
    oldSingleStatementAvgMs = round(times.reduce((sum, value) => sum + value, 0) / times.length);
  } catch (error) {
    oldSingleStatementError = (error as Error).message;
  }

  // What each answer returns to JavaScript, and what it would serialize.
  const oldChunked = oldVerificationsForPoints(db, ids);
  const latestRows = countRows(latest);
  const oldRows = countRows(oldChunked);
  const pointRows = db.prepare('SELECT * FROM recovery_points').all() as RecoveryPointRow[];
  const points = pointRows.map(pointFromRow)
    .sort((a, b) => (b.startedAt - a.startedAt) || a.id.localeCompare(b.id));
  const latestPayloadBytes = serializedPointPayloadBytes(points, latest, true);
  const oldPayloadBytes = serializedPointPayloadBytes(points, oldChunked, false);

  let latestHeld: Map<string, IntegrityVerification[]> | null = null;
  const latestHeap = measureHeap(() => { latestHeld = readLatestVerifications(db, ids); });
  void latestHeld;
  let oldHeld: Map<string, IntegrityVerification[]> | null = null;
  const oldHeap = measureHeap(() => { oldHeld = oldVerificationsForPoints(db, ids); });
  void oldHeld;

  const planTimes: number[] = [];
  let planSummary: { kept: number; removed: number } | null = null;
  for (let index = 0; index < 10; index += 1) {
    const started = performance.now();
    const evidence = readRetentionEvidence(db);
    const plan = evaluateRetentionPlan({
      now: NOW,
      activeRepositoryId: evidence.activeRepositoryId,
      storages: evidence.storages,
      policy: DEFAULT_RETENTION_POLICY,
    });
    planTimes.push(performance.now() - started);
    if (!planSummary) {
      let kept = 0;
      let removed = 0;
      for (const storage of plan.storages) {
        for (const point of storage.points) {
          if (point.decision === 'remove') removed += 1; else kept += 1;
        }
      }
      planSummary = { kept, removed };
    }
  }

  const result = {
    points: pointCount,
    storages: seedResult.storageKeys.length,
    verificationsSeeded: pointCount * VERIFICATIONS_PER_POINT,
    checksPerPoint: VERIFICATIONS_PER_POINT,
    filesAfterSeed: afterSeed,
    filesAfterSeedCheckpoint: afterSeedCheckpoint,
    filesAfterLatestRead: afterLatestRead,
    rowsReturnedToJavaScript: {
      latest: latestRows,
      old: oldRows,
      bound: `latest returns ${latestRows} rows; the old path returns ${oldRows} (${VERIFICATIONS_PER_POINT} checks per point)`,
    },
    serializedPointsPayloadBytes: {
      latest: latestPayloadBytes,
      old: oldPayloadBytes,
      saved: oldPayloadBytes - latestPayloadBytes,
      route: 'GET /api/recovery/storage/{storageId}/points',
    },
    heapDeltaBytes: {
      latest: latestHeap.bytes,
      old: oldHeap.bytes,
      gcExposed: latestHeap.gcExposed,
      note: latestHeap.gcExposed
        ? 'measured with global.gc() before and after each read'
        : 'rough figure: run with node --expose-gc for a forced collection',
    },
    latestReadAvgMs: round(latestTimes.reduce((sum, value) => sum + value, 0) / latestTimes.length),
    oldChunkedReadAvgMs: round(oldChunkedTimes.reduce((sum, value) => sum + value, 0) / oldChunkedTimes.length),
    oldSingleStatementReadAvgMs: oldSingleStatementAvgMs,
    oldSingleStatementError,
    speedupAgainstOld: round((oldChunkedTimes.reduce((sum, value) => sum + value, 0) / oldChunkedTimes.length)
      / Math.max(0.001, latestTimes.reduce((sum, value) => sum + value, 0) / latestTimes.length)),
    latestReadTransactionMs: {
      p50: round(percentile(transactionTimes, 0.5)),
      p95: round(percentile(transactionTimes, 0.95)),
      iterations: transactionIterations,
    },
    retentionPlanBuildMs: {
      p50: round(percentile(planTimes, 0.5)),
      p95: round(percentile(planTimes, 0.95)),
      iterations: planTimes.length,
      kept: planSummary?.kept ?? null,
      removed: planSummary?.removed ?? null,
    },
    queryPlans: {
      latestEvidenceOneChunk: explain(db, latestVerificationChunkSql(Math.min(500, ids.length)), ids.slice(0, 500)),
      retentionLatestVerifications: explain(db, LATEST_VERIFICATION_ALL_SQL),
      retentionPoints: explain(db, 'SELECT * FROM recovery_points ORDER BY started_at, id'),
      retentionHolds: explain(db, 'SELECT point_id, holder_kind, holder_ref, created_at FROM recovery_point_holds'),
      retentionForgotten: explain(db, 'SELECT point_id FROM recovery_forgotten_points'),
    },
  };
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

// --- Optional Docker helper run ---------------------------------------------

interface DockerBenchmark {
  skipped: boolean;
  reason?: string;
  image?: string;
  resticVersion?: string;
  peakCpuPercent?: number;
  peakMemoryBytes?: number;
  peakTmpfsUsedBytes?: number | null;
  exitCode?: number;
  snapshots?: number;
  samples?: number;
  tmpfsMethod?: string;
  error?: string;
}

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 8_000 });
    return true;
  } catch {
    return false;
  }
}

function parseBytes(text: string): number | null {
  const match = /^\s*([0-9.]+)\s*([KMGTP]i?B|B)?/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? 'B').toLowerCase();
  const power = unit.startsWith('k') ? 1 : unit.startsWith('m') ? 2 : unit.startsWith('g') ? 3 : unit.startsWith('t') ? 4 : 0;
  return value * (1024 ** power);
}

async function dockerBenchmark(): Promise<DockerBenchmark> {
  const image = process.env.SENCHO_RECOVERY_HELPER_IMAGE ?? '';
  if (!image) return { skipped: true, reason: 'SENCHO_RECOVERY_HELPER_IMAGE is not set' };
  if (!dockerAvailable()) return { skipped: true, reason: 'Docker is not available' };

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-recovery-bench-docker-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const volume = `sencho-recovery-bench-${randomUUID().slice(0, 8)}`;
  const container = `sencho-recovery-bench-${randomUUID().slice(0, 8)}`;
  const password = randomUUID();
  const run = (args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', timeout: 180_000 }).trim();

  try {
    run(['volume', 'create', volume]);
    const resticVersion = run(['run', '--rm', '--entrypoint', '/restic', image, 'version']).split('\n')[0];
    // The helper image has a read-only root filesystem, so every run needs the
    // same writable scratch the helper profile mounts.
    run(['run', '--rm', '--entrypoint', '/restic', '--tmpfs', '/tmp:rw,size=512m',
      '-e', `RESTIC_PASSWORD=${password}`,
      '-v', `${volume}:/repo`, '-v', `${dataDir}:/data`, image, 'init', '-r', '/repo']);
    // Several snapshots with different bytes give prune real unreferenced packs.
    const snapshots = 60;
    for (let index = 0; index < snapshots; index += 1) {
      const chunk = `chunk-${index}.bin`;
      fs.writeFileSync(path.join(dataDir, chunk), randomBytes(4 * 1024 * 1024));
      run(['run', '--rm', '--entrypoint', '/restic', '--tmpfs', '/tmp:rw,size=512m',
        '-e', `RESTIC_PASSWORD=${password}`,
        '-v', `${volume}:/repo`, '-v', `${dataDir}:/data`, image, 'backup', `/data/${chunk}`, '-r', '/repo']);
    }
    // Forget one snapshot, then repack the remaining small packs. The pack
    // rewrite is the real prune work that uses the helper's tmpfs, so the sample
    // sees a running helper rather than a few unlinks.
    run(['run', '--rm', '--entrypoint', '/restic', '--tmpfs', '/tmp:rw,size=1g,mode=1777',
      '-e', `RESTIC_PASSWORD=${password}`,
      '-v', `${volume}:/repo`, image, 'forget', '--keep-last', String(snapshots - 1), '-r', '/repo']);
    // The distroless helper has no shell, df or du, and the host user cannot
    // read its /proc/<pid>/root, so tmpfs use is not measurable here. The peak
    // memory figure below includes the tmpfs charge.
    const tmpfsMethod = 'not measurable: the helper image is distroless and the host cannot read its /proc/<pid>/root/tmp';
    run(['run', '-d', '--name', container, '--entrypoint', '/restic',
      '--tmpfs', '/tmp:rw,size=1g,mode=1777', '--memory', '2g', '--pids-limit', '256',
      '-e', `RESTIC_PASSWORD=${password}`,
      '-v', `${volume}:/repo`,
      image, 'prune', '--repack-smaller-than', '15m', '-r', '/repo']);

    let peakCpuPercent = 0;
    let peakMemoryBytes = 0;
    let samples = 0;
    for (;;) {
      let running: string;
      try {
        running = run(['inspect', '-f', '{{.State.Running}}', container]);
      } catch {
        break;
      }
      if (running !== 'true') break;
      let stats: string;
      try {
        stats = run(['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', container]);
      } catch {
        // The container exited between inspect and stats.
        break;
      }
      const [cpuText, memText] = stats.split('|');
      peakCpuPercent = Math.max(peakCpuPercent, Number.parseFloat(cpuText) || 0);
      const used = parseBytes((memText ?? '').split('/')[0] ?? '');
      if (used !== null) peakMemoryBytes = Math.max(peakMemoryBytes, used);
      samples += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const exitCode = Number(run(['wait', container]));
    let error: string | undefined;
    if (exitCode !== 0) {
      try {
        error = run(['logs', container]).split('\n').filter(Boolean).slice(-4).join(' ').slice(0, 600);
      } catch { /* the log is best-effort evidence */ }
    }
    return {
      skipped: false,
      image,
      resticVersion,
      peakCpuPercent: round(peakCpuPercent),
      peakMemoryBytes,
      peakTmpfsUsedBytes: null,
      exitCode,
      snapshots,
      samples,
      tmpfsMethod,
      ...(error ? { error } : {}),
    };
  } catch (error) {
    return { skipped: true, reason: `helper run failed: ${(error as Error).message.split('\n')[0]}`, image };
  } finally {
    try { execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* already gone */ }
    try { execFileSync('docker', ['volume', 'rm', '-f', volume], { stdio: 'ignore' }); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-recovery-bench-'));
  const results: Record<string, unknown>[] = [];
  try {
    for (const size of SIZES) results.push(await benchmarkSize(size, root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const docker = await dockerBenchmark();
  const conclusion = results.map((result) => {
    const row = result as {
      points: number;
      checksPerPoint: number;
      rowsReturnedToJavaScript: { latest: number; old: number };
      serializedPointsPayloadBytes: { latest: number; old: number };
    };
    return `${row.points} points: latest returns ${row.rowsReturnedToJavaScript.latest} rows, the old path returns ${row.rowsReturnedToJavaScript.old} (${row.checksPerPoint} checks per point); the point payload is ${row.serializedPointsPayloadBytes.latest} bytes versus ${row.serializedPointsPayloadBytes.old}.`;
  }).join(' ');
  const output = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    conclusion,
    sizes: results,
    dockerHelper: docker,
    existingCoverage: [
      'backend/src/__tests__/docker-integration/recovery-restic-roundtrip.test.ts (interrupted restore and tight disk)',
      'backend/src/__tests__/docker-integration/recovery-restic-retention.test.ts (guarded forget/prune roundtrip)',
      'backend/src/__tests__/recovery-retention-execute.test.ts (interrupted run and lock rules, no Docker)',
    ],
    newRouteTransportParity: {
      note: 'Both routes answer the same over every transport; they read only the request body and authorization.',
      routes: {
        'GET /api/recovery/maintenance': {
          local: 'session or API token',
          directProxy: 'Authorization: Bearer <node_proxy> + x-node-id at the hub',
          pilot: 'Authorization: Bearer <pilot_tunnel> at the hub',
        },
        'POST /api/recovery/repository/check': {
          local: 'session or API token',
          directProxy: 'Authorization: Bearer <node_proxy> + x-node-id at the hub',
          pilot: 'Authorization: Bearer <pilot_tunnel> at the hub',
        },
      },
      coveredBy: [
        'backend/src/__tests__/recovery-maintenance.test.ts (local, node_proxy and pilot_tunnel)',
        'backend/src/__tests__/recovery-repository-check.test.ts (local, node_proxy and pilot_tunnel)',
        'backend/src/__tests__/recovery-capability-dispatch.test.ts (repository-check preflight and header echo)',
      ],
    },
    maintenanceRemoteGate: {
      needed: true,
      reason: 'GET /api/recovery/maintenance has no capability field, so an older node answers a bare 404 over a proxy instead of 409 UPDATE_REQUIRED. The repository check is already gated by repositoryCheck.',
      nextSlice: 'Add a maintenance-status capability field, or a descriptor version bump, in the remote parity slice. It is left out here so this slice adds no second capability field.',
    },
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

void main();
