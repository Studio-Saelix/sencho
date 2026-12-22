/**
 * Withdrawing a Git-managed Blueprint from a node leaves that node's keys for
 * the Blueprint in place. The dialog names them, and offers to remove them
 * only to someone who may edit keys on that node.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EvictionDialog } from './EvictionDialog';

const KEYS = [{ id: 'k1', recipient: 'age1examplerecipient' }];

function renderDialog(props: Partial<Parameters<typeof EvictionDialog>[0]> = {}) {
  return render(
    <EvictionDialog
      open
      onOpenChange={() => undefined}
      blueprintName="web"
      nodeName="edge-node"
      isStateful={false}
      busy={false}
      onConfirm={() => undefined}
      {...props}
    />,
  );
}

describe('EvictionDialog keys left behind', () => {
  it('names the node and the keys, and offers removal', () => {
    const onRemoveKeysChange = vi.fn();
    renderDialog({ keysLeftBehind: KEYS, onRemoveKeysChange });
    const row = screen.getByTestId('eviction-keys-left-behind');
    expect(row.textContent).toContain('edge-node');
    expect(row.textContent).toContain('age1examplerecipient');
    fireEvent.click(screen.getByRole('switch', { name: 'Remove the keys left behind' }));
    expect(onRemoveKeysChange).toHaveBeenCalledWith(true);
  });

  it('still names the keys, without the offer, for someone who cannot edit keys there', () => {
    renderDialog({ keysLeftBehind: KEYS });
    const row = screen.getByTestId('eviction-keys-left-behind');
    expect(row.textContent).toContain('age1examplerecipient');
    expect(row.textContent).not.toContain('Remove it too?');
    expect(screen.queryByRole('switch', { name: 'Remove the keys left behind' })).toBeNull();
  });

  it('says nothing about keys when the node holds none', () => {
    renderDialog({ keysLeftBehind: [], onRemoveKeysChange: vi.fn() });
    expect(screen.queryByTestId('eviction-keys-left-behind')).toBeNull();
  });
});
