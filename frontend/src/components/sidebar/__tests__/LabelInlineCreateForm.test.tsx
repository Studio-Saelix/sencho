import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LabelInlineCreateForm } from '../LabelInlineCreateForm';

describe('LabelInlineCreateForm', () => {
  it('blocks empty, whitespace-only, invalid-character, and overlong names on button and Enter', () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

    render(<LabelInlineCreateForm onSubmit={onSubmit} onCancel={onCancel} />);

    const input = screen.getByPlaceholderText('Label name');
    const createBtn = screen.getByRole('button', { name: /^create$/i });
    const hintId = input.getAttribute('aria-describedby');

    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)).toHaveTextContent(/letters, numbers, spaces, and hyphens/i);
    expect(createBtn).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'false');

    // Empty Enter does not submit.
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();

    // Whitespace-only stays disabled and blocks Enter.
    fireEvent.change(input, { target: { value: '   ' } });
    expect(createBtn).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();

    // Disallowed characters show inline error, mark invalid, disable button, and block Enter.
    fireEvent.change(input, { target: { value: 'bad_name!' } });
    expect(createBtn).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById(hintId!)).toHaveTextContent(/only letters, numbers, spaces, and hyphens/i);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();

    // Overlong trimmed names (> 30 chars) are also blocked.
    fireEvent.change(input, { target: { value: 'z'.repeat(31) } });
    expect(createBtn).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById(hintId!)).toHaveTextContent(/30 characters or fewer/i);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits a valid trimmed name on Create button click with selected color', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

    render(<LabelInlineCreateForm onSubmit={onSubmit} onCancel={onCancel} />);

    const input = screen.getByPlaceholderText('Label name');
    fireEvent.change(input, { target: { value: '  Prod 01-us  ' } });
    await user.click(screen.getByRole('button', { name: /colour 2 of 10, blue/i }));

    const createBtn = screen.getByRole('button', { name: /^create$/i });
    expect(createBtn).toBeEnabled();
    expect(input).toHaveAttribute('aria-invalid', 'false');

    await user.click(createBtn);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Prod 01-us', 'blue'));
  });

  it('submits a valid trimmed name on Enter key', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

    render(<LabelInlineCreateForm onSubmit={onSubmit} onCancel={onCancel} />);

    const input = screen.getByPlaceholderText('Label name');
    fireEvent.change(input, { target: { value: '  Edge-2  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Edge-2', 'teal'));
  });
});
