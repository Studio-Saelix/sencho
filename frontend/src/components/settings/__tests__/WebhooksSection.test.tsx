import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/components/ui/toast-store', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ isAdmin: true, can: () => true }),
}));

vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({ activeNode: { id: 1 }, nodes: [{ id: 1, name: 'local' }], hasCapability: () => true }),
}));

vi.mock('../MastheadStatsContext', () => ({
  useMastheadStats: () => {},
}));

import { WebhooksSection } from '../WebhooksSection';

function webhook(id: number, name: string) {
  return {
    id, node_id: 1, name, stack_name: 'web', action: 'deploy', secret: '****', enabled: true, created_at: 0, updated_at: 0,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('WebhooksSection row buttons', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/webhooks')) return jsonResponse([webhook(1, 'Deploy storefront'), webhook(2, 'Nightly pull'), webhook(3, '  '), webhook(4, 'n'.repeat(80))]);
      return jsonResponse([]);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names the Copy URL and Recent executions buttons with the webhook so the rows can be told apart', async () => {
    render(<WebhooksSection />);
    expect(await screen.findByRole('button', { name: 'Copy URL for Deploy storefront' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy URL for Nightly pull' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recent executions for Deploy storefront' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recent executions for Nightly pull' })).toBeInTheDocument();
  });

  // The accessible name computation trims whitespace, so the exact attribute string is asserted.
  const labelsStartingWith = (prefix: string): (string | null)[] =>
    screen.getAllByRole('button').map((b) => b.getAttribute('aria-label')).filter((l) => l?.startsWith(prefix));

  it('falls back to the bare action, with no dangling "for" or trailing space, when a webhook has no readable name', async () => {
    render(<WebhooksSection />);
    await screen.findByRole('button', { name: 'Copy URL for Deploy storefront' });
    expect(labelsStartingWith('Copy URL')).toContain('Copy URL');
    expect(labelsStartingWith('Recent executions')).toContain('Recent executions');
    for (const label of [...labelsStartingWith('Copy URL'), ...labelsStartingWith('Recent executions')]) {
      expect(label).not.toMatch(/\sfor$|\s$/);
    }
  });

  it('shortens a very long webhook name in the label', async () => {
    render(<WebhooksSection />);
    await screen.findByRole('button', { name: 'Copy URL for Deploy storefront' });
    const long = labelsStartingWith('Copy URL for n');
    expect(long).toEqual([`Copy URL for ${'n'.repeat(60)}...`]);
  });

  it('keeps the visible words in the accessible name of the expander', async () => {
    render(<WebhooksSection />);
    const expander = await screen.findByRole('button', { name: 'Recent executions for Deploy storefront' });
    expect(expander).toHaveTextContent('Recent executions');
  });

  it('lets the row wrap on phones so the webhook name keeps its own line', async () => {
    render(<WebhooksSection />);
    const name = await screen.findByText('Deploy storefront');
    expect(name.className).toContain('max-md:basis-[calc(100%_-_1.5rem)]');
    expect(name.parentElement?.className).toContain('max-md:flex-wrap');
    expect(name.parentElement?.parentElement?.className).toContain('max-md:flex-wrap');
  });
});
