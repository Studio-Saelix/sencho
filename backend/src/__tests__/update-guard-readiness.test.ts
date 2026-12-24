import { describe, it, expect } from 'vitest';
import {
  aggregateVerdict,
  backupSlotSignal,
  containersSignal,
  diskSignal,
  driftSignal,
  healthchecksSignal,
  preflightSignal,
  updatePreviewSignal,
  buildServicesSignal,
  composeVersionSignal,
} from '../services/updateGuard/readiness';
import type { ContainerProbe, ReadinessSignal } from '../services/updateGuard/types';
import type { AssuranceCoverage } from '../services/assurance/types';
import { parseCoverage } from '../services/assurance/coverage';

/** A run where every verdict-affecting check ran. */
const COMPLETE: AssuranceCoverage = { state: 'complete', evaluated: 42, notApplicable: 0, skipped: [] };

/** A run that skipped two port/network checks because the node snapshot failed. */
const PARTIAL: AssuranceCoverage = {
  state: 'partial', evaluated: 40, notApplicable: 0,
  skipped: [
    { ruleId: 'port-conflict-node', missing: ['node-state'], affectsVerdict: true },
    { ruleId: 'new-network', missing: ['node-state'], affectsVerdict: true },
    { ruleId: 'compose-version-mismatch', missing: ['node-state', 'compose-version'], affectsVerdict: false },
  ],
};

const UNRECORDED: AssuranceCoverage = { state: 'unrecorded', evaluated: 0, notApplicable: 0, skipped: [] };
import type { UpdatePreviewImage, UpdatePreviewSummary } from '../services/UpdatePreviewService';

const NOW = 1_750_000_000_000;

const probe = (over: Partial<ContainerProbe> = {}): ContainerProbe => ({
  name: 'app-web-1',
  state: 'running',
  health: null,
  exitCode: null,
  hasHealthcheck: false,
  restartPolicy: 'unless-stopped',
  mounts: [],
  service: 'web',
  composeVersion: '5.8.1',
  oneOff: false,
  ...over,
});

const summary = (over: Partial<UpdatePreviewSummary> = {}): UpdatePreviewSummary => ({
  has_update: false,
  primary_image: null,
  current_tag: null,
  next_tag: null,
  semver_bump: 'none',
  update_kind: 'none',
  blocked: false,
  blocked_reason: null,
  has_build_services: false,
  rebuild_available: false,
  check_status: 'ok',
  verification_failed: false,
  verification_error: null,
  ...over,
});

