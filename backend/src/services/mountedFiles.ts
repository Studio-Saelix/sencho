/**
 * Which files of a stack a service may have mounted. A rollback keeps what it
 * replaces in those. When it cannot be told, a file counts as mounted.
 */
import { promises as fsPromises } from 'fs';
import path from 'path';
import DockerController from './DockerController';
import { isComposeBasename } from './FileSystemService';
import { COMPOSE_OVERRIDE_FILENAMES } from '../utils/composeFilenames';
import type { RollbackEntryKind, RollbackGenerationManifest, ResolvedRollbackInventory } from '../types/rollbackGeneration';
import { sanitizeForLog } from '../utils/safeLog';
import { getErrorMessage } from '../utils/errors';

const MOUNT_KINDS = new Set<RollbackEntryKind | undefined>(['bind-mount', 'config', 'secret']);
/** Recorded with the bind mounts, but read by a build and not by a container. */
const BUILD_KINDS = new Set<RollbackEntryKind | undefined>(['build-context', 'build-additional-context', 'dockerfile']);
const COMPOSE_KINDS = new Set<RollbackEntryKind | undefined>(['compose-root', 'explicit', 'implicit-override', 'include', 'extends']);

/** What one version of a stack says about its mounts. */
type Declared = Pick<RollbackGenerationManifest, 'applicationDataPaths' | 'applicationDataPathPrefixes' | 'dynamicApplicationDataSources'>;

/**
 * The paths a bind source can have in the stack folder. Docker names a source by
 * its path on the host, which ends as the path Sencho sees does. A folder on the
 * way can have the name of the stack too, so every place where it occurs counts.
 */
export function pathsInStack(source: string, stackName: string): string[] {
  const folder = `/${stackName}/`;
  const paths: string[] = [];
  for (let at = source.indexOf(folder); at >= 0; at = source.indexOf(folder, at + 1)) paths.push(source.slice(at + folder.length));
  if (source.endsWith(`/${stackName}`)) paths.push('');
  return paths;
}

