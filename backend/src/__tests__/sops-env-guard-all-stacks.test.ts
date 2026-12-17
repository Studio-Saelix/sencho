/**
 * The direct-mutation guard reads the environment files of every stack, not
 * only Git-linked ones: a Blueprint target or a hand-made stack whose env file
 * holds SOPS ciphertext would otherwise pass that ciphertext to its containers.
 * It refuses on SOPS metadata, never on a substring, and names the file.
 *
 * Also pins the recovery arm: a recovery `up` with no decrypt overlay over
 * restored ciphertext refuses before Compose runs.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let ComposeService: typeof import('../services/ComposeService').ComposeService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ ComposeService } = await import('../services/ComposeService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
});

afterAll(() => cleanupTestDb(tmpDir));

// Nothing here may reach a Docker daemon: every Compose subprocess is refused,
// so a guard that fails to fire surfaces as this error instead of a container.
const COMPOSE_BLOCKED = 'compose subprocess blocked in this test';
let executeSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  executeSpy = vi.spyOn(
    ComposeService.prototype as unknown as { execute: (...args: unknown[]) => Promise<unknown> },
    'execute',
  ).mockRejectedValue(new Error(COMPOSE_BLOCKED));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const AGE_DOTENV = [
  'DB=ENC[AES256_GCM,data:Zm9v,iv:YmFy,tag:YmF6,type:str]',
  'sops_age__list_0__map_recipient=age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq',
  'sops_mac=ENC[AES256_GCM,data:bWFj,iv:aXY=,tag:dGFn,type:str]',
  '',
].join('\n');

const KMS_DOTENV = [
  'DB=ENC[AES256_GCM,data:Zm9v,iv:YmFy,tag:YmF6,type:str]',
  'sops_kms__list_0__map_arn=arn:aws:kms:region:000000000000:key/example',
  'sops_mac=ENC[AES256_GCM,data:bWFj,iv:aXY=,tag:dGFn,type:str]',
  '',
].join('\n');

let counter = 0;
function plainStack(files: Record<string, string>): string {
  counter += 1;
  const stackName = `guard-${counter}`;
  const dir = path.join(NodeRegistry.getInstance().getComposeDir(NodeRegistry.getInstance().getDefaultNodeId()), stackName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: alpine:3.20\n');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return stackName;
}

function compose() {
  return ComposeService.getInstance(NodeRegistry.getInstance().getDefaultNodeId());
}

describe('encrypted env guard on stacks without a Git source', () => {
  it('refuses a deploy of a stack whose .env is a SOPS age store, naming the file and the remedy', async () => {
    const stackName = plainStack({ '.env': AGE_DOTENV });
    await expect(compose().deployStack(stackName)).rejects.toThrow(
      /"\.env" in stack "guard-\d+" is SOPS-encrypted.*Git source or Blueprint rollout.*plaintext file/,
    );
  });

  it('refuses an image update and a pull the same way', async () => {
    const stackName = plainStack({ '.env': AGE_DOTENV });
    await expect(compose().updateStack(stackName)).rejects.toThrow(/SOPS-encrypted/);
  });

  it('refuses a store whose backend Sencho cannot decrypt', async () => {
    const stackName = plainStack({ '.env': KMS_DOTENV });
    await expect(compose().deployStack(stackName)).rejects.toThrow(/SOPS-encrypted/);
  });

  it('does not refuse a plaintext .env that merely contains the ENC marker text', async () => {
    const stackName = plainStack({ '.env': 'NOTE=see ENC[AES256_GCM,data: in the docs\n' });
    await expect(compose().deployStack(stackName)).rejects.toThrow(COMPOSE_BLOCKED);
  });

  it('reads the env files a Blueprint marker records as delivered', async () => {
    const stackName = plainStack({
      'nested/app.env': AGE_DOTENV,
      '.blueprint.json': JSON.stringify({
        blueprintId: 1,
        revision: 1,
        lastApplied: 1,
        envInputs: [{ path: 'nested/app.env', sha256: 'a'.repeat(64) }],
      }),
    });
    await expect(compose().deployStack(stackName)).rejects.toThrow(/"nested\/app\.env" in stack/);
  });
});

describe('recovery up without a decrypt overlay', () => {
  it('refuses restored ciphertext before Compose runs', async () => {
    const stackName = plainStack({ '.env': AGE_DOTENV });
    await expect(
      compose().composeUpWithRecoveryOverride(stackName, path.join(tmpDir, 'override.yml'), undefined, null, undefined),
    ).rejects.toThrow(/SOPS-encrypted/);
    expect(executeSpy).not.toHaveBeenCalled();
  });
});
