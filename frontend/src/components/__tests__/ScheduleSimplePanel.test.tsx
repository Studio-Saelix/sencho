/**
 * The simple panel shows the description of a cron the app generated itself, so
 * it cannot be a refused expression: it needs neither the cron parser nor a
 * wait for it. The description is available on first render and the panel never
 * starts loading the parser chunk.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('ScheduleSimplePanel', () => {
  it('describes the generated cron immediately without loading the parser', async () => {
    vi.resetModules();
    const { render, screen, cleanup } = await import('@testing-library/react');
    cleanups.push(cleanup);
    const scheduling = await import('@/lib/scheduling');
    const { ScheduleSimplePanel } = await import('../ScheduleSimplePanel');

    const value = {
      frequency: 'daily' as const, minute: 0, hour: 3, weekdays: [], dayOfMonth: 1, date: null,
    };
    render(<ScheduleSimplePanel value={value} onChange={() => {}} derivedCron="0 3 * * *" error={null} />);

    expect(screen.getByText(/03:00 AM|3:00 AM/)).toBeInTheDocument();
    expect(screen.getByText(/0 3 \* \* \*/)).toBeInTheDocument();
    expect(scheduling.getCronParserStatus()).toBe('idle');
  });
});
