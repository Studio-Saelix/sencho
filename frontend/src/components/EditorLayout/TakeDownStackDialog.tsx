import { useEffect, useState } from 'react';
import { ConfirmModal } from '../ui/modal';
import { Checkbox } from '../ui/checkbox';
import type { TakeDownContainer } from '@/lib/stackUpdate';

export interface TakeDownStackDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    stackName: string | null;
    showVolumeOption: boolean;
    /** Containers the node asks about: the take down removes exactly these. */
    confirmContainers?: TakeDownContainer[];
    onConfirm: (removeVolumes: boolean) => void | Promise<void>;
    /** True while the take-down request owns the flow (from stackActionMap). */
    confirming?: boolean;
}

export function TakeDownStackDialog({
    open,
    onOpenChange,
    stackName,
    showVolumeOption,
    confirmContainers,
    onConfirm,
    confirming = false,
}: TakeDownStackDialogProps) {
    const [removeVolumes, setRemoveVolumes] = useState(false);

    // Parent closes via overlay state (not always through handleOpenChange); reset so
    // a prior volume opt-in cannot leak into the next dialog session.
    useEffect(() => {
        if (!open) setRemoveVolumes(false);
    }, [open]);

    const asking = confirmContainers !== undefined;
    // Confirming is offered only while volumes stay, whatever was ticked before.
    const willRemoveVolumes = removeVolumes && !asking;

    return (
        <ConfirmModal
            open={open}
            onOpenChange={onOpenChange}
            variant="destructive"
            kicker={`${(stackName ?? 'STACK').toUpperCase()} · TAKE DOWN${willRemoveVolumes || asking ? '' : ' · REVERSIBLE'}`}
            title={
                stackName ? (
                    <>
                        Take down <em className="font-display italic text-destructive">{stackName}</em>?
                    </>
                ) : (
                    'Take down stack?'
                )
            }
            description="This removes running containers and compose-created networks. The stack configuration stays on disk so you can deploy again later."
            hint={asking ? 'NAMED VOLUMES KEPT' : willRemoveVolumes ? 'VOLUMES REMOVED' : 'VOLUMES KEPT'}
            confirmLabel={asking ? 'Remove and take down' : 'Take down'}
            busyConfirmLabel="Taking down..."
            confirming={confirming}
            onConfirm={() => onConfirm(willRemoveVolumes)}
        >
            {asking && (
                <>
                    <p className="text-sm text-stat-subtitle">
                        These containers use this stack&apos;s Compose project, but nothing shows that this
                        stack started them. Cancel if any belongs to another project.
                    </p>
                    <ul
                        aria-label="Containers to remove"
                        className="divide-y divide-card-border/60 rounded-md border border-card-border"
                    >
                        {confirmContainers.map((container) => (
                            <li key={container.id} className="space-y-1 px-3 py-2">
                                <p className="font-mono text-xs text-stat-value wrap-anywhere">
                                    {container.name ?? container.id.slice(0, 12)}
                                </p>
                                <p className="font-mono text-[11px] text-stat-subtitle wrap-anywhere">
                                    {[
                                        container.service && `service ${container.service}`,
                                        container.oneOff && 'one-off',
                                        container.running && 'still running',
                                        container.folder ? `from ${container.folder}` : 'no folder recorded',
                                        container.name && container.id.slice(0, 12),
                                    ].filter(Boolean).join(' · ')}
                                </p>
                            </li>
                        ))}
                    </ul>
                    <p className="text-sm text-stat-subtitle">
                        {confirmContainers.some((container) => container.running) && 'A hook that is still running is ended. '}
                        Data inside the containers and in anonymous volumes is lost.
                    </p>
                </>
            )}
            {showVolumeOption && !asking && (
                <div className="flex items-center gap-2">
                    <Checkbox
                        id="take-down-remove-volumes"
                        data-testid="take-down-remove-volumes"
                        checked={removeVolumes}
                        disabled={confirming}
                        onCheckedChange={(v) => setRemoveVolumes(v === true)}
                    />
                    <label
                        htmlFor="take-down-remove-volumes"
                        className="text-sm text-muted-foreground cursor-pointer select-none"
                    >
                        Also remove compose volumes (named and anonymous)
                    </label>
                </div>
            )}
        </ConfirmModal>
    );
}
