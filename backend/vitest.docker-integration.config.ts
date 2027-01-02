import { defineConfig } from 'vitest/config';
import { DockerIntegrationSequencer } from './src/__tests__/helpers/dockerIntegrationSharding';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/__tests__/docker-integration/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
    globalSetup: ['./src/__tests__/helpers/vitestGlobalSetup.ts'],
    setupFiles: ['./src/__tests__/helpers/unixSocketBindGuardSetup.ts'],
    pool: 'forks',
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 180_000,
    hookTimeout: 180_000,
    // CI runs one shard per runner: `--shard=1/4`. Without the flag every file runs.
    sequence: { concurrent: false, sequencer: DockerIntegrationSequencer },
  },
});
