/**
 * The Updates cron field uses the real scheduling module and the real cron
 * parser: an expression the scheduler refuses is flagged with its reason and
 * blocks Save, one it accepts but the description library cannot read says
 * Custom schedule, and a failed parser chunk shows the checker notice. Modules
 * are reset per test because the parser status is module state.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    isAdmin: true,
    permissionsReady: true,
    permissionsStatus: 'ready' as const,
    can: () => true,
  }),
}));
vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({ activeNode: { id: 1, type: 'local' }, activeNodeMeta: { capabilities: [] as string[] } }),
}));
vi.mock('../MastheadStatsContext', () => ({ useMastheadStats: () => {} }));

const STATUS = {
  checking: false,
  intervalMinutes: 120,
  lastCheckedAt: Date.now() - 5 * 60 * 1000,
  nextCheckAt: Date.now() + 115 * 60 * 1000,
  manualCooldownMinutes: 2,
  manualCooldownRemainingMs: 0,
  mode: 'cron' as const,
  cronExpression: '0 3 * * 1',
  sidebarIndicators: true,
  enabled: true,
};

const cleanups: Array<() => void> = [];

async function setup(mode: 'ok' | 'fail' | 'hang') {
  vi.resetModules();
  vi.doMock('cron-parser', async () => {
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'fail') throw new Error('Failed to fetch dynamically imported module');
    return await vi.importActual<typeof import('cron-parser')>('cron-parser');
  });
  const { render, screen, cleanup } = await import('@testing-library/react');
  cleanups.push(cleanup);
  const { default: userEvent } = await import('@testing-library/user-event');
  const { apiFetch } = await import('@/lib/api');
  vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => ({ ...STATUS }) } as unknown as Response);
  const { UpdatesSection } = await import('../UpdatesSection');
  render(<UpdatesSection />);

  async function typeCron(value: string) {
    const input = await screen.findByPlaceholderText('0 3 * * 1');
    await userEvent.clear(input);
    await userEvent.type(input, value);
  }
  return { screen, userEvent, typeCron };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

describe('UpdatesSection cron field', () => {
  it('blocks Save for an impossible date and names the reason', async () => {
    const { screen, typeCron } = await setup('ok');
    await typeCron('0 0 31 2 *');

    expect(await screen.findByText(/^Invalid cron expression: .*day of month/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeDisabled();
    expect(screen.queryByText(/only in February/i)).not.toBeInTheDocument();
  });

  it('enables Save and says Custom schedule for an expression the library cannot read', async () => {
    const { screen, typeCron } = await setup('ok');
    await typeCron('H * * * *');

    expect(await screen.findByText('Custom schedule')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeEnabled();
  });

  it('describes an accepted expression', async () => {
    const { screen, typeCron } = await setup('ok');
    await typeCron('0 4 * * *');

    expect(await screen.findByText(/04:00 AM|4:00 AM/)).toBeInTheDocument();
  });

  it('shows no description for a typed expression before the parser is ready', async () => {
    const { screen, typeCron } = await setup('hang');
    await typeCron('0 0 31 2 *');

    expect(screen.queryByText(/only in February/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not load the schedule checker/)).not.toBeInTheDocument();
  });

  it('shows the checker notice and no description when the parser chunk fails to load', async () => {
    const { screen, typeCron } = await setup('fail');
    await typeCron('0 0 31 2 *');

    expect(await screen.findByText(/Could not load the schedule checker/)).toBeInTheDocument();
    expect(screen.queryByText(/only in February/i)).not.toBeInTheDocument();
  });
});
