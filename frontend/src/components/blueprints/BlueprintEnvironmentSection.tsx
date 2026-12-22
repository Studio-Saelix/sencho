import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Trash2 } from 'lucide-react';
import { SheetSection } from '@/components/ui/system-sheet';
import { Button } from '@/components/ui/button';
import { BusyButton } from '@/components/ui/busy-button';
import { ConfirmModal, Modal, ModalBody, ModalFooter, ModalHeader } from '@/components/ui/modal';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast-store';
import { useVisualBusy } from '@/hooks/useVisualBusy';
import {
    createBlueprintKey,
    filesLosingDecryption,
    getBlueprintEnvDelivery,
    importBlueprintKey,
    pinBlueprintKeyHere,
    removeBlueprintKey,
    type BlueprintEnvDelivery,
    type EnvInputReadiness,
    type NodeEnvDelivery,
    type NodeKey,
} from '@/lib/blueprintEnvApi';

const READINESS_WORD: Record<EnvInputReadiness, string> = {
    ready: 'ready',
    input_missing: 'file missing',
    input_too_large: 'file too large',
    invalid_path: 'not deliverable',
    project_directory: 'not deliverable',
    encryption_unsupported: 'unsupported encryption',
    identity_missing: 'no key',
    identity_not_on_target: 'no key',
    transport_not_confidential: 'plain HTTP',
    capability_unsupported: 'upgrade needed',
    unreachable: 'not answering',
};

const PIN_WORD: Record<NodeKey['pin'], string> = {
    this: 'pinned here',
    unpinned: 'not pinned yet',
    other: 'pinned elsewhere',
};

interface BlueprintEnvironmentSectionProps {
    blueprintId: number;
    /** Whether the operator may manage keys for this Blueprint's stack on the node. */
    canEditOnNode: (nodeId: number) => boolean;
    /** Changes whenever the sheet reloads, so the section reloads with it. */
    reloadKey: number;
    /** Reports the loaded view, so the withdraw confirmation can name the keys left behind. */
    onLoaded?: (delivery: BlueprintEnvDelivery | null) => void;
    /**
     * Hold the section's place while loading. True for a Git-managed Blueprint,
     * which always has something to show; otherwise the section appears only
     * once it knows it has keys to list.
     */
    reserveSpace?: boolean;
}

/**
 * Where a Git-managed Blueprint's environment files stand on each node, and the
 * node's own keys for its encrypted files, with the verbs that fix a refusal
 * running in place: create a key, import one, remove one.
 */
