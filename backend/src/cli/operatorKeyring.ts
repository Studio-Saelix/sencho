/**
 * Local repair of this node's pinned hub operator keys, run inside the agent
 * container:
 *
 *   docker exec sencho-agent node dist/cli/operatorKeyring.js list
 *   docker exec sencho-agent node dist/cli/operatorKeyring.js show
 *   docker exec sencho-agent node dist/cli/operatorKeyring.js remove <kid>
 *   docker exec sencho-agent node dist/cli/operatorKeyring.js remove-instance <hubInstanceId>
 *
 * A wrong, foreign or retired pin cannot be repaired from the hub: the hub has
 * no anchor to re-pin the node, and re-enrollment does not clear the keyring.
 * The container exec boundary is the whole authority model here. There is no
 * listener, no port, no local user and no extra privilege: the agent already
 * mounts the Docker socket.
 *
 * Every removal is fail-closed. The removed key verifies nothing afterwards and
 * the node never falls back to another key, so removing the last trusted pin
 * leaves the node reachable and unadministrable until a key is pinned locally
 * from an authentic hub-side value.
 *
 * The command reads and writes only the local pin file. It never mints, signs,
 * closes a tunnel, rotates a hub key or contacts the hub.
 */
import crypto from 'crypto';
import {
  NodeOperatorKeyring,
  operatorKeyringPath,
} from '../services/operatorAssertion/nodeIdentity';
import { fingerprintForPublicKey, keyIdForPublicKey } from '../services/operatorAssertion/crypto';
import type { OperatorKeyPin } from '../services/operatorAssertion/types';
import { exitWith, usage, type CliResult } from './_shared';

export interface OperatorKeyringPinView {
  kid: string;
  hubInstanceId: string;
  activatedAt: number | null;
  retiredAt: number | null;
  fingerprint: string;
}

/** A key id has the same shape the hub and the pin routes use. */
const KID_PATTERN = /^hk_[0-9a-f]{32}$/;

export function buildOperatorKeyringPinView(pin: OperatorKeyPin): OperatorKeyringPinView {
  return {
    kid: pin.kid,
    hubInstanceId: pin.hubInstanceId,
    activatedAt: pin.activatedAt,
    retiredAt: pin.retiredAt ?? null,
    fingerprint: fingerprintForPublicKey(crypto.createPublicKey(pin.publicKeyPem)),
  };
}

function retiredAtLabel(value: number | null): string {
  return value === null ? '-' : String(value);
}

/**
 * A pin this node still trusts. This mirrors `hasTrustedPin`: a retired pin is
 * kept for the in-flight grace but is no longer a key the hub may sign with.
 */
function trustedPinCount(pins: OperatorKeyringPinView[]): number {
  return pins.filter((pin) => pin.retiredAt === null).length;
}

function administrationLine(pins: OperatorKeyringPinView[]): string {
  const trusted = trustedPinCount(pins);
  if (trusted === 0) {
    return 'administration: unadministrable (no pin is trusted for a key the hub may sign with)';
  }
  return `administration: administrable (trusted pins: ${trusted})`;
}

/**
 * Which `SENCHO_HUB_OPERATOR_*` variables still carry a removed pin.
 *
 * The environment is a pin source, not a view: the agent re-installs the pin on
 * every container start. A kid or the matching base64 SPKI DER identifies the
 * key; the instance variable is named with it because an install also needs the
 * four values together.
 */
export function variablesSupplyingPin(pin: OperatorKeyPin, env: NodeJS.ProcessEnv = process.env): string[] {
  const variables: string[] = [];
  if (env.SENCHO_HUB_OPERATOR_KID?.trim() === pin.kid) {
    variables.push('SENCHO_HUB_OPERATOR_KID');
  }
  if (variables.length === 0) {
    const keyB64 = env.SENCHO_HUB_OPERATOR_KEY_B64?.trim();
    if (keyB64) {
      try {
        const publicKey = crypto.createPublicKey({
          key: Buffer.from(keyB64, 'base64'),
          format: 'der',
          type: 'spki',
        });
        if (keyIdForPublicKey(publicKey) === pin.kid) variables.push('SENCHO_HUB_OPERATOR_KEY_B64');
      } catch {
        // A malformed value cannot install a pin, so it sends no warning.
      }
    }
  }
  if (variables.length === 0) return variables;
  if (env.SENCHO_HUB_OPERATOR_INSTANCE?.trim() === pin.hubInstanceId) {
    variables.push('SENCHO_HUB_OPERATOR_INSTANCE');
  }
  return variables;
}

function environmentWarning(kid: string, variables: string[]): string[] {
  if (variables.length === 0) return [];
  return [
    `WARNING: kid=${kid} is still supplied by ${variables.join(' and ')} in this container's environment.`,
    `The next container recreate silently re-installs this pin. Remove ${variables.join(' and ')} from the `
    + 'sencho-agent compose environment to make the removal permanent.',
  ];
}

