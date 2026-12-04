import { describe, expect, it } from 'vitest';
import { withStackComposeLock } from '../helpers/stackComposeLock';

describe('withStackComposeLock', () => {
  it('runs holders of the same stack one at a time, in arrival order', async () => {
    const events: string[] = [];
    const first = withStackComposeLock(1, 'stack', async () => {
      events.push('first-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push('first-end');
    });
    const second = withStackComposeLock(1, 'stack', async () => {
      events.push('second-start');
      events.push('second-end');
    });

    await Promise.all([first, second]);
    expect(events).toEqual(['first-start', 'first-end', 'second-start', 'second-end']);
  });

  it('does not let a rejected holder block the next one', async () => {
    await expect(withStackComposeLock(1, 'stack', async () => { throw new Error('failed'); }))
      .rejects.toThrow('failed');
    await expect(withStackComposeLock(1, 'stack', async () => 'ran')).resolves.toBe('ran');
  });

  it('lets different stacks run independently', async () => {
    const events: string[] = [];
    const one = withStackComposeLock(1, 'one', async () => {
      events.push('one-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push('one-end');
    });
    const two = withStackComposeLock(1, 'two', async () => {
      events.push('two-start');
      events.push('two-end');
    });

    await Promise.all([one, two]);
    expect(events.slice(0, 2)).toEqual(['one-start', 'two-start']);
  });
});