describe('preflightSignal', () => {
  const cases = [
    { activeStatus: 'never-run', expected: 'unknown', affects: false },
    { activeStatus: 'blocker', expected: 'blocked', affects: true },
    { activeStatus: 'unrenderable', expected: 'attention', affects: true },
    { activeStatus: 'high', expected: 'attention', affects: true },
    { activeStatus: 'warning', expected: 'warning', affects: true },
    { activeStatus: 'pass', expected: 'ok', affects: true },
    { activeStatus: 'info', expected: 'ok', affects: true },
  ] as const;

  it.each(cases)('maps preflight activeStatus $activeStatus to $expected', ({ activeStatus, expected, affects }) => {
    const signal = preflightSignal({ activeStatus, coverage: COMPLETE });
    expect(signal.status).toBe(expected);
    expect(signal.affectsVerdict).toBe(affects);
  });

  it('degrades a read failure to a non-verdict-affecting unknown', () => {
    const signal = preflightSignal('error');
    expect(signal.status).toBe('unknown');
    expect(signal.affectsVerdict).toBe(false);
  });

  it('does not report a partial clean run as passed', () => {
    const signal = preflightSignal({ activeStatus: 'pass', coverage: PARTIAL });
    expect(signal.status).toBe('unknown');
    expect(signal.affectsVerdict).toBe(false);
    expect(signal.detail).toContain('2 checks could not run: node state unavailable');
  });

  it('does not ask for another run when only the variables in env and label files are left out', () => {
    const leftOut: AssuranceCoverage['skipped'][number] = { ruleId: 'env-unset', missing: ['env-file-variables'], affectsVerdict: true };
    const detail = (skipped: AssuranceCoverage['skipped']) => (
      preflightSignal({ activeStatus: 'pass', coverage: { state: 'partial', evaluated: 10, notApplicable: 0, skipped } }).detail
    );
    expect(detail([leftOut])).toMatch(/1 check could not run: variables in env and label files left out\.$/);
    expect(detail([leftOut, { ...leftOut, missing: ['node-state'] }])).toContain('Run preflight again');
  });

  it('does not report a partial run as passed when its skipped list names no readable check', () => {
    const stored = (skipped: unknown[]) => parseCoverage(JSON.stringify({ state: 'partial', evaluated: 9, notApplicable: 0, skipped }));
    const malformed = [
      { ruleId: 'privileged', missing: ['node-state'], affectsVerdict: 'true' },
      { ruleId: 'privileged', missing: 'node-state', affectsVerdict: true },
    ];
    for (const coverage of [stored([]), stored(malformed)]) {
      expect(coverage.state).toBe('partial');
      const signal = preflightSignal({ activeStatus: 'pass', coverage });
      expect(signal.status).toBe('unknown');
      expect(signal.affectsVerdict).toBe(false);
      expect(signal.detail).toContain('1 or more checks could not run');
    }
  });

  it('does not report an unrecorded run as passed', () => {
    for (const activeStatus of ['pass', 'info'] as const) {
      const signal = preflightSignal({ activeStatus, coverage: UNRECORDED });
      expect(signal.status).toBe('unknown');
      expect(signal.affectsVerdict).toBe(false);
      expect(signal.detail).toContain('coverage was not recorded');
    }
  });

  it('treats a report with no coverage field as unrecorded', () => {
    const signal = preflightSignal({ activeStatus: 'pass' });
    expect(signal.status).toBe('unknown');
    expect(signal.affectsVerdict).toBe(false);
  });

  it('leaves finding-derived statuses unchanged by coverage', () => {
    expect(preflightSignal({ activeStatus: 'blocker', coverage: PARTIAL }).status).toBe('blocked');
    const high = preflightSignal({ activeStatus: 'high', coverage: PARTIAL });
    expect(high.status).toBe('attention');
    expect(high.affectsVerdict).toBe(true);
    expect(preflightSignal({ activeStatus: 'warning', coverage: UNRECORDED }).status).toBe('warning');
    expect(preflightSignal({ activeStatus: 'unrenderable', coverage: PARTIAL }).status).toBe('attention');
  });
});

describe('driftSignal', () => {
  it('warns on open findings and is ok at zero', () => {
    expect(driftSignal(2).status).toBe('warning');
    expect(driftSignal(0).status).toBe('ok');
    expect(driftSignal('error')).toMatchObject({ status: 'unknown', affectsVerdict: false });
  });
});

describe('containersSignal', () => {
  it('is ok when all containers run normally', () => {
    expect(containersSignal([probe(), probe({ name: 'app-db-1' })]).status).toBe('ok');
  });

  it('warns when the stack is not running', () => {
    const signal = containersSignal([]);
    expect(signal.status).toBe('warning');
    expect(signal.detail).toContain('not running');
  });

  it('flags unhealthy, restarting, and crashed containers for review', () => {
    expect(containersSignal([probe({ health: 'unhealthy' })]).status).toBe('attention');
    expect(containersSignal([probe({ state: 'restarting' })]).status).toBe('attention');
    expect(containersSignal([probe({ state: 'exited', exitCode: 1 })]).status).toBe('attention');
  });

  it('does not flag a cleanly exited container', () => {
    expect(containersSignal([probe(), probe({ state: 'exited', exitCode: 0 })]).status).toBe('ok');
  });

  it('treats a docker error as a verdict-affecting unknown', () => {
    expect(containersSignal('error')).toMatchObject({ status: 'unknown', affectsVerdict: true });
  });
});

