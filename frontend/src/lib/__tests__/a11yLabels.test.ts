import { describe, expect, it } from 'vitest';
import {
  containerDisplayName,
  roleAssignmentRemoveLabel,
  rowLabel,
  snapshotDisplayName,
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
});
