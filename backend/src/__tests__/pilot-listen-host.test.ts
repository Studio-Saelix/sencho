/**
 * R-3 regression: a Pilot serves only its own agent, so its HTTP listener binds
 * the loopback literal in pilot mode. A wildcard bind would expose the
 * node's administrative API to the container network, which has no local
 * session and no UI of its own.
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { pilotListenHost } from '../bootstrap/startup';

describe('Pilot listener bind address', () => {
  it('binds 127.0.0.1 in pilot mode and leaves other modes on the wildcard', () => {
    expect(pilotListenHost(true)).toBe('127.0.0.1');
    expect(pilotListenHost(false)).toBeUndefined();
  });

  it('is the bind address passed to server.listen', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../bootstrap/startup.ts'), 'utf8');
    expect(source).toContain('const listenHost = pilotListenHost(isPilotAgent);');
    expect(source).toContain('server.listen(PORT, listenHost');
  });
});
