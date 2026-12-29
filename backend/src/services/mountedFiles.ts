/**
 * Which files of a stack a service may have mounted. A rollback keeps what it
 * replaces in those. When it cannot be told, a file counts as mounted.
 */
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

  /** Docker names a source by its path on the host, which ends as the path Sencho sees does. */
  private addContainerSources(stackName: string, sources: readonly string[]): void {
    for (const source of sources) {
      if (source.endsWith(`/${stackName}`)) this.folders.add('');
      const at = source.lastIndexOf(`/${stackName}/`);
      if (at >= 0) this.sources.add(source.slice(at + stackName.length + 2));
    }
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
