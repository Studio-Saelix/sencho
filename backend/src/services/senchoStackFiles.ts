import { promises as fsPromises, type Dirent } from 'fs';
import path from 'path';
import { BLUEPRINT_MARKER_FILENAME, buildBlueprintMarker, parseBlueprintMarker } from '../helpers/blueprintMarker';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { DatabaseService } from './DatabaseService';
import { FileSystemService } from './FileSystemService';
import { KEPT_FILES_DIR, isKeptFolderName } from './keptFiles';
import { recoveryDb } from './recovery/recoveryDb';
import { RECOVERY_WORK_DIR_PREFIX, isRecoveryWorkDirName } from './recovery/restoreIntents';

const RECOVERY_FILE_NAME = /^\.sencho-recovery-([0-9a-f]{12})\.yml(?:\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.new)?$/;

/**
 * Whether Sencho put this entry of a stack folder there, as opposed to the
 * operator or the repository. The name of the entry alone never decides:
 *
 * - a recovery file (`.sencho-recovery-<id>.yml`, top of the folder) counts when
 *   its id is that of a recovery point recorded for this stack. A rollback that
 *   was cut short can leave the next version of one, `<name>.<uuid>.new`;
 * - the work directory of an overwrite restore counts when its id is that of a
 *   recorded restore;
 * - the folder with the files that rollbacks kept (top of the folder) counts when
 *   it holds nothing but folders named the way a rollback names them. There is no
 *   record of them, and an apply neither reads nor removes what is in there;
 * - the Blueprint marker (top of the folder) has no record on a node that
 *   receives the Blueprint, so it counts when it is byte for byte what Sencho
 *   writes for the values it holds.
 *
 * A link or a special file never counts. Evidence that cannot be read is no
 * evidence, so the entry keeps the protection of a file Sencho does not know.
 */
export async function isWrittenBySencho(
    nodeId: number,
    stackName: string,
    stackRelPath: string,
    entry: Pick<Dirent, 'name' | 'isFile' | 'isDirectory'>,
): Promise<boolean> {
    try {
        if (entry.isDirectory() && stackRelPath === KEPT_FILES_DIR) {
            const base = path.resolve(FileSystemService.getInstance(nodeId).getBaseDir());
            const folder = path.resolve(base, stackName, KEPT_FILES_DIR);
            if (!folder.startsWith(base + path.sep)) return false;
            const held = await fsPromises.readdir(folder, { withFileTypes: true });
            return held.every((item) => item.isDirectory() && isKeptFolderName(item.name));
        }
        if (entry.isDirectory()) {
            return isRecoveryWorkDirName(entry.name)
                && recoveryDb().prepare("SELECT 1 FROM recovery_restore_intents WHERE id = ? AND target_mode = 'staged_overwrite'")
                    .get(entry.name.slice(RECOVERY_WORK_DIR_PREFIX.length)) !== undefined;
        }
        if (!entry.isFile() || stackRelPath !== entry.name) return false;
        const recoveryId = RECOVERY_FILE_NAME.exec(entry.name)?.[1];
        if (recoveryId !== undefined) {
            return DatabaseService.getInstance().hasStackUpdateRecoveryGeneration(nodeId, stackName, recoveryId);
        }
        if (entry.name !== BLUEPRINT_MARKER_FILENAME) return false;
        const { content } = await FileSystemService.getInstance(nodeId).readStackFile(stackName, BLUEPRINT_MARKER_FILENAME);
        const marker = content === undefined ? null : parseBlueprintMarker(content);
        return marker !== null && JSON.stringify(buildBlueprintMarker(marker), null, 2) === content;
    } catch (error) {
        console.warn(
            '[GitManifest] Could not tell whether Sencho wrote %s in %s: %s',
            sanitizeForLog(stackRelPath), sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')),
        );
        return false;
    }
}
