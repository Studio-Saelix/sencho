/**
 * Per-node age keys for a Blueprint stack on a node with no Git source. Each
 * key is scoped to `blueprint-target`, pinned to the hub and Blueprint that may
 * use it, and invisible to every Direct Git reader of the same stack name.
 * Keys are throwaway and generated per test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let store: import('../services/gitops/sops/identityStore').SopsIdentityStore;
let BLUEPRINT_TARGET_SCOPE: string;
let counter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const mod = await import('../services/gitops/sops/identityStore');
  store = mod.SopsIdentityStore.getInstance();
  BLUEPRINT_TARGET_SCOPE = mod.BLUEPRINT_TARGET_SCOPE;
});

afterAll(() => cleanupTestDb(tmpDir));

const stack = (): string => {
  counter += 1;
  return `bp-keys-${counter}`;
};
const PIN_A = { hubInstanceId: 'hub-1', blueprintId: 7 };
const PIN_B = { hubInstanceId: 'hub-1', blueprintId: 8 };

describe('Blueprint target keys', () => {
  it('creates a key pinned at creation and lists it without key material', async () => {
    const stackName = stack();
    const created = await store.generateBlueprintTarget({ stackName, label: 'node-a', pin: PIN_A });
    expect(created.recipient).toMatch(/^age1/);
    const listed = store.listBlueprintTarget(stackName);
    expect(listed).toEqual([expect.objectContaining({ id: created.id, recipient: created.recipient, pin: PIN_A })]);
    expect(JSON.stringify(listed)).not.toMatch(/AGE-SECRET-KEY/);
  });

  it('opens with a key pinned to this hub and Blueprint, or not pinned yet, and never with one pinned elsewhere', async () => {
    const stackName = stack();
    const pinnedHere = await store.generateBlueprintTarget({ stackName, pin: PIN_A });
    const unpinned = await store.generateBlueprintTarget({ stackName });
    const pinnedElsewhere = await store.generateBlueprintTarget({ stackName, pin: PIN_B });

    const map = store.blueprintTargetIdentityMap(stackName, PIN_A);
    expect([...map.identities.keys()].sort()).toEqual([pinnedHere.recipient, unpinned.recipient].sort());
    expect(map.identities.has(pinnedElsewhere.recipient)).toBe(false);
    expect(map.unpinnedIds).toEqual([unpinned.id]);
  });

  it('pins an unpinned key on its first successful decrypt, after which another Blueprint cannot use it', async () => {
    const stackName = stack();
    const unpinned = await store.importBlueprintTarget({ stackName, identity: (await generate()).identity });
    store.pinBlueprintTargets(stackName, [unpinned.id], PIN_A);

    expect(store.listBlueprintTarget(stackName)[0].pin).toEqual(PIN_A);
    expect(store.blueprintTargetIdentityMap(stackName, PIN_B).identities.size).toBe(0);
  });

  it('re-pins only through the explicit call', async () => {
    const stackName = stack();
    const key = await store.generateBlueprintTarget({ stackName, pin: PIN_A });
    store.repinBlueprintTarget(stackName, key.id, PIN_B);
    expect(store.blueprintTargetIdentityMap(stackName, PIN_B).identities.has(key.recipient)).toBe(true);
    expect(store.blueprintTargetIdentityMap(stackName, PIN_A).identities.has(key.recipient)).toBe(false);
  });

  it('is invisible to every Direct Git reader of the same stack name', async () => {
    const stackName = stack();
    const key = await store.generateBlueprintTarget({ stackName, pin: PIN_A });
    expect(store.getIdentityMap(stackName, stackName).size).toBe(0);
    expect(store.listPublic(stackName, stackName)).toEqual([]);
    expect(() => store.deleteIdentity({ id: key.id, applicationId: stackName, stackName, acknowledgeDestructive: true }))
      .toThrow(/not found/i);
    expect(store.computeReadiness({
      applicationId: stackName,
      stackName,
      policy: 'allow_plaintext',
      inputs: [{ encryption: 'sops-age', recipientIds: [key.recipient] }],
    }).ready).toBe(false);
  });

  it('keeps a Direct key out of the Blueprint scope', async () => {
    const stackName = stack();
    const direct = await store.generateIdentity({ applicationId: stackName, stackName });
    expect(store.blueprintTargetIdentityMap(stackName, PIN_A).identities.has(direct.recipient)).toBe(false);
    expect(store.listBlueprintTarget(stackName)).toEqual([]);
  });

  it('uses a scope no stack name can spell, so a Direct placeholder never collides with it', async () => {
    const { isValidStackName } = await import('../utils/validation');
    expect(isValidStackName(BLUEPRINT_TARGET_SCOPE)).toBe(false);
  });

  it('deletes a key only within the Blueprint scope', async () => {
    const stackName = stack();
    const key = await store.generateBlueprintTarget({ stackName });
    expect(store.deleteBlueprintTarget(stackName, key.id)).toBe(true);
    expect(store.listBlueprintTarget(stackName)).toEqual([]);
    expect(BLUEPRINT_TARGET_SCOPE).toBe('sencho:blueprint-target');
  });
});

async function generate(): Promise<{ identity: string }> {
  const age = await import('age-encryption');
  return { identity: await age.generateIdentity() };
}