describe('healthchecksSignal', () => {
  it('is informational and never affects the verdict', () => {
    for (const input of [[probe()], [probe({ hasHealthcheck: true })], [], 'error'] as const) {
      const signal = healthchecksSignal(input as ContainerProbe[] | 'error');
      expect(signal.status).toBe('ok');
      expect(signal.affectsVerdict).toBe(false);
    }
  });

  it('states coverage and missing restart policies', () => {
    const signal = healthchecksSignal([
      probe({ hasHealthcheck: true }),
      probe({ name: 'app-db-1', restartPolicy: null }),
    ]);
    expect(signal.detail).toContain('1 of 2');
    expect(signal.detail).toContain('no restart policy');
  });
});

describe('updatePreviewSignal', () => {
  it('reflects a policy block as blocked', () => {
    const signal = updatePreviewSignal(summary({ blocked: true, blocked_reason: 'Policy "prod" blocks critical CVEs' }));
    expect(signal.status).toBe('blocked');
    expect(signal.detail).toContain('prod');
  });

  it('flags a major bump for review', () => {
    expect(updatePreviewSignal(summary({ has_update: true, semver_bump: 'major', current_tag: '1.9.0', next_tag: '2.0.0' })).status).toBe('attention');
  });

  it('warns on an unclassifiable pending update', () => {
    expect(updatePreviewSignal(summary({ has_update: true, semver_bump: 'unknown' })).status).toBe('warning');
  });

  it('is ok for patch and digest updates and for no update', () => {
    expect(updatePreviewSignal(summary({ has_update: true, semver_bump: 'patch', update_kind: 'tag' })).status).toBe('ok');
    expect(updatePreviewSignal(summary({ has_update: true, update_kind: 'digest' })).status).toBe('ok');
    expect(updatePreviewSignal(summary()).status).toBe('ok');
  });

  it('warns when only local build services need a rebuild', () => {
    const signal = updatePreviewSignal(summary({ rebuild_available: true, has_build_services: true }));
    expect(signal.status).toBe('warning');
    expect(signal.detail).toContain('rebuild');
  });

  it('notes build services on a pending registry update', () => {
    const signal = updatePreviewSignal(summary({
      has_update: true,
      semver_bump: 'patch',
      update_kind: 'tag',
      has_build_services: true,
    }));
    expect(signal.detail).toContain('Local build services');
  });

  it('degrades a preview failure to a non-verdict-affecting unknown', () => {
    expect(updatePreviewSignal('error')).toMatchObject({ status: 'unknown', affectsVerdict: false });
  });

  it('reports detection disabled without treating it as up to date', () => {
    const signal = updatePreviewSignal(summary({ detection_disabled: true, has_update: false }));
    expect(signal.status).toBe('unknown');
    expect(signal.affectsVerdict).toBe(false);
    expect(signal.detail).toMatch(/disabled/i);
  });
});

describe('buildServicesSignal', () => {
  it('is ok when no build services are declared', () => {
    expect(buildServicesSignal([]).status).toBe('ok');
  });

  it('warns with service names when build services exist', () => {
    const signal = buildServicesSignal(['app', 'worker']);
    expect(signal.status).toBe('warning');
    expect(signal.affectsVerdict).toBe(false);
    expect(signal.detail).toContain('app, worker');
  });

  it('degrades read failures to unknown', () => {
    expect(buildServicesSignal('error')).toMatchObject({ status: 'unknown', affectsVerdict: false });
  });
});

describe('backupSlotSignal', () => {
  it('is ok with an existing backup and warns without one', () => {
    expect(backupSlotSignal({ exists: true, timestamp: NOW - 60_000 }, NOW).status).toBe('ok');
    expect(backupSlotSignal({ exists: false, timestamp: null }, NOW).status).toBe('warning');
    expect(backupSlotSignal('error', NOW)).toMatchObject({ status: 'unknown', affectsVerdict: false });
  });
});

