/**
 * Unit tests for the read-time CVE suppression filter.
 */
import { describe, it, expect } from 'vitest';
import { applySuppressions, countsTowardResidualCriticalHigh, findSuppression, mayDismissOnImage } from '../utils/suppression-filter';
import type { CveSuppression } from '../services/DatabaseService';

const NOW = 1_700_000_000_000;

function makeSuppression(overrides: Partial<CveSuppression> = {}): CveSuppression {
  return {
    id: 1,
    cve_id: 'CVE-2024-1234',
    pkg_name: null,
    image_pattern: null,
    reason: 'known false positive',
    created_by: 'admin',
    created_at: NOW - 1000,
    expires_at: null,
    replicated_from_control: 0,
    ...overrides,
  };
}

describe('findSuppression', () => {
  it('returns null when no suppression exists for the CVE', () => {
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-9999', pkg_name: 'openssl' },
      'nginx:1.25',
      [makeSuppression({ cve_id: 'CVE-2024-1234' })],
      NOW,
    );
    expect(match).toBeNull();
  });

  it('matches a fleet-wide suppression (null pkg, null pattern)', () => {
    const s = makeSuppression({ id: 42 });
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'nginx:1.25',
      [s],
      NOW,
    );
    expect(match?.id).toBe(42);
  });

  it('does not match a suppression pinned to a different pkg', () => {
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'glibc' },
      'nginx:1.25',
      [makeSuppression({ pkg_name: 'openssl' })],
      NOW,
    );
    expect(match).toBeNull();
  });

  it('ignores expired suppressions', () => {
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'nginx:1.25',
      [makeSuppression({ expires_at: NOW - 1 })],
      NOW,
    );
    expect(match).toBeNull();
  });

  it('accepts suppressions with expires_at in the future', () => {
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'nginx:1.25',
      [makeSuppression({ id: 7, expires_at: NOW + 10_000 })],
      NOW,
    );
    expect(match?.id).toBe(7);
  });

  it('matches wildcard image_pattern via *', () => {
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'registry.example.com/nginx:1.25',
      [makeSuppression({ image_pattern: '*nginx*' })],
      NOW,
    );
    expect(match).not.toBeNull();
  });

  it('does not match an image_pattern with no wildcards unless exact', () => {
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'nginx:1.25-alpine',
      [makeSuppression({ image_pattern: 'nginx:1.25' })],
      NOW,
    );
    expect(match).toBeNull();
  });

  it('escapes regex metacharacters in image_pattern', () => {
    // The + should be literal; otherwise "a+" would match "aa"
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'aa',
      [makeSuppression({ image_pattern: 'a+' })],
      NOW,
    );
    expect(match).toBeNull();
  });

  it('prefers pkg-specific suppression over wildcard', () => {
    const wildcard = makeSuppression({ id: 1, pkg_name: null });
    const specific = makeSuppression({ id: 2, pkg_name: 'openssl' });
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'nginx:1.25',
      [wildcard, specific],
      NOW,
    );
    expect(match?.id).toBe(2);
  });

  it('prefers image-pattern + pkg over pkg-only', () => {
    const pkgOnly = makeSuppression({ id: 1, pkg_name: 'openssl' });
    const both = makeSuppression({ id: 2, pkg_name: 'openssl', image_pattern: 'nginx*' });
    const match = findSuppression(
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' },
      'nginx:1.25',
      [pkgOnly, both],
      NOW,
    );
    expect(match?.id).toBe(2);
  });
});

