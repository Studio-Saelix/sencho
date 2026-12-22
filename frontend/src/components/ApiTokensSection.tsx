import { useState, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Combobox } from '@/components/ui/combobox';
import { ConfirmModal } from '@/components/ui/modal';
import { TogglePill } from '@/components/ui/toggle-pill';
import { toast } from '@/components/ui/toast-store';
import { apiFetch } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { CapabilityGate } from './CapabilityGate';
import { Zap, Plus, Copy, Trash2, CheckCircle, RefreshCw, Clock, AlertTriangle } from 'lucide-react';
import { SettingsPrimaryButton } from './settings/SettingsActions';
import { SettingsCallout } from './settings/SettingsCallout';
import { useMastheadStats } from './settings/MastheadStatsContext';

interface ApiTokenListItem {
    id: number;
    name: string;
    scope: string;
    created_at: number;
    last_used_at: number | null;
    expires_at: number | null;
    revoked_at: number | null;
    /**
     * Explicit grant that lets a Full Admin token act on a capable remote node.
     * Missing on older instances reads as off, which is the safe default.
     */
    node_administration?: boolean;
}

interface NodeAdministrationState {
    id: number;
    name: string;
    scope: string;
    node_administration: boolean;
}

const SCOPE_LABELS: Record<string, string> = {
    'read-only': 'Read Only',
    'deploy-only': 'Deploy Only',
    'full-admin': 'Full Admin',
    'observe-only': 'Observe Only',
};

const SCOPE_BADGE_VARIANT: Record<string, 'default' | 'secondary' | 'destructive'> = {
    'read-only': 'default',
    'deploy-only': 'secondary',
    'full-admin': 'destructive',
    'observe-only': 'default',
};

/**
 * Scopes whose token must expire. Observe Only is handed to an AI client, so it
 * carries a required expiry; every other scope keeps the optional one.
 */
const SCOPE_REQUIRES_EXPIRY = new Set(['observe-only']);
const OBSERVE_ONLY_DEFAULT_EXPIRY_DAYS = 90;

