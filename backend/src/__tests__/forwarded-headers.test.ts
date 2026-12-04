/** The outbound header set for a hop is built from an allowlist, and some names never cross even when listed. */
import { describe, it, expect } from 'vitest';
import { pickForwardableHeaders } from '../helpers/forwardedHeaders';

const NEVER = [
  'authorization', 'proxy-authorization', 'cookie', 'host', 'x-node-id', 'x-real-ip', 'forwarded',
  'x-forwarded-for', 'x-forwarded-proto', 'x-sencho-actor-role', 'x-sencho-anything',
  'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect',
  'content-length', 'content-encoding',
];

describe('pickForwardableHeaders', () => {
  it('copies only the listed headers, matching names without regard to case', () => {
    expect(pickForwardableHeaders(
      { 'x-hub-signature-256': 'sha256=abc', 'user-agent': 'agent', 'x-other': 'no' },
      ['X-Hub-Signature-256', 'user-agent', 'x-absent'],
    )).toEqual({ 'x-hub-signature-256': 'sha256=abc', 'user-agent': 'agent' });
  });

  it('takes the first value of a repeated header and skips empty ones', () => {
    expect(pickForwardableHeaders({ 'x-a': ['one', 'two'], 'x-b': '', 'x-c': [] }, ['x-a', 'x-b', 'x-c']))
      .toEqual({ 'x-a': 'one' });
  });

  it.each(NEVER)('never copies %s, even when listed', (name) => {
    expect(pickForwardableHeaders({ [name]: 'value' }, [name, name.toUpperCase()])).toEqual({});
  });
});
