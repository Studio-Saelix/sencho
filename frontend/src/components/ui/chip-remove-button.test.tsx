import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChipRemoveButton } from './chip-remove-button';

describe('ChipRemoveButton', () => {
  it('is a named button that calls onClick', () => {
    const onClick = vi.fn();
    render(<ChipRemoveButton label="Remove web*" onClick={onClick} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove web*' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('reaches the 44px phone target in px and keeps the desktop classes', () => {
    render(<ChipRemoveButton label="Remove web*" onClick={() => {}} />);
    const cls = screen.getByRole('button', { name: 'Remove web*' }).className;
    expect(cls).toContain('max-md:min-h-[44px]');
    expect(cls).toContain('max-md:min-w-[44px]');
    expect(cls).toContain('max-md:inline-flex');
    for (const desktop of ['ml-0.5', 'rounded-full', 'p-0.5', 'hover:bg-foreground/10']) expect(cls).toContain(desktop);
    // No unprefixed size class: the chip must not change on desktop.
    expect(cls.split(' ').filter((c) => /min-[hw]-/.test(c) && !c.startsWith('max-md:'))).toEqual([]);
  });
});
