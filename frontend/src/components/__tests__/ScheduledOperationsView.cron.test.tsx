/**
 * The cron field in the schedule editor uses the real scheduling module and the
 * real cron parser: an expression the scheduler refuses is flagged with its
 * reason before save, a draft is never described before the parser is ready,
 * and a stored schedule in the table keeps its description even when the parser
 * chunk cannot be loaded. Modules are reset per test because the parser status
 * is module state.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), fetchForNode: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    can: () => true,
    permissions: {
      globalRole: 'admin' as const,
      globalPermissions: ['stack:deploy', 'node:manage', 'system:settings'] as string[],
      scopedPermissions: {},
    },
    isAdmin: true,
    permissionsStatus: 'ready' as const,
    permissionsReady: true,
  }),
}));

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

const STORED_TASK = {
  id: 1, name: 'stored-task', target_type: 'system', target_id: null, node_id: 1, action: 'prune',
  cron_expression: '0 0 31 2 *', enabled: 1, created_by: 'admin', created_at: 0, updated_at: 0,
  last_run_at: null, next_run_at: null, last_status: null, last_error: null, prune_targets: null,
  target_services: null, prune_label_filter: null,
};

const cleanups: Array<() => void> = [];

async function setup(mode: 'ok' | 'fail' | 'hang', tasks: unknown[] = []) {
  vi.resetModules();
  vi.doMock('cron-parser', async () => {
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'fail') throw new Error('Failed to fetch dynamically imported module');
    return await vi.importActual<typeof import('cron-parser')>('cron-parser');
  });
  const { render, screen, waitFor, cleanup } = await import('@testing-library/react');
  cleanups.push(cleanup);
  const { default: userEvent } = await import('@testing-library/user-event');
  const { apiFetch, fetchForNode } = await import('@/lib/api');
  vi.mocked(apiFetch).mockImplementation(async (url: string) => {
    if (url === '/scheduled-tasks') return jsonResponse(tasks);
    if (url === '/nodes') return jsonResponse([{ id: 1, name: 'hub', type: 'local' }]);
    return jsonResponse([]);
  });
  vi.mocked(fetchForNode).mockResolvedValue(jsonResponse([]));
  const { default: ScheduledOperationsView } = await import('../ScheduledOperationsView');
  render(<ScheduledOperationsView />);

  async function openAdvancedCronInput() {
    await userEvent.click(await screen.findByRole('button', { name: /New Schedule/ }));
    await userEvent.type(await screen.findByPlaceholderText('e.g. Nightly stack restart'), 'cleanup');
    await userEvent.click(screen.getAllByRole('combobox')[0]);
    await userEvent.click(await screen.findByRole('button', { name: 'Prune Node Resources' }));
    await userEvent.click(screen.getAllByRole('combobox')[1]);
    await userEvent.click(await screen.findByRole('button', { name: 'hub' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Advanced' }));
    const input = screen.getByPlaceholderText('0 3 * * *');
    await userEvent.clear(input);
    return input;
  }

  return { screen, waitFor, userEvent, openAdvancedCronInput, apiFetch };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

describe('ScheduledOperationsView cron field', () => {
  it('flags an impossible date with the scheduler reason and blocks Create', async () => {
    const { screen, waitFor, userEvent, openAdvancedCronInput } = await setup('ok');
    const input = await openAdvancedCronInput();
    await userEvent.type(input, '0 0 31 2 *');

    expect(await screen.findByText(/^Invalid cron expression: .*day of month/i)).toBeInTheDocument();
    expect(screen.queryByText(/only in February/i)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled());
  });

  it('describes an accepted expression and keeps Create enabled', async () => {
    const { screen, userEvent, openAdvancedCronInput } = await setup('ok');
    const input = await openAdvancedCronInput();
    await userEvent.type(input, '0 4 * * *');

    expect(await screen.findByText(/04:00 AM|4:00 AM/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });

  it('says Custom schedule for an expression the server accepts but the library cannot read', async () => {
    const { screen, userEvent, openAdvancedCronInput } = await setup('ok');
    const input = await openAdvancedCronInput();
    await userEvent.type(input, 'H * * * *');

    expect(await screen.findByText('Custom schedule')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });

  it('treats whitespace-only input like empty and blocks Create', async () => {
    const { screen, userEvent, openAdvancedCronInput } = await setup('ok');
    const input = await openAdvancedCronInput();
    await userEvent.type(input, '   ');

    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    expect(screen.queryByText('Custom schedule')).not.toBeInTheDocument();
  });

  it('shows no description for a typed expression before the parser is ready', async () => {
    const { screen, userEvent, openAdvancedCronInput } = await setup('hang');
    const input = await openAdvancedCronInput();
    await userEvent.type(input, '0 0 31 2 *');

    expect(screen.queryByText(/only in February/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not load the schedule checker/)).not.toBeInTheDocument();
  });

  it('shows the checker notice and no description when the parser chunk fails to load', async () => {
    const { screen, userEvent, openAdvancedCronInput } = await setup('fail');
    const input = await openAdvancedCronInput();
    await userEvent.type(input, '0 0 31 2 *');

    expect(await screen.findByText(/Could not load the schedule checker/)).toBeInTheDocument();
    expect(screen.queryByText(/only in February/i)).not.toBeInTheDocument();
  });

  it('keeps describing a stored schedule in the table when the parser chunk fails to load', async () => {
    const { screen, userEvent } = await setup('fail', [{ ...STORED_TASK, cron_expression: '0 3 * * *' }]);
    await userEvent.click(await screen.findByRole('radio', { name: /All tasks/ }));

    expect(await screen.findByText('stored-task')).toBeInTheDocument();
    expect(await screen.findByText(/03:00 AM|3:00 AM/)).toBeInTheDocument();
  });

  it('never calls a stored schedule invalid in the table', async () => {
    const { screen, userEvent } = await setup('ok', [STORED_TASK]);
    await userEvent.click(await screen.findByRole('radio', { name: /All tasks/ }));

    expect(await screen.findByText('stored-task')).toBeInTheDocument();
    expect(await screen.findByText(/only in February/i)).toBeInTheDocument();
    expect(screen.queryByText('Invalid expression')).not.toBeInTheDocument();
  });

  it.each(['@daily ', ' @hourly'])(
    'sends the trimmed expression it validated when creating with %j',
    async (typed) => {
      const { screen, waitFor, userEvent, openAdvancedCronInput, apiFetch } = await setup('ok');
      const input = await openAdvancedCronInput();
      await userEvent.type(input, typed);

      await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled());
      await userEvent.click(screen.getByRole('button', { name: 'Create' }));

      await waitFor(() => {
        const post = vi.mocked(apiFetch).mock.calls.find(([url, opts]) => url === '/scheduled-tasks' && opts?.method === 'POST');
        expect(post).toBeTruthy();
        expect(JSON.parse(post![1]!.body as string).cron_expression).toBe(typed.trim());
      });
    },
  );

  it('sends the trimmed expression when updating a stored task', async () => {
    const { screen, waitFor, userEvent, apiFetch } = await setup('ok', [{ ...STORED_TASK, cron_expression: '*/15 * * * *' }]);
    await userEvent.click(await screen.findByRole('radio', { name: /All tasks/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Edit: / }));

    const input = await screen.findByPlaceholderText('0 3 * * *');
    await userEvent.clear(input);
    await userEvent.type(input, '@daily ');
    await userEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => {
      const put = vi.mocked(apiFetch).mock.calls.find(([url, opts]) => url === '/scheduled-tasks/1' && opts?.method === 'PUT');
      expect(put).toBeTruthy();
      expect(JSON.parse(put![1]!.body as string).cron_expression).toBe('@daily');
    });
  });
});
