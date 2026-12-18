/**
 * Phone hit-area crawler.
 *
 * Opens a list of screens at a phone width, clicks the non-destructive
 * controls on each one (tabs, expanders, menus, dialogs, sheets, popovers) and
 * measures the hit area of every interactive element that shows up along the
 * way, the way a finger meets it: elementFromPoint, walked outwards from the
 * element's centre along its horizontal and vertical centre lines in half-pixel
 * steps. Pseudo-element layers, label rows that forward a tap to a checkbox,
 * clipping, overlapping neighbours and CSS transforms are therefore all counted
 * exactly as the browser resolves them, with no class name trusted.
 *
 * A width or height under MIN_HIT_PX - 0.75 is reported (the half-pixel walk
 * reads a true 44px box as 44.0 and a box 1px short as 43.0 or less, so a layout
 * rounding step does not flag a control that is really 44px).
 *
 * Exceptions live in phone-crawl.allowlist.json, each with a reason. Nothing is
 * excluded in code.
 */
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIN_HIT_PX = 44;
/** Reported when the walked size is below this (see the header). */
export const FLAG_BELOW_PX = MIN_HIT_PX - 0.75;

export interface AllowlistEntry {
  id: string;
  /** CSS selector matched against the control itself. */
  selector: string;
  /** exclude: skip the control. through: measure the hit area of the matching ancestor instead. */
  kind: 'exclude' | 'through';
  /** For kind "through": CSS selector of the ancestor whose hit area stands for the control. */
  through?: string;
  reason: string;
}

/** A screen that legitimately has no control to measure; without an entry, measuring none fails the run. */
export interface EmptyScreenEntry {
  /** The screen id the entry covers. */
  id: string;
  reason: string;
}

interface AllowlistFile {
  exceptions: AllowlistEntry[];
  emptyScreens?: EmptyScreenEntry[];
}

function readAllowlistFile(): AllowlistFile {
  return JSON.parse(readFileSync(join(__dirname, 'phone-crawl.allowlist.json'), 'utf8')) as AllowlistFile;
}

export function loadAllowlist(): AllowlistEntry[] {
  return readAllowlistFile().exceptions;
}

export function loadEmptyScreens(): EmptyScreenEntry[] {
  return readAllowlistFile().emptyScreens ?? [];
}

/** Something that makes the run fail even when no control is short: an unopened or empty screen. */
export interface CrawlFailure {
  screen: string;
  /** Where it happened: "open", the clicks that led to the state, or the step that threw. */
  step: string;
  message: string;
}

export interface CrawlFinding {
  screen: string;
  /** The clicks that led to the state where the control was measured. */
  state: string;
  route: string;
  selector: string;
  name: string;
  width: number;
  height: number;
}

export interface ScreenSummary {
  screen: string;
  /** False when the screen could not be brought up (see the failures). */
  opened: boolean;
  measured: number;
  clicks: number;
  obscured: number;
  findings: number;
  notes: string[];
}

export interface CrawlScreen {
  id: string;
  /** Brings the page to the screen (navigation plus any prepare steps). Must be repeatable. */
  open: (page: Page) => Promise<void>;
  /** Click the controls on the screen and measure what they open. Default true. */
  explore?: boolean;
  /** Most controls clicked on the screen. Default 45. */
  maxClicks?: number;
}

interface PageRow {
  key: string;
  selector: string;
  name: string;
  width: number;
  height: number;
}

interface PageMeasure {
  keys: string[];
  /** Signatures of the controls walked on this page that were not short: see skipSignature. */
  passed: string[];
  bad: PageRow[];
  obscured: number;
  route: string;
}