function formatDate(ts: number): string {
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatRelative(ts: number): string {
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    return formatDate(ts);
}

/**
 * The plain-words warning shown before the grant is enabled. It names what the
 * token gains, the instance-local surfaces it still cannot reach, and the
 * recovery boundary it does not change while the grant is off.
 */
const NODE_ADMIN_ENABLE_WARNING = [
    'will be able to administer remote nodes on a capable node: change settings, run maintenance and read diagnostics, within the operator session boundary.',
    'It does not cover restore, exports or security policy, including restoring a point, overwriting a volume, retention, the recovery backup download, stack file content and downloads, the audit-log export, cloud backup download/upload/config/import/recover/delete, and every security policy write. All of these stay person-session-only and refuse an API token even with this grant.',
    'The Trivy auto-update switch is part of security policy; installing, updating or removing the scanner binary is separate scanner management. Both stay person-session-only and neither is covered by this grant.',
    'It still cannot manage users, API tokens, secrets, host bootstrap or signing-key rotation. Browsing recovery metadata and point paths stays readable without this grant.',
];

const NODE_ADMIN_REASON = 'Only a Full Admin token can administer nodes.';

interface ApiErrorBody {
    error?: unknown;
    code?: unknown;
}

/**
 * Turn the grant endpoint's refusal into the message the admin sees. The server
 * message wins when it exists, then the named 400 and 403 cases, so a refusal
 * always says what happened and that nothing changed.
 */
async function describeNodeAdministrationError(res: Response, enabling: boolean): Promise<string> {
    const body = await res.json().catch(() => null) as ApiErrorBody | null;
    if (typeof body?.error === 'string' && body.error.trim()) return body.error;
    if (res.status === 403) {
        return 'You need an administrator session on this instance to change node administration. Nothing changed.';
    }
    if (res.status === 400 && body?.code === 'CONFIRMATION_REQUIRED') {
        return 'Enabling node administration requires an explicit confirmation. Nothing changed.';
    }
    if (res.status === 404) return 'API token not found. Nothing changed.';
    return enabling
        ? 'Failed to enable node administration. Nothing changed.'
        : 'Failed to clear node administration. Nothing changed.';
}

export function ApiTokensSection() {
    const [tokens, setTokens] = useState<ApiTokenListItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [creating, setCreating] = useState(false);
    const [showForm, setShowForm] = useState(false);
    const [newToken, setNewToken] = useState<{ id: number; token: string } | null>(null);
    const [revokeTarget, setRevokeTarget] = useState<ApiTokenListItem | null>(null);
    const [loadError, setLoadError] = useState(false);
    const [nodeAdminTarget, setNodeAdminTarget] = useState<ApiTokenListItem | null>(null);
    const [clearNodeAdminTarget, setClearNodeAdminTarget] = useState<ApiTokenListItem | null>(null);
    const [nodeAdminPending, setNodeAdminPending] = useState(false);
    const lastNodeAdminControlId = useRef<number | null>(null);

    const [formName, setFormName] = useState('');
    const [formScope, setFormScope] = useState('read-only');
    const [formExpiry, setFormExpiry] = useState<number | null>(null);
    const expiryRequired = SCOPE_REQUIRES_EXPIRY.has(formScope);

    const handleScopeChange = (scope: string) => {
        setFormScope(scope);
        // A required-expiry scope cannot fall back to "no expiration"; choosing
        // it also sets the default so a create click cannot send null.
        if (SCOPE_REQUIRES_EXPIRY.has(scope)) {
            setFormExpiry(current => current ?? OBSERVE_ONLY_DEFAULT_EXPIRY_DAYS);
        }
    };

    const fetchTokens = async () => {
        try {
            const res = await apiFetch('/api-tokens', { localOnly: true });
            if (res.ok) {
                const data: ApiTokenListItem[] = await res.json();
                setTokens(data.filter(t => !t.revoked_at));
                setLoadError(false);
            } else {
                const err = await res.json().catch(() => ({}));
                setLoadError(true);
                toast.error(err?.error || err?.message || 'Failed to load API tokens.');
            }
        } catch {
            setLoadError(true);
            toast.error('Failed to load API tokens.');
        } finally { setLoading(false); }
    };

    // eslint-disable-next-line react-hooks/set-state-in-effect
    useEffect(() => { fetchTokens(); }, []);

    const handleCreate = async () => {
        if (!formName.trim()) {
            toast.error('Token name is required.');
            return;
        }
        setCreating(true);
        try {
            const res = await apiFetch('/api-tokens', {
                method: 'POST',
                localOnly: true,
                body: JSON.stringify({ name: formName.trim(), scope: formScope, expires_in: formExpiry }),
            });
            if (res.ok) {
                const data = await res.json();
                setNewToken({ id: data.id, token: data.token });
                setShowForm(false);
                setFormName('');
                setFormScope('read-only');
                setFormExpiry(null);
                fetchTokens();
                toast.success('API token created.');
            } else {
                const err = await res.json().catch(() => ({}));
                toast.error(err?.error || err?.message || 'Failed to create token.');
            }
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : 'Network error.';
            toast.error(message);
        } finally { setCreating(false); }
    };

    const handleRevoke = async (id: number) => {
        try {
            const res = await apiFetch(`/api-tokens/${id}`, { method: 'DELETE', localOnly: true });
            if (res.ok) {
                toast.success('API token revoked.');
                fetchTokens();
            } else {
                const err = await res.json().catch(() => ({}));
                toast.error(err?.error || err?.message || 'Failed to revoke token.');
            }
        } catch { toast.error('Network error.'); }
    };

    /**
     * Change the node-administration grant and reflect only what the server
     * confirmed. A failed response leaves the row exactly as it was, so a
     * refused or unreachable request can never look like a granted authority.
     */
    const setNodeAdministration = async (token: ApiTokenListItem, enable: boolean): Promise<boolean> => {
        setNodeAdminPending(true);
        try {
            const res = await apiFetch(`/api-tokens/${token.id}/node-administration`, {
                method: 'PATCH',
                localOnly: true,
                body: JSON.stringify(
                    enable
                        ? { node_administration: true, confirm: true }
                        : { node_administration: false },
                ),
            });
            if (!res.ok) {
                toast.error(await describeNodeAdministrationError(res, enable));
                return false;
            }
            const data = await res.json().catch(() => null) as NodeAdministrationState | null;
            const next = typeof data?.node_administration === 'boolean' ? data.node_administration : enable;
            setTokens(prev => prev.map(t => (
                t.id === token.id ? { ...t, node_administration: next } : t
            )));
            toast.success(
                next
                    ? `Node administration enabled for ${token.name}.`
                    : `Node administration cleared for ${token.name}.`,
            );
            return true;
        } catch {
            toast.error('Network error. Node administration was not changed.');
            return false;
        } finally {
            setNodeAdminPending(false);
        }
    };

    const handleNodeAdministrationToggle = (token: ApiTokenListItem, next: boolean) => {
        // A non-full-admin token is never eligible; the disabled control and its
        // reason are the explanation, so a stray activation must not open a
        // confirmation the server would refuse.
        if (token.scope !== 'full-admin') return;
        // Remember which row opened the confirmation so Escape and Cancel
        // return focus to its control rather than dropping it on the body.
        lastNodeAdminControlId.current = token.id;
        if (next) setNodeAdminTarget(token);
        else setClearNodeAdminTarget(token);
    };

    const restoreNodeAdminFocus = (event: Event) => {
        event.preventDefault();
        const id = lastNodeAdminControlId.current;
        if (id === null) return;
        document.getElementById(`node-admin-control-${id}`)?.focus();
    };

    const handleEnableNodeAdministration = async () => {
        if (!nodeAdminTarget) return;
        const target = nodeAdminTarget;
        const saved = await setNodeAdministration(target, true);
        if (saved) setNodeAdminTarget(null);
    };

    const handleClearNodeAdministration = async () => {
        if (!clearNodeAdminTarget) return;
        const target = clearNodeAdminTarget;
        const saved = await setNodeAdministration(target, false);
        if (saved) setClearNodeAdminTarget(null);
    };

    const activeTokens = tokens.filter(t => !t.revoked_at).length;
    useMastheadStats(
        loading
            ? null
            : [
                { label: 'TOKENS', value: `${activeTokens}` },
            ],
    );

    const handleCopy = async (text: string, label: string) => {
        try {
            await copyToClipboard(text);
            toast.success(`${label} copied to clipboard.`);
        } catch {
            toast.error('Failed to copy to clipboard.');
        }
    };

    return (
        <CapabilityGate capability="api-tokens" featureName="API Tokens">
            <div className="space-y-6">
                <div className="flex justify-end">
                    <SettingsPrimaryButton size="sm" onClick={() => setShowForm(!showForm)}>
                        <Plus className="w-4 h-4" strokeWidth={1.5} /> Create token
                    </SettingsPrimaryButton>
                </div>

                {/* Create form */}
                {showForm && (
                    <div className="space-y-4 bg-muted/10 p-4 border border-border rounded-xl">
                        <div className="space-y-2">
                            <Label>Name</Label>
                            <Input
                                placeholder="CI deploy pipeline"
                                value={formName}
                                onChange={e => setFormName(e.target.value)}
                                maxLength={100}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label>Permission Scope</Label>
                            <Combobox
                                options={[
                                    { value: 'read-only', label: 'Read Only - GET requests only' },
                                    { value: 'deploy-only', label: 'Deploy Only - read + deploy actions' },
                                    { value: 'full-admin', label: 'Full Admin - unrestricted access' },
                                    { value: 'observe-only', label: 'Observe Only - read-only AI observation endpoints' },
                                ]}
                                value={formScope}
                                onValueChange={handleScopeChange}
                                placeholder="Select scope..."
                            />
                            {expiryRequired && (
                                <p className="text-xs text-muted-foreground">
                                    An Observe Only token must expire. It can reach only the five read-only observation
                                    endpoints, so it is safe to give an AI client.
                                </p>
                            )}
                        </div>
                        <div className="space-y-2">
                            <Label>Expiration</Label>
                            <Combobox
                                options={[
                                    { value: '30', label: '30 days' },
                                    { value: '60', label: '60 days' },
                                    { value: '90', label: '90 days' },
                                    { value: '365', label: '1 year' },
                                    ...(expiryRequired ? [] : [{ value: 'never', label: 'No expiration' }]),
                                ]}
                                value={formExpiry === null ? 'never' : String(formExpiry)}
                                onValueChange={v => setFormExpiry(v === 'never' ? null : Number(v))}
                                placeholder="Select expiration..."
                            />
                        </div>
                        <div className="flex justify-end gap-2 pt-2">
                            <Button variant="outline" size="sm" onClick={() => setShowForm(false)}>Cancel</Button>
                            <SettingsPrimaryButton size="sm" onClick={handleCreate} disabled={creating}>
                                {creating ? <><RefreshCw className="w-4 h-4 animate-spin" />Creating</> : 'Create'}
                            </SettingsPrimaryButton>
                        </div>
                    </div>
                )}

                {/* Token reveal (shown once after creation) */}
                {newToken && (
                    <div className="bg-success-muted border border-success/30 rounded-xl p-4 space-y-3">
                        <div className="flex items-center gap-2 text-sm font-medium text-success">
                            <CheckCircle className="w-4 h-4" /> Token created - copy it now
                        </div>
                        <p className="text-xs text-muted-foreground">This token will not be shown again. Store it securely.</p>
                        <div className="flex items-center gap-2">
                            <code className="flex-1 text-xs font-mono bg-muted px-3 py-2 rounded-lg break-all select-all">{newToken.token}</code>
                            <Button aria-label="Copy token" variant="outline" size="sm" onClick={() => handleCopy(newToken.token, 'Token')}>
                                <Copy className="w-4 h-4" strokeWidth={1.5} />
                            </Button>
                        </div>
                        <Button variant="outline" size="sm" onClick={() => setNewToken(null)}>Dismiss</Button>
                    </div>
                )}

                {/* Loading state */}
                {loading && (
                    <div className="space-y-3">
                        <Skeleton className="h-20 w-full rounded-xl" />
                        <Skeleton className="h-20 w-full rounded-xl" />
                    </div>
                )}

                {/* Empty state */}
                {!loading && !loadError && tokens.length === 0 && !showForm && (
                    <SettingsCallout
                        icon={<Zap className="h-4 w-4" />}
                        title="No API tokens yet"
                        subtitle="Create one to authenticate CI/CD pipelines and scripts."
                    />
                )}

                {/* Load error state */}
                {!loading && loadError && tokens.length === 0 && !showForm && (
                    <SettingsCallout
                        tone="error"
                        icon={<AlertTriangle className="h-4 w-4" />}
                        title="Couldn't load API tokens"
                        subtitle="Check your connection and try again."
                        action={
                            <Button variant="outline" size="sm" onClick={() => { setLoading(true); fetchTokens(); }}>
                                <RefreshCw className="w-4 h-4" strokeWidth={1.5} /> Retry
                            </Button>
                        }
                    />
                )}

                {/* Token list */}
                {!loading && tokens.map(token => (
                    <div key={token.id} className="rounded-lg border border-card-border border-t-card-border-top bg-card text-card-foreground shadow-card-bevel transition-colors hover:border-t-card-border-hover p-4 space-y-3">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2 min-w-0">
                                <Zap className="w-4 h-4 text-muted-foreground shrink-0" />
                                <span className="font-medium text-sm truncate">{token.name}</span>
                                <Badge variant={SCOPE_BADGE_VARIANT[token.scope] || 'default'} className="text-[10px] shrink-0">
                                    {SCOPE_LABELS[token.scope] || token.scope}
                                </Badge>
                                {token.node_administration && (
                                    <Badge variant="warning" size="compact">NODE ADMIN</Badge>
                                )}
                            </div>
                            <Button aria-label={`Revoke token ${token.name}`}
                                variant="ghost"
                                size="sm"
                                className="text-destructive/60 hover:bg-destructive hover:text-destructive-foreground shrink-0"
                                onClick={() => setRevokeTarget(token)}
                            >
                                <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                            </Button>
                        </div>
                        <div className="flex items-center gap-4 text-xs text-muted-foreground tabular-nums">
                            <span className="flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                Created {formatDate(token.created_at)}
                            </span>
                            <span>
                                Last used: {token.last_used_at ? formatRelative(token.last_used_at) : 'Never'}
                            </span>
                            {token.expires_at && (
                                <span className={token.expires_at < Date.now() ? 'text-destructive' : ''}>
                                    {token.expires_at < Date.now() ? 'Expired' : `Expires ${formatDate(token.expires_at)}`}
                                </span>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-card-border/60 pt-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">
                                    Node administration
                                </span>
                                <TogglePill
                                    id={`node-admin-control-${token.id}`}
                                    checked={!!token.node_administration}
                                    disabled={token.scope !== 'full-admin'}
                                    onChange={(next) => handleNodeAdministrationToggle(token, next)}
                                    aria-label={`Node administration for ${token.name}`}
                                    aria-describedby={token.scope !== 'full-admin' ? `node-admin-reason-${token.id}` : undefined}
                                    className="min-h-11 touch-manipulation"
                                />
                            </div>
                            {token.scope !== 'full-admin' && (
                                <p id={`node-admin-reason-${token.id}`} className="text-xs text-stat-subtitle">
                                    {NODE_ADMIN_REASON} This token is {SCOPE_LABELS[token.scope] || token.scope}.
                                </p>
                            )}
                        </div>
                    </div>
                ))}

                <ConfirmModal
                    open={revokeTarget !== null}
                    onOpenChange={(open) => { if (!open) setRevokeTarget(null); }}
                    variant="destructive"
                    kicker="API TOKEN · REVOKE · IRREVERSIBLE"
                    title="Revoke API token"
                    confirmLabel="Revoke"
                    onConfirm={() => {
                        if (revokeTarget) {
                            const id = revokeTarget.id;
                            setRevokeTarget(null);
                            handleRevoke(id);
                        }
                    }}
                >
                    <p className="text-sm text-stat-subtitle">
                        Invalidates <span className="font-medium text-stat-value">{revokeTarget?.name}</span> immediately. Any pipelines or scripts using this token will stop working.
                    </p>
                </ConfirmModal>

                <ConfirmModal
                    open={nodeAdminTarget !== null}
                    onOpenChange={(open) => { if (!open) setNodeAdminTarget(null); }}
                    size="md"
                    kicker="API TOKEN · NODE ADMINISTRATION"
                    title="Enable node administration"
                    description="Grant this Full Admin token remote node administration on a capable node."
                    confirmLabel="Enable node administration"
                    busyConfirmLabel="Enabling"
                    confirming={nodeAdminPending}
                    hint={nodeAdminTarget ? `TOKEN ${nodeAdminTarget.id}` : undefined}
                    onConfirm={handleEnableNodeAdministration}
                    onCloseAutoFocus={restoreNodeAdminFocus}
                >
                    <div className="space-y-3">
                        <p className="text-sm text-stat-subtitle">
                            <span className="font-medium text-stat-value">{nodeAdminTarget?.name}</span>{' '}
                            {NODE_ADMIN_ENABLE_WARNING[0]}
                        </p>
                        <p className="text-sm text-stat-subtitle">{NODE_ADMIN_ENABLE_WARNING[1]}</p>
                        <p className="text-sm text-stat-subtitle">{NODE_ADMIN_ENABLE_WARNING[2]}</p>
                        <p className="text-sm text-stat-subtitle">{NODE_ADMIN_ENABLE_WARNING[3]}</p>
                    </div>
                </ConfirmModal>

                <ConfirmModal
                    open={clearNodeAdminTarget !== null}
                    onOpenChange={(open) => { if (!open) setClearNodeAdminTarget(null); }}
                    size="md"
                    kicker="API TOKEN · CLEAR NODE ADMINISTRATION"
                    title="Clear node administration"
                    description="Remove remote node administration from this token."
                    confirmLabel="Clear grant"
                    busyConfirmLabel="Clearing"
                    confirming={nodeAdminPending}
                    hint={clearNodeAdminTarget ? `TOKEN ${clearNodeAdminTarget.id}` : undefined}
                    onConfirm={handleClearNodeAdministration}
                    onCloseAutoFocus={restoreNodeAdminFocus}
                >
                    <p className="text-sm text-stat-subtitle">
                        Removes remote administration from <span className="font-medium text-stat-value">{clearNodeAdminTarget?.name}</span> on the next request. It keeps its Full Admin scope on this instance and can no longer change settings, run maintenance or read diagnostics on a remote node.
                    </p>
                    <p className="text-xs text-stat-subtitle">
                        Restore and security policy writes were never part of the grant, so they stay person-session-only. Browsing recovery metadata stays readable.
                    </p>
                </ConfirmModal>
            </div>
        </CapabilityGate>
    );
}
