/**
 * A CSS transform scales the hit area of the element it sits on. A switch or
 * button with `scale-75` is 25% smaller to the finger even when it declares a
 * 44px minimum, so below md the scale must be reset on the interactive element
 * itself (`max-md:scale-100`); a visual scale belongs on an inner, non-interactive
 * element.
 *
 * The scan reads JSX opening elements (so a tag and its className on different
 * lines are still one element). An element is interactive when it is a known
 * control, has an onClick, or has a button-like role.
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(
  ['../**/*.tsx', '!../**/*.test.tsx', '!../**/__tests__/**'],
  { query: '?raw', import: 'default', eager: true },
);

const CONTROL_TAGS = new Set([
  'TogglePill', 'Button', 'button', 'Slider', 'Checkbox', 'Switch', 'Toggle', 'TabsTrigger',
  'SelectTrigger', 'DropdownMenuTrigger', 'input', 'select', 'summary',
]);
const CONTROL_ROLES = new Set(['button', 'switch', 'checkbox', 'tab', 'radio', 'link', 'menuitem', 'slider']);
// An unprefixed scale-N token. hover:, group-hover:, data-[..]: and max-md: variants are not matched
// because the token must start at a boundary, and `max-md:scale-100` ends in the allowed 100.
const UNPREFIXED_SCALE = /(^|[\s"'`{(,])scale-(?!100\b)[0-9]+(?=[\s"'`})]|$)/;

function attrText(attr: ts.JsxAttribute): string {
  return attr.initializer ? attr.initializer.getText() : '';
}

function isInteractive(tag: string, attrs: ts.JsxAttributes): boolean {
  if (CONTROL_TAGS.has(tag)) return true;
  for (const attr of attrs.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const name = attr.name.getText();
    if (name === 'onClick') return true;
    if (name === 'role') {
      const value = attrText(attr).replace(/['"{} `]/g, '');
      if (CONTROL_ROLES.has(value)) return true;
    }
    if (name === 'href' && tag === 'a') return true;
  }
  return false;
}

/** 1-based lines of interactive elements that keep a scale below md. */
export function scaledInteractiveElements(file: string, text: string): number[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const lines: number[] = [];
  const check = (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) => {
    if (!isInteractive(node.tagName.getText(), node.attributes)) return;
    for (const attr of node.attributes.properties) {
      if (!ts.isJsxAttribute(attr) || attr.name.getText() !== 'className') continue;
      const value = attrText(attr);
      if (UNPREFIXED_SCALE.test(value) && !value.includes('max-md:scale-100')) {
        lines.push(sf.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) check(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

describe('no transform scale on phone controls', () => {
  it('scans the component sources (a moved glob must not pass vacuously)', () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(400);
  });

  it('no interactive element keeps a scale below md', () => {
    const hits = Object.entries(SOURCES).flatMap(([file, text]) =>
      scaledInteractiveElements(file, text).map((line) => `${file.slice('../'.length)}:${line}`),
    );
    expect(hits).toEqual([]);
  });

  it('flags a scaled switch and accepts the phone reset, on one line or across lines', () => {
    const oneLine = '<TogglePill checked className="scale-75" />';
    const multiLine = '<TogglePill\n  checked\n  onChange={go}\n  className="scale-75"\n/>';
    const reset = '<TogglePill\n  checked\n  className="scale-75 max-md:scale-100"\n/>';
    expect(scaledInteractiveElements('a.tsx', oneLine)).toEqual([1]);
    expect(scaledInteractiveElements('a.tsx', multiLine)).toEqual([1]);
    expect(scaledInteractiveElements('a.tsx', reset)).toEqual([]);
    expect(scaledInteractiveElements('a.tsx', '<div role="switch" className={cn("scale-90", x)} />')).toEqual([1]);
    expect(scaledInteractiveElements('a.tsx', '<a href="/x" className="scale-75">x</a>')).toEqual([1]);
    expect(scaledInteractiveElements('a.tsx', '<span onClick={f} className="scale-75" />')).toEqual([1]);
    // Not interactive, or not an unprefixed scale.
    expect(scaledInteractiveElements('a.tsx', '<span className="scale-110" />')).toEqual([]);
    expect(scaledInteractiveElements('a.tsx', '<Button className="hover:scale-105" />')).toEqual([]);
    expect(scaledInteractiveElements('a.tsx', '<Button className="group-hover:scale-95 md:scale-110" />')).toEqual([]);
  });
});
