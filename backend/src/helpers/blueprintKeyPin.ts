/**
 * Reading a Blueprint key pin (the hub and Blueprint a node's own key may
 * decrypt for) from a request. One parser, so every route that accepts a pin
 * applies the same shape rules.
 */
import type { Request } from 'express';
import type { BlueprintTargetPin } from '../services/gitops/sops/identityStore';

export function parseBlueprintKeyPin(raw: unknown): BlueprintTargetPin | null {
  if (!raw || typeof raw !== 'object') return null;
  const { hubInstanceId, blueprintId } = raw as Record<string, unknown>;
  if (typeof hubInstanceId !== 'string' || hubInstanceId.trim() === '' || hubInstanceId.length > 200) return null;
  if (typeof blueprintId !== 'number' || !Number.isInteger(blueprintId) || blueprintId <= 0) return null;
  return { hubInstanceId, blueprintId };
}

export function isHubLeafMachineHop(req: Pick<Request, 'machineAuthScope'>): boolean {
  return req.machineAuthScope === 'node_proxy' || req.machineAuthScope === 'pilot_tunnel';
}

/**
 * The header a hub sets on its own rollback request to a node, naming the pin
 * the node's keys must match. The hub's proxy strips it from every request it
 * forwards for a user, so only the hub's own call can carry it.
 */
export const BLUEPRINT_KEY_PIN_HEADER = 'x-sencho-blueprint-key-pin';

export function formatBlueprintKeyPinHeader(pin: BlueprintTargetPin): string {
  return `${pin.blueprintId}.${encodeURIComponent(pin.hubInstanceId)}`;
}

function parseBlueprintKeyPinHeader(raw: unknown): BlueprintTargetPin | null {
  if (typeof raw !== 'string') return null;
  const match = /^(\d+)\.([^.\s]+)$/.exec(raw);
  if (!match) return null;
  let hubInstanceId: string;
  try {
    hubInstanceId = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  return parseBlueprintKeyPin({ hubInstanceId, blueprintId: Number(match[1]) });
}

/**
 * The pin a hub-driven rollback names: read only from the hub's own header on
 * the hub-to-node hop, so no user request can choose which keys decrypt a
 * restore.
 */
export function blueprintKeyPinFromHub(
  req: Pick<Request, 'machineAuthScope'> & { headers: Record<string, unknown> },
): BlueprintTargetPin | undefined {
  if (!isHubLeafMachineHop(req)) return undefined;
  return parseBlueprintKeyPinHeader(req.headers[BLUEPRINT_KEY_PIN_HEADER]) ?? undefined;
}
