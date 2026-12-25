/**
 * Rollback contract for a template deploy refused by the external-network gate.
 *
 * The gate's diagnosis quotes Docker Compose's own stderr, and Compose's stderr
 * for a malformed compose file contains wording that the generic error rules
 * also match (a YAML complaint, a missing-variable complaint). Those rules carry
 * `canSilentlyRollback: false` because a container may already be running when
 * they fire. A pre-flight refusal is not that case: nothing was ever started,
 * so it must always roll back, and its own message must reach the operator
 * rather than being replaced by a rule's paraphrase.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

const mockResolveMissingExternalNetworks = vi.fn();

vi.mock('../services/network/resolveMissingExternalNetworks', () => ({
  resolveMissingExternalNetworks: (...args: unknown[]) => mockResolveMissingExternalNetworks(...args),
}));

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let adminToken: string;
let ComposeService: typeof import('../services/ComposeService').ComposeService;

/** A render failure whose quoted stderr carries YAML wording the rules match. */
const YAML_WORDED_RENDER_ERROR =
  'Sencho could not render the effective Compose model: yaml: line 4: mapping values are not allowed here '
  + 'Check the compose and env files for a YAML syntax error, an unresolved include or merge, or a required variable with no value.';

const minimalTemplate = {
  title: 'rollback-probe',
  description: 'placeholder',
  image: 'nginx:alpine',
};

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ ComposeService } = await import('../services/ComposeService'));

  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');

  const passwordHash = await bcrypt.hash('password123', 1);
  const id = DatabaseService.getInstance().addUser({
    username: 'rollback-admin',
    password_hash: passwordHash,
    role: 'admin',
  });
  const user = DatabaseService.getInstance().getUserById(id)!;
  adminToken = signTestSession(
    { username: user.username, role: 'admin', tv: user.token_version },
    TEST_JWT_SECRET,
    { expiresIn: '5m' },
  );

  ({ app } = await import('../index'));
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

// These tests are about the external-network gate and the rollback. The secret
// volume guard renders the stack on its own and would refuse an unrenderable
// one first; secret-volume-deploy-guard.test.ts covers it.
function passSecretVolumeGuard(): void {
  vi.spyOn(ComposeService.prototype, 'evaluateSecretVolumeUse').mockResolvedValue(null);
  vi.spyOn(ComposeService.prototype, 'evaluateHookVolumeCleanup').mockResolvedValue(null);
}

beforeEach(() => {
  passSecretVolumeGuard();
});

describe('POST /api/templates/deploy refused by the external-network gate', () => {
  it('rolls back and reports the real cause even when the quoted stderr matches an error rule', async () => {
    // Rollback stage 1 would shell out to docker; nothing was ever started, so
    // there is nothing to bring down.
    const downStack = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'yaml-worded',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'yaml-worded', template: minimalTemplate });

    expect(res.status).toBe(500);
    // The generic YAML_SYNTAX rule would have suppressed the rollback and left
    // the broken compose.yaml on disk, making a retry fail on a name conflict.
    expect(res.body.rolledBack).toBe(true);
    expect(downStack).toHaveBeenCalledWith('yaml-worded', { removeVolumes: true });
    // The operator gets the diagnosis, not "Syntax error in compose.yaml".
    expect(res.body.error).toBe(YAML_WORDED_RENDER_ERROR);
    expect(res.body.error).toContain('mapping values are not allowed here');
    expect(res.body.ruleId).toBe('missing_external_networks');
  });

  it('leaves nothing on disk, so the same name can be retried', async () => {
    vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'retryable',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'retryable', template: minimalTemplate });

    const { FileSystemService } = await import('../services/FileSystemService');
    const stacks = await FileSystemService.getInstance().getStacks();
    expect(stacks).not.toContain('retryable');
  });
});

describe('POST /api/templates/deploy refused after the candidate pull', () => {
  it('answers with the policy block and never takes down a runtime it did not replace', async () => {
    const { PulledCandidateBlockedError } = await import('../helpers/policyGate');
    const downStack = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new PulledCandidateBlockedError({
      policy: { id: 1, name: 'prod-gate' } as never,
      violations: [{
        imageRef: 'nginx:alpine', severity: 'CRITICAL', criticalCount: 1, highCount: 0,
        kevCount: 0, fixableCount: 0, reasons: ['severity'], scanId: 9,
      }],
      evidence: { outcome: 'block', records: [], applications: [], summary: 'Proven by severity' },
    }));

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'candidate-block', template: minimalTemplate });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('policy_blocked');
    expect(res.body.policy.name).toBe('prod-gate');
    expect(downStack).not.toHaveBeenCalled();
    // The half-created stack is removed, so the same name can be retried.
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).not.toContain('candidate-block');
  });
});