/** Runs in the page; self-contained because Playwright serialises it. */
function measureInPage(args: { allowlist: AllowlistEntry[]; flagBelow: number; skip: string[] }): PageMeasure {
  const { allowlist } = args;
  const skip = new Set(args.skip);
  // Below the default Text size the layout lands on fractional pixels, and the half-pixel
  // walk can read a true 44px box up to a pixel short; the threshold gives that back.
  const flagBelow = args.flagBelow - (parseFloat(getComputedStyle(document.documentElement).fontSize) === 16 ? 0 : 1);
  const STEP = 0.5;
  const REACH = 46;
  const SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]',
    '[role="link"]',
    '[role="radio"]',
    '[role="combobox"]',
    '[role="option"]',
    '[role="slider"]',
    '[role="spinbutton"]',
    '[contenteditable="true"]',
  ].join(',');

  const visible = (el: Element): boolean => {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') return false;
    if (Number(cs.opacity) === 0) return false;
    if (el.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const textOf = (el: Element): string => (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 48);
  const nameOf = (el: Element): string => {
    const labelled = el.getAttribute('aria-labelledby');
    const fromLabelled = labelled
      ? labelled
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
          .join(' ')
          .trim()
      : '';
    const labels = (el as HTMLInputElement).labels;
    const fromLabels = labels && labels.length ? textOf(labels[0]) : '';
    return (
      el.getAttribute('aria-label') ||
      fromLabelled ||
      fromLabels ||
      el.getAttribute('title') ||
      textOf(el) ||
      el.getAttribute('placeholder') ||
      el.getAttribute('id') ||
      '(unnamed)'
    ).slice(0, 60);
  };

  const hook = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const testId = el.getAttribute('data-testid');
    if (testId) return `${tag}[data-testid="${testId}"]`;
    const id = el.getAttribute('id');
    if (id && !/^[:r]|radix|«/.test(id)) return `${tag}#${id}`;
    const role = el.getAttribute('role');
    const aria = el.getAttribute('aria-label');
    if (aria) return `${tag}${role ? `[role=${role}]` : ''}[aria-label="${aria.slice(0, 40)}"]`;
    return `${tag}${role ? `[role=${role}]` : ''}`;
  };
  const selectorOf = (el: Element): string => {
    const parts = [hook(el)];
    let node = el.parentElement;
    let hops = 0;
    while (node && hops < 12 && parts.length < 3) {
      const testId = node.getAttribute('data-testid');
      const role = node.getAttribute('role');
      if (testId) parts.unshift(`[data-testid="${testId}"]`);
      else if (role === 'dialog' || role === 'menu' || role === 'listbox' || role === 'tabpanel') parts.unshift(`[role=${role}]`);
      node = node.parentElement;
      hops += 1;
    }
    return parts.join(' > ');
  };

  const matchEntry = (el: Element): AllowlistEntry | undefined => allowlist.find((e) => el.matches(e.selector));

  // The size a finger can reach before any walk: the box, cut to what clipping ancestors show.
  const visibleBox = (el: Element): { w: number; h: number; vw: number; vh: number } => {
    const own = el.getBoundingClientRect();
    let left = own.left;
    let top = own.top;
    let right = own.right;
    let bottom = own.bottom;
    for (let node = el.parentElement; node; node = node.parentElement) {
      const cs = getComputedStyle(node);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const box = node.getBoundingClientRect();
      if (cs.overflowX !== 'visible') {
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      if (cs.overflowY !== 'visible') {
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
      }
    }
    const half = (n: number): number => Math.round(n * 2) / 2;
    return { w: half(own.width), h: half(own.height), vw: half(Math.max(0, right - left)), vh: half(Math.max(0, bottom - top)) };
  };

  const measured: string[] = [];
  const passed: string[] = [];
  const bad: PageRow[] = [];
  let obscured = 0;

  const all = Array.from(document.querySelectorAll(SELECTOR)).filter(visible);
  for (const el of all) {
    const entry = matchEntry(el);
    if (entry?.kind === 'exclude') continue;

    const roots: Element[] = [el];
    const labels = (el as HTMLInputElement).labels;
    if (labels) roots.push(...Array.from(labels));
    const wrapping = el.closest('label');
    if (wrapping) roots.push(wrapping);
    if (entry?.kind === 'through' && entry.through) {
      const via = el.closest(entry.through);
      if (via) roots.push(via);
    }
    const owns = (n: Element | null): boolean => !!n && roots.some((r) => r === n || r.contains(n));

    let r = el.getBoundingClientRect();
    const hitCentre = (): { x: number; y: number; ok: boolean } => {
      r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const inside = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
      return { x, y, ok: inside && owns(document.elementFromPoint(x, y)) };
    };
    // Bring the control to the middle of the screen first: the tab bar, a toast or the
    // support card cover the edges, and a control half under one of them would read as
    // short when only its visible part is a fraction of its real box.
    el.scrollIntoView({ block: 'center', inline: 'center' });
    let c = hitCentre();
    if (!c.ok) {
      for (const block of ['start', 'end'] as const) {
        el.scrollIntoView({ block, inline: 'center' });
        c = hitCentre();
        if (c.ok) break;
      }
    }
    const name = nameOf(el);
    const selector = selectorOf(el);
    const key = `${selector}|${name}`;
    const vb = visibleBox(el);
    const sig = `${key}|${vb.w}x${vb.h}|${vb.vw}x${vb.vh}`;
    // A control already measured and passing on this screen is not walked again, but only
    // when it is the same control in the same size and clipping. A short "Edit" in a later
    // dialog shares the tag and text of a full-size one and must still be measured.
    if (skip.has(sig)) {
      measured.push(key);
      continue;
    }
    if (!c.ok) {
      obscured += 1;
      continue;
    }
    measured.push(key);

    // Walks outwards and also reports what ended the walk: the element that took over the point.
    const stop: { el: Element | null } = { el: null };
    const reach = (dx: number, dy: number, already = 0): number => {
      let d = 0;
      stop.el = null;
      // Once both sides together clear the threshold the size is known to be fine.
      while (d < REACH && d + already + STEP < flagBelow) {
        const x = c.x + dx * (d + STEP);
        const y = c.y + dy * (d + STEP);
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) break;
        const hit = document.elementFromPoint(x, y);
        if (!owns(hit)) {
          stop.el = hit;
          break;
        }
        d += STEP;
      }
      return d;
    };
    const left = reach(-1, 0);
    const leftStop = stop.el;
    const width = left + reach(1, 0, left) + STEP;
    const rightStop = stop.el;
    const up = reach(0, -1);
    const upStop = stop.el;
    const height = up + reach(0, 1, up) + STEP;
    const downStop = stop.el;
    if (width < flagBelow || height < flagBelow) {
      // A control whose own box is full size but which another element lies over (a popover
      // or sheet above it) is covered, not short. Clipping by an ancestor is still short.
      const box = el.getBoundingClientRect();
      const stops = (width < flagBelow ? [leftStop, rightStop] : [upStop, downStop]).filter((e): e is Element => e !== null);
      const fullBox = width < flagBelow ? box.width >= flagBelow : box.height >= flagBelow;
      const coveredByOther = stops.length > 0 && stops.every((e) => !e.contains(el) && !el.contains(e));
      if (fullBox && coveredByOther) {
        obscured += 1;
        continue;
      }
      bad.push({ key, selector, name, width, height });
      continue;
    }
    passed.push(sig);
  }
  return { keys: measured, passed, bad, obscured, route: location.pathname + location.search };
}

