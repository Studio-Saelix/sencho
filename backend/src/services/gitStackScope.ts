import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { BLUEPRINT_MARKER_FILENAME, parseBlueprintMarker } from '../helpers/blueprintMarker';
import { isGitGeneration } from './gitops/generationSource';

const MAX_MARKER_BYTES = 64 * 1024;

/**
 * Read a regular file that passes `accept`, or `null`. The check and the read
 * use one open handle, so both see the same file. A link is not followed, and
 * opening a pipe does not wait for a writer.
 */
export function readRegularFile(file: string, accept: (stat: fs.Stats) => boolean): string | null {
  let handle: number;
  try {
    handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Not there, a link, or below something that is not a folder.
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(handle);
    return stat.isFile() && accept(stat) ? fs.readFileSync(handle, 'utf8') : null;
  } finally {
    fs.closeSync(handle);
  }
}

/** The node of a stored entry: its id, `null` for the default node, `local` for this instance, or `any` when the entry does not say. */
export type EntryNode = number | null | 'local' | 'any';

/** A request that succeeds only for a stack with a source. Most others under this path also answer without one. */
const SOURCE_REQUEST = /^(?:PUT \/api\/stacks\/([^/]+)\/git-source|POST \/api\/stacks\/([^/]+)\/git-source\/(?:pull|apply))\/?$/;

/**
 * The Git stacks this instance can name from what it stores.
 *
 * Only what is never written for any other stack counts, because a message
 * removed from an ordinary stack is gone. A stack with no such record is missed.
 *
 * A remote node keeps its own sources, so a stack there is known here only
 * through a Git-backed Blueprint this instance deployed to it, a pull of its
 * source through a webhook, or a request about its source that went through
 * here. Sharing a name with a local Git stack proves nothing.
 *
 * Stored data has no identity beyond the name, so a name that was ever used for
 * a Git stack on a node counts as one there.
 */
export class GitStackScope {
  private readonly local = new Set<string>();
  /** Stacks of every node that is not a local one, a node removed since included. */
  private readonly remote = new Set<string>();
  private readonly names = new Set<string>();
  /** The nodes a Blueprint was sent to while its content came from Git. */
  private readonly blueprintNodes = new Set<string>();
  /** The compose directories looked at, the stacks with a folder in one, and those with a folder that does not tell. */
  private readonly composeDirs = new Set<string>();
  private readonly folders = new Set<string>();
  private readonly untold = new Set<string>();
  /** Whether a compose directory could not be read, so that any stack may be missing. */
  private unreadable = false;
  /** The stacks that `judge` was asked for and nothing here could tell. */
  readonly unjudged = new Set<string>();
  readonly blueprintNames = new Set<string>();
  private readonly localNodeIds: Set<number>;
  private readonly defaultNodeId: number | null;

  /**
   * With `placedOnly`, only the stacks another instance placed here, and nothing
   * that a stored entry leaves open: a later look at entries that were already
   * judged once must not go by what changed since. For the same reason a marker
   * counts only when it was applied by `placedUntil`.
   */
  constructor(
    private readonly db: Database.Database,
    private readonly placedUntil = Infinity,
    private readonly placedOnly = false,
  ) {
    const nodes = db.prepare('SELECT id, type, compose_dir, is_default FROM nodes').all() as Array<{
      id: number; type: string; compose_dir: string | null; is_default: number;
    }>;
    this.localNodeIds = new Set(nodes.filter(n => n.type !== 'remote').map(n => n.id));
    this.defaultNodeId = nodes.find(n => n.is_default === 1)?.id ?? null;
    if (!placedOnly) {
      this.readLocalStacks();
      this.readBlueprints();
      this.readPullWebhooks();
      this.readSourceRequests();
      this.readRecoveryPoints();
    }
    for (const node of nodes) {
      if (node.type !== 'remote') this.readBlueprintMarkers(node.compose_dir || process.env.COMPOSE_DIR || '/app/compose');
    }
  }

  /** Whether this instance knows no Git stack at all. */
  get empty(): boolean {
    return this.names.size === 0;
  }

