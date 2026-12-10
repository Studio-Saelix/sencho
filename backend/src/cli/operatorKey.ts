/**
 * Read-only source for this hub's operator public key.
 *
 * Run inside the hub container:
 *   docker compose exec sencho node dist/cli/operatorKey.js show
 *   docker compose exec sencho node dist/cli/operatorKey.js list
 *
 * This is the authentic hub-side value when the hub UI is served over plain
 * HTTP: the operator reads it on the hub host, never from a page an on-path
 * attacker can rewrite. `show` prints the active key and the exact four
 * `SENCHO_HUB_OPERATOR_*` values for an existing Pilot's compose. `list` adds
 * every key this hub holds, including retired ones.
 *
 * Public values only. The command never mints an enrollment, closes a tunnel,
 * rotates a key or writes a node row, and it never reads private material.
 */
import crypto from 'crypto';
import { buildHubOperatorEnv, type HubOperatorEnvBlock } from '../helpers/pilotEnrollmentCompose';
import { HubOperatorKeyService, type HubKeyPublic } from '../services/operatorAssertion/hubKey';
import { exitWith, usage, type CliResult } from './_shared';

export interface OperatorKeyShowView {
  instanceId: string;
  kid: string;
  publicKeyPem: string;
  fingerprint: string;
  activatedAt: number;
  environment: HubOperatorEnvBlock['values'];
  yamlLines: string[];
}

/** Project a public key into the same shape the pin block endpoint returns. */
export function buildOperatorKeyShowView(key: HubKeyPublic): OperatorKeyShowView {
  const der = crypto.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' });
  const environment = buildHubOperatorEnv({
    instanceId: key.instanceId,
    kid: key.kid,
    publicKeyDerBase64: der.toString('base64'),
    activatedAt: key.activatedAt,
  });
  return {
    instanceId: key.instanceId,
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint,
    activatedAt: key.activatedAt,
    environment: environment.values,
    yamlLines: environment.yamlLines,
  };
}

export function formatOperatorKeyShow(view: OperatorKeyShowView): string {
  return [
    `instanceId: ${view.instanceId}`,
    `kid: ${view.kid}`,
    `fingerprint: ${view.fingerprint}`,
    `activatedAt: ${view.activatedAt}`,
    '',
    '# Public values only. Add these four lines to the existing sencho-agent environment:',
    ...view.yamlLines.map((line) => line.trim()),
  ].join('\n');
}

export function formatOperatorKeyList(instanceId: string, activeKid: string, keys: HubKeyPublic[]): string {
  const lines = [`instanceId: ${instanceId}`, `activeKid: ${activeKid}`, 'keys:'];
  for (const key of keys) {
    const retired = key.retiredAt === null ? '-' : String(key.retiredAt);
    lines.push(
      `  ${key.kid} active=${key.kid === activeKid ? 'yes' : 'no'} fingerprint=${key.fingerprint} `
      + `activatedAt=${key.activatedAt} retiredAt=${retired}`,
    );
  }
  return lines.join('\n');
}

export async function showOperatorKey(): Promise<CliResult> {
  try {
    const service = HubOperatorKeyService.getInstance();
    if (!service.storeExists()) {
      return {
        ok: false,
        message: 'No hub operator key store exists in DATA_DIR. Run this inside the hub container after its first boot.',
      };
    }
    const view = buildOperatorKeyShowView(service.getActivePublicKey());
    return { ok: true, message: formatOperatorKeyShow(view) };
  } catch (error) {
    return {
      ok: false,
      message: `Could not read the hub operator key: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }
}

export async function listOperatorKeys(): Promise<CliResult> {
  try {
    const service = HubOperatorKeyService.getInstance();
    if (!service.storeExists()) {
      return {
        ok: false,
        message: 'No hub operator key store exists in DATA_DIR. Run this inside the hub container after its first boot.',
      };
    }
    return {
      ok: true,
      message: formatOperatorKeyList(service.getInstanceId(), service.getActiveKeyId(), service.listAllPublicKeys()),
    };
  } catch (error) {
    return {
      ok: false,
      message: `Could not read the hub operator keys: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'show';
  if (command === 'show') {
    exitWith(await showOperatorKey());
  }
  if (command === 'list') {
    exitWith(await listOperatorKeys());
  }
  usage('Usage: node dist/cli/operatorKey.js show|list');
}

if (require.main === module) {
  void main();
}
