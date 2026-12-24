import { describe, expect, it } from 'vitest';
import { actionServices } from '../helpers/composeInvocation';

describe('actionServices', () => {
  it.each([
    [['compose', '-f', 'a.yaml', 'up', '-d', '--pull', 'never', 'web'], ['web']],
    [['compose', 'build', '--pull', 'web'], ['web']],
    [['compose', 'build', '--pull'], []],
    [['compose', '--env-file', '.env', 'pull', '--ignore-buildable'], []],
    [['compose', 'ps', '--format', 'json', '-a'], []],
    [['compose', '--profile', 'x', 'restart', '-t', '5', 'web', 'db'], ['web', 'db']],
  ])('finds the services in %j', (args, services) => {
    expect(actionServices(args)).toEqual(services);
  });
});
