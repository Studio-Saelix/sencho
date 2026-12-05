/**
 * The Pinned pill is compact by default and carries a muted tone. The node
 * details and updates sheets render it one step taller, so a caller's height
 * must win over the compact one. Hover must stay muted: the default Badge
 * variant's hover:bg-primary/80 is what made the pill brighten.
 */
import { it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { PinnedUpdateBadge } from '../PinnedUpdateBadge';

it('renders compact with the muted tone by default', () => {
  render(<PinnedUpdateBadge reason="Pinned to a tag" />);
  const badge = screen.getByText('Pinned').closest('div');
  expect(badge).toHaveClass('h-4', 'shrink-0', 'bg-muted', 'text-muted-foreground', 'hover:bg-muted');
  expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
  expect(badge).toHaveAttribute('title', 'Pinned to a tag');
});

it('keeps the muted tone when the caller only changes the height', () => {
  render(<PinnedUpdateBadge reason="Pinned to a tag" className="h-5" />);
  const badge = screen.getByText('Pinned').closest('div');
  expect(badge).toHaveClass(
    'h-5',
    'bg-muted',
    'text-muted-foreground',
    'border-card-border/40',
    'hover:bg-muted',
  );
  expect(badge).not.toHaveClass('h-4', 'bg-primary', 'hover:bg-primary/80');
});