/** The fixed end of a path that starts with a variable, or null when it says too little to go by. */
function fixedEnd(template: string): string | null {
  if (!template.includes('$')) return null;
  const bare = [...template.matchAll(/\$[A-Za-z_]\w*/g)].at(-1);
  const start = Math.max(template.lastIndexOf('}') + 1, bare ? bare.index + bare[0].length : 0);
  const end = template.slice(start).replace(/\/+$/, '');
  return end === '' || end.split('/').includes('..') ? null : end.replace(/^\/\.\//, '/');
}

export class MountedFiles {
  private readonly files = new Set<string>();
  private readonly folders = new Set<string>();
  private readonly ends = new Set<string>();
  /** Sources of the containers' own mounts, relative to the stack folder: files or folders. */
  private readonly sources = new Set<string>();
  private isUnknown = false;

  /** For a caller that knows nothing about the mounts. */
  static unknown(): MountedFiles {
    return new MountedFiles().assumeAll();
  }

  /** The mounts of the current files and of every container on the node. */
  static async current(nodeId: number, stackName: string, inventory: ResolvedRollbackInventory): Promise<MountedFiles> {
    const mounted = new MountedFiles();
    if (inventory.coverageRefusal !== null || inventory.unparsedComposeSources.length > 0) mounted.isUnknown = true;
    mounted.declare(inventory);
    for (const { relativePath, dependencyKind } of inventory.entries) {
      if (MOUNT_KINDS.has(dependencyKind)) mounted.files.add(relativePath);
    }
    try {
      mounted.addContainerSources(stackName, await DockerController.getInstance(nodeId).listBindSources());
    } catch (error) {
      // The files of the stack can have been edited since the containers started.
      console.warn('[MountedFiles] Could not list the mounts of the containers for %s: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      mounted.isUnknown = true;
    }
    return mounted;
  }

  /** Count every file but a Compose file as mounted, when a version of the stack cannot be asked. */
  assumeAll(): this {
    this.isUnknown = true;
    return this;
  }

  /** Add what another version of the stack declares. */
  declare({ applicationDataPaths, applicationDataPathPrefixes, dynamicApplicationDataSources }: Declared): void {
    for (const rel of applicationDataPaths ?? []) this.files.add(rel);
    for (const rel of applicationDataPathPrefixes ?? []) this.folders.add(rel);
    for (const template of dynamicApplicationDataSources ?? []) {
      const end = fixedEnd(template);
      if (end === null) this.isUnknown = true;
      else this.ends.add(end);
    }
  }

  private addContainerSources(stackName: string, sources: readonly string[]): void {
    for (const rel of sources.flatMap((source) => pathsInStack(source, stackName))) this.addSource(rel);
  }

  private addSource(rel: string): void {
    if (rel === '') this.folders.add('');
    else this.sources.add(rel);
  }

  /**
   * The captured files that a container has mounted while a recovery point is
   * taken. The captured files need not say so: an edit that is about to be
   * deployed can have dropped the mount. Undefined when it cannot be told, also
   * when a container mounts something in the stack folder that the files do not
   * name. That path is not recorded, as it can come from an encrypted value.
   */
  static async atCapture(
    nodeId: number,
    stackName: string,
    stackRoot: string,
    inventory: ResolvedRollbackInventory,
  ): Promise<string[] | undefined> {
    const [mounted, declared] = [new MountedFiles(), new MountedFiles()];
    declared.declare(inventory);
    const entries = new Set(inventory.entries.map((entry) => entry.relativePath));
    const root = path.resolve(stackRoot);
    try {
      for (const source of await DockerController.getInstance(nodeId).listBindSources()) {
        const there: string[] = [];
        for (const rel of pathsInStack(source, stackName)) {
          if (rel === '') {
            there.push(rel);
            continue;
          }
          const target = path.resolve(root, rel);
          if (!target.startsWith(root + path.sep)) continue;
          // Another folder on the host can end the same way.
          if (await fsPromises.lstat(target).then(() => true, () => false)) there.push(rel);
        }
        if (there.length > 0 && !there.some((rel) => entries.has(rel) || declared.has(rel))) return undefined;
        for (const rel of there) mounted.addSource(rel);
      }
    } catch (error) {
      console.warn('[MountedFiles] Could not list the mounts of the containers for %s: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      return undefined;
    }
    return inventory.entries.filter((entry) => mounted.has(entry.relativePath, entry.dependencyKind)).map((entry) => entry.relativePath);
  }

  /** Add what a recovery point says about its version, and about the containers that ran when it was taken. */
  declareCaptured(manifest: RollbackGenerationManifest): void {
    this.declare(manifest);
    if (manifest.mountedAtCapture === undefined) this.isUnknown = true;
    for (const rel of manifest.mountedAtCapture ?? []) this.addSource(rel);
  }

  /** Whether the recovery point holds a single file that its version or a container then mounted. */
  static holdsMountedFile({ entries, applicationDataPaths, mountedAtCapture }: Pick<RollbackGenerationManifest, 'entries' | 'applicationDataPaths' | 'mountedAtCapture'>): boolean {
    const mounted = new MountedFiles();
    mounted.declare({ applicationDataPaths });
    for (const rel of mountedAtCapture ?? []) mounted.addSource(rel);
    return entries.some((entry) => entry.state === 'present' && mounted.has(entry.relativePath, entry.dependencyKind));
  }

  /** Whether a service may have `rel` mounted. `kind` is what the captured version used the file for. */
  has(rel: string, kind?: RollbackEntryKind): boolean {
    if (MOUNT_KINDS.has(kind) || this.sources.has(rel)) return true;
    if (this.files.has(rel) && !BUILD_KINDS.has(kind)) return true;
    // A folder mount shows the Compose files too, but a rollback is there to replace those.
    if (COMPOSE_KINDS.has(kind) || isComposeFileName(rel)) return false;
    return this.isUnknown
      || [...this.folders, ...this.sources].some((folder) => folder === '' || rel.startsWith(`${folder}/`))
      || [...this.ends].some((end) => `/${rel}`.endsWith(end) || `/${rel}`.includes(`${end}/`));
  }
}

function isComposeFileName(rel: string): boolean {
  return isComposeBasename(rel) || (COMPOSE_OVERRIDE_FILENAMES as readonly string[]).includes(rel);
}
