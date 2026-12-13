/**
 * Verifies that an App Store install binds both the runWithLog session and the
 * /templates/deploy POST to the node captured when the install starts, so the
 * install does not retarget if the active node changes while images pull. Also
 * covers auxiliary-check notices, recovery, and stale responses in the sheet.
 */
import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const dfCtl = vi.hoisted(() => ({ params: null as null | { stackName: string; action: string; nodeId: number | null } }));
const nodeCtl = vi.hoisted(() => ({ id: 5 }));

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body, text: async () => '' } as unknown as Response;
}

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  withDeploySession: (ds: string, options: RequestInit = {}) => ({
    ...options,
    headers: { ...(options.headers as Record<string, string> | undefined), 'x-deploy-session-id': ds },
  }),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock('@/context/NodeContext', () => ({ useNodes: () => ({ activeNode: { id: nodeCtl.id, type: 'local', name: 'local' } }) }));
vi.mock('@/context/DeployFeedbackContext', () => ({
  useDeployFeedback: () => ({
    runWithLog: vi.fn(
      async (
        params: { stackName: string; action: string; nodeId: number | null },
        run: (started: Promise<void>, ds: string) => Promise<{ ok: boolean }>,
      ) => {
        dfCtl.params = params;
        return run(Promise.resolve(), 'ds-1');
      },
    ),
  }),
}));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/components/appstore/CategorySidebar', () => ({ CategorySidebar: () => null }));
// Both featured and grid surfaces select the template; whichever renders, one
// select button exists.
vi.mock('@/components/appstore/TemplateTile', () => ({
  TemplateTile: ({ template, onSelect }: { template: { title: string }; onSelect: (t: unknown) => void }) => (
    <button data-testid="select-template" onClick={() => onSelect(template)}>{template.title}</button>
  ),
}));
vi.mock('@/components/appstore/FeaturedHero', () => ({
  FeaturedHero: ({ template, onOpen }: { template: { title: string }; onOpen: (t: unknown) => void }) => (
    <button data-testid="select-template" onClick={() => onOpen(template)}>{template.title}</button>
  ),
}));
vi.mock('@/components/ui/system-sheet', () => ({
  SystemSheet: ({ open, children, onOpenChange, onTabChange, primaryAction }: {
    open: boolean;
    children?: ReactNode;
    onOpenChange: (open: boolean) => void;
    onTabChange: (id: string) => void;
    primaryAction?: { onClick: () => void; disabled?: boolean };
  }) =>
    open && primaryAction
      ? <div>
          <button onClick={() => onOpenChange(false)}>Close</button>
          <button onClick={() => onTabChange('advanced')}>Advanced</button>
          <button data-testid="deploy" onClick={primaryAction.onClick} disabled={primaryAction.disabled}>deploy</button>
          {children}
        </div>
      : null,
  SheetSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { apiFetch } from '@/lib/api';
import { AppStoreView } from '../AppStoreView';

const TEMPLATE = {
  title: 'Nginx',
  description: 'web server',
  categories: ['Web'],
  env: [],
  ports: ['8080:80'],
  volumes: [],
  architectures: [],
};

beforeEach(() => {
  dfCtl.params = null;
  nodeCtl.id = 5;
  vi.mocked(apiFetch).mockReset();
  vi.mocked(apiFetch).mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes('/templates/deploy')) return Promise.resolve(jsonRes({}));
    if (u.includes('/templates')) return Promise.resolve(jsonRes([TEMPLATE]));
    if (u.includes('/stacks')) return Promise.resolve(jsonRes([]));
    return Promise.resolve(jsonRes({}));
  });
});

const PORTS_NOTICE = 'Could not check for port conflicts. Verify host ports before deploying.';
const TRIVY_NOTICE = 'Could not check Trivy status. Security scan availability is unknown.';
const SCAN_LABEL = 'Scan images for vulnerabilities after deploy';

function mockAuxFetch(endpoint: string, response: () => Promise<Response>) {
  const fallback = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation((url, options) =>
    url === endpoint ? response() : fallback(url, options));
}

