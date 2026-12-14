import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Textarea } from './textarea';

describe('Textarea', () => {
  it('renders a textarea with the shared field styling', () => {
    render(<Textarea aria-label="notes" placeholder="Notes" />);
    const el = screen.getByLabelText('notes');
    expect(el.tagName).toBe('TEXTAREA');
    expect(el.className).toContain('bg-input');
    expect(el.className).toContain('focus-visible:ring-ring');
  });

  it('forwards the ref to the textarea element', () => {
    const ref = createRef<HTMLTextAreaElement>();
    render(<Textarea ref={ref} aria-label="notes" />);
    expect(ref.current).toBeInstanceOf(HTMLTextAreaElement);
  });

  it('merges className, letting callers override conflicting utilities', () => {
    render(<Textarea aria-label="notes" className="min-h-[120px] font-mono" />);
    const el = screen.getByLabelText('notes');
    expect(el.className).toContain('font-mono');
    expect(el.className).toContain('min-h-[120px]');
    expect(el.className).not.toContain('min-h-[72px]');
  });

  it('lets a caller shadow replace the default shadow instead of stacking with it', () => {
    render(<Textarea aria-label="notes" className="shadow-[shadow:var(--card-bevel)]" />);
    const el = screen.getByLabelText('notes');
    expect(el.className).toContain('shadow-[shadow:var(--card-bevel)]');
    expect(el.className).not.toContain('shadow-sm');
  });

  it('supports disabled and aria-invalid states', () => {
    render(<Textarea aria-label="notes" disabled aria-invalid="true" />);
    const el = screen.getByLabelText('notes');
    expect(el).toBeDisabled();
    expect(el).toHaveAttribute('aria-invalid', 'true');
    expect(el.className).toContain('aria-[invalid=true]:border-destructive');
  });

  it('passes value and rows through', () => {
    render(<Textarea aria-label="notes" rows={4} defaultValue="hi" />);
    const el = screen.getByLabelText('notes') as HTMLTextAreaElement;
    expect(el.rows).toBe(4);
    expect(el.value).toBe('hi');
  });
});
