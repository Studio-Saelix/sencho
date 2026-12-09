/**
 * A Pilot loopback URL carries this boot's bridge secret as a path segment.
 * `probeRemoteMeta` echoes that URL on its routine failure paths (HTTP status,
 * transport failure, malformed body, debug success), so these outcomes must
 * never put the secret in a log. The stub is a real loopback server: an
 * unreachable port and a non-Sencho body are the two cases an upgrade hits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { probeRemoteMeta } from '../services/CapabilityRegistry';
import { getPilotBridgeSecret } from '../services/pilotBridgeAuth';

vi.mock('../utils/debug', () => ({ isDebugEnabled: () => true }));

let server: http.Server | null = null;
let port = 0;
let status = 500;
let body = '<html>not sencho</html>';

function captureLogs(): string[] {
  const lines: string[] = [];
  const capture = (...args: unknown[]) => {
    lines.push(args.map((value) => (typeof value === 'string' ? value : String(value))).join(' '));
  };
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  return lines;
}

describe('probeRemoteMeta does not log the bridge secret', () => {
  beforeEach(async () => {
    status = 500;
    body = '<html>not sencho</html>';
    server = http.createServer((_req, res) => {
      res.statusCode = status;
      res.setHeader('content-type', 'text/html');
      res.end(body);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const current = server;
    server = null;
    if (current) {
      current.closeAllConnections();
      await new Promise<void>((resolve) => current.close(() => resolve()));
    }
  });

  it('keeps the secret out of the HTTP-status warning', async () => {
    const secret = getPilotBridgeSecret();
    const logs = captureLogs();

    const outcome = await probeRemoteMeta(`http://127.0.0.1:${port}/${secret}`, '', true);

    expect(outcome).toEqual({ kind: 'http_failure', status: 500 });
    expect(logs.join('\n')).toContain('[CapabilityRegistry] Failed to fetch meta from');
    expect(logs.join('\n')).not.toContain(secret);
  });

  it('keeps the secret out of the malformed-body warning', async () => {
    status = 200;
    const secret = getPilotBridgeSecret();
    const logs = captureLogs();

    const outcome = await probeRemoteMeta(`http://127.0.0.1:${port}/${secret}`, '', true);

    expect(outcome).toEqual({ kind: 'malformed' });
    expect(logs.join('\n')).toContain('is malformed');
    expect(logs.join('\n')).not.toContain(secret);
  });

  it('keeps the secret out of the debug success line', async () => {
    status = 200;
    body = JSON.stringify({ version: '0.98.6', capabilities: ['stacks'] });
    const secret = getPilotBridgeSecret();
    const logs = captureLogs();

    const outcome = await probeRemoteMeta(`http://127.0.0.1:${port}/${secret}`, '', true);

    expect(outcome.kind).toBe('ok');
    expect(logs.join('\n')).toContain('[CapabilityRegistry:diag] meta ok from');
    expect(logs.join('\n')).not.toContain(secret);
  });

  it('keeps the secret out of the transport-failure warning', async () => {
    const secret = getPilotBridgeSecret();
    const current = server;
    server = null;
    if (current) {
      current.closeAllConnections();
      await new Promise<void>((resolve) => current.close(() => resolve()));
    }
    const logs = captureLogs();

    const outcome = await probeRemoteMeta(`http://127.0.0.1:${port}/${secret}`, '', true);

    expect(outcome.kind).toBe('transport_failure');
    expect(logs.join('\n')).toContain('[CapabilityRegistry] Failed to fetch meta from');
    expect(logs.join('\n')).not.toContain(secret);
  });
});
