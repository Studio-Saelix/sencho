import { describe, expect, it } from 'vitest';
import {
  ackScopeName,
  containerDetailsLabel,
  containerDisplayName,
  numberRepeats,
  roleAssignmentRemoveLabel,
  rowLabel,
  rowLabelFor,
  snapshotDisplayName,
  suppressionScopeName,
  truncateForLabel,
} from '../a11yLabels';

describe('repeated-row accessible names', () => {
  it('puts the row identity after the action', () => {
    expect(rowLabel('Delete user', 'alice')).toBe('Delete user alice');
  });

  it('never leaves a trailing space or "undefined" when the identity is empty or missing', () => {
    for (const identity of ['', '   ', null, undefined]) {
      const label = rowLabel('Delete user', identity);
      expect(label).toBe('Delete user');
      expect(label).not.toMatch(/undefined|null|\s$/);
    }
  });

  it('joins the action and the name with "for", and leaves "for" out when the name is empty', () => {
    expect(rowLabelFor('Copy URL', 'Deploy storefront')).toBe('Copy URL for Deploy storefront');
    for (const identity of ['', '   ', null, undefined]) {
      expect(rowLabelFor('Copy URL', identity)).toBe('Copy URL');
    }
    expect(rowLabelFor('Copy URL', 'n'.repeat(80))).toBe(`Copy URL for ${'n'.repeat(60)}...`);
  });

  it('falls back to the short id for a container with no name', () => {
    expect(containerDisplayName('', 'abcdef0123456789')).toBe('abcdef012345');
    expect(containerDisplayName(undefined, 'abcdef0123456789')).toBe('abcdef012345');
    expect(containerDisplayName('web-1', 'abcdef0123456789')).toBe('web-1');
  });

  it('shortens a long snapshot description and falls back to the id when empty', () => {
    const long = 'x'.repeat(500);
    const label = snapshotDisplayName(long, 'snap-1');
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label.endsWith('...')).toBe(true);
    expect(snapshotDisplayName('', 42)).toBe('42');
    expect(snapshotDisplayName(null, 'snap-1')).toBe('snap-1');
    expect(truncateForLabel('short')).toBe('short');
  });

  it('tells role assignments on different resources apart', () => {
    const a = roleAssignmentRemoveLabel('deployer', 'stack', 'web', 'node-1');
    const b = roleAssignmentRemoveLabel('deployer', 'stack', 'db', 'node-1');
    expect(a).toBe('Remove deployer role on stack web at node-1');
    expect(a).not.toBe(b);
    expect(roleAssignmentRemoveLabel('deployer', 'node', '', null)).toBe('Remove deployer role on node');
    expect(roleAssignmentRemoveLabel('deployer', '', '')).toBe('Remove deployer role');
  });

  it('tells acknowledgements of one rule on different stacks apart', () => {
    const a = ackScopeName('DS002', 'web-*');
    expect(a).toBe('DS002 on web-*');
    expect(a).not.toBe(ackScopeName('DS002', 'db-*'));
    expect(ackScopeName('DS002', '')).toBe('DS002');
    expect(ackScopeName('DS002', '  ')).toBe('DS002');
    expect(ackScopeName('DS002', null)).toBe('DS002');
    expect(rowLabel('Remove acknowledgement for', ackScopeName('DS002', 'web-*')))
      .toBe('Remove acknowledgement for DS002 on web-*');
  });

  it('adds the node to a container label only when it has a name', () => {
    expect(containerDetailsLabel('web-1', 'abcdef0123456789', 'node-2')).toBe('Details for web-1 on node-2');
    expect(containerDetailsLabel('web-1', 'abcdef0123456789', '')).toBe('Details for web-1');
    expect(containerDetailsLabel('web-1', 'abcdef0123456789', undefined)).toBe('Details for web-1');
    expect(containerDetailsLabel('', 'abcdef0123456789', 'node-2')).toBe('Details for abcdef012345 on node-2');
  });

  it('numbers only the names that still repeat', () => {
    expect(numberRepeats(['a', 'b', 'a', 'c', 'a'])).toEqual(['a (1 of 3)', 'b', 'a (2 of 3)', 'c', 'a (3 of 3)']);
    expect(numberRepeats([])).toEqual([]);
  });

  it('names a suppression with every part of its scope', () => {
    expect(suppressionScopeName('CVE-1', 'openssl', 'nginx:*')).toBe('CVE-1 in openssl on nginx:*');
    expect(suppressionScopeName('CVE-1', 'openssl', null)).toBe('CVE-1 in openssl');
    expect(suppressionScopeName('CVE-1', null, 'nginx:*')).toBe('CVE-1 on nginx:*');
    expect(suppressionScopeName('CVE-1', '', undefined)).toBe('CVE-1');
  });

  it('never splits a surrogate pair when shortening', () => {
    const text = `${'a'.repeat(59)}\u{1F600}${'b'.repeat(20)}`;
    const out = truncateForLabel(text, 60);
    expect(out).toBe(`${'a'.repeat(59)}\u{1F600}...`);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});
