import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CronCheckerNotice } from '../CronCheckerNotice';

describe('CronCheckerNotice', () => {
  it('says the server still checks the expression on save', () => {
    render(<CronCheckerNotice />);
    expect(screen.getByText(/Could not load the schedule checker/)).toBeInTheDocument();
    expect(screen.getByText(/server still checks the expression when you save/)).toBeInTheDocument();
    expect(screen.getByText(/No preview is shown\./)).toBeInTheDocument();
  });
});
