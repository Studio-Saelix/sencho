import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReadinessNodeMatrix } from '../ReadinessNodeMatrix';
import { READINESS_DOMAINS, type FleetReadinessNode } from '@/types/readiness';

const node = {
  id: 1,
  name: 'edge-01',
  type: 'remote',
  mode: 'proxy',
  transport: 'proxy',
  reachability: { probedLive: true, contactAt: null },
  state: 'healthy',
  cells: {},
  stackCount: 3,
} as unknown as FleetReadinessNode;

describe('ReadinessNodeMatrix layout', () => {
  it('uses a fixed table layout from md up so six domain columns fit the pane', () => {
    render(
      <ReadinessNodeMatrix
        domains={[...READINESS_DOMAINS]}
        nodes={[node]}
        findings={[]}
        now={Date.now()}
        onOpenNode={vi.fn()}
        onFocusCell={vi.fn()}
      />,
    );
    expect(screen.getByRole('table').className).toContain('md:table-fixed');
  });

  it('keeps the full domain name reachable when the header truncates', () => {
    render(
      <ReadinessNodeMatrix
        domains={[...READINESS_DOMAINS]}
        nodes={[node]}
        findings={[]}
        now={Date.now()}
        onOpenNode={vi.fn()}
        onFocusCell={vi.fn()}
      />,
    );
    expect(screen.getByTitle('Connectivity')).toBeTruthy();
    expect(screen.getByTitle('Policy sync')).toBeTruthy();
  });
});