interface Clickable {
  key: string;
  name: string;
  tab: boolean;
  popup: boolean;
}

/** Runs in the page: the controls worth clicking, in document order, tabs first. */
function clickablesInPage(args: { deny: string; scope: string | null }): Clickable[] {
  const deny = new RegExp(args.deny, 'i');
  const scope = args.scope ? document.querySelector(args.scope) : document;
  if (!scope) return [];
  const out: Clickable[] = [];
  const seen = new Map<string, number>();
  const nodes = Array.from(scope.querySelectorAll('button, [role="tab"], [role="button"], summary, [role="combobox"]'));
  for (const el of nodes) {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') continue;
    if (el.closest('[aria-hidden="true"], [inert], [hidden]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const role = el.getAttribute('role');
    if (role === 'switch' || role === 'checkbox' || role === 'radio' || role === 'menuitemcheckbox') continue;
    if (el.closest('[data-sn-glass="mobile-tabbar"]')) continue;
    const name = (
      el.getAttribute('aria-label') ||
      (el.textContent ?? '').trim().replace(/\s+/g, ' ') ||
      el.getAttribute('title') ||
      '(unnamed)'
    ).slice(0, 60);
    if (deny.test(name)) continue;
    if (/^(close|cancel)$/i.test(name)) continue;
    if (el.getAttribute('aria-expanded') === 'true' && role !== 'tab') continue;
    if (role === 'tab' && el.getAttribute('aria-selected') === 'true') continue;
    const base = `${role ?? el.tagName.toLowerCase()}|${name}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({
      key: `${base}|${n}`,
      name,
      tab: role === 'tab',
      popup: !!el.getAttribute('aria-haspopup') || role === 'combobox',
    });
  }
  return out.sort((a, b) => Number(b.tab) - Number(a.tab));
}

/** Names a crawl never clicks: they change data, start work, or leave the app. */
const DENY =
  '\\b(delete|remove|discard|revoke|reset|prune|clear|purge|destroy|disable|disconnect|sign out|log ?out|logout|stop|kill|restart|down|deploy|redeploy|run|save|apply|update|upgrade|rollback|restore|resume|suspend|pause|approve|reject|enroll|unenroll|rotate|regenerate|send|test|trigger|start|import|export|download|copy|install|uninstall|confirm|submit|scan stacks|check for|pull|promote|mute|unmute|snooze|dismiss|accept|decline|opt out|sign in|register|unlink|detach|migrate|enable|activate|deactivate|cancel|kick|force|overwrite|replace|publish|release|create network|create stack|create webhook|create route|create rule|create label)\\b';

const OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-state="open"][data-side]';

async function overlayOpen(page: Page): Promise<boolean> {
  return page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).some((e) => e.getBoundingClientRect().width > 0), OVERLAY);
}

async function closeOverlays(page: Page): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    if (!(await overlayOpen(page))) return;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(220);
  }
}

export interface CrawlOptions {
  allowlist: AllowlistEntry[];
  /** Screens allowed to measure nothing, each with a reason. */
  emptyScreens?: EmptyScreenEntry[];
  /** Pause after a click before measuring, so entrance animations are done. */
  settleMs?: number;
  /** Called after each screen, for progress output. */
  onScreen?: (summary: ScreenSummary) => void;
}

export interface CrawlResult {
  findings: CrawlFinding[];
  /** Screens that did not open, or measured no control. Any entry fails the run. */
  failures: CrawlFailure[];
  screens: ScreenSummary[];
}

async function settle(page: Page, ms: number): Promise<void> {
  await page.waitForTimeout(ms);
  // Entrance animations scale controls while they run; finite ones are awaited.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

export async function measureNow(
  page: Page,
  options: { allowlist: AllowlistEntry[]; skip?: string[] },
): Promise<PageMeasure> {
  return page.evaluate(measureInPage, { allowlist: options.allowlist, flagBelow: FLAG_BELOW_PX, skip: options.skip ?? [] });
}

export async function crawl(page: Page, screens: CrawlScreen[], options: CrawlOptions): Promise<CrawlResult> {
  const settleMs = options.settleMs ?? 280;
  const findings = new Map<string, CrawlFinding>();
  const failures: CrawlFailure[] = [];
  const summaries: ScreenSummary[] = [];
  const emptyAllowed = new Set((options.emptyScreens ?? []).map((e) => e.id));

  for (const screen of screens) {
    const summary: ScreenSummary = { screen: screen.id, opened: true, measured: 0, clicks: 0, obscured: 0, findings: 0, notes: [] };
    const fail = (step: string, message: string): void => {
      if (!failures.some((f) => f.screen === screen.id && f.step === step)) failures.push({ screen: screen.id, step, message });
    };
    const measuredKeys = new Set<string>();
    const passedKeys = new Set<string>();

    const measureHere = async (state: string): Promise<void> => {
      await settle(page, settleMs);
      const m = await measureNow(page, { allowlist: options.allowlist, skip: Array.from(passedKeys) });
      m.keys.forEach((k) => measuredKeys.add(k));
      // A page with nothing measurable is an unopened or blank screen, not a clean one.
      if (m.keys.length === 0 && m.obscured === 0 && !emptyAllowed.has(screen.id)) {
        fail(state, `measured 0 controls at ${m.route}; the screen rendered nothing the crawl could measure`);
      }
      m.passed.forEach((sig) => passedKeys.add(sig));
      summary.obscured = Math.max(summary.obscured, m.obscured);
      for (const row of m.bad) {
        const id = `${screen.id}|${m.route}|${row.key}`;
        if (findings.has(id)) continue;
        findings.set(id, {
          screen: screen.id,
          state,
          route: m.route,
          selector: row.selector,
          name: row.name,
          width: row.width,
          height: row.height,
        });
        summary.findings += 1;
      }
    };

    try {
      await screen.open(page);
      await measureHere('open');
    } catch (err) {
      const message = (err as Error).message.split('\n')[0];
      summary.opened = false;
      summary.notes.push(`open failed: ${message}`);
      fail('open', message);
      summaries.push(summary);
      options.onScreen?.(summary);
      continue;
    }

    if (screen.explore !== false) {
      const maxClicks = screen.maxClicks ?? 45;
      const tried = new Set<string>();
      const startRoute = await page.evaluate(() => location.pathname + location.search);
      for (let step = 0; step < maxClicks; step += 1) {
        const candidates = await page.evaluate(clickablesInPage, { deny: DENY, scope: null });
        const next = candidates.find((c) => !tried.has(c.key));
        if (!next) break;
        tried.add(next.key);

        const marked = await page.evaluate(
          ({ key, deny }) => {
            document.querySelectorAll('[data-crawl-target]').forEach((e) => e.removeAttribute('data-crawl-target'));
            const rx = new RegExp(deny, 'i');
            const scope = document;
            const seen = new Map<string, number>();
            for (const el of Array.from(scope.querySelectorAll('button, [role="tab"], [role="button"], summary, [role="combobox"]'))) {
              const cs = getComputedStyle(el);
              if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') continue;
              if (el.closest('[aria-hidden="true"], [inert], [hidden]')) continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
              const role = el.getAttribute('role');
              if (role === 'switch' || role === 'checkbox' || role === 'radio' || role === 'menuitemcheckbox') continue;
              if (el.closest('[data-sn-glass="mobile-tabbar"]')) continue;
              const name = (
                el.getAttribute('aria-label') ||
                (el.textContent ?? '').trim().replace(/\s+/g, ' ') ||
                el.getAttribute('title') ||
                '(unnamed)'
              ).slice(0, 60);
              if (rx.test(name)) continue;
              if (/^(close|cancel)$/i.test(name)) continue;
              if (el.getAttribute('aria-expanded') === 'true' && role !== 'tab') continue;
              if (role === 'tab' && el.getAttribute('aria-selected') === 'true') continue;
              const base = `${role ?? el.tagName.toLowerCase()}|${name}`;
              const n = (seen.get(base) ?? 0) + 1;
              seen.set(base, n);
              if (`${base}|${n}` === key) {
                el.setAttribute('data-crawl-target', '1');
                return true;
              }
            }
            return false;
          },
          { key: next.key, deny: DENY },
        );
        if (!marked) continue;

        try {
          await page.locator('[data-crawl-target]').first().click({ timeout: 2500 });
        } catch {
          summary.notes.push(`not clickable: ${next.name}`);
          continue;
        }
        summary.clicks += 1;
        await measureHere(`${screen.id} > ${next.name}`);

        // Second level: tabs, expanders and pickers inside what just opened.
        if (await overlayOpen(page)) {
          const inner = await page.evaluate(clickablesInPage, { deny: DENY, scope: OVERLAY.split(', ')[0] });
          const innerTabs = inner.filter((c) => c.tab || c.popup).slice(0, 6);
          for (const item of innerTabs) {
            const ok = await page.evaluate(
              ({ key }) => {
                document.querySelectorAll('[data-crawl-target]').forEach((e) => e.removeAttribute('data-crawl-target'));
                const dialog = document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]');
                if (!dialog) return false;
                const seen = new Map<string, number>();
                for (const el of Array.from(dialog.querySelectorAll('button, [role="tab"], [role="combobox"]'))) {
                  const role = el.getAttribute('role');
                  const name = (
                    el.getAttribute('aria-label') ||
                    (el.textContent ?? '').trim().replace(/\s+/g, ' ') ||
                    el.getAttribute('title') ||
                    '(unnamed)'
                  ).slice(0, 60);
                  const base = `${role ?? el.tagName.toLowerCase()}|${name}`;
                  const n = (seen.get(base) ?? 0) + 1;
                  seen.set(base, n);
                  if (`${base}|${n}` === key) {
                    el.setAttribute('data-crawl-target', '1');
                    return true;
                  }
                }
                return false;
              },
              { key: item.key },
            );
            if (!ok) continue;
            try {
              await page.locator('[data-crawl-target]').first().click({ timeout: 2000 });
            } catch {
              continue;
            }
            summary.clicks += 1;
            await measureHere(`${screen.id} > ${next.name} > ${item.name}`);
            if (item.popup) await page.keyboard.press('Escape');
          }
        }

        await closeOverlays(page);
        const here = await page.evaluate(() => location.pathname + location.search);
        if (here !== startRoute) {
          try {
            await screen.open(page);
          } catch (err) {
            const message = (err as Error).message.split('\n')[0];
            summary.notes.push(`re-open failed: ${message}`);
            fail(`re-open after "${next.name}"`, message);
            break;
          }
          await settle(page, settleMs);
        }
      }
    }

    summary.measured = measuredKeys.size;
    summaries.push(summary);
    options.onScreen?.(summary);
  }

  return { findings: Array.from(findings.values()), failures, screens: summaries };
}

/** A side that reached the threshold is only known to be at least that; print it as 44+. */
function fmtSize(px: number): string {
  return px >= FLAG_BELOW_PX ? `${MIN_HIT_PX}+` : px.toFixed(1);
}

/** Plain-text report: a per-screen table and the findings, smallest first. */
export function formatCrawl(result: CrawlResult): string {
  const lines: string[] = [];
  lines.push('screen | opened | measured | clicks | obscured | under 44');
  for (const s of result.screens) {
    lines.push(`${s.screen} | ${s.opened ? 'yes' : 'NO'} | ${s.measured} | ${s.clicks} | ${s.obscured} | ${s.findings}${s.notes.length ? `  (${s.notes.join('; ')})` : ''}`);
  }
  lines.push('');
  if (result.failures.length) {
    lines.push('FAILURES (a screen that did not open or measured nothing):');
    for (const f of result.failures) lines.push(`${f.screen} :: step "${f.step}" :: ${f.message}`);
    lines.push('');
  }
  const sorted = [...result.findings].sort((a, b) => Math.min(a.width, a.height) - Math.min(b.width, b.height));
  for (const f of sorted) {
    lines.push(`${f.screen} :: ${f.route} :: ${f.name} :: ${f.selector} :: ${fmtSize(f.width)} x ${fmtSize(f.height)} :: via ${f.state}`);
  }
  return lines.join('\n');
}