  /** Whether an entry that nothing places counts as one of a Git stack. */
  get countsUnplaced(): boolean {
    return !this.placedOnly && !this.empty;
  }

  has(node: EntryNode, stackName: string): boolean {
    if (node === 'any') return !this.placedOnly && this.names.has(stackName);
    if (node === 'local' || this.isLocal(node ?? this.defaultNodeId)) return this.local.has(stackName);
    return this.remote.has(`${node ?? this.defaultNodeId}\0${stackName}`);
  }

  /**
   * `has`, for an entry that has a message to remove. A stack here that is not
   * known to be from Git needs a folder here that tells, by its marker file or
   * by having none. The compose directory can be empty or another one while its
   * mount is not ready, so a stack without such a folder is noted as not judged.
   * A directory or marker file that cannot be read leaves the name open too, also
   * when another local node has a folder of that name.
   */
  judge(node: EntryNode, stackName: string): boolean {
    if (this.has(node, stackName)) return true;
    const here = node === 'local' || (node !== 'any' && this.isLocal(node ?? this.defaultNodeId));
    if (here && !this.isTold(stackName)) this.unjudged.add(stackName);
    return false;
  }

  /** Whether a Compose project may miss such a folder here. One outside the compose directories was not placed by another instance. */
  missesFolder(directory: string): boolean {
    const name = path.basename(directory);
    return this.unreadable || this.untold.has(name) || (this.composeDirs.has(path.dirname(directory)) && !this.folders.has(name));
  }

  private isTold(stackName: string): boolean {
    return !this.unreadable && this.folders.has(stackName) && !this.untold.has(stackName);
  }

  /** Whether a Blueprint was sent to a node while its content came from Git. */
  hasBlueprint(blueprintId: number, nodeId: number): boolean {
    return this.blueprintNodes.has(`${blueprintId}\0${nodeId}`);
  }

  private isLocal(id: number | null): boolean {
    return id === null || this.localNodeIds.has(id);
  }

  private add(nodeId: number | null, stackName: string): void {
    const id = nodeId ?? this.defaultNodeId;
    if (this.isLocal(id)) this.addLocal(stackName);
    else {
      this.remote.add(`${id}\0${stackName}`);
      this.names.add(stackName);
    }
  }

  private addLocal(stackName: string): void {
    this.local.add(stackName);
    this.names.add(stackName);
  }

  /**
   * The application of a stack outlives its source, so it covers the stacks
   * unlinked since. One whose create from Git did not finish leaves its name to
   * any other stack.
   */
  private readLocalStacks(): void {
    const rows = this.db.prepare(`
      SELECT stack_name AS name FROM stack_git_sources
      UNION SELECT stack_name FROM gitops_applications
        WHERE target_mode = 'direct' AND lifecycle_status != 'creating' AND failure_stage IS NOT 'create'
      UNION SELECT configured_source_stack_name FROM gitops_applications
    `).all() as Array<{ name: string | null }>;
    for (const { name } of rows) if (name) this.addLocal(name);
  }

  /**
   * A Blueprint counts per node, and only where a deploy was sent while its
   * content came from Git. The name counts once the node confirmed that deploy:
   * a node that already had a stack of that name refuses it.
   */
  private readBlueprints(): void {
    const rows = this.db.prepare(`
      SELECT a.blueprint_id, t.node_id, i.deploy_stack_name AS name
        FROM gitops_target_current t JOIN gitops_applications a ON a.id = t.application_id
        LEFT JOIN gitops_intent_revisions i ON i.id = t.intent_revision_id
        WHERE a.target_mode = 'blueprint'
          AND (t.intent_revision_id IS NOT NULL OR t.failure_stage IN ('blueprint_deploy', 'blueprint_withdraw'))
      UNION SELECT h.blueprint_id, h.node_id, i.deploy_stack_name
        FROM gitops_history h
        LEFT JOIN gitops_intent_revisions i ON i.id = h.intent_revision_id AND h.stage = 'blueprint_ack_recorded'
        WHERE h.target_mode = 'blueprint' AND h.node_id IS NOT NULL
          AND h.stage IN ('blueprint_ack_recorded', 'blueprint_deploy_failed', 'blueprint_withdraw_failed')
    `).all() as Array<{ blueprint_id: number; node_id: number; name: string | null }>;
    for (const row of rows) {
      this.blueprintNodes.add(`${row.blueprint_id}\0${row.node_id}`);
      if (row.name === null) continue;
      this.blueprintNames.add(row.name);
      this.add(row.node_id, row.name);
    }
  }

