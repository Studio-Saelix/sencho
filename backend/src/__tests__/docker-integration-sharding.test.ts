/** Every Docker integration test file runs in exactly one CI shard. */
import { describe, expect, it } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';
import fs from 'fs';
import path from 'path';
import { DOCKER_INTEGRATION_DIR, DockerIntegrationSequencer, planShards } from './helpers/dockerIntegrationSharding';

const SHARDS = 4;
const FILES = fs.readdirSync(DOCKER_INTEGRATION_DIR, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.test.ts')).map((file) => file.split(path.sep).join('/')).sort();

describe('the shards of the Docker integration tests', () => {
  it('hold every test file exactly once, and none is empty', () => {
    const shards = planShards(FILES, SHARDS);
    expect(shards).toHaveLength(SHARDS);
    expect(shards.flat().sort()).toEqual(FILES);
    for (const shard of shards) expect(shard).not.toEqual([]);
  });

  it('do not depend on the order the files are found in', () => {
    expect(planShards([...FILES].reverse(), SHARDS)).toEqual(planShards(FILES, SHARDS));
  });

  it('place a file nobody recorded a time for', () => {
    const added = [...FILES, 'nested/brand-new.test.ts'];
    expect(planShards(added, SHARDS).flat().sort()).toEqual(added.sort());
  });

  it('are balanced by recorded time, not by the number of files', () => {
    const long = 'rollback-compose-project-name.test.ts';
    const short = ['new-a.test.ts', 'new-b.test.ts', 'new-c.test.ts'];
    // The three short files take less time together than the long one alone.
    expect(planShards([...short, long], 2)).toEqual([[long], short]);
  });

  it('are refused for a repeated file or more shards than files', () => {
    expect(() => planShards(['a.test.ts', 'a.test.ts'], 1)).toThrow('listed twice');
    expect(() => planShards(['a.test.ts'], 2)).toThrow('cannot fill 2 shards');
  });

  it('are what Vitest runs for each --shard value', async () => {
    const specs = FILES.map((file) => ({ moduleId: path.join(DOCKER_INTEGRATION_DIR, file) }) as TestSpecification);
    const run: string[] = [];
    for (let index = 1; index <= SHARDS; index += 1) {
      const sequencer = new DockerIntegrationSequencer({ config: { shard: { index, count: SHARDS } } } as unknown as Vitest);
      run.push(...(await sequencer.shard(specs)).map((spec) => spec.moduleId));
    }
    expect(run.sort()).toEqual(specs.map((spec) => spec.moduleId).sort());
  });
});
