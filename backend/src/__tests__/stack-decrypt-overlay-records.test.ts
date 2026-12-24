import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';
import {
  GitOpsDecryptOverlay,
  claimStackDecryptOverlayPath,
  matchStackDecryptOverlayPath,
  newOverlayOperationId,
} from '../services/gitops/sops/overlay';

// The record of the decrypt overlays this installation created. It is what
// separates the stack's own containers from another installation's, so it has to
// outlive the folder, a restart and a repeated migration.
describe('decrypt overlay creation records', () => {
  let dataDir: string;
  let nodeId: number;

  /** A second construction over the same file, as a restart or an upgrade does. */
  const restart = (): void => {
    const holder = DatabaseService as unknown as { instance?: DatabaseService };
    DatabaseService.getInstance().getDb().close();
    holder.instance = undefined;
    DatabaseService.getInstance();
  };

  const build = async (stackName: string): Promise<{ operationId: string; dir: string }> => {
    const composeDir = DatabaseService.getInstance().getNode(nodeId)!.compose_dir;
    const sourceRoot = path.join(composeDir, stackName);
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.writeFileSync(path.join(sourceRoot, 'compose.yaml'), 'services: {}\n');
    const operationId = newOverlayOperationId();
    const dir = await GitOpsDecryptOverlay.getInstance().buildFromTree({
      sourceRoot,
      binding: { applicationId: 'app-1', commitSha: 'a'.repeat(40), generationId: 'gen-1', operationId, stackName, nodeId },
      inputs: [],
      identityByRecipient: new Map(),
    });
    return { operationId, dir };
  };

  beforeAll(async () => {
    dataDir = await setupTestDb();
    nodeId = DatabaseService.getInstance().getDefaultNode()!.id;
  });

  afterAll(() => {
    cleanupTestDb(dataDir);
  });

  it('records each overlay it builds, past the folder and a restart', async () => {
    const first = await build('shop');
    const second = await build('shop');
    await GitOpsDecryptOverlay.getInstance().destroy(nodeId, 'shop', first.operationId);
    restart();
    restart();

    expect(claimStackDecryptOverlayPath(first.dir, nodeId, 'shop')).toBe('own');
    expect(claimStackDecryptOverlayPath(`${second.dir}/app`, nodeId, 'shop')).toBe('own');
  });

  it('does not accept a matching path it has no record of, folder present or not', () => {
    const dir = path.join(dataDir, 'git-secrets', String(nodeId), 'shop', newOverlayOperationId());

    expect(claimStackDecryptOverlayPath(dir, nodeId, 'shop')).toBe('unrecorded');
    fs.mkdirSync(dir, { recursive: true });
    expect(claimStackDecryptOverlayPath(dir, nodeId, 'shop')).toBe('unrecorded');
    // The match by path and folder alone still counts it, for the delete checks.
    expect(matchStackDecryptOverlayPath(dir, nodeId, 'shop')).toBe('own');
  });

  it('removes the records with the stack, and only that stack\'s', async () => {
    const db = DatabaseService.getInstance();
    const gone = await build('gone');
    const kept = await build('kept');
    const now = Date.now();
    db.insertCleanupPending({
      id: 'delete-gone', node_id: nodeId, stack_name: 'gone', status: 'prepared', target_kind: 'local_socket',
      rollback_tags_json: '[]', override_paths_json: '[]', prune_volumes_requested: 0,
      required_blueprint_id: null, created_at: now, updated_at: now,
    });

    expect(db.commitStackDeletionReadyTransaction('delete-gone', nodeId, 'gone')).toBe(true);

    expect(db.hasStackDecryptOverlay(nodeId, 'gone', gone.operationId)).toBe(false);
    expect(db.hasStackDecryptOverlay(nodeId, 'kept', kept.operationId)).toBe(true);
  });
});
