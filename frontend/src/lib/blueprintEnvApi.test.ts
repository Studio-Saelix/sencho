import { describe, expect, it } from 'vitest';
import { filesLosingDecryption, keysLeftBehind, type NodeKey } from './blueprintEnvApi';

const key = (id: string, recipient: string, pin: NodeKey['pin'] = 'this'): NodeKey => ({ id, recipient, label: null, createdAt: 0, pin });

describe('filesLosingDecryption', () => {
  const files = [
    { path: '.env', recipients: ['age1a', 'age1b'] },
    { path: 'db.env', recipients: ['age1a'] },
  ];

  it('names only the files no remaining key opens', () => {
    expect(filesLosingDecryption(files, [key('k1', 'age1a'), key('k2', 'age1b')], key('k1', 'age1a'))).toEqual(['db.env']);
  });

  it('does not count a key pinned to another Blueprint as still opening a file', () => {
    expect(filesLosingDecryption(files, [key('k1', 'age1a'), key('k2', 'age1b', 'other')], key('k1', 'age1a'))).toEqual(['.env', 'db.env']);
  });

  it('names nothing for a key no file uses', () => {
    expect(filesLosingDecryption(files, [key('k3', 'age1z')], key('k3', 'age1z'))).toEqual([]);
  });
});

describe('keysLeftBehind', () => {
  it('lists the keys a node keeps pinned to this Blueprint', () => {
    const delivery = {
      encryptedFiles: [],
      nodes: [{
        nodeId: 2, nodeName: 'b', local: false, placed: true, readiness: null, reason: null, plaintextTransport: null, keysError: null,
        keys: [key('k1', 'age1a'), key('k2', 'age1b', 'unpinned'), key('k3', 'age1c', 'other')],
      }],
    };
    expect(keysLeftBehind(delivery, 2).map((k) => k.id)).toEqual(['k1']);
    expect(keysLeftBehind(delivery, 9)).toEqual([]);
  });
});