export function BlueprintEnvironmentSection({ blueprintId, canEditOnNode, reloadKey, onLoaded, reserveSpace = true }: BlueprintEnvironmentSectionProps) {
    const [delivery, setDelivery] = useState<BlueprintEnvDelivery | null>(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [creatingFor, setCreatingFor] = useState<number | null>(null);
    const [created, setCreated] = useState<{ nodeId: number; recipient: string } | null>(null);
    const [importFor, setImportFor] = useState<NodeEnvDelivery | null>(null);
    const [importValue, setImportValue] = useState('');
    const [importing, setImporting] = useState(false);
    const [removeTarget, setRemoveTarget] = useState<{ node: NodeEnvDelivery; key: NodeKey } | null>(null);
    const [removing, setRemoving] = useState(false);
    const [pinTarget, setPinTarget] = useState<{ node: NodeEnvDelivery; key: NodeKey } | null>(null);
    const [pinning, setPinning] = useState(false);
    const { showBusy } = useVisualBusy(loading && delivery === null);
    const onLoadedRef = useRef(onLoaded);
    useEffect(() => { onLoadedRef.current = onLoaded; }, [onLoaded]);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const next = await getBlueprintEnvDelivery(blueprintId);
            setDelivery(next);
            setFailed(false);
            onLoadedRef.current?.(next);
        } catch (err) {
            setFailed(true);
            toast.error(err instanceof Error ? err.message : 'Failed to read environment files');
        } finally {
            setLoading(false);
        }
    }, [blueprintId]);

    useEffect(() => { void load(); }, [load, reloadKey]);

    async function createKey(node: NodeEnvDelivery) {
        setCreatingFor(node.nodeId);
        try {
            const key = await createBlueprintKey(blueprintId, node.nodeId);
            setCreated({ nodeId: node.nodeId, recipient: key.recipient });
            toast.success(`Key created on ${node.nodeName}`);
            await load();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to create the key');
        } finally {
            setCreatingFor(null);
        }
    }

    async function confirmImport() {
        if (!importFor) return;
        setImporting(true);
        try {
            await importBlueprintKey(blueprintId, importFor.nodeId, importValue.trim(), null);
            toast.success(`Key imported on ${importFor.nodeName}`);
            setImportFor(null);
            setImportValue('');
            await load();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to import the key');
        } finally {
            setImporting(false);
        }
    }

    async function confirmRemove() {
        if (!removeTarget) return;
        setRemoving(true);
        try {
            await removeBlueprintKey(blueprintId, removeTarget.node.nodeId, removeTarget.key.id);
            toast.success(`Key removed from ${removeTarget.node.nodeName}`);
            setRemoveTarget(null);
            await load();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to remove the key');
        } finally {
            setRemoving(false);
        }
    }

    async function confirmPin() {
        if (!pinTarget) return;
        setPinning(true);
        try {
            await pinBlueprintKeyHere(blueprintId, pinTarget.node.nodeId, pinTarget.key.id);
            toast.success(`Key on ${pinTarget.node.nodeName} now opens this Blueprint's files`);
            setPinTarget(null);
            await load();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to move the key');
        } finally {
            setPinning(false);
        }
    }

    async function copy(text: string) {
        try {
            await navigator.clipboard.writeText(text);
            toast.success('Recipient copied');
        } catch {
            toast.error('Could not copy the recipient');
        }
    }

    if (delivery === null) {
        if (failed) {
            return (
                <SheetSection title="Environment files">
                    <div className="flex items-center justify-between gap-3">
                        <p className="text-xs text-stat-subtitle">The environment-file view could not be read.</p>
                        <BusyButton size="sm" variant="outline" pending={loading} onClick={() => void load()}>Retry</BusyButton>
                    </div>
                </SheetSection>
            );
        }
        if (!reserveSpace) return null;
        return (
            <SheetSection title="Environment files">
                <div className="min-h-[3.5rem]">{showBusy && <Skeleton className="h-14 w-full" />}</div>
            </SheetSection>
        );
    }

    const encrypted = delivery.encryptedFiles.length > 0;
    const placed = delivery.nodes.filter((node) => node.placed);
    const left = delivery.nodes.filter((node) => !node.placed);
    const hasSomething = encrypted
        || delivery.nodes.some((node) => node.readiness !== null || node.keys.length > 0 || node.plaintextTransport !== null);
    if (!hasSomething) return null;

    const nodeRow = (node: NodeEnvDelivery) => {
        const canEdit = canEditOnNode(node.nodeId);
        const blocked = node.readiness !== null && node.readiness !== 'ready';
        let word: string | null = null;
        if (node.local) word = "uses the source's keys";
        else if (node.readiness) word = READINESS_WORD[node.readiness];
        const showKeyVerbs = encrypted && node.placed && !node.local && canEdit;
        return (
            <li key={node.nodeId} className="space-y-1.5 border-t border-card-border/40 py-2.5 first:border-t-0 first:pt-0">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-mono text-xs text-stat-value">{node.nodeName}</span>
                    {word && (
                        <span className={blocked ? 'font-mono text-[11px] text-warning' : 'font-mono text-[11px] text-stat-subtitle'}>
                            {word}
                        </span>
                    )}
                </div>
                {node.reason && <p className="text-xs text-stat-subtitle">{node.reason}</p>}
                {node.plaintextTransport === 'trusted_network' && (
                    <p className="text-xs text-stat-subtitle">Sent unencrypted: node marked as trusted network.</p>
                )}
                {node.keysError && !node.local && <p className="text-xs text-stat-subtitle">{node.keysError}</p>}
                {node.keys.length > 0 && (
                    <ul className="space-y-1">
                        {node.keys.map((key) => (
                            <li key={key.id} className="flex items-center justify-between gap-2 max-md:flex-col max-md:items-start">
                                <code className="min-w-0 truncate font-mono text-[11px] text-stat-subtitle" title={key.recipient}>
                                    {key.recipient}
                                </code>
                                <div className="flex shrink-0 items-center gap-1">
                                    <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">{PIN_WORD[key.pin]}</span>
                                    <Button type="button" size="sm" variant="ghost" aria-label="Copy recipient" onClick={() => void copy(key.recipient)}>
                                        <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                                    </Button>
                                    {canEdit && key.pin === 'other' && (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            className="max-md:hidden"
                                            onClick={() => setPinTarget({ node, key })}
                                        >
                                            Use for this Blueprint
                                        </Button>
                                    )}
                                    {canEdit && key.pin !== 'other' && (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            aria-label="Remove key"
                                            className="text-destructive/60 hover:bg-destructive hover:text-destructive-foreground max-md:hidden"
                                            onClick={() => setRemoveTarget({ node, key })}
                                        >
                                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                                        </Button>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                )}
                {created?.nodeId === node.nodeId && (
                    <p className="text-xs text-stat-subtitle">
                        Add <code className="font-mono text-[11px] text-stat-value">{created.recipient}</code> to .sops.yaml, run{' '}
                        <code className="font-mono text-[11px]">sops updatekeys</code> on each encrypted file, commit, then authorize the rollout again.
                    </p>
                )}
                {showKeyVerbs && (
                    <div className="flex gap-2 max-md:hidden">
                        <BusyButton
                            size="sm"
                            variant="outline"
                            pending={creatingFor === node.nodeId}
                            busyLabel="Creating..."
                            onClick={() => void createKey(node)}
                        >
                            Create key on {node.nodeName}
                        </BusyButton>
                        <Button type="button" size="sm" variant="ghost" onClick={() => { setImportFor(node); setImportValue(''); }}>
                            Import key
                        </Button>
                    </div>
                )}
            </li>
        );
    };

    return (
        <>
            <SheetSection title="Environment files" meta={encrypted ? `${delivery.encryptedFiles.length} encrypted` : undefined}>
                <ul data-testid="blueprint-env-nodes">{placed.map(nodeRow)}</ul>
                {left.length > 0 && (
                    <div className="mt-3 space-y-1.5">
                        <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">Left behind</p>
                        <ul data-testid="blueprint-env-left">{left.map(nodeRow)}</ul>
                    </div>
                )}
            </SheetSection>

            <Modal open={importFor !== null} onOpenChange={(open) => { if (!open && !importing) setImportFor(null); }}>
                <ModalHeader kicker={`BLUEPRINT KEY · ${importFor?.nodeName ?? ''}`} title="Import key" />
                <ModalBody>
                    <div className="space-y-2">
                        <Label htmlFor="blueprint-key-import" className="font-mono text-[10px] uppercase tracking-[0.18em]">Age key</Label>
                        <Textarea
                            id="blueprint-key-import"
                            className="min-h-0 font-mono text-[11px] md:text-[11px]"
                            rows={3}
                            placeholder="AGE-SECRET-KEY-1..."
                            value={importValue}
                            onChange={(e) => setImportValue(e.target.value)}
                            disabled={importing}
                        />
                        <p className="text-xs text-stat-subtitle">
                            The key is sent to the node, so Sencho refuses unless the node is reached over HTTPS or a Pilot tunnel that connects over HTTPS. Creating a key on the node sends nothing secret.
                        </p>
                    </div>
                </ModalBody>
                <ModalFooter
                    hint="SENT TO"
                    hintAccent={importFor?.nodeName}
                    secondary={<Button type="button" variant="outline" size="sm" disabled={importing} onClick={() => setImportFor(null)}>Cancel</Button>}
                    primary={(
                        <BusyButton size="sm" pending={importing} busyLabel="Importing..." disabled={!importValue.trim()} onClick={() => void confirmImport()}>
                            Import key
                        </BusyButton>
                    )}
                />
            </Modal>

            <ConfirmModal
                open={removeTarget !== null}
                onOpenChange={(open) => { if (!open) setRemoveTarget(null); }}
                variant="destructive"
                kicker={`BLUEPRINT KEY · ${removeTarget?.node.nodeName ?? ''}`}
                title="Remove key"
                confirmLabel="Remove key"
                busyConfirmLabel="Removing..."
                confirming={removing}
                onConfirm={() => confirmRemove()}
            >
                <p className="text-sm text-stat-subtitle">
                    {removeTarget && removeKeyConsequence(delivery, removeTarget.node, removeTarget.key)}
                </p>
            </ConfirmModal>

            <ConfirmModal
                open={pinTarget !== null}
                onOpenChange={(open) => { if (!open) setPinTarget(null); }}
                kicker={`BLUEPRINT KEY · ${pinTarget?.node.nodeName ?? ''}`}
                title="Use key for this Blueprint"
                confirmLabel="Use key here"
                busyConfirmLabel="Moving..."
                confirming={pinning}
                onConfirm={() => confirmPin()}
            >
                <p className="text-sm text-stat-subtitle">
                    {pinTarget && `${pinTarget.key.recipient} on ${pinTarget.node.nodeName} will open this Blueprint's files and stops opening files for the Blueprint it is pinned to now. The move is recorded in the audit log.`}
                </p>
            </ConfirmModal>
        </>
    );
}

function removeKeyConsequence(delivery: BlueprintEnvDelivery, node: NodeEnvDelivery, key: NodeKey): string {
    const lost = filesLosingDecryption(delivery.encryptedFiles, node.keys, key);
    if (lost.length === 0) return `No encrypted file of this Blueprint needs this key on ${node.nodeName}.`;
    return `${lost.join(', ')} will no longer decrypt on ${node.nodeName}, so its next rollout there is refused until another key opens ${lost.length === 1 ? 'it' : 'them'}.`;
}
