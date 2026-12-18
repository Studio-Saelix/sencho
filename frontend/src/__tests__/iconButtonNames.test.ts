/**
 * Guards accessible names on icon-only controls. A button whose only content
 * is an icon has no name for a screen reader unless it carries an aria-label,
 * an aria-labelledby, or visually hidden text. The scan reads every component
 * source file, so a new unnamed icon button fails here before it ships.
 *
 * Icon-only means: a Button or button element whose children are only icon
 * components (imported from lucide-react, or named *Icon) and whitespace.
 * Elements that spread props are skipped because the name may arrive there.
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// Every component source as raw text. Test files are excluded.
const SOURCES = import.meta.glob<string>(
  ['../**/*.tsx', '!../**/*.test.tsx', '!../**/__tests__/**'],
  { query: '?raw', import: 'default', eager: true },
);
// TooltipTrigger renders its own button unless asChild hands the trigger to a child.
const BUTTON_TAGS = new Set(['Button', 'button', 'TooltipTrigger']);
// A title also names the control for assistive technology.
const NAME_ATTRS = new Set(['aria-label', 'aria-labelledby', 'title']);

function lucideNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== 'lucide-react') continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) names.add(el.name.text);
    }
  }
  return names;
}

function tagName(node: ts.JsxOpeningLikeElement): string {
  return node.tagName.getText();
}

function isIconElement(node: ts.JsxChild, icons: Set<string>): boolean {
  if (ts.isJsxSelfClosingElement(node)) {
    const name = tagName(node);
    return icons.has(name) || /Icon$/.test(name);
  }
  return false;
}

/** Children that are icons, whitespace, or an icon chosen by a conditional. */
function isIconOnly(children: readonly ts.JsxChild[], icons: Set<string>): boolean {
  let sawIcon = false;
  for (const child of children) {
    if (ts.isJsxText(child)) {
      if (child.text.trim() !== '') return false;
    } else if (isIconElement(child, icons)) {
      sawIcon = true;
    } else if (ts.isJsxExpression(child) && child.expression && containsOnlyIcons(child.expression, icons)) {
      sawIcon = true;
    } else {
      return false;
    }
  }
  return sawIcon;
}

function containsOnlyIcons(expr: ts.Expression, icons: Set<string>): boolean {
  if (ts.isParenthesizedExpression(expr)) return containsOnlyIcons(expr.expression, icons);
  if (ts.isConditionalExpression(expr)) {
    return containsOnlyIcons(expr.whenTrue, icons) && containsOnlyIcons(expr.whenFalse, icons);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return containsOnlyIcons(expr.right, icons);
  }
  if (ts.isJsxSelfClosingElement(expr)) return isIconElement(expr, icons);
  return false;
}

function hasName(attrs: ts.JsxAttributes): boolean {
  for (const attr of attrs.properties) {
    if (ts.isJsxAttribute(attr) && attr.name.getText() === 'asChild') return true;
    if (ts.isJsxSpreadAttribute(attr)) return true;
    if (ts.isJsxAttribute(attr) && NAME_ATTRS.has(attr.name.getText())) return true;
  }
  return false;
}

function scanText(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const icons = lucideNames(sf);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) {
      const open = node.openingElement;
      if (BUTTON_TAGS.has(tagName(open)) && !hasName(open.attributes) && isIconOnly(node.children, icons)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
        hits.push(`${file}:${line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe('icon-only buttons have accessible names', () => {
  it('scans the component sources (a moved glob must not pass vacuously)', () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(100);
  });

  it('no Button or button holds only an icon without a name', () => {
    const hits = Object.entries(SOURCES).flatMap(([file, text]) => scanText(file.slice('../'.length), text));
    expect(hits).toEqual([]);
  });

  it('the scan flags an unnamed icon button and passes a named one', () => {
    const unnamed = `import { X } from 'lucide-react';\nexport const A = () => <Button size="icon"><X /></Button>;`;
    const named = `import { X } from 'lucide-react';\nexport const A = () => <Button size="icon" aria-label="Close"><X /></Button>;`;
    const withText = `import { X } from 'lucide-react';\nexport const A = () => <Button><X />Close</Button>;`;
    expect(scanText('a.tsx', unnamed)).toEqual(['a.tsx:2']);
    expect(scanText('a.tsx', named)).toEqual([]);
    expect(scanText('a.tsx', withText)).toEqual([]);
  });
});