  /**
   * A pull that succeeded had a source to pull. A webhook can be moved to
   * another stack, so only runs since its last edit count.
   */
  private readPullWebhooks(): void {
    const rows = this.db.prepare(`SELECT DISTINCT w.node_id, w.stack_name
      FROM webhook_executions e JOIN webhooks w ON w.id = e.webhook_id
      WHERE e.action = 'git-pull' AND e.status = 'success' AND w.node_id IS NOT NULL
        AND e.executed_at - COALESCE(e.duration_ms, 0) > w.updated_at`).all() as Array<{ node_id: number; stack_name: string }>;
    for (const row of rows) this.add(row.node_id, row.stack_name);
  }

  /** The audit log names the node and the stack of a request, also of one that went through to a remote node. */
  private readSourceRequests(): void {
    const rows = this.db.prepare(`SELECT DISTINCT node_id, method || ' ' || path AS request FROM audit_log
      WHERE node_id IS NOT NULL AND status_code BETWEEN 200 AND 299 AND path LIKE '/api/stacks/%/git-source%'`)
      .all() as Array<{ node_id: number; request: string }>;
    for (const row of rows) {
      const match = SOURCE_REQUEST.exec(row.request);
      if (match) this.add(row.node_id, match[1] ?? match[2]);
    }
  }

  /**
   * A recovery point names the generation its stack ran, also on a node where
   * another instance placed the stack. An Inline Blueprint has generations too,
   * and one that was detached from Git can still name one from before. A point that
   * names none can still hold a project from Git.
   */
  private readRecoveryPoints(): void {
    const rows = this.db.prepare(`SELECT DISTINCT p.node_id, p.stack_name, p.gitops_generation_id AS generation, p.from_git
      FROM stack_update_recovery_generations p
      LEFT JOIN gitops_generations g ON g.id = p.gitops_generation_id
      LEFT JOIN gitops_applications a ON a.id = g.application_id
      WHERE p.from_git = 1 OR (p.gitops_generation_id IS NOT NULL AND a.target_mode IS NOT 'inline_blueprint')`)
      .all() as Array<{ node_id: number; stack_name: string; generation: string | null; from_git: number | null }>;
    for (const row of rows) if (row.from_git === 1 || isGitGeneration(this.db, row.generation)) this.add(row.node_id, row.stack_name);
  }

  /**
   * A stack another instance placed here from Git, by its marker file. A rollout
   * names the application, and so does a drift repair, or it names the rollout
   * it restores. An Inline Blueprint writes neither.
   */
  private readBlueprintMarkers(composeDir: string): void {
    this.composeDirs.add(path.resolve(composeDir));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(composeDir, { withFileTypes: true });
    } catch (error) {
      this.unreadable = true;
      this.reportUnreadable('a compose directory', error);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      this.folders.add(entry.name);
      try {
        const content = readRegularFile(path.join(composeDir, entry.name, BLUEPRINT_MARKER_FILENAME), stat => stat.size <= MAX_MARKER_BYTES);
        const marker = content === null ? null : parseBlueprintMarker(content);
        const fromGit = marker?.applicationId || marker?.rolloutGenerationId;
        // Placed again since: it can have come from Git before that too, or not.
        if (fromGit && !(marker.lastApplied <= this.placedUntil)) this.untold.add(entry.name);
        else if (fromGit) this.addLocal(entry.name);
      } catch (error) {
        this.untold.add(entry.name);
        this.reportUnreadable('a Blueprint marker', error);
      }
    }
  }

  private reportUnreadable(what: string, error: unknown): void {
    console.warn(`[GitStackMessages] Could not read ${what}:`, (error as NodeJS.ErrnoException).code ?? 'unknown');
  }
}
