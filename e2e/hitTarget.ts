/**
 * Phone hit-target measurement.
 *
 * Measures the live, rendered hit area of every tappable control inside a
 * root, in the browser. A class string is never trusted: the box comes from
 * getBoundingClientRect, unioned with the box of any ::before / ::after
 * pseudo-element that extends the target. A pseudo-element is positioned
 * against the padding box of its containing block, not the border box, which
 * is the usual way a "44px" class lands a couple of pixels short. The check
 * therefore resolves the pseudo-element's used offsets and size against the
 * containing block's padding box, then clips the result to any ancestor that
 * clips overflow.
 *
 * Overlap rule: a control's extended hit area may overlap another control's
 * extended hit area, but never another control's own visible box.
 */
import type { Page } from '@playwright/test';

/** Minimum hit area, in CSS pixels, on each axis. */
export const MIN_HIT_PX = 44;
/** Phone width the check runs at: 390px is below the md breakpoint (768px). */
export const PHONE_VIEWPORT = { width: 390, height: 844 } as const;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HitTargetMeasure {
  /** Short human label: tag, role, accessible name. */
  label: string;
  /** The element's own border box. */
  own: Box;
  /** The element's own box unioned with its pseudo-element boxes, clipped. */
  effective: Box;
  /** True when a pseudo-element contributed to the effective box. */
  usesPseudo: boolean;
}

export interface HitTargetViolation {
  label: string;
  kind: 'too-small' | 'overlaps-visible-box';
  detail: string;
}

export interface HitTargetReport {
  measured: HitTargetMeasure[];
  violations: HitTargetViolation[];
}

/**
 * Runs in the page. Kept self-contained: Playwright serialises it, so it
 * cannot close over anything from this module.
 */
