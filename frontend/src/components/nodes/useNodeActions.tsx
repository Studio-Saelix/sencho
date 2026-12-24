import { useCallback, useState, type ReactNode } from 'react';
import { Check, Copy, AlertTriangle, Globe, Monitor, RefreshCw } from 'lucide-react';
import { useNodes, type Node, type NodeMode } from '@/context/NodeContext';
import { apiFetch } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import type { GitOpsRevisionsCarrier } from '@/types/gitops';
import { toast } from '@/components/ui/toast-store';
import { Modal, ModalHeader, ModalBody, ModalFooter, ConfirmModal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Combobox } from '@/components/ui/combobox';
import { SettingsPrimaryButton } from '@/components/settings/SettingsActions';
import { formatTimeUntil } from '@/lib/relativeTime';
import { isSameNodeAddress } from '@/lib/nodeAddress';
import { hitTarget } from '@/lib/hit-target';

export interface NodeTestInfo {
  serverVersion?: string;
  senchoVersion?: string;
  os?: string;
  architecture?: string;
  containers?: number;
  images?: number;
  cpus?: number;
}

interface PilotEnrollment {
  token: string;
  expiresAt: number;
  composeYaml: string;
  caPem?: string;
}

const PILOT_AGENT_START_COMMAND = 'docker compose up -d';
const PILOT_CA_HOST_FILE = 'sencho-hub-ca.pem';

interface NodeFormData {
  name: string;
  type: 'local' | 'remote';
  mode: NodeMode;
  api_url: string;
  api_token: string;
  compose_dir: string;
  is_default: boolean;
}

const DEFAULT_COMPOSE_DIR = '/app/compose';
const DEFAULT_PILOT_COMPOSE_DIR = '/opt/docker/sencho';

function defaultComposeDir(type: NodeFormData['type'], mode: NodeMode): string {
  return type === 'remote' && mode === 'pilot_agent'
    ? DEFAULT_PILOT_COMPOSE_DIR
    : DEFAULT_COMPOSE_DIR;
}

const defaultFormData: NodeFormData = {
  name: '',
  type: 'remote',
  mode: 'pilot_agent',
  api_url: '',
  api_token: '',
  compose_dir: DEFAULT_PILOT_COMPOSE_DIR,
  is_default: false,
};

interface UseNodeActionsOptions {
  onNodeChange?: () => void;
  onTestResult?: (result: { nodeId: number; info: NodeTestInfo }) => void;
}

interface UseNodeActionsReturn {
  openCreate: () => void;
  openEdit: (node: Node) => void;
  openDelete: (node: Node) => void;
  NodeActionModals: ReactNode;
}

