import path from 'path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

export const DOCKER_INTEGRATION_DIR = path.resolve(__dirname, '../docker-integration');

/** Average seconds per file over recent CI runs. They only balance the shards: every file runs, listed or not. */
const SECONDS: Record<string, number> = {
  'rollback-compose-project-name.test.ts': 804,
  'rollback-rename-matrix.test.ts': 541,
  'project-claim-ownership.test.ts': 494,
  'rollback-mounted-file.test.ts': 294,
  'service-restore-image.test.ts': 138,
  'endpoint-provider-sencho-journey.test.ts': 101,
  'endpoint-provider-replacement.test.ts': 96,
  'stack-deletion-verified-snapshot.test.ts': 86,
  'recovery-restic-overwrite.test.ts': 61,
  'recovery-restic-roundtrip.test.ts': 54,
  'recovery-restic-browse.test.ts': 49,
  'exact-prior-image-rollback.test.ts': 36,
  'recovery-restic-fs-roundtrip.test.ts': 18,
  'recovery-restic-retention.test.ts': 17,
  'deploy-policy-git-project.test.ts': 14,
  'deploy-policy-git-rollback.test.ts': 12,
  'failed-pull-keeps-stack-running.test.ts': 12,
  'recovery-layer-model-equivalence.test.ts': 11,
  'deploy-policy-image-variant.test.ts': 9,
  'tunnel-compose-render.test.ts': 7,
  'deploy-policy-image-id.test.ts': 6,
  'sealed-secret-store.test.ts': 4,
  'captured-platform-render.test.ts': 3,
  'handoff-file-cross-uid.test.ts': 3,
  'authored-env-coverage.test.ts': 1,
  'exec-tty-stream.test.ts': 1,
  'git-env-coverage.test.ts': 1,
  'git-unowned-inputs-recovery.test.ts': 1,
  'sops-dotenv-compose-roundtrip.test.ts': 1,
};
/** For a file with no recorded time, such as a new one. */
const DEFAULT_SECONDS = 60;

/**
 * Puts every file in exactly one shard: the longest first, each into the shard
 * with the least work so far. The same files give the same shards in any order.
 */
export function planShards(files: readonly string[], count: number): string[][] {
  if (new Set(files).size !== files.length) throw new Error('A Docker integration test file is listed twice');
  if (files.length < count) throw new Error(`${files.length} Docker integration test files cannot fill ${count} shards`);
  const seconds = (file: string) => SECONDS[file] ?? DEFAULT_SECONDS;
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], total: 0 }));
  for (const file of [...files].sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1))) {
    const shard = shards.reduce((least, next) => (next.total < least.total ? next : least));
    shard.files.push(file);
    shard.total += seconds(file);
  }
  return shards.map((shard) => shard.files);
}

/** Serves `vitest --shard=<index>/<count>` from the files Vitest itself found, so none can be missed. */
export class DockerIntegrationSequencer extends BaseSequencer {
  async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return specs;
    const name = (spec: TestSpecification) => path.relative(DOCKER_INTEGRATION_DIR, spec.moduleId).split(path.sep).join('/');
    const mine = new Set(planShards(specs.map(name), shard.count)[shard.index - 1]);
    return specs.filter((spec) => mine.has(name(spec)));
  }
}
