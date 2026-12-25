import type Database from 'better-sqlite3';

const INLINE_SOURCE = 'inline://';

/** What a generation of an Inline Blueprint stores where one from Git stores its repository. */
export function inlineBlueprintSource(blueprintId: number): string {
  return `${INLINE_SOURCE}blueprint/${blueprintId}`;
}

/**
 * Whether the generation a recovery point names is from Git.
 *
 * An Inline Blueprint has generations too. One that is not stored here came with
 * a rollout from another instance, and only a rollout from Git sends its id.
 */
export function isGitGeneration(db: Database.Database, generationId: string | null | undefined): boolean {
  if (!generationId) return false;
  const source = db.prepare('SELECT repo_url FROM gitops_generations WHERE id = ?').pluck().get(generationId) as string | undefined;
  return source === undefined || !source.startsWith(INLINE_SOURCE);
}
