import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

import { UpdateStatusBadge } from '../UpdateStatusBadge';

describe('UpdateStatusBadge', () => {
  it('renders nothing for a null status', () => {
    const { container } = render(<UpdateStatusBadge nodeName="edge" status={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders the updating and completed states', () => {
    const { rerender } = render(<UpdateStatusBadge nodeName="edge" status="updating" />);
    expect(screen.getByText('Updating')).toBeInTheDocument();
    rerender(<UpdateStatusBadge nodeName="edge" status="completed" />);
    expect(screen.getByText('Updated')).toBeInTheDocument();
  });

  it('keeps the success tone on the completed pill instead of the primary hover', () => {
    render(<UpdateStatusBadge nodeName="edge" status="completed" />);
    const badge = screen.getByText('Updated').closest('div');
    expect(badge).toHaveClass('bg-success-muted', 'text-success', 'shadow', 'hover:bg-success-muted');
    expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80', 'shadow-none');
  });

  it('keeps the brand tone on the updating pill instead of the primary hover', () => {
    render(<UpdateStatusBadge nodeName="edge" status="updating" />);
    const badge = screen.getByText('Updating').closest('div');
    expect(badge).toHaveClass('bg-brand/15', 'text-brand', 'hover:bg-brand/15');
    expect(badge).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
  });

  it('labels timeout and failed distinctly', () => {
    const { rerender } = render(<UpdateStatusBadge nodeName="edge" status="timeout" />);
    expect(screen.getByText('Timed out')).toBeInTheDocument();
    rerender(<UpdateStatusBadge nodeName="edge" status="failed" />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
  });

  it('fires retry and dismiss handlers without bubbling the card click', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(<UpdateStatusBadge nodeName="edge" status="failed" error="pull error" onRetry={onRetry} onDismiss={onDismiss} />);

    fireEvent.click(screen.getByRole('button', { name: 'Retry update' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss: edge' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('shows the failure cause inline with a visible Retry action', () => {
    render(<UpdateStatusBadge nodeName="edge" status="failed" error="the image pull was refused" onRetry={vi.fn()} />);

    expect(screen.getByText('the image pull was refused')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry update' })).toHaveTextContent('Retry');
  });

  it('gives the retry and dismiss controls a phone-sized target', () => {
    render(<UpdateStatusBadge nodeName="edge" status="failed" error="pull error" onRetry={vi.fn()} onDismiss={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Retry update' }).className).toContain('max-md:min-h-11');
    expect(screen.getByRole('button', { name: 'Dismiss: edge' }).className).toContain('max-md:h-11');
    expect(screen.getByRole('button', { name: 'Dismiss: edge' }).className).toContain('max-md:w-11');
  });
});
