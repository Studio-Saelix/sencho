import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({ nodes: [], refreshNodes: vi.fn() }),
}));
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';
import type { Node } from '@/context/NodeContext';
import { useNodeActions } from '../useNodeActions';

const CURRENT = 'http://node-a.example.invalid:1852';
const NEXT = 'http://node-b.example.invalid:1852';

function node(overrides: Partial<Node> = {}): Node {
  return {
    id: 7, name: 'edge', type: 'remote', mode: 'proxy', api_url: CURRENT,
    compose_dir: '/app/compose', is_default: false, status: 'online', created_at: 1,
    cordoned: false, cordoned_at: null, cordoned_reason: null,
    ...overrides,
  } as Node;
}

function Harness({ target }: { target: Node }) {
  const { openEdit, NodeActionModals } = useNodeActions();
  return (
    <>
      <button type="button" onClick={() => openEdit(target)}>Edit</button>
      {NodeActionModals}
    </>
  );
}

function openDialog(target = node()): void {
  render(<Harness target={target} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const url = () => screen.getByLabelText('Sencho API URL');
const token = () => screen.getByLabelText('API Token');
const saveButton = () => screen.getByRole('button', { name: 'Save changes' });
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const savedBody = () => {
  const call = vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'PUT')!;
  return JSON.parse(String(call[1]!.body)) as Record<string, unknown>;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiFetch).mockImplementation(async () => json({ success: true }));
});

describe('editing a node address', () => {
  it('asks for the token when the address changes, and saves both together', async () => {
    openDialog();
    expect(token()).not.toBeRequired();
    expect(saveButton()).toBeEnabled();

    type(url(), NEXT);
    expect(token()).toBeRequired();
    expect(token()).toHaveAccessibleDescription(/API URL changed, so enter the API token again/);
    expect(saveButton()).toBeDisabled();
    type(token(), '   ');
    expect(saveButton()).toBeDisabled();

    type(token(), 'token-for-node-b');
    expect(saveButton()).toBeEnabled();
    fireEvent.click(saveButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Node "edge" updated'));
    expect(savedBody()).toMatchObject({ api_url: NEXT, api_token: 'token-for-node-b' });
  });

  it('stops asking when the address is put back', () => {
    openDialog();
    type(url(), NEXT);
    type(url(), CURRENT);
    expect(token()).not.toBeRequired();
    expect(saveButton()).toBeEnabled();
  });

  it.each([`${CURRENT}/`, 'HTTP://Node-A.Example.Invalid:1852', ` ${CURRENT} `])(
    'does not ask when the same address is written as "%s"',
    async (same) => {
      openDialog();
      type(url(), same);
      expect(token()).not.toBeRequired();
      fireEvent.click(saveButton());
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(savedBody()).not.toHaveProperty('api_token');
    },
  );

  it('asks when one of several trailing slashes is removed', () => {
    openDialog(node({ api_url: `${CURRENT}/base//` }));
    type(url(), `${CURRENT}/base//  `);
    expect(token()).not.toBeRequired();
    type(url(), `${CURRENT}/base/`);
    expect(token()).toBeRequired();
  });

  it('asks when a Pilot node is switched to an address', () => {
    openDialog(node({ mode: 'pilot_agent', api_url: '' }));
    expect(saveButton()).toBeEnabled();
    fireEvent.click(screen.getByRole('combobox', { name: 'Mode' }));
    fireEvent.click(screen.getByRole('button', { name: /Distributed API Proxy/i }));
    type(url(), NEXT);
    expect(token()).toBeRequired();
    expect(saveButton()).toBeDisabled();
  });

  it.each([
    ['Pilot', node({ mode: 'pilot_agent', api_url: '' })],
    ['local', node({ type: 'local', api_url: '' })],
  ])('leaves a %s node saveable without a token', (_label, target) => {
    openDialog(target);
    expect(saveButton()).toBeEnabled();
  });

  it('shows the reason and stays open when the save is refused', async () => {
    const reason = 'The API URL changed. Enter the API token for the new address to save it.';
    vi.mocked(apiFetch).mockImplementation(async () => json({ error: reason, code: 'NODE_TOKEN_REQUIRED' }, 400));
    openDialog();
    fireEvent.click(saveButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(reason));
    expect(saveButton()).toBeInTheDocument();
  });
});
