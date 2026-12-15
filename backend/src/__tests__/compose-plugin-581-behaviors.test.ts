/**
 * Sencho delegates lifecycle, hooks, watch sync, and project naming to the bundled
 * Compose plugin. These tests cover public interfaces that must stay correct across
 * the v5.6.0 to v5.8.1 bump (pre_stop ordering, --wait with replicas, watch batching,
 * and stricter project resolution land in Compose itself; validating them end-to-end
 * needs a Docker daemon and is out of scope here).
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  findComposeVersionSkew,
  type ComposeVersionContainer,
} from '../helpers/composeVersionSkew';
import { readComposeProjectIdentity } from '../services/composeIdentity';
import {
  BUNDLED_COMPOSE_PLUGIN_VERSION,
  PRIOR_BUNDLED_COMPOSE_PLUGIN_VERSION,
} from './__helpers__/bundledComposeVersion';

const container = (over: Partial<ComposeVersionContainer> = {}): ComposeVersionContainer => ({
  service: 'web',
  composeVersion: PRIOR_BUNDLED_COMPOSE_PLUGIN_VERSION,
  oneOff: false,
  ...over,
});

describe('Compose plugin bump: composeVersionSkew one-time recreate', () => {
  it('names containers still labeled with the prior bundled Compose', () => {
    expect(
      findComposeVersionSkew([container(), container({ service: 'api' })], BUNDLED_COMPOSE_PLUGIN_VERSION),
    ).toEqual({
      runningVersion: BUNDLED_COMPOSE_PLUGIN_VERSION,
      services: [
        { service: 'api', createdBy: [PRIOR_BUNDLED_COMPOSE_PLUGIN_VERSION] },
        { service: 'web', createdBy: [PRIOR_BUNDLED_COMPOSE_PLUGIN_VERSION] },
      ],
    });
  });

  it('reports no skew once containers record the new bundled version', () => {
    const matching = (service: string): ComposeVersionContainer => ({
      service,
      composeVersion: BUNDLED_COMPOSE_PLUGIN_VERSION,
      oneOff: false,
    });
    expect(
      findComposeVersionSkew(
        [matching('web'), matching('api')],
        BUNDLED_COMPOSE_PLUGIN_VERSION,
      ),
    ).toEqual({
      runningVersion: BUNDLED_COMPOSE_PLUGIN_VERSION,
      services: [],
    });
  });

  it('stays clear on a later deploy when labels already match (no repeated skew)', () => {
    const afterFirstRecreate = findComposeVersionSkew(
      [container({ composeVersion: BUNDLED_COMPOSE_PLUGIN_VERSION })],
      BUNDLED_COMPOSE_PLUGIN_VERSION,
    );
    expect(afterFirstRecreate?.services).toEqual([]);
    expect(
      findComposeVersionSkew(
        [container({ composeVersion: BUNDLED_COMPOSE_PLUGIN_VERSION })],
        BUNDLED_COMPOSE_PLUGIN_VERSION,
      ),
    ).toEqual(afterFirstRecreate);
  });
});

describe('Compose v5.8.1 behaviors Sencho depends on (public interfaces)', () => {
  it('keeps single-name project resolution via the shared identity reader', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-compose-581-'));
    try {
      const stack = 'proj';
      const stackDir = path.join(dir, stack);
      await fs.mkdir(stackDir, { recursive: true });
      await fs.writeFile(
        path.join(stackDir, 'compose.yaml'),
        'name: ignored\nservices:\n  web:\n    image: alpine\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(stackDir, '.env'),
        'COMPOSE_PROJECT_NAME=from-env\n',
        'utf8',
      );
      await expect(readComposeProjectIdentity(stack, 1, dir)).resolves.toEqual({
        project: 'from-env',
        unknown: false,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

});