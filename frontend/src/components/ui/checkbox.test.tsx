import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Checkbox } from './checkbox';

describe('Checkbox touch target', () => {
    it('keeps the 16px box and expands the hit area to 44px on phones only', () => {
        render(<Checkbox aria-label="Pick" />);
        const cls = screen.getByRole('checkbox', { name: 'Pick' }).className;
        expect(cls).toContain('h-4');
        expect(cls).toContain('w-4');
        expect(cls).toContain('relative');
        expect(cls).toContain('max-md:after:absolute');
        // Centred in the padding box, so the layer is 44px whatever the border width.
        expect(cls).toContain('max-md:after:inset-[calc(50%_-_22px)]');
    });

    it('still toggles on click', () => {
        const onChange = vi.fn();
        render(<Checkbox aria-label="Pick" onCheckedChange={onChange} />);
        fireEvent.click(screen.getByRole('checkbox', { name: 'Pick' }));
        expect(onChange).toHaveBeenCalledWith(true);
    });
});
