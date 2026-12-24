import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { BLUEPRINT_MARKER_FILENAME, parseBlueprintMarker } from '../helpers/blueprintMarker';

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

/** A node a stored entry names: its id, `null` for the default node, or `any` when the entry does not say. */
export type EntryNode = number | null | 'any';

/** What a pull answers for a stack that has no source, or that is not there. */
const NO_SOURCE = /^(?:No Git source configured for this stack|Stack ".*" not found$|Node for webhook ".*" was not found$)/;
/** A request about the source of one stack. Browsing a repository works for any stack, so it says nothing. */
const SOURCE_REQUEST = /^\/api\/stacks\/([^/]+)\/git-source(?:\/(?!browse\/?$).*)?$/;

/**
 * The Git stacks this instance can name from what it stores.
 *
 * A remote node keeps its own sources, so a stack there is known here only
 * through a Git-backed Blueprint this instance places on it, a pull of its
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
  private unreadable = false;
  readonly blueprintIds = new Set<number>();
  readonly blueprintNames = new Set<string>();
  private readonly localNodeIds: Set<number>;
  private readonly defaultNodeId: number | null;

  constructor(private readonly db: Database.Database) {
    const nodes = db.prepare('SELECT id, type, compose_dir, is_default FROM nodes').all() as Array<{
      id: number; type: string; compose_dir: string | null; is_default: number;
    }>;
    this.localNodeIds = new Set(nodes.filter(n => n.type !== 'remote').map(n => n.id));
    this.defaultNodeId = nodes.find(n => n.is_default === 1)?.id ?? null;
    this.readLocalStacks();
    this.readBlueprints();
    this.readPullWebhooks();
    this.readSourceRequests();
    this.readRecoveryPoints();
    for (const node of nodes) {
      if (node.type !== 'remote') this.readBlueprintMarkers(node.compose_dir || process.env.COMPOSE_DIR || '/app/compose');
    }
  }

  /** Whether this instance knows no Git stack at all. */
  get empty(): boolean {
    return this.names.size === 0;
  }

  /** Whether a compose directory or a marker file could not be read, so a stack placed here may be missing. */
  get incomplete(): boolean {
    return this.unreadable;
  }

  has(node: EntryNode, stackName: string): boolean {
    if (node === 'any') return this.names.has(stackName);
    const id = node ?? this.defaultNodeId;
    return this.isLocal(id) ? this.local.has(stackName) : this.remote.has(`${id}\0${stackName}`);
  }

  hasLocal(stackName: string | null): boolean {
    return stackName !== null && this.local.has(stackName);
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

  private readLocalStacks(): void {
    const rows = this.db.prepare(`
      SELECT stack_name AS name FROM stack_git_sources
      UNION SELECT stack_name FROM gitops_applications WHERE target_mode = 'direct'
      UNION SELECT configured_source_stack_name FROM gitops_applications WHERE configured_repo_url IS NOT NULL
      UNION SELECT stack_name FROM gitops_history WHERE target_mode = 'direct'
      UNION SELECT stack_name FROM gitops_create_checkpoints
      UNION SELECT stack_name FROM git_provider_endpoints
      UNION SELECT stack_name FROM notification_history WHERE category LIKE 'git\\_%' ESCAPE '\\'
    `).all() as Array<{ name: string | null }>;
    for (const { name } of rows) if (name) this.addLocal(name);
  }

  private readBlueprints(): void {
    const ids = this.db.prepare(`
      SELECT blueprint_id AS id FROM gitops_applications WHERE target_mode = 'blueprint'
      UNION SELECT blueprint_id FROM gitops_history WHERE target_mode = 'blueprint'
    `).all() as Array<{ id: number | null }>;
    const names = this.db.prepare(`
      SELECT name FROM blueprints WHERE id = ?
      UNION SELECT deploy_stack_name FROM gitops_intent_revisions WHERE blueprint_id = ?
    `);
    const nodes = this.db.prepare(`
      SELECT node_id AS id FROM blueprint_deployments WHERE blueprint_id = ?
      UNION SELECT t.node_id FROM gitops_target_current t
        JOIN gitops_applications a ON a.id = t.application_id WHERE a.blueprint_id = ?
    `);
    for (const { id } of ids) {
      if (id === null) continue;
      this.blueprintIds.add(id);
      const nodeIds = nodes.all(id, id) as Array<{ id: number }>;
      for (const { name } of names.all(id, id) as Array<{ name: string }>) {
        this.blueprintNames.add(name);
        this.names.add(name);
        for (const node of nodeIds) this.add(node.id, name);
      }
    }
  }

  /** A webhook can be called with another action than its own, so its runs count next to its setting. */
  private readPullWebhooks(): void {
    const configured = this.db.prepare("SELECT node_id, stack_name, NULL AS error FROM webhooks WHERE action = 'git-pull'").all();
    const runs = this.db.prepare(`SELECT DISTINCT w.node_id, w.stack_name, e.error
      FROM webhook_executions e JOIN webhooks w ON w.id = e.webhook_id WHERE e.action = 'git-pull'`).all();
    for (const row of [...configured, ...runs] as Array<{ node_id: number | null; stack_name: string; error: string | null }>) {
      if (row.error === null || !NO_SOURCE.test(row.error)) this.add(row.node_id || null, row.stack_name);
    }
  }

  /** The audit log names the node and the stack of every change to a source, also one that went through to a remote node. */
  private readSourceRequests(): void {
    const rows = this.db.prepare(`SELECT DISTINCT node_id, path FROM audit_log
      WHERE node_id IS NOT NULL AND status_code BETWEEN 200 AND 299 AND path LIKE '/api/stacks/%/git-source%'`)
      .all() as Array<{ node_id: number; path: string }>;
    for (const row of rows) {
      const stackName = SOURCE_REQUEST.exec(row.path)?.[1];
      if (stackName) this.add(row.node_id, stackName);
    }
  }

  /** A recovery point names the Git commit its stack ran, also on a node where another instance placed the stack. */
  private readRecoveryPoints(): void {
    const rows = this.db.prepare(`SELECT DISTINCT node_id, stack_name FROM stack_update_recovery_generations
      WHERE gitops_generation_id IS NOT NULL`).all() as Array<{ node_id: number; stack_name: string }>;
    for (const row of rows) this.add(row.node_id, row.stack_name);
  }

  /**
   * A stack another instance placed here from Git, by its marker file. A rollout
   * names the application, and so does a drift repair, or it names the rollout
   * it restores. An Inline Blueprint writes neither.
   */
  private readBlueprintMarkers(composeDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(composeDir, { withFileTypes: true });
    } catch (error) {
      this.reportUnreadable('a compose directory', error);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const content = readRegularFile(path.join(composeDir, entry.name, BLUEPRINT_MARKER_FILENAME), stat => stat.size <= MAX_MARKER_BYTES);
        const marker = content === null ? null : parseBlueprintMarker(content);
        if (marker?.applicationId || marker?.rolloutGenerationId) this.addLocal(entry.name);
      } catch (error) {
        this.reportUnreadable('a Blueprint marker', error);
      }
    }
  }

  private reportUnreadable(what: string, error: unknown): void {
    this.unreadable = true;
    console.warn(`[GitStackMessages] Could not read ${what}:`, (error as NodeJS.ErrnoException).code ?? 'unknown');
  }
}
