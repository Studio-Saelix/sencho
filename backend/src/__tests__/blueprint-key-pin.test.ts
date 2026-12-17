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

describe('Blueprint key pin over a Pilot tunnel', () => {
  it("carries the hub's own rollback pin through the tunnel to the node", async () => {
    const http = await import('http');
    const { EventEmitter } = await import('events');
    const { WebSocket } = await import('ws');
    const { decodeJsonFrame } = await import('../pilot/protocol');
    const { PilotTunnelBridge } = await import('../services/PilotTunnelBridge');
    const sent: unknown[] = [];
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (data: unknown) => { sent.push(data); },
      ping: () => undefined,
      close: () => undefined,
    });
    const bridge = new PilotTunnelBridge(1, ws as unknown as InstanceType<typeof WebSocket>);
    await bridge.start();
    try {
      const url = new URL(bridge.getLoopbackUrl());
      const pin = formatBlueprintKeyPinHeader({ hubInstanceId: 'hub-1', blueprintId: 3 });
      const req = http.request({
        host: url.hostname,
        port: Number(url.port),
        method: 'POST',
        path: `${url.pathname}/api/stacks/web/rollback`,
        headers: { [BLUEPRINT_KEY_PIN_HEADER]: pin },
      });
      req.on('error', () => undefined);
      req.end();
      let frame: ReturnType<typeof decodeJsonFrame> | undefined;
      for (let attempt = 0; attempt < 100 && !frame; attempt += 1) {
        frame = sent.filter((item): item is string => typeof item === 'string').map((raw) => decodeJsonFrame(raw))
          .find((candidate) => candidate.t === 'http_req');
        if (!frame) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      req.destroy();
      if (!frame || frame.t !== 'http_req') throw new Error('expected http_req');
      expect(frame.headers[BLUEPRINT_KEY_PIN_HEADER]).toBe(pin);
    } finally {
      bridge.close();
    }
  }, 10_000);
});
