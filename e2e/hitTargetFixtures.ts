/**
 * Test-only DOM for the hit-target check. Each fixture reproduces, in plain
 * CSS, what the production class strings generate, so the check can be proved
 * to fail on a short control and pass on a correct one without depending on
 * any app screen.
 *
 * A pseudo-element offset resolves against the containing block's PADDING box.
 * The control below is 16px wide with a 1px border, so its padding box is 14px.
 * An author who sizes the layer from the 16px border box writes an inset of
 * -14px and expects 16 + 28 = 44px. The browser gives 14 + 28 = 42px, so the
 * class string "claims 44" while the live box is 2px short.
 */
const BASE_CSS = `
  body { margin: 0; padding: 40px; font: 14px sans-serif; }
  .box { position: relative; display: block; width: 16px; height: 16px; padding: 0;
         border: 1px solid #888; border-radius: 2px; background: #fff; box-sizing: border-box; }
  .box::after { content: ''; position: absolute; }
  .row { display: flex; gap: 0; }
`;

function page(css: string, body: string): string {
  return `<!doctype html><meta name="viewport" content="width=device-width"><style>${BASE_CSS}${css}</style>${body}`;
}

/** Correct: the layer is centred in the padding box, so it is exactly 44px. */
export const CORRECT_PSEUDO_HIT_TARGET = page(
  `.box::after { inset: calc(50% - 22px); }`,
  `<button class="box" aria-label="correct"></button>`,
);

/** Short: the layer is sized from the border box, so it measures 42 x 42. */
export const SHORT_PSEUDO_HIT_TARGET = page(
  `.box::after { inset: -14px; }`,
  `<button class="box" aria-label="short"></button>`,
);

/** Short without any pseudo-element: a 36px icon button whose class claims nothing more. */
export const SHORT_PLAIN_HIT_TARGET = page(
  `.plain { width: 36px; height: 36px; }`,
  `<button class="plain" aria-label="plain short"></button>`,
);

/**
 * Two correct controls 30px apart. Their 44px layers overlap each other but
 * neither reaches the other's visible 16px box, which the overlap rule allows.
 */
export const ADJACENT_EXTENDED_OVERLAP_ALLOWED = page(
  `.box::after { inset: calc(50% - 22px); } .row { gap: 14px; }`,
  `<div class="row"><button class="box" aria-label="first"></button><button class="box" aria-label="second"></button></div>`,
);

/**
 * Two correct controls 8px apart: each layer reaches into the other's visible
 * box, which the overlap rule forbids even though both are 44px.
 */
export const EXTENDED_COVERS_NEIGHBOUR = page(
  `.box::after { inset: calc(50% - 22px); } .row { gap: 8px; }`,
  `<div class="row"><button class="box" aria-label="first"></button><button class="box" aria-label="second"></button></div>`,
);