async function runConnectionTest(
  nodeId: number,
  nodeName: string,
  onTestResult?: (result: { nodeId: number; info: NodeTestInfo }) => void,
): Promise<void> {
  try {
    const res = await apiFetch(`/nodes/${nodeId}/test`, { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      toast.success(`Connected to "${nodeName}" successfully`);
      onTestResult?.({ nodeId, info: data.info });
    } else {
      toast.warning(`Node saved, but connection test failed: ${data.error}`);
    }
  } catch (err) {
    // Node is saved; the test result is supplementary. Log so connectivity issues are debuggable.
    console.warn(`Auto connection test failed for node ${nodeId}:`, err);
  }
}

export function useNodeActions(opts: UseNodeActionsOptions = {}): UseNodeActionsReturn {
  const { onNodeChange, onTestResult } = opts;
  const { nodes, refreshNodes } = useNodes();

  const [createOpen, setCreateOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [formData, setFormData] = useState<NodeFormData>(defaultFormData);
  const [editingNodeId, setEditingNodeId] = useState<number | null>(null);
  const [originalEditValues, setOriginalEditValues] = useState<{ api_url: string; api_token: string } | null>(null);
  const [deletingNode, setDeletingNode] = useState<Node | null>(null);

  const [activeEnrollment, setActiveEnrollment] = useState<{ nodeId: number; nodeName: string; enrollment: PilotEnrollment } | null>(null);
  const [enrollmentCopied, setEnrollmentCopied] = useState(false);
  const [caCopied, setCaCopied] = useState(false);

  const refresh = useCallback(async () => {
    await refreshNodes();
    onNodeChange?.();
  }, [refreshNodes, onNodeChange]);

  const handleCreate = async () => {
    try {
      const res = await apiFetch('/nodes', {
        method: 'POST',
        body: JSON.stringify(formData),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to create node');
      }
      const body = await res.json();
      const newNodeId: number | undefined = body.id;
      const enrollment: PilotEnrollment | undefined = body.enrollment;
      toast.success(`Node "${formData.name}" created successfully`);

      const isPilot = formData.type === 'remote' && formData.mode === 'pilot_agent';
      if (isPilot && newNodeId && enrollment) {
        setActiveEnrollment({ nodeId: newNodeId, nodeName: formData.name, enrollment });
      } else {
        setCreateOpen(false);
        setFormData(defaultFormData);
      }

      const isProxy = formData.type === 'remote' && formData.mode === 'proxy';
      if (newNodeId && isProxy) {
        await runConnectionTest(newNodeId, formData.name, onTestResult);
      }

      await refresh();
    } catch (error) {
      toast.error((error as Error).message || 'Failed to create node');
    }
  };

  const handleEdit = async () => {
    if (editingNodeId === null) return;
    try {
      // A blank token means "keep the existing credential": the stored token is
      // never sent to the browser, so an untouched field must not overwrite it.
      // Only a non-empty value rotates the token on the backend.
      const { api_token, ...rest } = formData;
      const payload = api_token.trim() ? formData : rest;
      const res = await apiFetch(`/nodes/${editingNodeId}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to update node');
      }
      toast.success(`Node "${formData.name}" updated`);

      const isProxy = formData.type === 'remote' && formData.mode === 'proxy';
      const connectionFieldsChanged = originalEditValues !== null && (
        formData.api_url !== originalEditValues.api_url ||
        formData.api_token !== originalEditValues.api_token
      );
      const savedNodeId = editingNodeId;
      const savedName = formData.name;

      setEditOpen(false);
      setEditingNodeId(null);
      setOriginalEditValues(null);
      setFormData(defaultFormData);

      if (isProxy && connectionFieldsChanged) {
        await runConnectionTest(savedNodeId, savedName, onTestResult);
      }

      await refresh();
    } catch (error) {
      toast.error((error as Error).message || 'Failed to update node');
    }
  };

  const handleDelete = async () => {
    if (!deletingNode) return;
    try {
      const res = await apiFetch(`/nodes/${deletingNode.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to delete node');
      }
      // The delete has already committed, so nothing about reading this body may
      // be able to report it as a failure. Report the count only when there is
      // one: an empty list means both "nothing moved" and "the projection
      // faulted after the delete committed", so it can never be reported as the
      // former.
      const body = (await res.json().catch(() => null)) as GitOpsRevisionsCarrier | null;
      const moved = body?.gitopsRevisions?.length ?? 0;
      toast.success(moved > 0
        ? `Node "${deletingNode.name}" deleted. ${moved} blueprint${moved === 1 ? '' : 's'} re-placed.`
        : `Node "${deletingNode.name}" deleted`);
      await refresh();
    } catch (error) {
      toast.error((error as Error).message || 'Failed to delete node');
    } finally {
      setDeleteOpen(false);
      setDeletingNode(null);
    }
  };

  const regenerateEnrollment = async (node: Node) => {
    try {
      const res = await apiFetch(`/nodes/${node.id}/pilot/enroll`, { method: 'POST', localOnly: true });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to regenerate enrollment');
      }
      const { enrollment } = (await res.json()) as { enrollment: PilotEnrollment };
      setActiveEnrollment({ nodeId: node.id, nodeName: node.name, enrollment });
      toast.success('New enrollment token generated');
    } catch (error) {
      toast.error((error as Error).message || 'Failed to regenerate enrollment');
    }
  };

  const copyEnrollment = async () => {
    if (!activeEnrollment) return;
    try {
      await copyToClipboard(activeEnrollment.enrollment.composeYaml);
      setEnrollmentCopied(true);
      toast.success('Compose file copied to clipboard');
      setTimeout(() => setEnrollmentCopied(false), 2000);
    } catch {
      toast.error('Could not copy automatically. Please select and copy the compose file manually.');
    }
  };

  const copyCaFile = async () => {
    const caPem = activeEnrollment?.enrollment.caPem;
    if (!caPem) return;
    try {
      await copyToClipboard(caPem);
      setCaCopied(true);
      toast.success('CA file copied to clipboard');
      setTimeout(() => setCaCopied(false), 2000);
    } catch {
      toast.error('Could not copy automatically. Please select and copy the CA file manually.');
    }
  };

  const openCreate = useCallback(() => {
    setFormData(defaultFormData);
    setCreateOpen(true);
  }, []);

  const openEdit = useCallback((node: Node) => {
    // The stored api_token is never returned to the browser, so the token field
    // always opens blank. A blank value on save keeps the existing credential;
    // typing a new value rotates it.
    setFormData({
      name: node.name,
      type: node.type,
      mode: (node.mode === 'pilot_agent' ? 'pilot_agent' : 'proxy'),
      api_url: node.api_url || '',
      api_token: '',
      compose_dir: node.compose_dir,
      is_default: node.is_default,
    });
    setOriginalEditValues({
      api_url: node.api_url || '',
      api_token: '',
    });
    setEditingNodeId(node.id);
    setEditOpen(true);
  }, []);

  const openDelete = useCallback((node: Node) => {
    setDeletingNode(node);
    setDeleteOpen(true);
  }, []);

  const editingNode = editingNodeId !== null ? nodes.find((node) => node.id === editingNodeId) ?? null : null;
  const isPilotForm = formData.type === 'remote' && formData.mode === 'pilot_agent';
  // A connected Pilot's Compose directory is a deployed bind mount. Changing it
  // through an ordinary save would leave the running agent on the old path, so
  // the field is locked and the change is a separate relocation operation.
  const composeDirLocked = (isEdit: boolean) => isEdit && isPilotForm && editingNode?.pilot_last_seen != null;
  const pilotNeverConnected = (isEdit: boolean) => isEdit && isPilotForm && editingNode !== null && editingNode.pilot_last_seen == null;
  // The saved token is kept for the address it was entered for, so a new address
  // is saved only together with its token.
  const addressChanged = originalEditValues !== null
    && formData.type === 'remote'
    && formData.mode === 'proxy'
    && formData.api_url !== ''
    && !isSameNodeAddress(formData.api_url, originalEditValues.api_url);

  const renderFormFields = (isEdit: boolean) => (
    <div className="space-y-4 py-4">
      <div className="space-y-2">
        <Label htmlFor="node-name">Name</Label>
        <Input
          id="node-name"
          placeholder="e.g., Production VPS"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="node-type">Type</Label>
        {isEdit ? (
          <div className="flex items-center gap-2 h-9 px-3 rounded-md border border-input bg-muted/50">
            {formData.type === 'local' ? (
              <><Monitor className="w-4 h-4 text-muted-foreground" /><span className="text-sm text-muted-foreground">Local</span></>
            ) : (
              <><Globe className="w-4 h-4 text-muted-foreground" /><span className="text-sm text-muted-foreground">Remote</span></>
            )}
          </div>
        ) : (
          <Select
            value={formData.type}
            onValueChange={(val) => {
              const type = val as NodeFormData['type'];
              const currentDefault = defaultComposeDir(formData.type, formData.mode);
              setFormData({
                ...formData,
                type,
                api_url: '',
                api_token: '',
                compose_dir: formData.compose_dir === currentDefault
                  ? defaultComposeDir(type, formData.mode)
                  : formData.compose_dir,
              });
            }}
          >
            <SelectTrigger id="node-type">
              <SelectValue placeholder="Select type" />
            </SelectTrigger>
            <SelectContent>
              {!nodes.some(n => n.type === 'local') && (
                <SelectItem value="local">
                  <div className="flex items-center gap-2">
                    <Monitor className="w-4 h-4" />
                    Local - Docker socket on this machine
                  </div>
                </SelectItem>
              )}
              <SelectItem value="remote">
                <div className="flex items-center gap-2">
                  <Globe className="w-4 h-4" />
                  Remote - another Sencho instance
                </div>
              </SelectItem>
            </SelectContent>
          </Select>
        )}
        {isEdit && (
          <p className="text-xs text-muted-foreground">Node type cannot be changed after creation.</p>
        )}
      </div>

      {formData.type === 'remote' && (
        <div className="space-y-2">
          <Label htmlFor="node-mode">Mode</Label>
          <Combobox
            id="node-mode"
            value={formData.mode}
            onValueChange={(val) => {
              const mode = val as NodeMode;
              const currentDefault = defaultComposeDir(formData.type, formData.mode);
              setFormData({
                ...formData,
                mode,
                api_url: '',
                api_token: '',
                compose_dir: formData.compose_dir === currentDefault
                  ? defaultComposeDir(formData.type, mode)
                  : formData.compose_dir,
              });
            }}
            options={[
              { value: 'pilot_agent', label: 'Pilot Agent - outbound tunnel from remote host' },
              { value: 'proxy', label: 'Distributed API Proxy - primary dials the remote' },
            ]}
          />
          <p className="text-xs text-muted-foreground">
            Pilot Agent requires only outbound HTTPS from the remote host. Distributed API Proxy requires the remote host to expose an inbound port. Sencho Mesh works with both modes.
          </p>
        </div>
      )}

      {formData.type === 'remote' && formData.mode === 'proxy' && (
        <>
          <div className="space-y-2">
            <Label htmlFor="node-api-url">Sencho API URL</Label>
            <Input
              id="node-api-url"
              placeholder="http://192.168.1.50:1852"
              value={formData.api_url}
              onChange={(e) => setFormData({ ...formData, api_url: e.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              The base URL of the Sencho instance running on the remote machine.
            </p>
            {formData.api_url.startsWith('http://') && (
              <div className="rounded-xl border border-warning/30 bg-warning/5 p-3 mt-2">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" strokeWidth={1.5} />
                  <p className="text-xs text-warning">
                    This URL uses plain HTTP. If this node is reachable over the public internet, use HTTPS
                    or a VPN to prevent token interception. HTTP is fine for private networks (LAN, VPN, VPC).
                  </p>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="node-api-token">API Token</Label>
            <Input
              id="node-api-token"
              type="password"
              required={isEdit && addressChanged}
              aria-describedby="node-api-token-help"
              placeholder={isEdit
                ? addressChanged ? 'Paste the token for the new address' : 'Leave blank to keep the current token'
                : 'Paste token from remote Sencho → Settings → Nodes → Generate Token'}
              value={formData.api_token}
              onChange={(e) => setFormData({ ...formData, api_token: e.target.value })}
            />
            <p
              id="node-api-token-help"
              className={`text-xs ${isEdit && addressChanged ? 'text-warning' : 'text-muted-foreground'}`}
            >
              {isEdit ? (
                addressChanged
                  ? 'The API URL changed, so enter the API token again. The saved token is only used with the address it was entered for.'
                  : 'Leave blank to keep the existing token. Paste a new one only to rotate it.'
              ) : (
                <>Generate this token on the <strong>remote</strong> Sencho instance using the "Generate Node Token" button in its Settings → Nodes panel.</>
              )}
            </p>
          </div>
        </>
      )}

      <div className="space-y-2">
        <Label htmlFor="node-compose-dir">Compose Directory</Label>
        <Input
          id="node-compose-dir"
          placeholder={defaultComposeDir(formData.type, formData.mode)}
          value={formData.compose_dir}
          onChange={(e) => setFormData({ ...formData, compose_dir: e.target.value })}
          disabled={composeDirLocked(isEdit)}
        />
        <p className="text-xs text-muted-foreground">
          {composeDirLocked(isEdit)
            ? 'Compose directory is fixed after the Pilot connects. Moving it is a separate relocation operation.'
            : isPilotForm
              ? 'Absolute host path for compose stacks. The generated agent mounts this same path inside the container.'
              : 'The root directory where compose stack folders live on this node.'}
        </p>
        {pilotNeverConnected(isEdit) && (
          <p className="text-xs text-warning">
            This Pilot has not connected yet. Changing the directory here does not move an already deployed agent; regenerate its enrollment token after saving.
          </p>
        )}
      </div>
    </div>
  );

  const NodeActionModals = (
    <>
      <Modal
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (open) setFormData(defaultFormData);
        }}
        size="lg"
      >
        <ModalHeader
          kicker={formData.type === 'local' ? 'NODES · ADD LOCAL' : 'NODES · ADD REMOTE'}
          title={formData.type === 'local' ? 'Add local node' : 'Add remote node'}
          description="Register a Sencho node so you can manage it from this console."
        />
        <ModalBody>{renderFormFields(false)}</ModalBody>
        <ModalFooter
          secondary={
            <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>Cancel</Button>
          }
          primary={
            <SettingsPrimaryButton
              size="sm"
              onClick={handleCreate}
              disabled={
                !formData.name ||
                (formData.type === 'remote' && formData.mode === 'proxy' && (!formData.api_url || !formData.api_token))
              }
            >
              Add node
            </SettingsPrimaryButton>
          }
        />
      </Modal>

      <Modal
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) {
            setEditingNodeId(null);
            setOriginalEditValues(null);
          }
        }}
        size="lg"
      >
        <ModalHeader kicker="NODES · EDIT" title="Edit node" description="Update the connection details for this node." />
        <ModalBody>
          {renderFormFields(true)}
          {formData.type === 'remote' && formData.mode === 'pilot_agent' && editingNodeId !== null && (
            <div className="rounded-md border border-card-border bg-card/50 p-3 space-y-2">
              <p className="text-xs text-muted-foreground">
                Re-enroll the agent if the container was lost or the enrollment token expired. The previous tunnel is disconnected automatically.
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const node = nodes.find((n) => n.id === editingNodeId);
                  if (node) regenerateEnrollment(node);
                }}
                className="gap-1"
              >
                <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
                Regenerate enrollment token
              </Button>
            </div>
          )}
        </ModalBody>
        <ModalFooter
          secondary={
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setEditOpen(false);
                setEditingNodeId(null);
                setOriginalEditValues(null);
              }}
            >
              Cancel
            </Button>
          }
          primary={
            <Button
              size="sm"
              onClick={handleEdit}
              disabled={
                !formData.name ||
                (formData.type === 'remote' && formData.mode === 'proxy' && !formData.api_url) ||
                (addressChanged && !formData.api_token.trim())
              }
            >
              Save changes
            </Button>
          }
        />
      </Modal>

      <Modal
        open={activeEnrollment !== null}
        onOpenChange={(open) => {
          if (!open) {
            setActiveEnrollment(null);
            setEnrollmentCopied(false);
            setCaCopied(false);
            setCreateOpen(false);
            setFormData(defaultFormData);
          }
        }}
        size="xl"
      >
        <ModalHeader
          kicker="NODES · PILOT ENROLLMENT"
          title="Enroll the pilot agent"
          description="Save the compose file on the remote host, then bring up the pilot agent."
        />
        <ModalBody>
          {activeEnrollment && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Deploy the pilot agent on <strong>{activeEnrollment.nodeName}</strong> with the Compose file below. The token is valid for 15 minutes and can only be used once.
              </p>

              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground/80">Step 1: save the file as <code className="font-mono text-[0.7rem] px-1 py-0.5 rounded bg-muted">compose.yaml</code></p>
                <div className="rounded-md border border-card-border bg-muted/50 p-3">
                  <pre className="text-xs font-mono whitespace-pre overflow-x-auto text-foreground/90">{activeEnrollment.enrollment.composeYaml}</pre>
                </div>
              </div>

              {activeEnrollment.enrollment.caPem && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-foreground/80">
                    Step 1b: save the hub CA as <code className="font-mono text-[0.7rem] px-1 py-0.5 rounded bg-muted">{PILOT_CA_HOST_FILE}</code> next to the compose file
                  </p>
                  <div className="rounded-md border border-card-border bg-muted/50 p-3">
                    <pre className="text-xs font-mono whitespace-pre overflow-x-auto text-foreground/90">{activeEnrollment.enrollment.caPem}</pre>
                  </div>
                  <div className="flex justify-end">
                    <Button size="sm" variant="outline" className="gap-1" onClick={copyCaFile}>
                      {caCopied ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
                      {caCopied ? 'Copied' : 'Copy CA file'}
                    </Button>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground/80">Step 2: start the agent on the remote host</p>
                <div className="rounded-md border border-card-border bg-muted/50 p-3 flex items-center justify-between gap-2">
                  <code className="text-xs font-mono text-foreground/90">{PILOT_AGENT_START_COMMAND}</code>
                  <button
                    className={hitTarget('extend', 'text-muted-foreground hover:text-foreground transition-colors shrink-0')}
                    onClick={async () => {
                      try {
                        await copyToClipboard(PILOT_AGENT_START_COMMAND);
                        toast.success('Command copied to clipboard');
                      } catch {
                        toast.error('Copy failed.');
                      }
                    }}
                    aria-label="Copy start command"
                  >
                    <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between">
                <p className="text-xs text-muted-foreground">
                  Expires <span className="font-mono tabular-nums">{formatTimeUntil(activeEnrollment.enrollment.expiresAt)}</span> from now.
                </p>
                <Button size="sm" variant="outline" className="gap-1" onClick={copyEnrollment}>
                  {enrollmentCopied ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
                  {enrollmentCopied ? 'Copied' : 'Copy compose file'}
                </Button>
              </div>
            </div>
          )}
        </ModalBody>
        <ModalFooter
          primary={
            <Button
              size="sm"
              onClick={() => {
                setActiveEnrollment(null);
                setEnrollmentCopied(false);
                setCreateOpen(false);
                setEditOpen(false);
                setFormData(defaultFormData);
              }}
            >
              Done
            </Button>
          }
        />
      </Modal>

      <ConfirmModal
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        variant="destructive"
        kicker="NODES · DELETE · IRREVERSIBLE"
        title="Delete node"
        confirmLabel="Delete"
        onConfirm={handleDelete}
      >
        {deletingNode?.type === 'local' ? (
          <p className="text-sm text-stat-subtitle">
            Deleting local node <span className="font-medium text-stat-value">{deletingNode?.name}</span> removes its schedules, labels, dossiers, findings, and other node-scoped data. Containers and compose files on the host are <strong>not</strong> affected. This action cannot be undone.
          </p>
        ) : (
          <p className="text-sm text-stat-subtitle">
            Removes <span className="font-medium text-stat-value">{deletingNode?.name}</span> from this console. The remote instance and its containers are not affected.
          </p>
        )}
      </ConfirmModal>
    </>
  );

  return {
    openCreate,
    openEdit,
    openDelete,
    NodeActionModals,
  };
}
