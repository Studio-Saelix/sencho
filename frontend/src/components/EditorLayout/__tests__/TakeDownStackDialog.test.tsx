import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { TakeDownStackDialog } from '../TakeDownStackDialog';

function renderDialog(
    open: boolean,
    overrides: Partial<ComponentProps<typeof TakeDownStackDialog>> = {},
) {
    return render(
        <TakeDownStackDialog
            open={open}
            onOpenChange={vi.fn()}
            stackName="plex"
            showVolumeOption
            onConfirm={vi.fn()}
            {...overrides}
        />,
    );
}

describe('TakeDownStackDialog', () => {
    it('resets removeVolumes after parent-driven close and reopen', async () => {
        const user = userEvent.setup();
        const { rerender } = renderDialog(true);

        const checkbox = screen.getByTestId('take-down-remove-volumes');
        await user.click(checkbox);
        expect(checkbox.getAttribute('data-state')).toBe('checked');

        // Parent closes after async success without routing through onOpenChange(false).
        rerender(
            <TakeDownStackDialog
                open={false}
                onOpenChange={vi.fn()}
                stackName="plex"
                showVolumeOption
                onConfirm={vi.fn()}
            />,
        );
        rerender(
            <TakeDownStackDialog
                open
                onOpenChange={vi.fn()}
                stackName="plex"
                showVolumeOption
                onConfirm={vi.fn()}
            />,
        );

        expect(screen.getByTestId('take-down-remove-volumes').getAttribute('data-state')).toBe('unchecked');
    });

    it('passes removeVolumes=false on confirm after parent-driven reopen', async () => {
        const user = userEvent.setup();
        const onConfirm = vi.fn();
        const { rerender } = render(
            <TakeDownStackDialog
                open
                onOpenChange={vi.fn()}
                stackName="plex"
                showVolumeOption
                onConfirm={onConfirm}
            />,
        );

        await user.click(screen.getByTestId('take-down-remove-volumes'));
        rerender(
            <TakeDownStackDialog
                open={false}
                onOpenChange={vi.fn()}
                stackName="plex"
                showVolumeOption
                onConfirm={onConfirm}
            />,
        );
        rerender(
            <TakeDownStackDialog
                open
                onOpenChange={vi.fn()}
                stackName="plex"
                showVolumeOption
                onConfirm={onConfirm}
            />,
        );

        await user.click(screen.getByRole('button', { name: 'Take down' }));
        expect(onConfirm).toHaveBeenCalledWith(false);
    });

    it('disables Take down, Cancel, and volume checkbox while confirming', () => {
        renderDialog(true, { confirming: true });
        expect(screen.getByRole('button', { name: /Take down/i })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
        expect(screen.getByTestId('take-down-remove-volumes')).toBeDisabled();
    });

    it('lists the containers a node asks about and never removes volumes with them', async () => {
        const user = userEvent.setup();
        const onConfirm = vi.fn();
        const { rerender } = renderDialog(true, { onConfirm });
        await user.click(screen.getByTestId('take-down-remove-volumes'));

        rerender(
            <TakeDownStackDialog
                open
                onOpenChange={vi.fn()}
                stackName="plex"
                showVolumeOption
                confirmContainers={[
                    { id: 'a'.repeat(64), name: 'plex-web-1', service: 'web', folder: '/srv/old/plex', oneOff: false },
                    { id: 'b'.repeat(64), name: null, service: 'job', folder: 'op-1', oneOff: true },
                    { id: 'c'.repeat(64), name: 'odd', service: null, folder: '', oneOff: false },
                ]}
                onConfirm={onConfirm}
            />,
        );

        const items = within(screen.getByRole('list', { name: 'Containers to remove' })).getAllByRole('listitem');
        expect(items.map((item) => item.textContent)).toEqual([
            'plex-web-1service web · from /srv/old/plex · aaaaaaaaaaaa',
            'bbbbbbbbbbbbservice job · one-off · from op-1',
            'oddno folder recorded · cccccccccccc',
        ]);
        expect(screen.getByText(/Cancel if any belongs to another project/)).toBeInTheDocument();
        expect(screen.getByText('Data inside the containers and in anonymous volumes is lost.')).toBeInTheDocument();
        expect(screen.queryByTestId('take-down-remove-volumes')).toBeNull();

        await user.click(screen.getByRole('button', { name: 'Remove and take down' }));
        expect(onConfirm).toHaveBeenCalledWith(false);
    });

    it('says which listed container still runs, and that it is ended', () => {
        renderDialog(true, { confirmContainers: [
            { id: 'a'.repeat(64), name: 'plex-web-pre_start-0', service: 'web', folder: '', oneOff: false, running: true },
            { id: 'b'.repeat(64), name: 'plex-db-1', service: 'db', folder: '/srv/old', oneOff: false },
        ] });
        expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
            'plex-web-pre_start-0service web · still running · no folder recorded · aaaaaaaaaaaa',
            'plex-db-1service db · from /srv/old · bbbbbbbbbbbb',
        ]);
        expect(screen.getByText(/A hook that is still running is ended\./)).toBeInTheDocument();
    });
});
