import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PilotAttentionLine } from '../PilotAttentionLine';

describe('PilotAttentionLine', () => {
    it('renders nothing when no Pilot needs action', () => {
        const { container } = render(<PilotAttentionLine count={0} onOpen={() => {}} />);
        expect(container).toBeEmptyDOMElement();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('renders the count, the fact and one resolving verb for several Pilots', async () => {
        const user = userEvent.setup();
        const onOpen = vi.fn();
        render(<PilotAttentionLine count={3} onOpen={onOpen} />);

        expect(screen.getByRole('status')).toHaveTextContent('3 Pilot nodes need re-enrolment or a key pin.');
        await user.click(screen.getByRole('button', { name: 'Re-enrol or pin' }));
        expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('uses the singular fact for one Pilot', () => {
        render(<PilotAttentionLine count={1} onOpen={() => {}} />);
        expect(screen.getByRole('status')).toHaveTextContent('1 Pilot node needs re-enrolment or a key pin.');
    });
});
