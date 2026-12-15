import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TemplateTile } from './TemplateTile';
import type { Template } from './types';

function tile(over: Partial<Template>) {
  const template = { title: 'Probe', description: 'A probe.', image: 'probe:1', ...over } as Template;
  render(<TemplateTile template={template} onSelect={vi.fn()} imgError={false} onImgError={vi.fn()} />);
}

describe('TemplateTile scan badge', () => {
  it('shows No known CVEs only for a clean scan that read packages', () => {
    tile({ scan_status: 'clean' });
    expect(screen.getByText('No known CVEs')).toBeInTheDocument();
  });

  it('shows Not verified, never a pass, when no packages were read or coverage is unknown', () => {
    tile({ scan_status: 'unverified' });
    expect(screen.getByText('Not verified')).toBeInTheDocument();
    expect(screen.queryByText('No known CVEs')).not.toBeInTheDocument();
  });
});