describe('diskSignal', () => {
  it('grades disk pressure against the alert threshold', () => {
    expect(diskSignal({ usePercent: 50, limitPercent: 90 }).status).toBe('ok');
    expect(diskSignal({ usePercent: 86, limitPercent: 90 }).status).toBe('warning');
    expect(diskSignal({ usePercent: 90, limitPercent: 90 }).status).toBe('attention');
    expect(diskSignal({ usePercent: 97, limitPercent: 90 }).status).toBe('attention');
    expect(diskSignal(null)).toMatchObject({ status: 'unknown', affectsVerdict: false });
    expect(diskSignal('error')).toMatchObject({ status: 'unknown', affectsVerdict: false });
  });
});

describe('aggregateVerdict', () => {
  const signal = (status: ReadinessSignal['status'], affectsVerdict = true): ReadinessSignal => ({
    id: 'drift',
    status,
    title: 't',
    detail: 'd',
    affectsVerdict,
  });

  it('orders blocked > attention > unknown > warning > ready', () => {
    expect(aggregateVerdict([signal('ok'), signal('blocked'), signal('attention'), signal('unknown'), signal('warning')])).toBe('blocked');
    expect(aggregateVerdict([signal('ok'), signal('attention'), signal('unknown'), signal('warning')])).toBe('review_required');
    expect(aggregateVerdict([signal('ok'), signal('unknown'), signal('warning')])).toBe('unknown');
    expect(aggregateVerdict([signal('ok'), signal('warning')])).toBe('ready_with_warnings');
    expect(aggregateVerdict([signal('ok'), signal('ok')])).toBe('ready');
  });

  it('ignores informational unknowns', () => {
    expect(aggregateVerdict([signal('ok'), signal('unknown', false)])).toBe('ready');
    expect(aggregateVerdict([signal('warning'), signal('unknown', false)])).toBe('ready_with_warnings');
  });

  it('reaches every verdict from realistic signal sets', () => {
    expect(aggregateVerdict([preflightSignal({ activeStatus: 'blocker' }), driftSignal(0)])).toBe('blocked');
    expect(aggregateVerdict([preflightSignal({ activeStatus: 'high' }), driftSignal(0)])).toBe('review_required');
    expect(aggregateVerdict([containersSignal('error'), driftSignal(0)])).toBe('unknown');
    expect(aggregateVerdict([driftSignal(1), preflightSignal({ activeStatus: 'pass', coverage: COMPLETE })])).toBe('ready_with_warnings');
    expect(aggregateVerdict([driftSignal(0), preflightSignal({ activeStatus: 'pass', coverage: COMPLETE }), healthchecksSignal([probe()])])).toBe('ready');
  });
});

describe('composeVersionSignal', () => {
  it('warns when a container was created by another Compose version', () => {
    const signal = composeVersionSignal({
      runningVersion: '5.8.1',
      services: [
        { service: 'app', createdBy: ['2.38.1'] },
        { service: 'proxy', createdBy: ['2.38.1'] },
      ],
    });
    expect(signal.id).toBe('compose_version');
    expect(signal.title).toBe('Compose version');
    expect(signal.status).toBe('warning');
    expect(signal.affectsVerdict).toBe(true);
    expect(signal.detail).toContain('app and proxy were created by Docker Compose 2.38.1');
    expect(signal.detail).toContain('This update runs Docker Compose 5.8.1');
    expect(signal.detail).toContain('can recreate them even where nothing changed');
  });

  it('uses the singular for one affected service', () => {
    const signal = composeVersionSignal({ runningVersion: '5.8.1', services: [{ service: 'proxy', createdBy: ['2.38.1'] }] });
    expect(signal.detail).toContain('proxy was created by Docker Compose 2.38.1');
    expect(signal.detail).toContain('can recreate it even where nothing changed');
  });

  it('is ok when no container records another version, including an empty stack', () => {
    // An all-match stack and a stack with no containers yet both arrive as an
    // empty service list, so they share one branch and one wording.
    const signal = composeVersionSignal({ runningVersion: '5.8.1', services: [] });
    expect(signal.status).toBe('ok');
    expect(signal.affectsVerdict).toBe(true);
    expect(signal.detail).toContain('No container in this stack was created by another Docker Compose version');
    expect(signal.detail).toContain('Docker Compose 5.8.1');
  });

  it('is an informational unknown when the version cannot be read', () => {
    for (const input of [null, 'error' as const]) {
      const signal = composeVersionSignal(input);
      expect(signal.status).toBe('unknown');
      expect(signal.affectsVerdict).toBe(false);
      expect(signal.detail).toContain('cannot tell');
    }
  });

  it('only reaches ready_with_warnings, never a stronger verdict, on its own', () => {
    const signal = composeVersionSignal({ runningVersion: '5.8.1', services: [{ service: 'proxy', createdBy: ['2.38.1'] }] });
    expect(aggregateVerdict([composeVersionSignal(null), signal])).toBe('ready_with_warnings');
    expect(aggregateVerdict([composeVersionSignal(null)])).toBe('ready');
  });
});