describe('POST /api/templates/deploy rolled back through the real teardown', () => {
  it('still removes the files of a stack Compose cannot render, taking it down without volumes, so the same name can be retried', async () => {
    vi.restoreAllMocks();
    passSecretVolumeGuard();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
    // Compose rejects the project, as it does for the malformed file that failed the deploy.
    vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
      rendered: null, stderr: 'yaml: line 4', code: 15, timedOut: false,
    });
    const execute = vi.spyOn(ComposeService.prototype as unknown as { execute: () => Promise<void> }, 'execute')
      .mockResolvedValue(undefined);
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'real-teardown',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'real-teardown', template: minimalTemplate });

    expect(res.status).toBe(500);
    expect(res.body.rolledBack).toBe(true);
    // The volume removal was refused (nothing could be checked), so the stack was
    // taken down on its own and no volume was removed.
    const argLists = execute.mock.calls.map((call) => (call as unknown[])[1] as string[]);
    expect(argLists.length).toBeGreaterThan(0);
    expect(argLists.some((args) => args.includes('--volumes'))).toBe(false);
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).not.toContain('real-teardown');
  });
});

describe('POST /api/templates/deploy when the volume removal of the rollback is refused', () => {
  it('rolls back by taking the stack down without removing volumes, and still removes its files', async () => {
    const { RecoveryVolumeProtectedError } = await import('../helpers/recoveryVolumeGuard');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const downStack = vi.spyOn(ComposeService.prototype, 'downStack')
      .mockRejectedValueOnce(new RecoveryVolumeProtectedError('declares a recovery repository volume'))
      .mockResolvedValue(undefined);
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'repo-volume-rollback',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'repo-volume-rollback', template: minimalTemplate });

    expect(res.status).toBe(500);
    expect(res.body.rolledBack).toBe(true);
    expect(downStack.mock.calls).toEqual([
      ['repo-volume-rollback', { removeVolumes: true }],
      ['repo-volume-rollback', { allowUnverifiedRender: true }],
    ]);
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).not.toContain('repo-volume-rollback');
  });
});

describe('POST /api/templates/deploy when the plain teardown after a refused volume removal is refused', () => {
  it('keeps the stack files, because the endpoint guard says containers may still be running', async () => {
    const { RecoveryVolumeProtectedError } = await import('../helpers/recoveryVolumeGuard');
    const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointGuard');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(ComposeService.prototype, 'downStack')
      .mockRejectedValueOnce(new RecoveryVolumeProtectedError('volumes could not be read'))
      .mockRejectedValueOnce(new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' }));
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'second-refused',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'second-refused', template: minimalTemplate });

    expect(res.status).toBe(500);
    expect(res.body.rolledBack).toBe(false);
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).toContain('second-refused');
  });
});

describe('POST /api/templates/deploy when the rollback teardown is refused', () => {
  it('keeps the stack files, because containers may still be running, and reports no rollback', async () => {
    const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointGuard');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' }),
    );
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'refused-down',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'refused-down', template: minimalTemplate });

    expect(res.status).toBe(500);
    expect(res.body.rolledBack).toBe(false);
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).toContain('refused-down');
  });
});

describe('POST /api/templates/deploy when a data restore fence refuses the rollback teardown', () => {
  it('keeps the stack files, because nothing was taken down, and reports no rollback', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new DataRestoreFenceError('/srv/data', 'browse', 'directory'),
    );
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'fenced-down',
      networks: [],
      declaredExternalCount: 0,
      renderError: YAML_WORDED_RENDER_ERROR,
    });

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'fenced-down', template: minimalTemplate });

    expect(res.body.rolledBack).toBe(false);
    // The deploy failed for its own reason; the teardown's refusal is named as the fence's.
    expect(res.status).toBe(500);
    expect(res.body.rollbackRefusal).toMatchObject({ code: 'data_restore' });
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).toContain('fenced-down');
  });
});