function collectInPage(args: { rootSelector: string | null; min: number }): {
  measured: HitTargetMeasure[];
  violations: HitTargetViolation[];
} {
  const { rootSelector, min } = args;
  const root: ParentNode = rootSelector ? (document.querySelector(rootSelector) ?? document) : document;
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
    '[role="link"]',
    '[role="radio"]',
    '[role="combobox"]',
  ].join(',');

  const rectToBox = (r: { left: number; top: number; width: number; height: number }): Box => ({
    x: r.left,
    y: r.top,
    width: r.width,
    height: r.height,
  });
  const right = (b: Box) => b.x + b.width;
  const bottom = (b: Box) => b.y + b.height;
  const union = (a: Box, b: Box): Box => {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, width: Math.max(right(a), right(b)) - x, height: Math.max(bottom(a), bottom(b)) - y };
  };
  const intersect = (a: Box, b: Box): Box | null => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const w = Math.min(right(a), right(b)) - x;
    const h = Math.min(bottom(a), bottom(b)) - y;
    return w > 0 && h > 0 ? { x, y, width: w, height: h } : null;
  };
  const px = (v: string): number | null => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };

  /** Padding box of an element: border box minus its borders. */
  const paddingBox = (el: Element): Box => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const bl = px(cs.borderLeftWidth) ?? 0;
    const bt = px(cs.borderTopWidth) ?? 0;
    const br = px(cs.borderRightWidth) ?? 0;
    const bb = px(cs.borderBottomWidth) ?? 0;
    return { x: r.left + bl, y: r.top + bt, width: r.width - bl - br, height: r.height - bt - bb };
  };

  /** Nearest ancestor that establishes the containing block for absolute children. */
  const containingBlockOf = (el: Element): Box => {
    let node: Element | null = el;
    while (node) {
      const cs = getComputedStyle(node);
      const makesBlock =
        cs.position !== 'static' ||
        (cs.transform !== 'none' && cs.transform !== '') ||
        cs.willChange.includes('transform') ||
        cs.contain.includes('paint') ||
        cs.contain.includes('layout');
      if (makesBlock) return paddingBox(node);
      node = node.parentElement;
    }
    return { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  };

  /** Box of a pseudo-element, or null when it is not rendered or not positioned out of flow. */
  const pseudoBox = (el: Element, which: '::before' | '::after'): Box | null => {
    const cs = getComputedStyle(el, which);
    if (cs.content === 'none' || cs.content === 'normal' || cs.display === 'none') return null;
    if (cs.position !== 'absolute' && cs.position !== 'fixed') return null;
    const w = px(cs.width);
    const h = px(cs.height);
    if (w === null || h === null || w <= 0 || h <= 0) return null;
    // The pseudo-element resolves its offsets against the containing block's
    // padding box. Use whichever side is specified; computed values for a
    // positioned box resolve to used px, and `auto` falls back to the other side.
    const cb = containingBlockOf(el);
    const left = px(cs.left);
    const rightOff = px(cs.right);
    const top = px(cs.top);
    const bottomOff = px(cs.bottom);
    let x: number;
    if (left !== null) x = cb.x + left;
    else if (rightOff !== null) x = cb.x + cb.width - rightOff - w;
    else x = el.getBoundingClientRect().left;
    let y: number;
    if (top !== null) y = cb.y + top;
    else if (bottomOff !== null) y = cb.y + cb.height - bottomOff - h;
    else y = el.getBoundingClientRect().top;
    return { x, y, width: w, height: h };
  };

  /** Clip a box to every ancestor that clips overflow, so a clipped extension is not counted. */
  const clipToAncestors = (el: Element, box: Box): Box => {
    let current: Box | null = box;
    let node = el.parentElement;
    while (node && current) {
      const cs = getComputedStyle(node);
      const clips = [cs.overflowX, cs.overflowY].some((o) => o !== 'visible');
      if (clips) {
        const pb = paddingBox(node);
        const clipX = cs.overflowX !== 'visible';
        const clipY = cs.overflowY !== 'visible';
        const region: Box = {
          x: clipX ? pb.x : -1e9,
          y: clipY ? pb.y : -1e9,
          width: clipX ? pb.width : 2e9,
          height: clipY ? pb.height : 2e9,
        };
        current = intersect(current, region);
      }
      node = node.parentElement;
    }
    return current ?? { x: box.x, y: box.y, width: 0, height: 0 };
  };

  const isVisible = (el: Element): boolean => {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const labelOf = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const name =
      el.getAttribute('aria-label') ||
      (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40) ||
      el.getAttribute('placeholder') ||
      el.getAttribute('id') ||
      '';
    return `${tag}${role ? `[role=${role}]` : ''} "${name}"`;
  };

  const elements = Array.from(root.querySelectorAll(SELECTOR)).filter(isVisible);
  const measured: Array<HitTargetMeasure & { el: Element }> = elements.map((el) => {
    const own = rectToBox(el.getBoundingClientRect());
    let effective = own;
    let usesPseudo = false;
    for (const which of ['::before', '::after'] as const) {
      const pb = pseudoBox(el, which);
      if (pb) {
        effective = union(effective, pb);
        usesPseudo = true;
      }
    }
    if (usesPseudo) effective = clipToAncestors(el, effective);
    return { el, label: labelOf(el), own, effective, usesPseudo };
  });

  const violations: HitTargetViolation[] = [];
  for (const m of measured) {
    // Compare at 0.01px precision so sub-pixel rounding does not hide a real shortfall
    // while a true 44.00 passes.
    if (m.effective.width < min - 0.01 || m.effective.height < min - 0.01) {
      violations.push({
        label: m.label,
        kind: 'too-small',
        detail: `${m.effective.width.toFixed(2)} x ${m.effective.height.toFixed(2)} (own ${m.own.width.toFixed(2)} x ${m.own.height.toFixed(2)}${m.usesPseudo ? ', with pseudo-element' : ''})`,
      });
    }
  }
  // One overlap rule: an extended hit area may overlap another control's
  // extended hit area, never another control's own visible box.
  for (const a of measured) {
    if (!a.usesPseudo) continue;
    for (const b of measured) {
      if (a === b || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const hit = intersect(a.effective, b.own);
      if (hit && hit.width > 0.5 && hit.height > 0.5) {
        violations.push({
          label: a.label,
          kind: 'overlaps-visible-box',
          detail: `hit area covers the visible box of ${b.label} by ${hit.width.toFixed(1)} x ${hit.height.toFixed(1)}`,
        });
      }
    }
  }
  return {
    measured: measured.map(({ el: _el, ...rest }) => rest),
    violations,
  };
}

/** Measure every tappable control under `rootSelector` (whole page when omitted). */
export async function measureHitTargets(
  page: Page,
  options: { rootSelector?: string; min?: number } = {},
): Promise<HitTargetReport> {
  // Entrance animations scale controls while they run, so measure at rest.
  // Looping animations (spinners, pings) never finish and are not waited on.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  return page.evaluate(collectInPage, {
    rootSelector: options.rootSelector ?? null,
    min: options.min ?? MIN_HIT_PX,
  });
}

/** Human-readable failure text for an assertion message. */
export function formatViolations(report: HitTargetReport): string {
  if (report.violations.length === 0) return 'no hit-target violations';
  return report.violations.map((v) => `- ${v.kind}: ${v.label}: ${v.detail}`).join('\n');
}
