import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Combobox } from './combobox';

const OPTIONS = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

describe('Combobox phone target', () => {
  it('keeps a caller height from shrinking the field on phones', () => {
    const { container } = render(<Combobox options={OPTIONS} value="" onValueChange={() => {}} className="h-8 text-xs" />);
    const outer = container.firstElementChild as HTMLElement;
    expect(outer.className).toContain('h-8');
    expect(outer.className).toContain('max-md:h-auto');
  });

  it('gives the closed trigger, the open search input and every option a 44px phone target', async () => {
    render(<Combobox options={OPTIONS} value="" onValueChange={() => {}} placeholder="Pick one" />);
    expect(screen.getByRole('combobox').className).toContain('max-md:min-h-[44px]');

    await userEvent.click(screen.getByRole('combobox'));
    const input = screen.getByRole('textbox');
    // 44px of input plus the 1px border on each side.
    expect(input.parentElement?.className).toContain('max-md:h-[46px]');
    for (const name of ['Alpha', 'Beta']) {
      expect(screen.getByRole('button', { name }).className).toContain('max-md:min-h-[44px]');
    }
  });
});
