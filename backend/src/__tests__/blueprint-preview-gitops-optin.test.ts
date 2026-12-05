/**
 * The GitOps projection and its evidence digest are opt-in on the shared
 * preview builder. The preview and apply routes read them; the reconciler tick
 * and the binding preview do not, and a projection fault must not be able to
 * skip a reconcile or fail a binding preview.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

const projection = vi.hoisted(() => ({ calls: 0, fault: false }));

vi.mock('../helpers/gitopsResponse', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers/gitopsResponse')>();
  return {
    ...actual,
    projectBlueprintRevision: (blueprintId: number) => {
      projection.calls += 1;
      if (projection.fault) throw new Error('projection fault');
      return actual.projectBlueprintRevision(blueprintId);
    },
  };
});

import { commitBlueprintCreate } from '../services/gitops/blueprintProducers';
import { GitOpsStore } from '../services/gitops/store';
import { GitOpsTransitions } from '../services/gitops/transitions';
import { GitOpsBindingService } from '../services/gitops/binding';
import { BlueprintReconciler } from '../services/BlueprintReconciler';
import { buildBlueprintPreview, gitopsEvidenceFingerprint } from '../services/blueprintPreviewProjection';
import { DatabaseService, type Blueprint } from '../services/DatabaseService';

let tmpDir: string;
let counter = 0;

function createBlueprint(): Blueprint {
  counter += 1;
  return commitBlueprintCreate({
    name: `bp-optin-${counter}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
    selector: { type: 'nodes', ids: [] },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  }, () => []);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
});

afterAll(() => {
  GitOpsBindingService.resetForTests();
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  projection.calls = 0;
  projection.fault = false;
});

describe('buildBlueprintPreview GitOps projection opt-in', () => {
  it('does not compute the projection or carry its evidence by default', async () => {
    const blueprint = createBlueprint();

    const preview = await buildBlueprintPreview(blueprint.id);

    expect(preview).not.toBeNull();
    expect(projection.calls).toBe(0);
    expect(preview).not.toHaveProperty('gitops');
    expect(preview).not.toHaveProperty('gitopsFingerprint');
  });

  it('computes the projection and digest when the caller requests them', async () => {
    const blueprint = createBlueprint();

    const preview = await buildBlueprintPreview(blueprint.id, { gitOps: true });

    expect(preview).not.toBeNull();
    expect(projection.calls).toBe(1);
    expect(preview!.gitops).toBeDefined();
    expect(preview!.gitopsFingerprint).toBe(gitopsEvidenceFingerprint(preview!.gitops));
    expect(preview!.gitopsFingerprint).toEqual(expect.any(String));
  });

  it('lets a projection fault surface only where the evidence is requested', async () => {
    const blueprint = createBlueprint();
    projection.fault = true;

    await expect(buildBlueprintPreview(blueprint.id, { gitOps: true })).rejects.toThrow('projection fault');
    const preview = await buildBlueprintPreview(blueprint.id);
    expect(preview).not.toBeNull();
    expect(preview).not.toHaveProperty('gitops');
  });

  it('proceeds past the preview during a reconciler tick when the projection would fault', async () => {
    const blueprint = createBlueprint();
    const db = DatabaseService.getInstance();
    db.updateGlobalSetting('developer_mode', '1');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    projection.fault = true;
    try {
      await expect(BlueprintReconciler.getInstance().tick()).resolves.toBeUndefined();
      expect(projection.calls).toBe(0);

      // evaluate() catches and logs per-Blueprint failures, so a resolved tick
      // alone would also pass if the reconcile threw. Pin the post-preview
      // decision instead: this diagnostic is emitted only after the preview
      // returned and the approval gate was evaluated.
      const skipped = info.mock.calls.find(([message, fields]) => (
        String(message).includes('reconcile skipped: no valid approval')
        && (fields as { blueprintId?: number } | undefined)?.blueprintId === blueprint.id
      ));
      expect(skipped).toBeDefined();

      const failures = error.mock.calls.map(args => args.map(String).join(' '));
      expect(failures.some(line => line.includes(`failed for blueprint "${blueprint.name}"`))).toBe(false);
    } finally {
      db.updateGlobalSetting('developer_mode', '0');
      info.mockRestore();
      error.mockRestore();
    }
  });

  it('does not fail a binding preview when the projection faults', async () => {
    const blueprint = createBlueprint();
    projection.fault = true;

    const preview = await GitOpsBindingService.getInstance().previewConvertInlineToGit({
      blueprintId: blueprint.id,
      applicationId: `missing-${blueprint.id}`,
    });

    expect(preview.blueprintPreview).not.toBeNull();
    expect(preview.blueprintPreview).not.toHaveProperty('gitops');
    expect(preview.blueprintPreview).not.toHaveProperty('gitopsFingerprint');
    expect(preview.blueprintPreview!.changes).toBeInstanceOf(Array);
  });
});
