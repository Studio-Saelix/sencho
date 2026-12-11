import type Database from 'better-sqlite3';

/**
 * The additive `node_administration` column on `api_tokens`.
 *
 * The column is forward-only and defaults to off. It is nullable so a row
 * written by an older build, or one left halfway through a migration, can be
 * read as off instead of as enabled; only the exact value `1` is on.
 *
 * The backfill is deliberately unconditional: a NULL must never survive a boot
 * and later be mistaken for an enabled token. It cannot re-enable a token either,
 * because it only writes 0 over NULL and leaves an existing 1 alone.
 */
export function applyApiTokenNodeAdministrationColumn(db: Database.Database): void {
  try {
    db.prepare('ALTER TABLE api_tokens ADD COLUMN node_administration INTEGER DEFAULT 0').run();
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (!message.includes('duplicate column name')) throw error;
  }
  db.prepare('UPDATE api_tokens SET node_administration = 0 WHERE node_administration IS NULL').run();
}

/**
 * Whether a token row is explicitly enabled for node administration.
 * A NULL, missing or non-numeric value reads as off.
 */
export function isApiTokenNodeAdministrationEnabled(
  row: { node_administration?: number | null } | null | undefined,
): boolean {
  return row?.node_administration === 1;
}