describe('applySuppressions', () => {
  it('enriches findings without mutating inputs', () => {
    const findings = [
      { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl', severity: 'HIGH' },
      { vulnerability_id: 'CVE-2024-9999', pkg_name: 'glibc', severity: 'LOW' },
    ];
    const result = applySuppressions(
      findings,
      'nginx:1.25',
      [makeSuppression({ id: 5, reason: 'accepted risk' })],
      NOW,
    );

    expect(result[0]).toMatchObject({
      vulnerability_id: 'CVE-2024-1234',
      severity: 'HIGH',
      suppressed: true,
      suppression_id: 5,
      suppression_reason: 'accepted risk',
    });
    expect(result[1]).toMatchObject({
      vulnerability_id: 'CVE-2024-9999',
      suppressed: false,
    });
    expect(result[1].suppression_id).toBeUndefined();
    // Original findings untouched
    expect(findings[0]).not.toHaveProperty('suppressed');
  });

  it('returns an empty array for empty input', () => {
    expect(applySuppressions([], 'nginx:1.25', [], NOW)).toEqual([]);
  });

  it('treats a missing status as accepted (back-compat) and dismisses it', () => {
    const [r] = applySuppressions(
      [{ vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' }],
      'nginx:1.25',
      [makeSuppression({})],
      NOW,
    );
    expect(r).toMatchObject({ suppressed: true, triage_status: 'accepted' });
  });

  it('surfaces a dismissing status (not_affected) as suppressed with the status', () => {
    const [r] = applySuppressions(
      [{ vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' }],
      'nginx:1.25',
      [makeSuppression({ status: 'not_affected', justification: 'component_not_present' })],
      NOW,
    );
    expect(r).toMatchObject({ suppressed: true, triage_status: 'not_affected', triage_justification: 'component_not_present' });
  });

  it('does NOT dismiss a needs_review decision (stays actionable, still tagged)', () => {
    const [r] = applySuppressions(
      [{ vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' }],
      'nginx:1.25',
      [makeSuppression({ status: 'needs_review' })],
      NOW,
    );
    expect(r).toMatchObject({ suppressed: false, triage_status: 'needs_review' });
  });

  it('does NOT dismiss an affected decision', () => {
    const [r] = applySuppressions(
      [{ vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' }],
      'nginx:1.25',
      [makeSuppression({ status: 'affected' })],
      NOW,
    );
    expect(r.suppressed).toBe(false);
  });

  // Regression guard for the cve_id bucketing optimization. A naive O(N*M)
  // implementation drifts into the tens of millions of comparisons at this
  // scale; the bucketed implementation lands in low-tens of milliseconds on
  // commodity hardware. The 1500ms ceiling is generous to keep the test
  // stable across CI runners and slow Windows VMs while still catching a
  // regression to the quadratic shape (which would blow well past 1.5s).
  it('processes 10k suppressions x 2k findings in well under 1.5s', () => {
    const suppressions: CveSuppression[] = Array.from({ length: 10_000 }, (_, i) =>
      makeSuppression({ id: i, cve_id: `CVE-2024-${10_000 + i}`, pkg_name: i % 3 === 0 ? 'openssl' : null }),
    );
    const findings = Array.from({ length: 2_000 }, (_, i) => ({
      vulnerability_id: `CVE-2024-${10_000 + (i * 5) % 10_000}`,
      pkg_name: i % 2 === 0 ? 'openssl' : 'glibc',
    }));
    const start = Date.now();
    const result = applySuppressions(findings, 'nginx:1.25', suppressions, NOW);
    const elapsed = Date.now() - start;
    expect(result).toHaveLength(2_000);
    // At least one finding must actually match a suppression; otherwise a
    // regression where bucketing silently drops every match could pass.
    expect(result.some((r) => r.suppressed)).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });
});

describe('countsTowardResidualCriticalHigh', () => {
  it('counts unsuppressed findings as residual', () => {
    expect(countsTowardResidualCriticalHigh({ suppressed: false })).toBe(true);
    expect(countsTowardResidualCriticalHigh({ suppressed: false, triage_status: 'needs_review' })).toBe(true);
    expect(countsTowardResidualCriticalHigh({ suppressed: false, triage_status: 'affected' })).toBe(true);
  });

  it('keeps accepted and ignored residual (do not turn Secure green)', () => {
    expect(countsTowardResidualCriticalHigh({ suppressed: true, triage_status: 'accepted' })).toBe(true);
    expect(countsTowardResidualCriticalHigh({ suppressed: true, triage_status: 'ignored' })).toBe(true);
  });

  it('clears not_affected, false_positive, and fixed from residual', () => {
    expect(countsTowardResidualCriticalHigh({ suppressed: true, triage_status: 'not_affected' })).toBe(false);
    expect(countsTowardResidualCriticalHigh({ suppressed: true, triage_status: 'false_positive' })).toBe(false);
    expect(countsTowardResidualCriticalHigh({ suppressed: true, triage_status: 'fixed' })).toBe(false);
  });
});

describe('an image known by several references', () => {
  const finding = { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' };
  const NAMES = ['nginx:1.14', 'nginx@sha256:abc'];

  it('matches a rule for any of them, and none for another image', () => {
    const match = (image_pattern: string) => [
      applySuppressions([finding], NAMES, [makeSuppression({ image_pattern })], NOW)[0].suppressed,
      mayDismissOnImage(makeSuppression({ image_pattern }), NAMES, NOW),
    ];
    expect(match('nginx:1.14')).toEqual([true, true]);
    expect(match('nginx@*')).toEqual([true, true]);
    expect(match('nginx:1.15')).toEqual([false, false]);
  });

  it('lets the most specific rule decide, whichever reference it matched', () => {
    const [decision] = applySuppressions([finding], NAMES, [
      makeSuppression({ id: 1, image_pattern: 'nginx:1.14' }),
      makeSuppression({ id: 2, image_pattern: 'nginx@*', pkg_name: 'openssl', status: 'affected' }),
    ], NOW);
    expect(decision).toMatchObject({ suppressed: false, suppression_id: 2 });
  });
});

describe('mayDismissOnImage', () => {
  const IMAGE = 'nginx:1.14';

  it('accepts an active, image-wide row with no status (stored as accepted)', () => {
    expect(mayDismissOnImage(makeSuppression(), IMAGE, NOW)).toBe(true);
  });

  it('accepts every dismissing status, including a package-pinned row', () => {
    for (const status of ['not_affected', 'accepted', 'fixed', 'false_positive', 'ignored']) {
      expect(mayDismissOnImage(makeSuppression({ status, pkg_name: 'openssl' }), IMAGE, NOW)).toBe(true);
    }
  });

  it('treats an unrecognized status as accepted, as applySuppressions does', () => {
    const row = makeSuppression({ status: 'bogus' });
    expect(mayDismissOnImage(row, IMAGE, NOW)).toBe(true);
    expect(applySuppressions([{ vulnerability_id: row.cve_id, pkg_name: 'p' }], IMAGE, [row], NOW)[0].suppressed).toBe(true);
  });

  it('rejects the non-dismissing statuses', () => {
    for (const status of ['needs_review', 'affected']) {
      expect(mayDismissOnImage(makeSuppression({ status }), IMAGE, NOW)).toBe(false);
    }
  });

  it('rejects an expired row but accepts one expiring in the future', () => {
    expect(mayDismissOnImage(makeSuppression({ expires_at: NOW - 1 }), IMAGE, NOW)).toBe(false);
    expect(mayDismissOnImage(makeSuppression({ expires_at: NOW }), IMAGE, NOW)).toBe(false);
    expect(mayDismissOnImage(makeSuppression({ expires_at: NOW + 1 }), IMAGE, NOW)).toBe(true);
  });

  it('rejects a row scoped to another image and accepts a matching glob', () => {
    expect(mayDismissOnImage(makeSuppression({ image_pattern: 'redis:*' }), IMAGE, NOW)).toBe(false);
    expect(mayDismissOnImage(makeSuppression({ image_pattern: 'nginx:*' }), IMAGE, NOW)).toBe(true);
  });

  it('accepts every row that applySuppressions dismisses a finding with', () => {
    const finding = { vulnerability_id: 'CVE-2024-1234', pkg_name: 'openssl' };
    const rows = [
      makeSuppression(),
      makeSuppression({ status: 'fixed' }),
      makeSuppression({ status: 'bogus' }),
      makeSuppression({ status: null as unknown as undefined }),
      makeSuppression({ pkg_name: 'openssl', image_pattern: 'nginx:*' }),
      makeSuppression({ expires_at: NOW + 1 }),
      makeSuppression({ status: 'needs_review' }),
      makeSuppression({ status: 'affected' }),
      makeSuppression({ expires_at: NOW }),
      makeSuppression({ image_pattern: 'redis:*' }),
    ];
    const dismissing = rows.filter((row) => applySuppressions([finding], IMAGE, [row], NOW)[0].suppressed);
    expect(dismissing.length).toBeGreaterThan(0);
    for (const row of dismissing) expect(mayDismissOnImage(row, IMAGE, NOW)).toBe(true);
  });
});
