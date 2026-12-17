import { useState } from 'react';
import { TogglePill } from '@/components/ui/toggle-pill';
import { ConfirmModal } from '@/components/ui/modal';
import { toast } from '@/components/ui/toast-store';
import { setNodeTrustedNetwork } from '@/lib/blueprintEnvApi';

interface NodeTrustedNetworkFieldProps {
    nodeId: number;
    nodeName: string;
    trusted: boolean;
    canManage: boolean;
    onChanged: () => void | Promise<void>;
}

/**
 * The trusted-network mark on a remote node. Turning it on lets Blueprint
 * rollouts send the node unencrypted environment files over a connection that
 * is not confidential, so it is confirmed first; turning it off is one click.
 */
export function NodeTrustedNetworkField({ nodeId, nodeName, trusted, canManage, onChanged }: NodeTrustedNetworkFieldProps) {
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [saving, setSaving] = useState(false);

    async function save(next: boolean) {
        setSaving(true);
        try {
            await setNodeTrustedNetwork(nodeId, next);
            toast.success(next ? `${nodeName} marked as on a trusted network` : `Trusted network mark cleared on ${nodeName}`);
            setConfirmOpen(false);
            await onChanged();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to update the trusted network mark');
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="space-y-1">
            <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-muted-foreground">Trusted network</span>
                {canManage ? (
                    <TogglePill
                        checked={trusted}
                        disabled={saving}
                        aria-label="Trusted network"
                        onChange={(next) => (next ? setConfirmOpen(true) : void save(false))}
                    />
                ) : (
                    <span className="font-mono text-[11px] text-stat-subtitle">{trusted ? 'Marked' : 'Not marked'}</span>
                )}
            </div>
            <p className="text-xs text-stat-subtitle">
                When marked, Blueprint rollouts may send this node unencrypted environment files over a connection that is not HTTPS. The mark never applies to keys, and encrypted files need no mark.
            </p>
            <ConfirmModal
                open={confirmOpen}
                onOpenChange={(open) => { if (!open && !saving) setConfirmOpen(false); }}
                kicker={`${nodeName.toUpperCase()} · TRUSTED NETWORK`}
                title="Mark as on a trusted network"
                confirmLabel="Mark trusted"
                busyConfirmLabel="Marking..."
                confirming={saving}
                onConfirm={() => save(true)}
            >
                <p className="text-sm text-stat-subtitle">
                    Blueprint rollouts will send {nodeName} its unencrypted environment files over its current connection, which anyone on the network path can read. Use this only for a node on a network you trust.
                </p>
            </ConfirmModal>
        </div>
    );
}