describe('updatePreviewSignal verification failure', () => {
  it('does not claim no pending update when digest verification failed', () => {
    const signal = updatePreviewSignal(summary({
      verification_failed: true,
      verification_error: 'Registry unreachable',
    }));
    expect(signal.status).toBe('unknown');
    expect(signal.detail).toMatch(/Digest verification failed/);
    expect(signal.detail).toMatch(/Registry unreachable/);
    expect(signal.detail).not.toMatch(/No pending image update detected/);
  });

  it('holds a confirmed update for review, not ok, when another image failed digest verification', () => {
    const signal = updatePreviewSignal(summary({
      has_update: true,
      semver_bump: 'patch',
      update_kind: 'digest',
      verification_failed: true,
      verification_error: 'Registry unreachable',
    }));
    expect(signal.status).toBe('attention');
    expect(signal.detail).toMatch(/Registry unreachable/);
  });

  it('holds a pending rebuild for review, not verification-only, when another image failed digest verification', () => {
    const signal = updatePreviewSignal(summary({
      rebuild_available: true,
      has_build_services: true,
      verification_failed: true,
      verification_error: 'Registry unreachable',
    }));
    expect(signal.status).toBe('attention');
    expect(signal.detail).toMatch(/rebuild/);
    expect(signal.detail).toMatch(/Registry unreachable/);
  });

  const image = (over: Partial<UpdatePreviewImage> = {}): UpdatePreviewImage => ({
    service: 'web',
    image: 'nginx:1',
    current_tag: '1',
    next_tag: null,
    has_update: false,
    digest_update: false,
    tag_update: false,
    semver_bump: 'none',
    check_status: 'ok',
    check_error: null,
    digest_error: null,
    ...over,
  });

  it('keeps a single image with its own confirmed update ok even though that same image also failed its own digest check', () => {
    // has_update and check_error are independent per image; there is no
    // "other image" here, so per-image detail must clear the review hold
    // that the aggregate-only fallback would otherwise apply.
    const signal = updatePreviewSignal(
      summary({ has_update: true, semver_bump: 'patch', update_kind: 'tag', verification_failed: true, verification_error: 'Registry unreachable' }),
      [image({ has_update: true, check_error: 'Registry unreachable' })],
    );
    expect(signal.status).toBe('ok');
  });

  it('holds a confirmed update for review when a sibling digest lookup failed behind a tag confirmation', () => {
    const signal = updatePreviewSignal(
      summary({ has_update: true, semver_bump: 'patch', update_kind: 'tag', verification_failed: false, verification_error: null }),
      [
        image({ service: 'confirmed', has_update: true, check_error: null, digest_error: null }),
        image({ service: 'unverified', has_update: true, tag_update: true, check_error: null, digest_error: 'digest lookup failed' }),
      ],
    );
    expect(signal.status).toBe('attention');
    expect(signal.detail).toMatch(/digest verification/);
  });

  it('holds a confirmed update for review when per-image detail proves a genuinely different image failed verification', () => {
    const signal = updatePreviewSignal(
      summary({ has_update: true, semver_bump: 'patch', update_kind: 'tag', verification_failed: true, verification_error: 'Registry unreachable' }),
      [
        image({ service: 'confirmed', has_update: true, check_error: null }),
        image({ service: 'failing', has_update: false, check_error: 'Registry unreachable' }),
      ],
    );
    expect(signal.status).toBe('attention');
  });
});