describe('AppStoreView auxiliary checks', () => {
  for (const failure of ['non-OK', 'network'] as const) {
    const failedResponse = () => failure === 'non-OK'
      ? Promise.resolve(jsonRes({}, false, 503))
      : Promise.reject(new Error('Network unavailable'));

    it(`shows a port-check notice after a ${failure} failure and clears it on a successful retry`, async () => {
      let response = failedResponse;
      mockAuxFetch('/ports/in-use', () => response());
      render(<AppStoreView onDeploySuccess={vi.fn()} />);
      fireEvent.click((await screen.findAllByTestId('select-template'))[0]);

      expect(await screen.findByText(PORTS_NOTICE)).toBeInTheDocument();
      fireEvent.click(screen.getByText('Advanced'));
      expect(screen.getByText(PORTS_NOTICE)).toBeInTheDocument();

      fireEvent.click(screen.getByText('Close'));
      response = () => Promise.resolve(jsonRes({ '8080': { stack: 'existing-app', container: 'web' } }));
      fireEvent.click(screen.getAllByTestId('select-template')[0]);

      expect(await screen.findByText('existing-app')).toBeInTheDocument();
      expect(screen.queryByText(PORTS_NOTICE)).not.toBeInTheDocument();
    });

    it(`shows a Trivy-check notice after a ${failure} failure and recovers on a new node`, async () => {
      let response = failedResponse;
      mockAuxFetch('/security/trivy-status', () => response());
      const view = render(<AppStoreView onDeploySuccess={vi.fn()} />);
      fireEvent.click((await screen.findAllByTestId('select-template'))[0]);
      fireEvent.click(screen.getByText('Advanced'));

      expect(await screen.findByText(TRIVY_NOTICE)).toBeInTheDocument();
      expect(screen.queryByLabelText(SCAN_LABEL)).not.toBeInTheDocument();

      response = () => Promise.resolve(jsonRes({ available: true }));
      nodeCtl.id = 6;
      view.rerender(<AppStoreView onDeploySuccess={vi.fn()} />);

      expect(await screen.findByLabelText(SCAN_LABEL)).toBeInTheDocument();
      expect(screen.queryByText(TRIVY_NOTICE)).not.toBeInTheDocument();
    });
  }

  it('keeps a successful unavailable Trivy result distinct from a failed check', async () => {
    mockAuxFetch('/security/trivy-status', () => Promise.resolve(jsonRes({ available: false })));
    render(<AppStoreView onDeploySuccess={vi.fn()} />);
    fireEvent.click((await screen.findAllByTestId('select-template'))[0]);
    fireEvent.click(screen.getByText('Advanced'));

    expect(screen.queryByLabelText(SCAN_LABEL)).not.toBeInTheDocument();
    expect(screen.queryByText(TRIVY_NOTICE)).not.toBeInTheDocument();
  });

  for (const staleResult of ['success', 'non-OK', 'network'] as const) {
    it(`ignores a stale ${staleResult} port check after selecting another template`, async () => {
      let resolve!: (response: Response) => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
      let response = () => pending;
      mockAuxFetch('/ports/in-use', () => response());
      render(<AppStoreView onDeploySuccess={vi.fn()} />);
      fireEvent.click((await screen.findAllByTestId('select-template'))[0]);

      response = () => Promise.resolve(jsonRes({ '8080': { stack: 'current-app', container: 'web' } }));
      fireEvent.click(screen.getAllByTestId('select-template')[0]);
      expect(await screen.findByText('current-app')).toBeInTheDocument();

      await act(async () => {
        if (staleResult === 'network') reject(new Error('Old node disconnected'));
        else resolve(jsonRes({}, staleResult === 'success', staleResult === 'success' ? 200 : 503));
      });
      expect(screen.getByText('current-app')).toBeInTheDocument();
      expect(screen.queryByText(PORTS_NOTICE)).not.toBeInTheDocument();
    });

    it(`ignores stale ${staleResult} auxiliary checks after switching nodes`, async () => {
      let resolve!: (response: Response) => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
      let portsResponse = () => pending;
      let trivyResponse = () => pending;
      mockAuxFetch('/ports/in-use', () => portsResponse());
      mockAuxFetch('/security/trivy-status', () => trivyResponse());
      const view = render(<AppStoreView onDeploySuccess={vi.fn()} />);
      fireEvent.click((await screen.findAllByTestId('select-template'))[0]);

      portsResponse = () => Promise.resolve(jsonRes({ '8080': { stack: 'current-app', container: 'web' } }));
      trivyResponse = () => Promise.resolve(jsonRes({ available: true }));
      nodeCtl.id = 6;
      view.rerender(<AppStoreView onDeploySuccess={vi.fn()} />);
      expect(await screen.findByText('current-app')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Advanced'));
      expect(await screen.findByLabelText(SCAN_LABEL)).toBeInTheDocument();

      await act(async () => {
        if (staleResult === 'network') reject(new Error('Old node disconnected'));
        else resolve(jsonRes({ available: false }, staleResult === 'success', staleResult === 'success' ? 200 : 503));
      });
      expect(screen.getByText('current-app')).toBeInTheDocument();
      expect(screen.getByLabelText(SCAN_LABEL)).toBeInTheDocument();
      expect(screen.queryByText(PORTS_NOTICE)).not.toBeInTheDocument();
      expect(screen.queryByText(TRIVY_NOTICE)).not.toBeInTheDocument();
    });
  }
});

describe('AppStoreView install node binding', () => {
  it('binds both runWithLog and the /templates/deploy POST to the captured node', async () => {
    render(<AppStoreView onDeploySuccess={vi.fn()} />);

    fireEvent.click((await screen.findAllByTestId('select-template'))[0]);
    fireEvent.click(await screen.findByTestId('deploy'));

    await waitFor(() => {
      const deployCall = vi.mocked(apiFetch).mock.calls.find(c => String(c[0]).includes('/templates/deploy'));
      expect(deployCall?.[1]).toEqual(expect.objectContaining({ nodeId: 5 }));
    });
    expect(dfCtl.params).toEqual(expect.objectContaining({ action: 'install', nodeId: 5 }));
  });
});
