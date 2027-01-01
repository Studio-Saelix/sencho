import { promises as fsPromises } from 'fs';
import path from 'path';
import { FileSystemService, restoreFile } from '../services/FileSystemService';
import { PreparedSourceStore } from '../services/preparedSourceStore';
import { isValidStackName } from '../utils/validation';

/**
 * Copy one payload file. In a rollback, which gives `unchanged`, a file that is
 * there keeps its permissions, and one named in `unchanged` is not touched.
 * Every other file is owner-only.
 */
async function copyPayloadFile(src: string, dest: string, rel: string, unchanged?: ReadonlySet<string>): Promise<void> {
  if (unchanged) return restoreFile(src, dest, unchanged.has(rel), 0o600);
  await fsPromises.copyFile(src, dest);
  await fsPromises.chmod(dest, 0o600);
}

/** `unchanged` is given by a rollback: the files, relative to `destDir`, whose content is right already. */
export async function copyPreparedPayloadDirectory(
  srcDir: string,
  destDir: string,
  unchanged?: ReadonlySet<string>,
): Promise<void> {
  const destRoot = path.resolve(destDir);
  await fsPromises.mkdir(destRoot, { recursive: true, mode: 0o700 });
  const entries = await fsPromises.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.resolve(destRoot, entry.name);
    if (!dest.startsWith(destRoot + path.sep)) continue;
    if (entry.isDirectory()) {
      await copyTree(src, dest, destRoot, unchanged);
      continue;
    }
    if (entry.isFile()) {
      await copyPayloadFile(src, dest, entry.name, unchanged);
    }
  }
}

/** Every file and folder a payload copy writes, relative to the payload. */
async function listPayloadPaths(rootDir: string, relDir = ''): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await fsPromises.readdir(path.join(rootDir, relDir), { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) paths.push(rel, ...await listPayloadPaths(rootDir, rel));
    else if (entry.isFile()) paths.push(rel);
  }
  return paths;
}

/**
 * Copy a prepared payload bundle into a stack directory before compose runs.
 * Used when hop-1 discovery stored the exact bytes the operation will execute.
 * Refused before the first write when a link in the stack directory would carry
 * any part of the payload into another stack or out of the compose directory.
 * `unchanged` is what `keepReplacedMounts` found to hold the payload's content.
 */
export async function materializePreparedSourceToStack(
  prepId: string,
  nodeId: number,
  stackName: string,
  unchanged?: ReadonlySet<string>,
): Promise<void> {
  if (!isValidStackName(stackName)) {
    throw new Error('Invalid stack name');
  }
  const store = PreparedSourceStore.getInstance();
  const payloadPath = store.peekPayloadPath(prepId);
  const fsSvc = FileSystemService.getInstance(nodeId);
  const baseResolved = path.resolve(fsSvc.getBaseDir());
  const stackDir = path.resolve(baseResolved, stackName);
  if (!stackDir.startsWith(baseResolved + path.sep)) {
    throw new Error('Invalid stack path');
  }
  await fsSvc.assertRestoreLinksAllowed(stackName, await listPayloadPaths(payloadPath));
  await fsPromises.mkdir(stackDir, { recursive: true, mode: 0o700 });

  await copyPreparedPayloadDirectory(payloadPath, stackDir, unchanged);
}

async function copyTree(srcDir: string, destDir: string, stackRoot: string, unchanged?: ReadonlySet<string>): Promise<void> {
  await fsPromises.mkdir(destDir, { recursive: true, mode: 0o700 });
  const entries = await fsPromises.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.resolve(destDir, entry.name);
    if (!dest.startsWith(stackRoot + path.sep)) continue;
    if (entry.isDirectory()) {
      await copyTree(src, dest, stackRoot, unchanged);
      continue;
    }
    if (entry.isFile()) {
      await copyPayloadFile(src, dest, path.relative(stackRoot, dest), unchanged);
    }
  }
}
