/**
 * Phone hit-target check.
 *
 * At a 390px viewport (below the md breakpoint) every tappable control on the
 * covered screens has a live hit area of at least 44 x 44 CSS pixels,
 * pseudo-element layers included. The measurement runs in the browser
 * (see hitTarget.ts); jsdom cannot lay anything out, and a class string is a
 * claim, not a measurement.
 *
 * The fixture tests prove the check itself: it must fail on a control whose
 * pseudo-element was sized against the wrong box.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { loginAs, waitForStacksLoaded } from './helpers';
import { formatViolations, measureHitTargets, MIN_HIT_PX, PHONE_VIEWPORT } from './hitTarget';
import {
  ADJACENT_EXTENDED_OVERLAP_ALLOWED,
  CORRECT_PSEUDO_HIT_TARGET,
  EXTENDED_COVERS_NEIGHBOUR,
  SHORT_PLAIN_HIT_TARGET,
  SHORT_PSEUDO_HIT_TARGET,
} from './hitTargetFixtures';

const STACK = 'hit-target-check';

async function expectNoViolations(page: Page, minimumControls: number): Promise<void> {
  const report = await measureHitTargets(page);
  expect(report.measured.length, 'the screen exposed too few controls to be the covered surface').toBeGreaterThanOrEqual(
    minimumControls,
  );
  expect(report.violations, formatViolations(report)).toEqual([]);
}

// What a finger reaches: walk outwards from the centre with elementFromPoint,
// so a CSS transform that shrinks the element shows up as a smaller area.
function hitSize(locator: Locator): Promise<{ width: number; height: number }> {
  return locator.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    const own = (n: Element | null) => !!n && (n === el || el.contains(n));
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    let x0 = Math.floor(cx);
    let x1 = x0;
    while (x0 > 0 && x1 - x0 < 80 && own(document.elementFromPoint(x0 - 1, cy))) x0 -= 1;
    while (x1 < innerWidth - 1 && x1 - Math.floor(cx) < 80 && own(document.elementFromPoint(x1 + 1, cy))) x1 += 1;
    let y0 = Math.floor(cy);
    let y1 = y0;
    while (y0 > 0 && y1 - y0 < 80 && own(document.elementFromPoint(cx, y0 - 1))) y0 -= 1;
    while (y1 < innerHeight - 1 && y1 - Math.floor(cy) < 80 && own(document.elementFromPoint(cx, y1 + 1))) y1 += 1;
    return { width: x1 - x0 + 1, height: y1 - y0 + 1 };
  });
}

// Points of a control's own visible box where a tap reaches a different control.
function coveredPoints(locator: Locator): Promise<string[]> {
  return locator.evaluate((el) => {
    // Instant, so the position read here is the position a following tap lands on.
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const covered: string[] = [];
    for (let y = r.top + 0.5; y < r.bottom; y += 1) {
      for (let x = r.left + 0.5; x < r.right; x += 1) {
        const other = document.elementFromPoint(x, y)?.closest('button, a[href], [role="button"], [role="checkbox"]');
        if (other && other !== el && !el.contains(other)) {
          covered.push(`${Math.round(x - r.left)},${Math.round(y - r.top)} ${other.getAttribute('aria-label') ?? other.textContent}`);
        }
      }
    }
    return covered;
  });
}

async function expectTapReach(locator: Locator, name: string): Promise<void> {
  const { width, height } = await hitSize(locator);
  const size = `${name} answers on ${width} x ${height}`;
  expect(width, size).toBeGreaterThanOrEqual(MIN_HIT_PX);
  expect(height, size).toBeGreaterThanOrEqual(MIN_HIT_PX);
}

test.describe('hit-target check (fixtures)', () => {
  test.use({ viewport: PHONE_VIEWPORT });

  test('passes a pseudo-element control centred in its padding box', async ({ page }) => {
    await page.setContent(CORRECT_PSEUDO_HIT_TARGET);
    const report = await measureHitTargets(page);
    expect(report.measured).toHaveLength(1);
    const [m] = report.measured;
    expect(m.usesPseudo).toBe(true);
    expect(m.own.width).toBe(16);
    expect(m.effective.width).toBeCloseTo(MIN_HIT_PX, 2);
    expect(m.effective.height).toBeCloseTo(MIN_HIT_PX, 2);
    expect(report.violations).toEqual([]);
  });

  test('fails a pseudo-element control sized against the border box (2px short)', async ({ page }) => {
    await page.setContent(SHORT_PSEUDO_HIT_TARGET);
    const report = await measureHitTargets(page);
    const [m] = report.measured;
    expect(m.usesPseudo).toBe(true);
    // The class "claims" 44 (16 + 2 x 14) but the live box is 14 + 2 x 14.
    expect(m.effective.width).toBeCloseTo(42, 2);
    expect(m.effective.height).toBeCloseTo(42, 2);
    expect(report.violations.map((v) => v.kind)).toEqual(['too-small']);
    expect(report.violations[0].detail).toContain('42.00 x 42.00');
  });

  test('fails a plain control with no pseudo-element that is under 44px', async ({ page }) => {
    await page.setContent(SHORT_PLAIN_HIT_TARGET);
    const report = await measureHitTargets(page);
    expect(report.violations.map((v) => v.kind)).toEqual(['too-small']);
    expect(report.violations[0].detail).toContain('36.00 x 36.00');
  });

  test('allows extended hit areas to overlap each other', async ({ page }) => {
    await page.setContent(ADJACENT_EXTENDED_OVERLAP_ALLOWED);
    const report = await measureHitTargets(page);
    expect(report.measured).toHaveLength(2);
    expect(report.violations).toEqual([]);
  });

  test('fails an extended hit area that covers a neighbour visible box', async ({ page }) => {
    await page.setContent(EXTENDED_COVERS_NEIGHBOUR);
    const report = await measureHitTargets(page);
    expect(report.violations.length).toBeGreaterThan(0);
    expect(report.violations.every((v) => v.kind === 'overlaps-visible-box')).toBe(true);
  });
});

test.describe('hit-target check (phone screens)', () => {
  test.use({ viewport: PHONE_VIEWPORT });

  test('sign-in screen: inputs, Stay signed in checkbox and submit are 44px', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#password')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /stay signed in/i })).toBeVisible();
    // Controls expected: username, password, checkbox, submit.
    await expectNoViolations(page, 4);
    // The checkbox is the pseudo-element case: 16px visible, 44px effective.
    const report = await measureHitTargets(page);
    const checkbox = report.measured.find((m) => m.label.includes('role=checkbox'));
    expect(checkbox?.usesPseudo).toBe(true);
    expect(checkbox?.own.width).toBe(16);
    expect(checkbox?.effective.width).toBeCloseTo(MIN_HIT_PX, 1);
    expect(checkbox?.effective.height).toBeCloseTo(MIN_HIT_PX, 1);
  });

  test('stacks screen: masthead, list actions and filters are 44px', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      await expect(page.getByRole('button', { name: 'More destinations' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Create Stack' })).toBeVisible();
      await expectNoViolations(page, 8);
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('stacks screen in bulk-select mode: row checkboxes are 44px', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      const bulkToggle = page.locator('button[aria-pressed]').filter({ has: page.locator('.lucide-layout-list') });
      await bulkToggle.click();
      await expect(bulkToggle).toHaveAttribute('aria-pressed', 'true');
      const checkbox = page.getByRole('checkbox', { name: `Select ${STACK}` });
      await expect(checkbox).toBeVisible();
      // The row checkbox is a pseudo-element case: the visible box stays small
      // and the list edge must not clip the 44px layer.
      const report = await measureHitTargets(page);
      const measured = report.measured.find((m) => m.label.includes(`Select ${STACK}`));
      expect(measured?.usesPseudo).toBe(true);
      const size = `${measured?.effective.width.toFixed(2)} x ${measured?.effective.height.toFixed(2)}`;
      expect(measured?.effective.width, `row checkbox hit area ${size}, expected ${MIN_HIT_PX} x ${MIN_HIT_PX}`).toBeGreaterThanOrEqual(MIN_HIT_PX - 0.01);
      expect(measured?.effective.height, `row checkbox hit area ${size}, expected ${MIN_HIT_PX} x ${MIN_HIT_PX}`).toBeGreaterThanOrEqual(MIN_HIT_PX - 0.01);
      expect(report.violations, formatViolations(report)).toEqual([]);
      // Selecting a row shows the bulk bar, whose clear button sits at the screen edge.
      await checkbox.click();
      await expectNoViolations(page, 8);
      const clear = page.getByRole('button', { name: 'Clear selection' });
      for (const width of [320, 390, 430]) {
        await page.setViewportSize({ width, height: PHONE_VIEWPORT.height });
        // The list reflows a moment after a live resize; wait for the button to reach the new right edge.
        await expect.poll(async () => {
          const box = await clear.boundingBox();
          const gap = box ? width - (box.x + box.width) : -1;
          return gap >= 0 && gap < 40;
        }).toBe(true);
        await expectTapReach(clear, `Clear selection at ${width} wide`);
      }
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('stacks screen: the Git pending-change button and the row menu each answer on 44px', async ({ page }) => {
    await page.route('**/api/git-sources', (route) =>
      route.fulfill({ json: [{ stack_name: STACK, pending_commit_sha: 'a'.repeat(40) }] }),
    );
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      const pending = page.getByTestId('stack-trailing-git-pending');
      const menu = page.getByRole('button', { name: `Actions for ${STACK}`, exact: true });
      await expect(pending).toBeVisible();
      // 14.08px is the root size at the smallest Text size setting.
      for (const rootPx of [16, 14.08]) {
        await page.addStyleTag({ content: `html { font-size: ${rootPx}px !important; }` });
        await expectTapReach(pending, `pending-change button at ${rootPx}px`);
        await expectTapReach(menu, `row menu at ${rootPx}px`);
      }
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('stack editor: Compose and .env tabs and save actions are 44px', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      await page.getByText(STACK).first().click();
      await page.getByRole('tab', { name: /compose/i }).first().click();
      await page.getByRole('button', { name: /edit compose/i }).click();
      await expect(page.getByRole('tab', { name: '.env' })).toBeVisible();
      await expectNoViolations(page, 8);
      await page.getByRole('tab', { name: '.env' }).click();
      await expectNoViolations(page, 8);
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('stack detail: container view toggles and failed-read retries are 44px', async ({ page }) => {
    // Two containers and three failed reads put the data-dependent actions on screen.
    const container = (n: number) => ({ Id: `hit${n}`, Names: [`/${STACK}-web-${n}`], State: 'running', Status: 'Up 1 minute' });
    await page.route(`**/api/stacks/${STACK}/containers*`, (route) => route.fulfill({ json: [container(1), container(2)] }));
    for (const read of ['drift', 'dossier', 'storage']) {
      await page.route(`**/api/stacks/${STACK}/${read}`, (route) => route.fulfill({ status: 500, json: { error: 'unavailable' } }));
    }
    // A same-tag rebuild puts the tappable hint in the update banner.
    await page.route(`**/api/stacks/${STACK}/update-preview*`, (route) => route.fulfill({
      json: {
        stack_name: STACK,
        images: [{
          service: 'web', image: 'nginx', current_tag: '1.27', next_tag: null, has_update: true,
          digest_update: true, tag_update: false, semver_bump: 'none', update_kind: 'digest',
        }],
        summary: {
          has_update: true, primary_image: 'nginx', current_tag: '1.27', next_tag: null, semver_bump: 'none',
          update_kind: 'digest', blocked: false, blocked_reason: null, check_status: 'ok',
        },
        build_services: [],
        rollback_target: null,
      },
    }));
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.goto(`/nodes/local/stacks/${STACK}`);
      const segment = (name: RegExp) => page.getByRole('tab', { name }).or(page.getByRole('button', { name })).first();
      await segment(/^health$/i).click();
      await expect(page.getByRole('button', { name: 'Compact view' })).toBeVisible();
      await expectNoViolations(page, 8);
      await segment(/^compose$/i).click();
      await expect(page.getByTestId('digest-rebuild-hint')).toBeVisible();
      await expectNoViolations(page, 8);
      for (const read of ['drift', 'dossier', 'storage']) {
        await page.getByRole('tab', { name: new RegExp(`^${read}$`, 'i') }).click();
        await expect(page.getByTestId(`${read}-retry-btn`)).toBeVisible();
        const report = await measureHitTargets(page);
        // A toast about the failed read floats over the panel until it times out;
        // it is not part of the layout under test.
        const inLayout = report.violations.filter((v) => !v.label.includes('Dismiss notification'));
        expect(inLayout, formatViolations(report)).toEqual([]);
      }
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('resources: the stack chips and severity badge on a shared image row are 44px', async ({ page }) => {
    await page.route('**/api/security/image-summaries*', (route) => route.fulfill({
      json: {
        'nginx:1.27': {
          image_ref: 'nginx:1.27', highest_severity: 'CRITICAL', scanned_at: 1, scan_id: 1,
          total: 1, critical: 1, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0,
          secret_count: 0, misconfig_count: 0,
        },
      },
    }));
    await page.route('**/api/system/resources*', (route) => route.fulfill({
      json: {
        images: [{
          Id: `sha256:${'a'.repeat(64)}`, RepoTags: ['nginx:1.27'], Size: 1024, Containers: 1,
          usedByStacks: [STACK, `${STACK}-two`], managedBy: STACK, managedStatus: 'managed', isSencho: false, rollbackProtected: false,
        }],
        volumes: [],
        networks: [],
      },
    }));
    await loginAs(page);
    await page.goto('/nodes/local/resources');
    const first = page.getByRole('button', { name: STACK, exact: true });
    // The image table scrolls sideways on a phone; bring the chips into view.
    await first.scrollIntoViewIfNeeded();
    await expect(page.getByRole('button', { name: /critical/i })).toBeVisible();
    const report = await measureHitTargets(page);
    const inRow = (label: string) => label.includes(STACK) || /critical/i.test(label);
    expect(report.measured.filter((m) => inRow(m.label))).toHaveLength(3);
    expect(report.violations.filter((v) => inRow(v.label)), formatViolations(report)).toEqual([]);
  });

  test('stacks and home headers: the node chip answers on 44px', async ({ page }) => {
    // The chip is a button only once there is a second node to switch to.
    const node = (id: number, name: string, type: string) => ({
      id, name, type, mode: 'proxy', compose_dir: '/app/compose', is_default: id === 1, status: 'online', api_url: '',
    });
    await page.route(/\/api\/nodes(?:\?|$)/, (route) => route.fulfill({ json: [node(1, 'Local', 'local'), node(2, 'lab', 'remote')] }));
    await loginAs(page);
    const chip = page.getByRole('button', { name: 'Switch node' });
    await expectTapReach(chip, 'node chip on Stacks');
    await page.getByRole('navigation', { name: 'Primary mobile' }).getByRole('button', { name: 'Home' }).click();
    await expectTapReach(chip, 'node chip on Home');
  });

  test("console top bar: the What's new button answers on 44px", async ({ page }) => {
    // Only a published release offers the button.
    await page.route('**/api/build-info', (route) => route.fulfill({
      json: { version: '1.0.0', channel: 'stable', imageChannel: 'stable', imageRef: null, imageId: null, revision: null, restricted: false },
    }));
    await loginAs(page);
    await page.goto('/nodes/local/host-console');
    await expectTapReach(page.getByRole('button', { name: "What's new" }), "What's new");
  });

  test('resources rollback tab: a short stack name answers on 44px', async ({ page }) => {
    await page.route('**/api/system/rollback/generations', (route) => route.fulfill({
      json: [{
        id: 'g1', shortId: 'g1', stackName: 'a', status: 'active', isCurrent: true, phase: 'ready',
        createdAt: 1, artifactExpiresAt: null, createdBy: null, operationKind: null, releasable: false,
      }],
    }));
    await loginAs(page);
    await page.goto('/nodes/local/resources');
    await page.getByRole('tab', { name: /^rollback/i }).click();
    await expectTapReach(page.getByRole('button', { name: 'a', exact: true }), 'stack name link');
  });

  test('minimized deploy: the progress pill answers on 44px', async ({ page }) => {
    await page.addInitScript(() => window.localStorage.setItem('sencho.deploy-feedback.style', 'modal'));
    await page.route('**/api/stacks/statuses*', (route) => route.fulfill({ json: { [STACK]: { status: 'exited' } } }));
    await page.route(`**/api/stacks/${STACK}/containers*`, (route) => route.fulfill({ json: [] }));
    // The deploy is left unanswered, so it stays in progress and nothing is started.
    await page.route(`**/api/stacks/${STACK}/deploy*`, () => {});
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.goto(`/nodes/local/stacks/${STACK}`);
      await page.getByTestId('stack-deploy-button').click();
      await page.getByTitle('Minimize').click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expectTapReach(page.getByTestId('deploy-feedback-pill'), 'deploy pill');
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('Support Sencho card: dismiss, open and snooze actions are 44px', async ({ page }) => {
    const supportState = (userId: number) => ({
      userId, campaignId: 'hit-target', enabled: true, eligible: true, eligibleAt: 1, status: 'active',
      promptCount: 1, displayCount: 1, promptActive: true, promptId: 'prompt-1', promptDue: true,
      lastPromptAt: 1, nextPromptAt: null, suppressionUntil: null, optedOutAt: null, selfReportedAt: null,
      revision: 1, repositoryUrl: 'https://github.com/Studio-Saelix/sencho', manual: false,
    });
    await page.route('**/api/community-support/state*', async (route) => {
      const userId = Number(new URL(route.request().url()).searchParams.get('expectedUserId') ?? 1);
      await route.fulfill({ json: supportState(userId) });
    });
    // The card reserves its display through /shown; serve the same state so no
    // real campaign row is written.
    await page.route('**/api/community-support/shown*', async (route) => {
      const body = route.request().postDataJSON() as { expectedUserId?: number } | null;
      await route.fulfill({ json: { ok: true, state: supportState(body?.expectedUserId ?? 1) } });
    });
    await loginAs(page);
    const card = page.getByTestId('community-support-card');
    await expect(card).toBeVisible();
    const report = await measureHitTargets(page, { rootSelector: '[data-testid="community-support-card"]' });
    // Dismiss, Open on GitHub, Maybe later, Don't show again.
    expect(report.measured.length).toBeGreaterThanOrEqual(4);
    expect(report.violations, formatViolations(report)).toEqual([]);
  });

  test('settings: the list and the Appearance section are 44px', async ({ page }) => {
    await loginAs(page);
    await page.getByRole('button', { name: /settings/i }).first().click();
    await expect(page.getByTestId('mobile-settings-list')).toBeVisible();
    await expectNoViolations(page, 20);
    await page.getByTestId('mobile-settings-list').getByRole('button', { name: /appearance/i }).click();
    await expect(page.getByRole('radiogroup', { name: 'Accent' })).toBeVisible();
    await expectNoViolations(page, 20);
  });

  test('settings: an ON/OFF switch keeps its width when toggled', async ({ page }) => {
    await loginAs(page);
    await page.getByRole('button', { name: /settings/i }).first().click();
    await page.getByTestId('mobile-settings-list').getByRole('button', { name: /appearance/i }).click();
    const toggle = page.getByRole('switch', { name: 'Reduced motion' });
    await toggle.scrollIntoViewIfNeeded();
    const widthOf = async () => (await toggle.boundingBox())?.width ?? 0;
    const before = await widthOf();
    expect(before).toBeGreaterThanOrEqual(60);
    await toggle.click();
    await expect.poll(widthOf).toBe(before);
    await toggle.click();
    await expect.poll(widthOf).toBe(before);
  });

  test('notification route and mute rule switches, Appearance slider and label swatch have a 44px hit area', async ({ page }) => {
    await loginAs(page);
    const routeId = await page.evaluate(async () => {
      const res = await fetch('/api/notification-routes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name: 'hit-target-route', channel_type: 'webhook', channel_url: 'https://example.com/hook',
          categories: [], levels: [], label_ids: [], priority: 0, enabled: true,
        }),
      });
      return ((await res.json()) as { id: number }).id;
    });
    const ruleId = await page.evaluate(async () => {
      const res = await fetch('/api/notification-suppression-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name: 'hit-target-rule', enabled: true, applies_to: 'both', categories: [], levels: [],
          label_ids: [], schedule: null, expires_at: null,
        }),
      });
      return ((await res.json()) as { id: number }).id;
    });
    try {
      await page.getByRole('button', { name: /settings/i }).first().click();
      const list = page.getByTestId('mobile-settings-list');
      await list.getByRole('button', { name: /mute rules/i }).click();
      const muteSwitch = page.getByRole('switch').first();
      await expect(muteSwitch).toBeVisible();
      const ms = await hitSize(muteSwitch);
      expect(ms.height, `mute rule switch hit area ${ms.width} x ${ms.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(ms.width).toBeGreaterThanOrEqual(MIN_HIT_PX);

      await page.getByRole('button', { name: /settings/i }).first().click();
      await list.getByRole('button', { name: /routing/i }).click();
      const routeSwitch = page.getByRole('switch').first();
      await expect(routeSwitch).toBeVisible();
      const sw = await hitSize(routeSwitch);
      expect(sw.height, `route switch hit area ${sw.width} x ${sw.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(sw.width).toBeGreaterThanOrEqual(MIN_HIT_PX);

      await page.getByRole('button', { name: /settings/i }).first().click();
      await list.getByRole('button', { name: /appearance/i }).click();
      const slider = page.getByRole('slider').first();
      await expect(slider).toBeVisible();
      const track = await hitSize(slider.locator('xpath=ancestor::span[contains(@class, "touch-none")][1]'));
      expect(track.height, `slider hit area ${track.width} x ${track.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);

      await page.getByRole('button', { name: /settings/i }).first().click();
      await list.getByRole('button', { name: /labels/i }).click();
      await page.getByRole('button', { name: /new label/i }).click();
      const swatch = page.getByRole('button', { name: /^Color 1 of \d+, / });
      await expect(swatch).toBeVisible();
      const dot = await hitSize(swatch);
      expect(dot.height, `swatch hit area ${dot.width} x ${dot.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(dot.width).toBeGreaterThanOrEqual(MIN_HIT_PX);
    } finally {
      await page.evaluate(async (id) => {
        await fetch(`/api/notification-routes/${id}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, routeId);
      await page.evaluate(async (id) => {
        await fetch(`/api/notification-suppression-rules/${id}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, ruleId);
    }
  });
});

// 14.08px is the root size at the smallest Text size setting.
const ROOT_SIZES = [16, 14.08];

// The 44px square centred on a control, probed pixel by pixel. A reach measured
// only through the centre misses a neighbour that takes one side of the square.
function squareMisses(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    let misses = 0;
    // Quarter pixels, so the outer column of a square at the screen edge stays on screen.
    for (let dy = -21.75; dy < 22; dy += 1) {
      for (let dx = -21.75; dx < 22; dx += 1) {
        const hit = document.elementFromPoint(r.left + r.width / 2 + dx, r.top + r.height / 2 + dy);
        if (!hit || !(hit === el || el.contains(hit))) misses += 1;
      }
    }
    return misses;
  });
}

// Taps the four corners of that square; `check` asserts what each tap did.
async function tapSquareCorners(page: Page, control: Locator, check: () => Promise<void>): Promise<void> {
  for (const [dx, dy] of [[-20, -20], [20, -20], [-20, 20], [20, 20]]) {
    const box = (await control.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
    await check();
  }
}

const setRootSize = (page: Page, px: number) => page.addStyleTag({ content: `html { font-size: ${px}px !important; }` });

// A tap lands where the control is now, so wait until it has stopped moving.
async function waitStill(locator: Locator): Promise<void> {
  let last = '';
  await expect.poll(async () => {
    const now = JSON.stringify(await locator.boundingBox());
    const still = now === last;
    last = now;
    return still;
  }, { intervals: [250] }).toBe(true);
}

// The layout follows a live resize a moment later: wait for the element to sit at the new right edge.
async function resizeTo(page: Page, width: number, edge: Locator): Promise<void> {
  await page.setViewportSize({ width, height: PHONE_VIEWPORT.height });
  await expect.poll(async () => {
    const box = await edge.boundingBox();
    const gap = box ? width - (box.x + box.width) : -1;
    return gap >= 0 && gap < 40;
  }).toBe(true);
}

test.describe('hit-target check (phone taps)', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true });

  test('resources: one and two letter stack chips each answer their own tap', async ({ page }) => {
    const stacks = ['a', 'b', 'c', 'db', 'io'];
    await page.route('**/api/security/image-summaries*', (route) => route.fulfill({
      json: {
        'nginx:1.27': {
          image_ref: 'nginx:1.27', highest_severity: 'LOW', scanned_at: 1, scan_id: 1,
          total: 1, critical: 0, high: 0, medium: 0, low: 1, unknown: 0, fixable: 0,
          secret_count: 0, misconfig_count: 0,
        },
      },
    }));
    await page.route('**/api/system/resources*', (route) => route.fulfill({
      json: {
        images: [{
          Id: `sha256:${'a'.repeat(64)}`, RepoTags: ['nginx:1.27'], Size: 1024, Containers: 1,
          usedByStacks: stacks, managedBy: stacks[0], managedStatus: 'managed', isSencho: false,
          rollbackProtected: true, rollbackProtectionKind: 'stack',
        }],
        volumes: [],
        networks: [],
      },
    }));
    // Record which stack a tap asks for, and stay on this page. Installed before the
    // app loads, so it hears the event ahead of the app's own handler.
    await page.addInitScript(() => {
      const opened: string[] = [];
      Object.assign(window, { openedStacks: opened });
      window.addEventListener('sencho-open-stack', (event) => {
        event.stopImmediatePropagation();
        opened.push((event as CustomEvent<{ stackName: string }>).detail.stackName);
      });
    });
    await loginAs(page);
    await page.goto('/nodes/local/resources');
    await expect(page.getByRole('button', { name: 'a', exact: true })).toBeVisible();
    const opened = () => page.evaluate(() => (window as unknown as { openedStacks: string[] }).openedStacks.splice(0));

    for (const rootPx of ROOT_SIZES) {
      await setRootSize(page, rootPx);
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: PHONE_VIEWPORT.height });
        await waitStill(page.getByRole('button', { name: 'io', exact: true }));
        const at = `at ${width} wide, ${rootPx}px`;
        for (const name of stacks) {
          const chip = page.getByRole('button', { name, exact: true });
          expect(await coveredPoints(chip), `chip ${name} ${at}`).toEqual([]);
          const box = (await chip.boundingBox())!;
          for (const x of [box.x + 1.5, box.x + box.width - 1.5]) {
            await page.touchscreen.tap(x, box.y + box.height / 2);
            await expect.poll(opened, `tap just inside an edge of ${name} ${at}`).toEqual([name]);
          }
          expect(await squareMisses(chip), `chip ${name} ${at}`).toBe(0);
          await tapSquareCorners(page, chip, () => expect.poll(opened, `corner of ${name} ${at}`).toEqual([name]));
        }
        for (const badge of [/^rollback protected/i, /^low$/i]) {
          expect(await squareMisses(page.getByRole('button', { name: badge })), `${badge} ${at}`).toBe(0);
        }
      }
    }
  });

  test('stacks: Clear selection leaves Hide filters and the bulk actions to themselves', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      await page.locator('button[aria-pressed]').filter({ has: page.locator('.lucide-layout-list') }).tap();
      await page.getByRole('checkbox', { name: `Select ${STACK}` }).tap();
      const clear = page.getByRole('button', { name: 'Clear selection' });
      const hide = page.getByRole('button', { name: 'Hide filters' });
      for (const rootPx of ROOT_SIZES) {
        await setRootSize(page, rootPx);
        for (const width of [320, 390, 430]) {
          await resizeTo(page, width, clear);
          const at = `at ${width} wide, ${rootPx}px`;
          await expectTapReach(clear, `Clear selection ${at}`);
          expect(await squareMisses(hide), `Hide filters ${at}`).toBe(0);
          expect(await coveredPoints(hide), `Hide filters ${at}`).toEqual([]);
          for (const name of ['Start', 'Stop', 'Restart', 'Update']) {
            expect(await coveredPoints(page.getByRole('button', { name, exact: true })), `${name} ${at}`).toEqual([]);
          }
        }
      }
      const box = (await hide.boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 0.5);
      await expect(page.getByRole('button', { name: 'Show filters' })).toBeVisible();
      await expect(page.getByText('1 selected')).toBeVisible();
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('updates: both rebuild hints on one card answer on 44px', async ({ page }) => {
    await loginAs(page);
    const nodeId = await page.evaluate(async () => {
      const nodes = (await (await fetch('/api/nodes', { credentials: 'include' })).json()) as Array<{ id: number; type: string }>;
      return nodes.find((n) => n.type === 'local')!.id;
    });
    await page.route('**/api/image-updates/fleet**', (route) => {
      const detail = new URL(route.request().url()).pathname.endsWith('/detail');
      const row = detail ? { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: Date.now() } : true;
      return route.fulfill({ json: { [nodeId]: { [STACK]: row } } });
    });
    // With a schedule the header holds the rebuild chip alone; without one the "Auto: Off" pill joins it.
    let scheduled = true;
    await page.route('**/api/scheduled-tasks**', (route) => route.fulfill({
      json: scheduled
        ? [{ id: 1, action: 'update', node_id: nodeId, target_type: 'stack', target_id: STACK, enabled: 1, next_run_at: Date.now() + 3_600_000 }]
        : [],
    }));
    await page.route(`**/api/stacks/${STACK}/update-preview`, (route) => route.fulfill({
      json: {
        stack_name: STACK,
        images: [{
          service: 'web', image: 'nginx', current_tag: '1.27', next_tag: null, has_update: true,
          digest_update: true, tag_update: false, semver_bump: 'unknown', update_kind: 'digest',
        }],
        summary: {
          has_update: true, primary_image: 'nginx', current_tag: '1.27', next_tag: null, semver_bump: 'unknown',
          update_kind: 'digest', blocked: false, blocked_reason: null, check_status: 'ok',
        },
        build_services: [],
        rollback_target: null,
        changelog: null,
      },
    }));
    const card = page.getByTestId('mobile-readiness-card').first();
    const chip = card.getByRole('button', { name: 'Digest rebuild' });
    const hint = card.getByRole('button', { name: 'Rebuild available' });
    for (const state of [true, false]) {
      scheduled = state;
      await page.goto('/nodes/local/updates');
      await expect(chip).toBeVisible();
      await expect(hint).toBeVisible();
      await expect(card.getByTestId('auto-pill')).toHaveCount(scheduled ? 0 : 1);
      for (const rootPx of ROOT_SIZES) {
        await setRootSize(page, rootPx);
        for (const width of [320, 390, 430, 700]) {
          await resizeTo(page, width, card);
          for (const [name, control] of [['Digest rebuild chip', chip], ['Rebuild available hint', hint]] as const) {
            const at = `${name} at ${width} wide, ${rootPx}px, ${scheduled ? 'scheduled' : 'unscheduled'}`;
            expect(await coveredPoints(control), at).toEqual([]);
            expect(await squareMisses(control), at).toBe(0);
            await tapSquareCorners(page, control, async () => {
              await expect(control, at).toHaveAttribute('aria-expanded', 'true');
              await page.keyboard.press('Escape');
              // The panel fades out over its neighbours; let it leave before the next tap.
              await expect(page.getByTestId('digest-rebuild-hint-content')).toHaveCount(0);
            });
          }
        }
      }
    }
  });
});

