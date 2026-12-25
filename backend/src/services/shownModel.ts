import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { gitProjectReads } from '../helpers/gitComposeOutput';
import {
  outsideServiceFiles,
  withoutLabelsAndVariables,
  type OutsideServiceFile,
  type ShownModel,
} from '../helpers/outsideServiceFiles';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { ComposeService } from './ComposeService';
import { NodeRegistry } from './NodeRegistry';

/**
 * The model of `rendered`, a render of this stack, for a view: without the
 * labels and variables that a project from Git takes from files outside its
 * folder. When their origin cannot be told, every label and variable is left
 * out.
 */
export async function shownModel(nodeId: number, stackName: string, rendered: string): Promise<ShownModel> {
  const full: unknown = JSON.parse(rendered);
  let outsideFiles: OutsideServiceFile[] = [];
  let dir: string | null = null;
  try {
    const { hostFileKeys } = await gitProjectReads(stackName, nodeId);
    if (hostFileKeys.length === 0) return { parsed: full, full, outsideFiles };
    const compose = ComposeService.getInstance(nodeId);
    const listing = await compose.renderConfig(stackName, { noEnvResolution: true });
    if (listing.rendered === null) throw new Error(listing.stderr);
    const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
    const { files, override } = outsideServiceFiles(
      JSON.parse(listing.rendered),
      [path.join(composeDir, stackName), path.join(await fsp.realpath(composeDir), stackName)],
    );
    outsideFiles = files;
    if (files.length === 0) return { parsed: full, full, outsideFiles };
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sencho-shown-model-'));
    const overrideFile = path.join(dir, 'override.yml');
    await fsp.writeFile(overrideFile, override, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const own = await compose.renderConfig(stackName, { overrideFile });
    if (own.rendered === null) throw new Error(own.stderr);
    return { parsed: JSON.parse(own.rendered), full, outsideFiles };
  } catch (error) {
    console.warn('[ShownModel] Labels and variables of %s are not shown: %s',
      sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    return { parsed: withoutLabelsAndVariables(full), full, outsideFiles };
  } finally {
    if (dir !== null) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
