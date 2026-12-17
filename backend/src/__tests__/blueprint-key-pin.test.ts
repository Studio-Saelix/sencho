/** The one parser for a Blueprint key pin, and who may name one on a rollback. */
import { describe, expect, it } from 'vitest';
import { BLUEPRINT_KEY_PIN_HEADER, blueprintKeyPinFromHub, formatBlueprintKeyPinHeader, parseBlueprintKeyPin } from '../helpers/blueprintKeyPin';

describe('Blueprint key pin', () => {
  it('accepts a hub id and a positive Blueprint id, and nothing else', () => {
    expect(parseBlueprintKeyPin({ hubInstanceId: 'hub-1', blueprintId: 3 })).toEqual({ hubInstanceId: 'hub-1', blueprintId: 3 });
    expect(parseBlueprintKeyPin({ hubInstanceId: '', blueprintId: 3 })).toBeNull();
    expect(parseBlueprintKeyPin({ hubInstanceId: 'hub-1', blueprintId: 0 })).toBeNull();
    expect(parseBlueprintKeyPin({ hubInstanceId: 'hub-1', blueprintId: 1.5 })).toBeNull();
    expect(parseBlueprintKeyPin({ hubInstanceId: 'x'.repeat(201), blueprintId: 3 })).toBeNull();
    expect(parseBlueprintKeyPin(null)).toBeNull();
  });

  it('reads a rollback pin only from the header the hub sets on its own hop', () => {
    const headers = { [BLUEPRINT_KEY_PIN_HEADER]: formatBlueprintKeyPinHeader({ hubInstanceId: 'hub-1', blueprintId: 3 }) };
    expect(blueprintKeyPinFromHub({ machineAuthScope: 'node_proxy', headers })).toEqual({ hubInstanceId: 'hub-1', blueprintId: 3 });
    expect(blueprintKeyPinFromHub({ machineAuthScope: 'pilot_tunnel', headers })).toEqual({ hubInstanceId: 'hub-1', blueprintId: 3 });
    expect(blueprintKeyPinFromHub({ machineAuthScope: undefined, headers })).toBeUndefined();
    expect(blueprintKeyPinFromHub({ machineAuthScope: 'node_proxy', headers: { [BLUEPRINT_KEY_PIN_HEADER]: 'garbage' } })).toBeUndefined();
  });

  it('is stripped from every request the hub proxy forwards for a user', async () => {
    const { PROXY_STRIPPED_CLIENT_HEADERS } = await import('../proxy/remoteNodeProxy');
    expect(PROXY_STRIPPED_CLIENT_HEADERS).toContain(BLUEPRINT_KEY_PIN_HEADER);
  });
});
