import type Database from 'better-sqlite3';
import type {
  IntegrityMethod,
  IntegrityResult,
  IntegrityVerification,
} from './types';

/**
 * The latest integrity verification per point, read without loading history.
 *
 * A repository check appends one row per point, so the verification table grows
 * with every check while every surface that needs a verification only needs the
 * newest row for a point. This one window query replaces loading every row and
 * picking the newest in JavaScript.
 *
 * The ordering is the one `retentionPlan.ts` and `latestVerificationFor` use:
 * newest first, a non-verified result wins a timestamp tie, then the lower id
 * so two results of the same kind have a stable order.
 */
export const LATEST_VERIFICATION_ORDER = `verified_at DESC, CASE WHEN result = 'verified' THEN 1 ELSE 0 END, id`;

/** SQLite's default bind-parameter limit is 999; 500 leaves headroom for another predicate. */
export const LATEST_VERIFICATION_CHUNK_SIZE = 500;

export const LATEST_VERIFICATION_WINDOW_SQL = `SELECT id, point_id, method, result, verified_at, operation_id
FROM (
  SELECT id, point_id, method, result, verified_at, operation_id,
    ROW_NUMBER() OVER (
      PARTITION BY point_id
      ORDER BY ${LATEST_VERIFICATION_ORDER}
    ) AS row_number
  FROM recovery_point_verifications`;

/** The query retention uses: the newest verification of every point in the table. */
export const LATEST_VERIFICATION_ALL_SQL = `${LATEST_VERIFICATION_WINDOW_SQL}
)
WHERE row_number = 1
ORDER BY point_id`;

interface VerificationRow {
  id: string;
  point_id: string;
  method: IntegrityMethod;
  result: IntegrityResult;
  verified_at: number;
  operation_id: string | null;
}

/** The statement for one chunk of point ids; exported so a benchmark can explain it. */
export function latestVerificationChunkSql(pointCount: number): string {
  if (pointCount < 1 || pointCount > LATEST_VERIFICATION_CHUNK_SIZE) throw new Error('point chunk out of range');
  const placeholders = Array.from({ length: pointCount }, () => '?').join(',');
  return `${LATEST_VERIFICATION_WINDOW_SQL}
  WHERE point_id IN (${placeholders})
)
WHERE row_number = 1
ORDER BY point_id`;
}

/**
 * Read the newest verification of each requested point, grouped by point. A
 * value holds at most one row, so `latestVerificationFor` and coverage consume
 * it unchanged. Points with no verification are absent. Chunked so a request
 * for a thousand points never builds one statement past SQLite's bind limit.
 */
export function readLatestVerifications(
  db: Pick<Database.Database, 'prepare'>,
  pointIds: readonly string[],
): Map<string, IntegrityVerification[]> {
  const out = new Map<string, IntegrityVerification[]>();
  if (pointIds.length === 0) return out;
  for (let start = 0; start < pointIds.length; start += LATEST_VERIFICATION_CHUNK_SIZE) {
    const chunk = pointIds.slice(start, start + LATEST_VERIFICATION_CHUNK_SIZE);
    const rows = db.prepare(latestVerificationChunkSql(chunk.length)).all(...chunk) as VerificationRow[];
    for (const row of rows) {
      out.set(row.point_id, [{
        id: row.id,
        pointId: row.point_id,
        method: row.method,
        result: row.result,
        verifiedAt: row.verified_at,
        operationId: row.operation_id,
      }]);
    }
  }
  return out;
}