function failClosedLines(keyring: NodeOperatorKeyring): string[] {
  const lines = [
    'Removal is fail-closed: the removed key can no longer verify a handshake or an assertion, '
    + 'and this node never falls back to another pinned key.',
  ];
  if (keyring.hasTrustedPin()) {
    lines.push('Other pins keep their existing state. Nothing is substituted for the removed key.');
  } else {
    lines.push(
      'No trusted pin remains. The node is unadministrable until a key is pinned locally '
      + 'from an authentic hub-side value.',
    );
  }
  return lines;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** Every pin this node holds, with the values needed to compare it with a hub. */
export function listOperatorKeyring(): CliResult {
  try {
    const pins = NodeOperatorKeyring.getInstance().listPins().map(buildOperatorKeyringPinView);
    const lines = [`keyring: ${operatorKeyringPath()}`, `pins: ${pins.length}`];
    for (const pin of pins) {
      lines.push(
        `  kid=${pin.kid} hubInstanceId=${pin.hubInstanceId} fingerprint=${pin.fingerprint} `
        + `activatedAt=${pin.activatedAt === null ? '-' : pin.activatedAt} retiredAt=${retiredAtLabel(pin.retiredAt)}`,
      );
    }
    lines.push(administrationLine(pins));
    return { ok: true, message: lines.join('\n') };
  } catch (error) {
    return { ok: false, message: `Could not read the operator keyring: ${errorMessage(error)}` };
  }
}

/**
 * This node's own key ids and fingerprints, for comparison with the authentic
 * hub-side `operatorKey.js show` output. It reads the local pin file only.
 */
export function showOperatorKeyring(): CliResult {
  try {
    const pins = NodeOperatorKeyring.getInstance().listPins().map(buildOperatorKeyringPinView);
    const lines = [`keyring: ${operatorKeyringPath()}`, `pins: ${pins.length}`];
    if (pins.length === 0) {
      lines.push('nodeKeyIds: none');
    } else {
      lines.push(`nodeKeyIds: ${pins.map((pin) => pin.kid).join(',')}`);
      lines.push('fingerprints:');
      for (const pin of pins) lines.push(`  ${pin.kid} ${pin.fingerprint}`);
    }
    lines.push(administrationLine(pins));
    lines.push(
      'These are the fingerprints this node verifies. Compare them with '
      + '`node dist/cli/operatorKey.js show` on the hub.',
    );
    return { ok: true, message: lines.join('\n') };
  } catch (error) {
    return { ok: false, message: `Could not read the operator keyring: ${errorMessage(error)}` };
  }
}

/** Remove one pin by key id. */
export function removeOperatorKeyringPin(
  kid: string,
  env: NodeJS.ProcessEnv = process.env,
): CliResult {
  if (!KID_PATTERN.test(kid)) {
    return {
      ok: false,
      message: `Invalid hub key id: ${kid}. A key id looks like hk_ followed by 32 lowercase hex characters.`,
    };
  }
  try {
    const keyring = NodeOperatorKeyring.getInstance();
    const pin = keyring.listPins().find((entry) => entry.kid === kid);
    if (!pin) {
      return { ok: false, message: `No pin with kid=${kid} is present. Nothing was removed.` };
    }
    const suppliedBy = variablesSupplyingPin(pin, env);
    if (!keyring.remove(kid)) {
      return { ok: false, message: `No pin with kid=${kid} is present. Nothing was removed.` };
    }
    const lines = [
      `Removed pin kid=${kid} hubInstanceId=${pin.hubInstanceId} from ${operatorKeyringPath()}.`,
      ...environmentWarning(kid, suppliedBy),
      ...failClosedLines(keyring),
    ];
    return { ok: true, message: lines.join('\n') };
  } catch (error) {
    return { ok: false, message: `Could not remove the operator key pin: ${errorMessage(error)}` };
  }
}

/** Remove every pin installed from one hub instance. */
export function removeOperatorKeyringInstance(
  hubInstanceId: string,
  env: NodeJS.ProcessEnv = process.env,
): CliResult {
  const instanceId = hubInstanceId.trim();
  if (!instanceId) {
    return { ok: false, message: 'A hub instance id is required.' };
  }
  try {
    const keyring = NodeOperatorKeyring.getInstance();
    const pins = keyring.listPins().filter((entry) => entry.hubInstanceId === instanceId);
    if (pins.length === 0) {
      return {
        ok: false,
        message: `No pin from hub instance ${instanceId} is present. Nothing was removed.`,
      };
    }
    const warnings: string[] = [];
    const seen = new Set<string>();
    for (const pin of pins) {
      const variables = variablesSupplyingPin(pin, env);
      for (const line of environmentWarning(pin.kid, variables)) {
        if (seen.has(line)) continue;
        seen.add(line);
        warnings.push(line);
      }
    }
    const removed = keyring.removeInstance(instanceId);
    const lines = [
      `Removed ${removed} pin${removed === 1 ? '' : 's'} from hub instance ${instanceId}: `
      + `${pins.map((pin) => pin.kid).join(', ')}.`,
      ...warnings,
      ...failClosedLines(keyring),
    ];
    return { ok: true, message: lines.join('\n') };
  } catch (error) {
    return { ok: false, message: `Could not remove the operator key pins: ${errorMessage(error)}` };
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'list';
  if (command === 'list') {
    exitWith(listOperatorKeyring());
  }
  if (command === 'show') {
    exitWith(showOperatorKeyring());
  }
  if (command === 'remove') {
    const kid = process.argv[3];
    if (!kid) usage('Usage: node dist/cli/operatorKeyring.js remove <kid>');
    exitWith(removeOperatorKeyringPin(kid));
  }
  if (command === 'remove-instance') {
    const hubInstanceId = process.argv[3];
    if (!hubInstanceId) usage('Usage: node dist/cli/operatorKeyring.js remove-instance <hubInstanceId>');
    exitWith(removeOperatorKeyringInstance(hubInstanceId));
  }
  usage('Usage: node dist/cli/operatorKeyring.js list|show|remove <kid>|remove-instance <hubInstanceId>');
}

if (require.main === module) {
  void main();
}
