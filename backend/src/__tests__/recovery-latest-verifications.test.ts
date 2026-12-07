/**
 * The bounded latest-verification read: one indexed window query per chunk of
 * points, the same ordering retention and coverage use, and no full scan.
 *
 * A repository check appends one row per point, so the old read loaded the whole
 * history of every point just to pick the newest row. These cases seed 1,200
 * points with several rows each and prove the new read returns exactly one row
 * per point, chunks its binds, and still uses the point index.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type Database from 'better-sqlite3';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import {
  LATEST_VERIFICATION_CHUNK_SIZE,
  latestVerificationChunkSql,
  readLatestVerifications,
} from '../services/recovery/latestVerifications';

const POINTS = 1_200;
const POINT_IDS = Array.from({ length: POINTS }, (_, index) => `p${String(index).padStart(4, '0')}`);

let tmpDir: string;
let db: Database.Database;

function verificationId(pointId: string, suffix: string): string {
  return `v-${pointId}-${suffix}`;
}

function insertVerification(pointId: string, suffix: string, result: 'verified' | 'mismatch' | 'error', verifiedAt: number): void {
  db.prepare(`
    INSERT INTO recovery_point_verifications (id, point_id, method, result, verified_at, operation_id)
    VALUES (?, ?, 'engine_check_metadata', ?, ?, NULL)
  `).run(verificationId(pointId, suffix), pointId, result, verifiedAt);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { recoveryDb } = await import('../services/recovery/recoveryDb');
  db = recoveryDb();
  db.exec(`
    INSERT INTO recovery_storage_identities
      (id, authority_id, owner_node_key, kind, locator, storage_key, generation, generation_token, state, first_seen_at, last_seen_at)
      VALUES ('s1', 'a', 'docker-engine:latest', 'named_volume', 'data', 'sk', 1, 't', 'current', 1, 1);
    INSERT INTO recovery_repositories (id, authority_id, owner_node_key, kind, locator, failure_domain, created_at)
      VALUES ('r1', 'a', 'docker-engine:latest', 'local_volume', 'repo', 'same_failure_domain', 1);
  `);
  const insertPoint = db.prepare(`
    INSERT INTO recovery_points
      (id, schema_version, storage_id, storage_generation, kind, repository_id, snapshot_id, status,
       consistency, capture_json, trigger_kind, actor, source_operation_id, source_node_key, engine_id,
       capability_version, started_at, completed_at)
    VALUES (?, 1, 's1', 1, 'root', 'r1', ?, 'succeeded', 'unknown', ?, 'manual', 'admin', 'op',
      'docker-engine:latest', 'test', 1, ?, ?)
  `);
  const capture = JSON.stringify({ fileCount: 1, byteCount: 1, skippedCount: 0 });
  for (const [index, pointId] of POINT_IDS.entries()) {
    insertPoint.run(pointId, `snap-${pointId}`, capture, index, index + 1);
    insertVerification(pointId, 'old', 'error', 1_000);
    insertVerification(pointId, 'new', 'verified', 2_000);
  }
  // Newest verified and mismatch at the same instant: the non-verified result wins.
  insertVerification('p0000', 'tie-verified', 'verified', 3_000);
  insertVerification('p0000', 'tie-mismatch', 'mismatch', 3_000);
  // Two results of the same kind at the same instant: the lower id wins.
  insertVerification('p0001', 'tie-z', 'mismatch', 3_000);
  insertVerification('p0001', 'tie-a', 'mismatch', 3_000);
  insertVerification('p0002', 'tie-b', 'verified', 3_000);
  insertVerification('p0002', 'tie-a', 'verified', 3_000);
});

afterAll(() => cleanupTestDb(tmpDir));

describe('latestVerificationsForPoints', () => {
  it('returns exactly one row per point, newest first with the documented tie order', async () => {
    const { RecoveryPointStore } = await import('../services/recovery/recoveryPoints');
    const latest = RecoveryPointStore.getInstance().latestVerificationsForPoints(POINT_IDS);

    expect(latest.size).toBe(POINTS);
    for (const pointId of POINT_IDS) {
      expect(latest.get(pointId), pointId).toHaveLength(1);
    }
    expect(latest.get('p0000')![0]).toMatchObject({ id: 'v-p0000-tie-mismatch', result: 'mismatch' });
    expect(latest.get('p0001')![0]).toMatchObject({ id: 'v-p0001-tie-a', result: 'mismatch' });
    expect(latest.get('p0002')![0]).toMatchObject({ id: 'v-p0002-tie-a', result: 'verified' });
    expect(latest.get('p0003')![0]).toMatchObject({ id: 'v-p0003-new', result: 'verified' });
  });

  it('chunks the read so no statement carries more than the bind limit', () => {
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const recording = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return {
          all: (...args: unknown[]) => {
            calls.push({ sql, args });
            return statement.all(...args);
          },
        };
      },
    };
    const latest = readLatestVerifications(recording as unknown as Pick<Database.Database, 'prepare'>, POINT_IDS);

    expect(latest.size).toBe(POINTS);
    expect(calls).toHaveLength(Math.ceil(POINTS / LATEST_VERIFICATION_CHUNK_SIZE));
    for (const call of calls) {
      const placeholders = (call.sql.match(/\?/g) ?? []).length;
      expect(placeholders).toBe(call.args.length);
      expect(call.args.length).toBeLessThanOrEqual(LATEST_VERIFICATION_CHUNK_SIZE);
    }
  });

  it('uses the point index rather than scanning the verification table', () => {
    const sql = latestVerificationChunkSql(10);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...POINT_IDS.slice(0, 10)) as Array<{ detail: string }>;
    const text = plan.map((row) => row.detail).join('\n');
    expect(text).toContain('idx_recovery_verifications_point');
    expect(text).not.toMatch(/SCAN recovery_point_verifications/);
  });
});