describe('POST /api/templates/deploy when a data restore fence refuses the deploy itself', () => {
  it('answers 409 data_restore, takes nothing down, and removes the files it wrote', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    const deploy = vi.spyOn(ComposeService.prototype, 'deployStack')
      .mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    try {
      const res = await request(app)
        .post('/api/templates/deploy')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ stackName: 'fenced-deploy', template: minimalTemplate });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'data_restore', rolledBack: true });
      expect(down).not.toHaveBeenCalled();
      expect(errors.mock.calls.filter(([first]) => String(first).includes('Deploy failed'))).toEqual([]);
      const { FileSystemService } = await import('../services/FileSystemService');
      expect(await FileSystemService.getInstance().getStacks()).not.toContain('fenced-deploy');
    } finally {
      deploy.mockRestore();
      down.mockRestore();
      errors.mockRestore();
    }
  });

  it('answers 409 data_restore when the save is refused, and says whether the files it wrote could be removed', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const { FileSystemService } = await import('../services/FileSystemService');
    const deploy = vi.spyOn(ComposeService.prototype, 'deployStack');
    const save = vi.spyOn(FileSystemService.prototype, 'saveStackContent')
      .mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    try {
      const res = await request(app)
        .post('/api/templates/deploy')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ stackName: 'fenced-save', template: minimalTemplate });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'data_restore', rolledBack: true });
      expect(deploy).not.toHaveBeenCalled();
      expect(await FileSystemService.getInstance().getStacks()).not.toContain('fenced-save');

      // The cleanup is file work the same fence can refuse: the files stay, and the answer says so.
      const remove = vi.spyOn(FileSystemService.prototype, 'deleteStack')
        .mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      save.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
      const kept = await request(app)
        .post('/api/templates/deploy')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ stackName: 'fenced-save-kept', template: minimalTemplate });
      expect(kept.status).toBe(409);
      expect(kept.body).toMatchObject({ code: 'data_restore', rolledBack: false });
      remove.mockRestore();
    } finally {
      save.mockRestore();
      deploy.mockRestore();
    }
  });
});

describe('POST /api/templates/deploy refused by the alias-expansion guard', () => {
  const REFUSAL = 'Compose file "compose.yaml" expands to more than 250,000 nodes, normally through nested YAML aliases. Sencho refused to run it.';

  it('does not read the refused rollback down as a failed rollback: nothing was started, so the files go', async () => {
    const { ComposeExpansionRefusal } = await import('../helpers/composeExpansionGuard');
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'none_declared', autoCreateEnabled: false, stackName: 'refused-template', networks: [], declaredExternalCount: 0,
    });
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new ComposeExpansionRefusal(REFUSAL));
    // The guard refuses the down as well: downStack no longer swallows it.
    const downStack = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(new ComposeExpansionRefusal(REFUSAL));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'refused-template', template: minimalTemplate });

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('nested YAML aliases');
    expect(downStack).toHaveBeenCalled();
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).not.toContain('refused-template');
    expect(res.body.rolledBack).toBe(true);
  });

  it.each([
    ['removes the files when the deploy was refused over another project, because nothing was started', true],
    ['keeps the files when only the take down was refused, because containers may run', false],
  ])('%s', async (_label, deployRefused) => {
    const { ComposeProjectClaimError } = await import('../services/ComposeService');
    const claimed = new ComposeProjectClaimError('The Compose project has a running container (other) from another folder (/srv/other).');
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'none_declared', autoCreateEnabled: false, stackName: 'claimed-template', networks: [], declaredExternalCount: 0,
    });
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(deployRefused ? claimed : new Error('exit code 1'));
    vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(claimed);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'claimed-template', template: minimalTemplate });

    expect(res.status).toBe(500);
    expect(res.body.rolledBack).toBe(deployRefused);
    const { FileSystemService } = await import('../services/FileSystemService');
    const stacks = await FileSystemService.getInstance().getStacks();
    expect(stacks.includes('claimed-template')).toBe(!deployRefused);
    if (!deployRefused) await FileSystemService.getInstance().deleteStack('claimed-template');
  });
});

describe('POST /api/templates/deploy when the template reaches a reserved secret volume', () => {
  it('answers 423, takes the stack down without removing volumes, and removes its files', async () => {
    const { SecretVolumeProtectedError } = await import('../helpers/secretVolume');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(ComposeService.prototype, 'deployStack')
      .mockRejectedValueOnce(new SecretVolumeProtectedError('Sencho refused to run "secret-template" because it would reach a secret volume.'));
    const downStack = vi.spyOn(ComposeService.prototype, 'downStack')
      .mockRejectedValueOnce(new SecretVolumeProtectedError('This stack declares a volume Sencho reserves for a secret.'))
      .mockResolvedValue(undefined);

    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName: 'secret-template', template: minimalTemplate });

    expect(res.status).toBe(423);
    expect(res.body).toMatchObject({ code: 'secret_volume_protected', rolledBack: true });
    expect(downStack.mock.calls).toEqual([
      ['secret-template', { removeVolumes: true }],
      ['secret-template', { allowUnverifiedRender: true }],
    ]);
    const { FileSystemService } = await import('../services/FileSystemService');
    expect(await FileSystemService.getInstance().getStacks()).not.toContain('secret-template');
  });
});