test.describe('phone-only alignment', () => {
  test('networking: Recent activity rows are left-aligned on phones only', async ({ page }) => {
    await page.route('**/api/networking/overview*', (route) => route.fulfill({
      json: {
        schemaVersion: 3,
        runtimeAvailable: true,
        overview: {
          runtimeAvailable: true, networkCount: 0, stackCount: 1, connectedContainerCount: 0, systemNetworkCount: 0,
          senchoManagedNetworkCount: 0, composeManagedNetworkCount: 0, unmanagedNetworkCount: 0,
          externalDependencyNetworkCount: 0, exposedStackCount: 0, unknownExposureStackCount: 0,
          missingExternalCount: 0, networkCollisionCount: 0, findingCount: 0, renderFailedStacks: [],
        },
        networks: [],
        findings: [],
        recentActivity: [{
          id: 1, category: 'network', timestamp: 1, stack_name: STACK,
          message: 'Network settings changed for this stack and the containers were recreated. '.repeat(4),
        }],
      },
    }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginAs(page);
    await page.goto('/nodes/local/networking');
    const row = page.getByRole('button', { name: /network settings changed/i });
    await expect(row).toHaveCSS('text-align', 'center');
    await page.setViewportSize(PHONE_VIEWPORT);
    await page.goto('/nodes/local/networking');
    await expect(row).toHaveCSS('text-align', 'left');
  });
});
