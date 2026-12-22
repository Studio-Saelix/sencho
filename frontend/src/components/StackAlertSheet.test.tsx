/**
 * StackAlertSheet Alerts tab: service targeting, services-state machine,
 * capability gating, and active-node reset.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { nodeState } = vi.hoisted(() => ({
  nodeState: {
    activeNode: { id: 1, type: 'local', name: 'Local' } as { id: number; type: string; name: string } | null,
    activeNodeMeta: {
      version: '1.0.0',
      capabilities: ['service-scoped-stack-alert'],
    } as { version: string; capabilities: string[] } | null,
  },
}));

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  },
}));
vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({
    activeNode: nodeState.activeNode,
    activeNodeMeta: nodeState.activeNodeMeta,
    hasCapability: (cap: string) => nodeState.activeNodeMeta?.capabilities.includes(cap) === true,
  }),
}));
const useAuthMock = vi.fn();
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';
import { StackAlertSheet } from './StackAlertSheet';

const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;

function jsonRes(body: unknown, ok = true, status = ok ? 200 : 500) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => '',
  } as unknown as Response;
}

beforeEach(() => {
  nodeState.activeNode = { id: 1, type: 'local', name: 'Local' };
  nodeState.activeNodeMeta = {
    version: '1.0.0',
    capabilities: ['service-scoped-stack-alert'],
  };
  mockedFetch.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  useAuthMock.mockReset();
  useAuthMock.mockReturnValue({ isAdmin: true, can: () => true });
});

function mockHappyPath(services: string[] = ['api', 'database'], alerts: unknown[] = []) {
  mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/agents')) {
      return jsonRes([{ type: 'discord', enabled: true }]);
    }
    if (url.includes('/services')) {
      return jsonRes(services);
    }
    if (url.startsWith('/alerts') && (!init || !init.method || init.method === 'GET')) {
      return jsonRes(alerts);
    }
    if (url === '/alerts' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      return jsonRes({ id: 99, ...body }, true, 201);
    }
    return jsonRes(null, false);
  });
}

function autoHealPolicy(overrides: Record<string, unknown> = {}) {
  return {
    id: 6,
    node_id: 1,
    proxy_entitled_until: 0,
    stack_name: 'my-stack',
    service_name: 'rdb',
    unhealthy_duration_mins: 5,
    cooldown_mins: 5,
    max_restarts_per_hour: 3,
    auto_disable_after_failures: 5,
    enabled: 1,
    consecutive_failures: 0,
    last_fired_at: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

describe('StackAlertSheet Alerts tab', () => {
  it('POSTs selected service_name when capability is present', async () => {
    mockHappyPath();
    const user = userEvent.setup();
    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    await waitFor(() => expect(screen.getByText('Add Rule')).toBeInTheDocument());
    await waitFor(() => {
      expect(mockedFetch.mock.calls.some(([url]) => String(url).includes('/services'))).toBe(true);
    });

    // Service combobox is the first one in the Add new rule form.
    await waitFor(() => {
      const serviceBox = screen.getAllByRole('combobox')[0];
      expect(serviceBox).not.toBeDisabled();
    });
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));

    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(screen.getByText('Add Rule'));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body.service_name).toBe('api');
      expect(body.stack_name).toBe('my-stack');
    });
  });

  it('POSTs service_name null for All services', async () => {
    mockHappyPath();
    const user = userEvent.setup();
    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);
    await waitFor(() => expect(screen.getByText('Add Rule')).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(screen.getByText('Add Rule'));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body.service_name).toBeNull();
    });
  });

  it('shows Not in compose only after a successful services list', async () => {
    mockHappyPath(['database'], [{
      id: 1,
      stack_name: 'my-stack',
      service_name: 'api',
      metric: 'cpu_percent',
      operator: '>',
      threshold: 80,
      duration_mins: 5,
      cooldown_mins: 60,
    }]);

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    await waitFor(() => {
      expect(screen.getByText(/Not in compose/i)).toBeInTheDocument();
    });
  });

  it('does not show Not in compose when services fetch fails', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) return jsonRes(null, false, 500);
      if (url.includes('/alerts')) {
        return jsonRes([{
          id: 1,
          stack_name: 'my-stack',
          service_name: 'api',
          metric: 'cpu_percent',
          operator: '>',
          threshold: 80,
          duration_mins: 5,
          cooldown_mins: 60,
        }]);
      }
      return jsonRes(null, false);
    });

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    await waitFor(() => expect(screen.getByText('api')).toBeInTheDocument());
    expect(screen.queryByText(/Not in compose/i)).not.toBeInTheDocument();
  });

  it('shows a refusal for a new stack, drops the old names, and requires an explicit all-services choice', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url === '/stacks/web/services') return jsonRes(['api', 'database']);
      if (url === '/stacks/broken/services') {
        return jsonRes(
          {
            error: 'Compose file "compose.yaml" expands YAML aliases beyond the 10,000-reference budget, so Sencho refused to parse it.',
            code: 'compose_inputs_refused',
          },
          false,
          409,
        );
      }
      if (url.startsWith('/alerts') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/alerts' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      return jsonRes(null, false);
    });

    const { rerender } = render(<StackAlertSheet open onOpenChange={() => {}} stackName="web" />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    await userEvent.click(await screen.findByRole('button', { name: 'api' }));
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');

    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="broken" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Compose file "compose.yaml" expands YAML aliases');
    expect(screen.queryByRole('button', { name: 'api' })).not.toBeInTheDocument();
    expect(screen.queryByText('All services')).not.toBeInTheDocument();
    const addRule = screen.getByRole('button', { name: 'Add Rule' });
    expect(addRule).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addRule).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await userEvent.click(addRule);

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body.stack_name).toBe('broken');
      expect(body.service_name).toBeNull();
    });
  });

  it('blocks Add Rule while the service lookup is pending', async () => {
    let resolveServices: ((res: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => { resolveServices = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) return pending;
      if (url.startsWith('/alerts')) return jsonRes([]);
      return jsonRes(null, false);
    });

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    const addRule = await screen.findByRole('button', { name: 'Add Rule' });
    expect(addRule).toBeDisabled();

    await act(async () => {
      resolveServices!(jsonRes(['api', 'database']));
      await pending;
    });
    await waitFor(() => expect(addRule).toBeEnabled());
  });

  it('requires an explicit all-services choice after a generic service failure', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) return jsonRes(null, false, 500);
      if (url.startsWith('/alerts')) return jsonRes([]);
      return jsonRes(null, false);
    });

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the Compose services for this stack.');
    const addRule = screen.getByRole('button', { name: 'Add Rule' });
    expect(addRule).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addRule).toBeEnabled();
  });

  it('shows the size reason from a 413 and requires an explicit all-services choice', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) return jsonRes({ error: 'Compose file too large to parse' }, false, 413);
      if (url.startsWith('/alerts')) return jsonRes([]);
      return jsonRes(null, false);
    });

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Compose file too large to parse');
    const addRule = screen.getByRole('button', { name: 'Add Rule' });
    expect(addRule).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addRule).toBeEnabled();
  });

  it('clears the explicit all-services confirmation after a rule is added', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) return jsonRes({ error: 'Compose file too large to parse' }, false, 413);
      if (url.startsWith('/alerts') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/alerts' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      return jsonRes(null, false);
    });

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);
    await screen.findByRole('alert');
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    await userEvent.click(targetAll);
    await userEvent.click(screen.getByRole('button', { name: 'Add Rule' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Alert rule added.'));
    expect(targetAll).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Add Rule' })).toBeDisabled();
  });

  it('ignores a late service list for a stack that is no longer selected', async () => {
    let resolveWeb: ((res: Response) => void) | undefined;
    const webPending = new Promise<Response>((resolve) => { resolveWeb = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url === '/stacks/web/services') return webPending;
      if (url === '/stacks/broken/services') return jsonRes(['api']);
      if (url.startsWith('/alerts')) return jsonRes([]);
      return jsonRes(null, false);
    });

    const { rerender } = render(<StackAlertSheet open onOpenChange={() => {}} stackName="web" />);
    await waitFor(() => {
      expect(mockedFetch.mock.calls.some(([url]) => String(url) === '/stacks/web/services')).toBe(true);
    });

    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="broken" />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    expect(await screen.findByRole('button', { name: 'api' })).toBeInTheDocument();

    await act(async () => {
      resolveWeb!(jsonRes(['web', 'db']));
      await webPending;
    });

    expect(screen.queryByRole('button', { name: 'db' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'api' })).toBeInTheDocument();
  });

  it('ignores a late refusal for a stack that is no longer selected', async () => {
    let resolveWeb: ((res: Response) => void) | undefined;
    const webPending = new Promise<Response>((resolve) => { resolveWeb = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url === '/stacks/web/services') return webPending;
      if (url === '/stacks/broken/services') return jsonRes(['api']);
      if (url.startsWith('/alerts')) return jsonRes([]);
      return jsonRes(null, false);
    });

    const { rerender } = render(<StackAlertSheet open onOpenChange={() => {}} stackName="web" />);
    await waitFor(() => {
      expect(mockedFetch.mock.calls.some(([url]) => String(url) === '/stacks/web/services')).toBe(true);
    });

    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="broken" />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    expect(await screen.findByRole('button', { name: 'api' })).toBeInTheDocument();

    await act(async () => {
      resolveWeb!(jsonRes(
        { error: 'Compose file "compose.yaml" is too complex to list.', code: 'compose_inputs_refused' },
        false,
        409,
      ));
      await webPending;
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'api' })).toBeInTheDocument();
  });

  it('hides service selector when capability is missing and posts null', async () => {
    nodeState.activeNodeMeta = { version: '0.90.0', capabilities: [] };
    mockHappyPath();
    const user = userEvent.setup();

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    await waitFor(() => expect(screen.getByText('Add Rule')).toBeInTheDocument());
    expect(screen.queryByText(/does not support service-scoped/i)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /all services/i })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(screen.getByText('Add Rule'));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body.service_name).toBeNull();
    });
  });

  it('resets services state when active node changes', async () => {
    let servicesCalls = 0;
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) {
        servicesCalls += 1;
        return jsonRes(servicesCalls === 1 ? ['api'] : ['worker']);
      }
      if (url.includes('/alerts')) {
        return jsonRes([{
          id: 1,
          stack_name: 'my-stack',
          service_name: 'api',
          metric: 'cpu_percent',
          operator: '>',
          threshold: 80,
          duration_mins: 5,
          cooldown_mins: 60,
        }]);
      }
      return jsonRes(null, false);
    });

    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />,
    );

    await waitFor(() => expect(servicesCalls).toBe(1));
    await waitFor(() => expect(screen.queryByText(/Not in compose/i)).not.toBeInTheDocument());

    nodeState.activeNode = { id: 2, type: 'remote', name: 'Remote' };
    nodeState.activeNodeMeta = {
      version: '1.0.0',
      capabilities: ['service-scoped-stack-alert'],
    };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    await waitFor(() => expect(servicesCalls).toBe(2));
    // New node's list has only worker, so the api-targeted rule is missing.
    await waitFor(() => expect(screen.getByText(/Not in compose/i)).toBeInTheDocument());
  });

  it('saves all services when the confirmation replaces a picked service', async () => {
    mockHappyPath(['api', 'database']);
    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialService="on" />,
    );

    await screen.findByText(/Service "on" is not in this stack's compose file/);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));
    expect(screen.queryByText(/Service "on" is not in this stack's compose file/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'All services' }));
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    expect(targetAll).not.toBeChecked();

    await user.click(targetAll);
    expect(targetAll).toBeChecked();
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('All services');
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(screen.getByRole('button', { name: 'Add Rule' }));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBeNull();
    });
  });

  it('saves the picked service after the confirmation, and requires a fresh confirmation when it is cleared', async () => {
    mockHappyPath(['api', 'database']);
    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialService="on" />,
    );

    await screen.findByText(/Service "on" is not in this stack's compose file/);
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    await user.click(targetAll);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'All services' }));
    const targetAllAfterReset = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    expect(targetAllAfterReset).not.toBeChecked();
    const addRule = screen.getByRole('button', { name: 'Add Rule' });
    expect(addRule).toBeDisabled();

    await user.click(targetAllAfterReset);
    expect(addRule).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(addRule);

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBeNull();
    });
  });

  it('saves a picked service when it follows the all-services confirmation', async () => {
    mockHappyPath(['api', 'database']);
    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialService="on" />,
    );

    await screen.findByText(/Service "on" is not in this stack's compose file/);
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    await user.click(targetAll);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(screen.getByRole('button', { name: 'Add Rule' }));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBe('api');
    });
  });

  it('writes an alert to the node whose services were listed', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/agents')) return jsonRes([{ type: 'discord', enabled: true }]);
      if (url.includes('/services')) {
        return jsonRes((init as { nodeId?: number } | undefined)?.nodeId === 2 ? ['worker'] : ['api']);
      }
      if (url.startsWith('/alerts') && (!init || !init.method || init.method === 'GET')) return jsonRes([]);
      if (url === '/alerts' && init?.method === 'POST') return jsonRes({ id: 99 }, true, 201);
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />,
    );
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    nodeState.activeNode = { id: 2, type: 'remote', name: 'Remote' };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'worker' }));
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    await user.click(screen.getByRole('button', { name: 'Add Rule' }));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/alerts' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect((post![1] as { nodeId?: number }).nodeId).toBe(2);
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBe('worker');
    });
  });

  it('prefills the Service combobox from initialService when listed', async () => {
    mockHappyPath(['api', 'database']);
    render(
      <StackAlertSheet
        open
        onOpenChange={() => {}}
        stackName="my-stack"
        initialService="api"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Add Rule')).toBeInTheDocument();
      expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');
    });
  });

  it('does not silently target all services when the requested service is absent', async () => {
    mockHappyPath(['api']);
    render(
      <StackAlertSheet
        open
        onOpenChange={() => {}}
        stackName="my-stack"
        initialService="on"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Service "on" is not in this stack's compose file/)).toBeInTheDocument();
    });
    const addRule = screen.getByRole('button', { name: 'Add Rule' });
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    expect(addRule).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addRule).toBeEnabled();
  });

  it('clears the missing-service notice after a replacement service is picked', async () => {
    mockHappyPath(['api', 'database']);
    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialService="on" />,
    );

    await screen.findByText(/Service "on" is not in this stack's compose file/);
    expect(screen.getByRole('checkbox', { name: /Target all services in this stack/ })).toBeInTheDocument();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));

    expect(screen.queryByText(/Service "on" is not in this stack's compose file/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('e.g. 90'), { target: { value: '80' } });
    expect(screen.getByRole('button', { name: 'Add Rule' })).toBeEnabled();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'All services' }));
    expect(screen.getByText(/Service "on" is not in this stack's compose file/)).toBeInTheDocument();
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    expect(targetAll).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Add Rule' })).toBeDisabled();

    await user.click(targetAll);
    expect(screen.queryByText(/Service "on" is not in this stack's compose file/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Rule' })).toBeEnabled();
  });

  it('ignores Alerts initialService when service-scoped capability is absent', async () => {
    nodeState.activeNodeMeta = { version: '0.90.0', capabilities: [] };
    mockHappyPath(['api', 'database']);
    render(
      <StackAlertSheet
        open
        onOpenChange={() => {}}
        stackName="my-stack"
        initialService="api"
      />,
    );

    await waitFor(() => expect(screen.getByText('Add Rule')).toBeInTheDocument());
    expect(screen.queryByText('All services')).toBeNull();
    expect(
      mockedFetch.mock.calls.some(([url]) => String(url).includes('/services')),
    ).toBe(false);
  });

  it('prefills Auto-heal Service from initialService when listed', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) return jsonRes(['api', 'database']);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet
        open
        onOpenChange={() => {}}
        stackName="my-stack"
        initialTab="auto-heal"
        initialService="api"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Add Policy')).toBeInTheDocument();
      expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');
    });
  });

  it('shows an auto-heal refusal for a new stack and requires an explicit all-services choice', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/auto-heal/policies') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/stacks/web/services') return jsonRes(['api', 'database']);
      if (url === '/stacks/broken/services') {
        return jsonRes(
          {
            error: 'Compose file "compose.yaml" expands YAML aliases beyond the 10,000-reference budget, so Sencho refused to parse it.',
            code: 'compose_inputs_refused',
          },
          false,
          409,
        );
      }
      if (url === '/auto-heal/policies' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      return jsonRes(null, false);
    });

    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="web" initialTab="auto-heal" />,
    );
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    await userEvent.click(await screen.findByRole('button', { name: 'api' }));
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');

    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="broken" initialTab="auto-heal" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Compose file "compose.yaml" expands YAML aliases');
    expect(screen.queryByRole('button', { name: 'api' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    const addPolicy = screen.getByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addPolicy).toBeEnabled();
    await userEvent.click(addPolicy);

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/auto-heal/policies' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body.stack_name).toBe('broken');
      expect(body.service_name).toBeNull();
    });
  });

  it('does not silently target all services in auto-heal when the requested service is absent', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) return jsonRes(['api']);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet
        open
        onOpenChange={() => {}}
        stackName="my-stack"
        initialTab="auto-heal"
        initialService="on"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Service "on" is not in this stack's compose file/)).toBeInTheDocument();
    });
    const addPolicy = screen.getByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addPolicy).toBeEnabled();
  });

  it('clears the missing-service notice in auto-heal after a replacement service is picked', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) return jsonRes(['api', 'database']);
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" initialService="on" />,
    );

    await screen.findByText(/Service "on" is not in this stack's compose file/);
    expect(screen.getByRole('checkbox', { name: /Target all services in this stack/ })).toBeInTheDocument();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));

    expect(screen.queryByText(/Service "on" is not in this stack's compose file/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Policy' })).toBeEnabled();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'All services' }));
    expect(screen.getByText(/Service "on" is not in this stack's compose file/)).toBeInTheDocument();
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    expect(targetAll).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Add Policy' })).toBeDisabled();

    await user.click(targetAll);
    expect(screen.queryByText(/Service "on" is not in this stack's compose file/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Policy' })).toBeEnabled();
  });

  it('requires an explicit all-services choice after a generic auto-heal service failure', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) return jsonRes(null, false, 500);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the Compose services for this stack.');
    const addPolicy = screen.getByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addPolicy).toBeEnabled();
  });

  it('blocks Add Policy while the auto-heal service lookup is pending', async () => {
    let resolveServices: ((res: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => { resolveServices = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) return pending;
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );

    const addPolicy = await screen.findByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await act(async () => {
      resolveServices!(jsonRes(['api', 'database']));
      await pending;
    });
    await waitFor(() => expect(addPolicy).toBeEnabled());
  });

  it('shows the size reason from a 413 in auto-heal and requires an explicit all-services choice', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) return jsonRes({ error: 'Compose file too large to parse' }, false, 413);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Compose file too large to parse');
    const addPolicy = screen.getByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addPolicy).toBeEnabled();
  });

  it('clears the explicit all-services confirmation after a policy is added', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/auto-heal/policies') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/auto-heal/policies' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      if (url.includes('/services')) return jsonRes(null, false, 500);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await screen.findByRole('alert');
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    await userEvent.click(targetAll);
    await userEvent.click(screen.getByRole('button', { name: 'Add Policy' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Policy added.'));
    expect(targetAll).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Add Policy' })).toBeDisabled();
  });

  it('reloads auto-heal services for a new active node and writes the new scope to it', async () => {
    const serviceCalls: Array<number | undefined> = [];
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/auto-heal/policies') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/auto-heal/policies' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      if (url.includes('/services')) {
        const nodeId = (init as { nodeId?: number } | undefined)?.nodeId;
        serviceCalls.push(nodeId);
        return jsonRes(nodeId === 2 ? ['worker'] : ['api', 'database']);
      }
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await waitFor(() => expect(serviceCalls).toEqual([1]));
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));

    nodeState.activeNode = { id: 2, type: 'remote', name: 'Remote' };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />);

    await waitFor(() => expect(serviceCalls).toEqual([1, 2]));
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('All services'));
    expect(screen.getAllByRole('combobox')[0]).not.toHaveTextContent('api');

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'worker' }));
    await user.click(screen.getByRole('button', { name: 'Add Policy' }));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/auto-heal/policies' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect((post![1] as { nodeId?: number }).nodeId).toBe(2);
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBe('worker');
    });
  });

  it('toggles, deletes, and reads history on the node that served the remote policy list', async () => {
    const policyCalls: Array<{ url: string; method: string; nodeId: number | null | undefined; body?: string }> = [];
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const nodeId = (init as { nodeId?: number | null } | undefined)?.nodeId;
      if (url.endsWith('/history')) {
        policyCalls.push({ url, method, nodeId });
        return jsonRes([]);
      }
      if (url === '/auto-heal/policies/6') {
        policyCalls.push({ url, method, nodeId, body: init?.body ? String(init.body) : undefined });
        return jsonRes({ ok: true });
      }
      if (url.startsWith('/auto-heal/policies?')) return jsonRes([autoHealPolicy()]);
      if (url.includes('/services')) return jsonRes(['rweb', 'rdb']);
      return jsonRes(null, false);
    });

    nodeState.activeNode = { id: 2, type: 'remote', name: 'Remote' };
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );

    await userEvent.click(await screen.findByRole('switch', { name: 'Toggle policy for rdb' }));
    await waitFor(() => expect(policyCalls).toContainEqual(expect.objectContaining({
      url: '/auto-heal/policies/6',
      method: 'PATCH',
      nodeId: 2,
    })));
    const toggle = policyCalls.find(call => call.method === 'PATCH');
    expect(JSON.parse(String(toggle?.body)).enabled).toBe(0);

    await userEvent.click(screen.getByLabelText(/^Toggle history: /));
    await waitFor(() => expect(policyCalls).toContainEqual({
      url: '/auto-heal/policies/6/history',
      method: 'GET',
      nodeId: 2,
    }));

    await userEvent.click(screen.getByLabelText(/^Delete policy: /));
    await waitFor(() => expect(policyCalls).toContainEqual({
      url: '/auto-heal/policies/6',
      method: 'DELETE',
      nodeId: 2,
    }));
    // The policy's node_id is 1, the remote instance's own default node id;
    // no action may follow it to node 1 on the hub.
    expect(policyCalls.every(call => call.nodeId === 2)).toBe(true);
  });

  it('moves a policy action to the node whose list replaced it after a node switch', async () => {
    const toggleCalls: Array<{ nodeId: number | null | undefined }> = [];
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const nodeId = (init as { nodeId?: number | null } | undefined)?.nodeId;
      if (url === '/auto-heal/policies/6' && method === 'PATCH') {
        toggleCalls.push({ nodeId });
        return jsonRes({ ok: true });
      }
      if (url.startsWith('/auto-heal/policies?')) {
        return jsonRes([autoHealPolicy({ service_name: nodeId === 12 ? 'pilot' : 'hub' })]);
      }
      if (url.includes('/services')) return jsonRes(['hub', 'pilot']);
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await user.click(await screen.findByRole('switch', { name: 'Toggle policy for hub' }));

    nodeState.activeNode = { id: 12, type: 'remote', name: 'Pilot' };
    rerender(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await user.click(await screen.findByRole('switch', { name: 'Toggle policy for pilot' }));

    await waitFor(() => expect(toggleCalls).toEqual([{ nodeId: 1 }, { nodeId: 12 }]));
  });

  it('clears the previous node policies when the new list fails', async () => {
    const toggleCalls: Array<{ nodeId: number | null | undefined }> = [];
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const nodeId = (init as { nodeId?: number | null } | undefined)?.nodeId;
      if (url === '/auto-heal/policies/6' && method === 'PATCH') {
        toggleCalls.push({ nodeId });
        return jsonRes({ ok: true });
      }
      if (url.startsWith('/auto-heal/policies?')) {
        if (nodeId === 12) return jsonRes({ error: 'Policy listing denied' }, false, 403);
        return jsonRes([autoHealPolicy({ service_name: 'rweb' })]);
      }
      if (url.includes('/services')) return jsonRes(['rweb']);
      return jsonRes(null, false);
    });

    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    expect(await screen.findByRole('switch', { name: 'Toggle policy for rweb' })).toBeInTheDocument();

    nodeState.activeNode = { id: 12, type: 'remote', name: 'Pilot' };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />);

    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalledWith('Failed to load auto-heal policies.'));
    expect(screen.queryByRole('switch', { name: 'Toggle policy for rweb' })).not.toBeInTheDocument();
    expect(screen.getByText('No auto-heal policies configured for this stack.')).toBeInTheDocument();
    expect(toggleCalls).toEqual([]);
  });

  it('drops a late policy list from the previous node', async () => {
    let resolveOld: ((res: Response) => void) | undefined;
    const oldPending = new Promise<Response>((resolve) => { resolveOld = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const nodeId = (init as { nodeId?: number | null } | undefined)?.nodeId;
      if (url.startsWith('/auto-heal/policies?')) {
        return nodeId === 12 ? jsonRes([autoHealPolicy({ service_name: 'pilot' })]) : oldPending;
      }
      if (url.includes('/services')) return jsonRes(['hub', 'pilot']);
      return jsonRes(null, false);
    });

    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await waitFor(() => {
      expect(mockedFetch.mock.calls.some(([url]) => String(url).includes('/auto-heal/policies'))).toBe(true);
    });

    nodeState.activeNode = { id: 12, type: 'remote', name: 'Pilot' };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />);
    expect(await screen.findByRole('switch', { name: 'Toggle policy for pilot' })).toBeInTheDocument();

    await act(async () => {
      resolveOld!(jsonRes([autoHealPolicy({ service_name: 'stale-hub' })]));
      await oldPending;
    });

    expect(screen.queryByRole('switch', { name: 'Toggle policy for stale-hub' })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Toggle policy for pilot' })).toBeInTheDocument();
  });

  it('keeps the sheet alive when the policy list is not a list', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/auto-heal/policies?')) return jsonRes({ error: 'not a list' });
      if (url.includes('/services')) return jsonRes(['api']);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );

    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalledWith('Failed to load auto-heal policies.'));
    expect(screen.getByText('No auto-heal policies configured for this stack.')).toBeInTheDocument();
  });

  it('drops a late auto-heal service list from the previous node', async () => {
    let resolveOld: ((res: Response) => void) | undefined;
    const oldPending = new Promise<Response>((resolve) => { resolveOld = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url.includes('/services')) {
        return (init as { nodeId?: number } | undefined)?.nodeId === 2 ? jsonRes(['worker']) : oldPending;
      }
      return jsonRes(null, false);
    });

    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await waitFor(() => {
      expect(mockedFetch.mock.calls.some(([url]) => String(url).includes('/services'))).toBe(true);
    });

    nodeState.activeNode = { id: 2, type: 'remote', name: 'Remote' };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    expect(await screen.findByRole('button', { name: 'worker' })).toBeInTheDocument();

    await act(async () => {
      resolveOld!(jsonRes(['stale']));
      await oldPending;
    });

    expect(screen.queryByRole('button', { name: 'stale' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'worker' })).toBeInTheDocument();
  });

  it('shows a fresh refusal after a node change and targets the new node', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/auto-heal/policies') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/auto-heal/policies' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      if (url.includes('/services')) {
        if ((init as { nodeId?: number } | undefined)?.nodeId === 2) {
          return jsonRes(
            { error: 'Compose file "compose.yaml" expands YAML aliases beyond the 10,000-reference budget, so Sencho refused to parse it.', code: 'compose_inputs_refused' },
            false,
            409,
          );
        }
        return jsonRes(['api']);
      }
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />,
    );
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));

    nodeState.activeNode = { id: 2, type: 'remote', name: 'Remote' };
    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('beyond the 10,000-reference budget');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    const addPolicy = screen.getByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /Target all services in this stack/ }));
    expect(addPolicy).toBeEnabled();
    await user.click(addPolicy);

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/auto-heal/policies' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect((post![1] as { nodeId?: number }).nodeId).toBe(2);
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBeNull();
    });
  });

  it('saves all services when the confirmation replaces a picked auto-heal service', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/auto-heal/policies' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      if (url.includes('/services')) return jsonRes(['api', 'database']);
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" initialService="on" />,
    );
    await screen.findByText(/Service "on" is not in this stack's compose file/);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));
    expect(screen.queryByText(/Service "on" is not in this stack's compose file/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'All services' }));
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    expect(targetAll).not.toBeChecked();

    await user.click(targetAll);
    expect(targetAll).toBeChecked();
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('All services');
    await user.click(screen.getByRole('button', { name: 'Add Policy' }));

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/auto-heal/policies' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBeNull();
    });
  });

  it('saves a picked auto-heal service after the confirmation and requires a fresh confirmation when cleared', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes([]);
      }
      if (url === '/auto-heal/policies' && init?.method === 'POST') {
        return jsonRes({ id: 99 }, true, 201);
      }
      if (url.includes('/services')) return jsonRes(['api', 'database']);
      return jsonRes(null, false);
    });

    const user = userEvent.setup();
    render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" initialService="on" />,
    );
    await screen.findByText(/Service "on" is not in this stack's compose file/);
    const targetAll = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    await user.click(targetAll);
    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'api' }));
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('api');
    expect(
      screen.queryByRole('checkbox', { name: /Target all services in this stack/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('combobox')[0]);
    await user.click(await screen.findByRole('button', { name: 'All services' }));
    const targetAllAfterReset = screen.getByRole('checkbox', { name: /Target all services in this stack/ });
    expect(targetAllAfterReset).not.toBeChecked();
    const addPolicy = screen.getByRole('button', { name: 'Add Policy' });
    expect(addPolicy).toBeDisabled();

    await user.click(targetAllAfterReset);
    expect(addPolicy).toBeEnabled();
    await user.click(addPolicy);

    await waitFor(() => {
      const post = mockedFetch.mock.calls.find(
        ([url, init]) => String(url) === '/auto-heal/policies' && (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeDefined();
      expect(JSON.parse(String((post![1] as RequestInit).body)).service_name).toBeNull();
    });
  });

  it('ignores a late auto-heal service list for a stack that is no longer selected', async () => {
    let resolveWeb: ((res: Response) => void) | undefined;
    const webPending = new Promise<Response>((resolve) => { resolveWeb = resolve; });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) return jsonRes([]);
      if (url === '/stacks/web/services') return webPending;
      if (url === '/stacks/broken/services') return jsonRes(['api']);
      return jsonRes(null, false);
    });

    const { rerender } = render(
      <StackAlertSheet open onOpenChange={() => {}} stackName="web" initialTab="auto-heal" />,
    );
    await waitFor(() => {
      expect(mockedFetch.mock.calls.some(([url]) => String(url) === '/stacks/web/services')).toBe(true);
    });

    rerender(<StackAlertSheet open onOpenChange={() => {}} stackName="broken" initialTab="auto-heal" />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled());
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    expect(await screen.findByRole('button', { name: 'api' })).toBeInTheDocument();

    await act(async () => {
      resolveWeb!(jsonRes(['web', 'db']));
      await webPending;
    });

    expect(screen.queryByRole('button', { name: 'db' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'api' })).toBeInTheDocument();
  });
});

describe('StackAlertSheet permission gating (stack:edit deny path)', () => {
  it('AlertsTab hides Add new rule and the delete-alert control when the caller lacks stack:edit', async () => {
    useAuthMock.mockReturnValue({
      isAdmin: false,
      can: (action: string) => action !== 'stack:edit',
    });
    mockHappyPath(['api'], [{
      id: 1,
      stack_name: 'my-stack',
      service_name: 'api',
      metric: 'cpu_percent',
      operator: '>',
      threshold: 80,
      duration_mins: 5,
      cooldown_mins: 60,
    }]);

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" />);

    // Reads stay visible: the rule itself still renders for a stack:read-only caller.
    await waitFor(() => expect(screen.getByText('api')).toBeInTheDocument());
    expect(screen.queryByText('Add Rule')).toBeNull();
    expect(screen.queryByText('Add new rule')).toBeNull();
    expect(screen.queryByLabelText(/^Delete alert: /)).toBeNull();
  });

  it('AutoHealTab hides Add new policy and PolicyRow edit affordances when the caller lacks stack:edit', async () => {
    useAuthMock.mockReturnValue({
      isAdmin: false,
      can: (action: string) => action !== 'stack:edit',
    });
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auto-heal/policies')) {
        return jsonRes([{
          id: 1,
          stack_name: 'my-stack',
          service_name: null,
          unhealthy_duration_mins: 5,
          cooldown_mins: 5,
          max_restarts_per_hour: 3,
          auto_disable_after_failures: 5,
          enabled: 1,
          consecutive_failures: 0,
        }]);
      }
      if (url.includes('/services')) return jsonRes(['api', 'database']);
      return jsonRes(null, false);
    });

    render(
      <StackAlertSheet
        open
        onOpenChange={() => {}}
        stackName="my-stack"
        initialTab="auto-heal"
      />,
    );

    // Reads stay visible: the policy row itself still renders.
    await waitFor(() => expect(screen.getByText('All services')).toBeInTheDocument());
    expect(screen.queryByText('Add Policy')).toBeNull();
    expect(screen.queryByLabelText(/toggle policy for/i)).toBeNull();
    expect(screen.queryByLabelText(/^Delete policy: /)).toBeNull();
    // History is not edit-gated and should remain available either way.
    expect(screen.getByLabelText(/^Toggle history: /)).toBeInTheDocument();
  });
});

describe('StackAlertSheet row button names', () => {
  it('names each auto-heal policy\'s buttons with its service', async () => {
    mockedFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/auto-heal/policies?')) {
        return jsonRes([autoHealPolicy(), { ...autoHealPolicy(), id: 7, service_name: 'rweb' }]);
      }
      if (url.includes('/services')) return jsonRes(['rweb', 'rdb']);
      return jsonRes(null, false);
    });

    render(<StackAlertSheet open onOpenChange={() => {}} stackName="my-stack" initialTab="auto-heal" />);

    for (const service of ['rdb', 'rweb']) {
      expect(await screen.findByRole('button', { name: `Toggle history: ${service}` })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: `Delete policy: ${service}` })).toBeInTheDocument();
    }
  });
});
