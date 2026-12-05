/**
 * Badge has a default size and a compact one for dense rows and inline
 * metadata pills. Lock the size classes so dense surfaces stop re-typing the
 * recipe, and so a caller can still override the height.
 */
import { it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Badge } from '../badge';

it('renders the default size when none is given', () => {
  render(<Badge>Default</Badge>);
  const badge = screen.getByText('Default');
  expect(badge).toHaveClass('px-2.5', 'py-0.5', 'text-xs');
  expect(badge).not.toHaveClass('h-4');
});

it('renders the compact size for dense rows', () => {
  render(<Badge size="compact">Compact</Badge>);
  const badge = screen.getByText('Compact');
  expect(badge).toHaveClass('h-4', 'px-1.5', 'py-0', 'text-[10px]', 'shrink-0');
  expect(badge).not.toHaveClass('px-2.5', 'text-xs');
});

it('lets a caller override the compact height', () => {
  render(<Badge size="compact" className="h-5">Taller</Badge>);
  const badge = screen.getByText('Taller');
  expect(badge).toHaveClass('h-5');
  expect(badge).not.toHaveClass('h-4');
});

it('keeps the muted variant muted on hover instead of brightening to primary', () => {
  render(<Badge variant="muted">Muted</Badge>);
  const badge = screen.getByText('Muted');
  expect(badge).toHaveClass('bg-muted', 'text-muted-foreground', 'hover:bg-muted');
  expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
});

it('keeps the success tone on hover instead of brightening to primary', () => {
  render(<Badge variant="success">Success</Badge>);
  const badge = screen.getByText('Success');
  expect(badge).toHaveClass(
    'bg-success-muted',
    'text-success',
    'shadow',
    'border-success/30',
    'hover:bg-success-muted',
  );
  expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
});

it('keeps the warning tone on hover instead of brightening to primary', () => {
  render(<Badge variant="warning">Warning</Badge>);
  const badge = screen.getByText('Warning');
  expect(badge).toHaveClass(
    'bg-warning/15',
    'text-warning',
    'shadow',
    'border-warning/30',
    'hover:bg-warning/15',
  );
  expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
});

it('keeps the brand tone on hover instead of brightening to primary', () => {
  render(<Badge variant="brand">Brand</Badge>);
  const badge = screen.getByText('Brand');
  expect(badge).toHaveClass(
    'bg-brand/15',
    'text-brand',
    'shadow',
    'border-brand/30',
    'hover:bg-brand/15',
  );
  expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
});

it('keeps the primary hover on the default variant', () => {
  render(<Badge>Default</Badge>);
  expect(screen.getByText('Default')).toHaveClass('bg-primary', 'hover:bg-primary/80');
});
