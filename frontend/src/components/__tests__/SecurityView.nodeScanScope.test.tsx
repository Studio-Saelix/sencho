/**
 * A node scan is authorized on the node it runs on, so a role assigned on that
 * node offers both scan affordances of the Security page, and a role on another
 * node offers neither.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { PostureReason } from '@/types/security';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));

vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({
    activeNode: { id: 2, name: 'edge-2', type: 'remote' },
    hasCapability: () => true,
    activeNodeMeta: { version: '0.98.0', capabilities: [] },
  }),
}));
const grant = { nodeId: 2 };
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    can: (action: string, type?: string, id?: string) =>
      action === 'node:manage' && type === 'node' && id === String(grant.nodeId),
  }),
}));
vi.mock('@/hooks/useImageScan', () => ({ useImageScan: () => ({ scanningRef: null, scanImage: vi.fn() }) }));
vi.mock('@/context/DeployFeedbackContext', () => ({ useDeployFeedback: () => ({ runWithLog: vi.fn() }) }));
vi.mock('@/hooks/useNodeDismissals', () => ({
  useNodeDismissals: () => ({ dismissals: [], dismiss: vi.fn(), restore: vi.fn(), isPending: () => false }),
}));
vi.mock('@/hooks/use-is-mobile', () => ({ useIsMobile: () => false }));
const staleScan: PostureReason = {
  kind: 'stale_scan', count: 1, severity: 'info', label: 'Scans are stale', description: 'x', targetTab: 'images',
};
vi.mock('@/components/security/OverviewTab', () => ({
  OverviewTab: ({ canScan, reasons }: { canScan: boolean; reasons: { verbFor: (r: PostureReason) => { kind: string } | null } }) => (
    <div>
      <div data-testid="can-scan">{String(canScan)}</div>
      <div data-testid="stale-verb">{reasons.verbFor(staleScan)?.kind ?? 'none'}</div>
    </div>
  ),
}));
vi.mock('@/components/security/ImagesTab', () => ({ ImagesTab: () => null }));
vi.mock('@/components/security/FindingsTab', () => ({ FindingsTab: () => null }));
vi.mock('@/components/security/ScanPolicyManager', () => ({ ScanPolicyManager: () => null }));
vi.mock('@/components/security/ScannerSetupTab', () => ({ ScannerSetupTab: () => null }));
vi.mock('@/components/security/HistoryTab', () => ({ HistoryTab: () => null }));
vi.mock('@/components/VulnerabilityScanSheet', () => ({ VulnerabilityScanSheet: () => null }));
vi.mock('@/components/settings/SuppressionsPanel', () => ({ SuppressionsPanel: () => null }));
vi.mock('@/components/settings/MisconfigAckPanel', () => ({ MisconfigAckPanel: () => null }));

import { SecurityView } from '../SecurityView';

const overview = { scanner: { available: true }, postureReasons: [] };

beforeEach(() => {
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((url: string) => Promise.resolve({
    ok: true, status: 200, headers: new Headers(),
    json: async () => (url === '/security/overview' ? overview : {}),
  } as unknown as Response));
});

describe('SecurityView node scan affordances', () => {
  it.each([
    ['the active node', 2, 'true', 'rescan-node'],
    ['another node', 3, 'false', 'navigate'],
  ])('follow a role assigned on %s', async (_label, nodeId, canScan, verb) => {
    grant.nodeId = nodeId;
    render(<SecurityView activeTab="overview" onTabChange={vi.fn()} />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/security/overview', expect.anything()));
    await waitFor(() => {
      expect(screen.getByTestId('can-scan').textContent).toBe(canScan);
      expect(screen.getByTestId('stale-verb').textContent).toBe(verb);
    });
  });
});
