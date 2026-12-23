/**
 * Guards icon-only controls that repeat: in a list row or card, a fixed name
 * ("Delete") is heard once per row with nothing to tell the rows apart. The
 * name has to carry the row, so a fixed string fails here.
 *
 * Repeated means: written inside a .map / .flatMap / Array.from callback, or
 * inside a component or render helper that such a callback renders, directly or
 * through other components. Names are matched across files, so this errs on the
 * side of flagging; a control that cannot repeat goes on the allowlist.
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(
  ['../**/*.tsx', '!../**/*.test.tsx', '!../**/__tests__/**'],
  { query: '?raw', import: 'default', eager: true },
);

const CONTROL_TAGS = new Set([
  'a', 'button', 'Button', 'Checkbox', 'ChipRemoveButton',
  'CollapsibleTrigger', 'DialogTrigger', 'DropdownMenuTrigger', 'PopoverTrigger', 'TooltipTrigger',
]);
// The attributes read for a fixed name: the first one present in this order decides,
// and aria-labelledby passes because it points at other text.
const NAME_ATTRS = ['aria-labelledby', 'aria-label', 'label', 'title'];

/** Controls with a fixed name that never repeats, keyed "file: name". */
const ALLOWED: Record<string, string> = {
  'components/NodeManager.tsx: Default node': 'Only the one default node has this star.',
  'components/stack/UpdateReadinessDialog.tsx: Create a fleet snapshot before updating':
    'One checkbox per dialog, beside the same words as visible text.',
  'components/ui/toast.tsx: Dismiss notification':
    'A transient toast, not a list row; naming it with the message would read the message twice.',
};

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function isIconTag(name: string, icons: Set<string>): boolean {
  return icons.has(name) || /Icon$/.test(name);
}

function lucideNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (stmt.moduleSpecifier.text === 'lucide-react' && bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) names.add(el.name.text);
    }
  }
  return names;
}

/** True when nothing the node draws is text: icons, empty boxes, or nothing. */
function drawsNoText(node: ts.Node, icons: Set<string>): boolean {
  // Glyphs such as a multiplication sign are icons; only letters or digits name a control.
  if (ts.isJsxText(node)) return !/[\p{L}\p{N}]/u.test(node.text.replace(/&#?\w+;/g, ''));
  if (ts.isJsxExpression(node)) return !node.expression || drawsNoText(node.expression, icons);
  if (ts.isParenthesizedExpression(node)) return drawsNoText(node.expression, icons);
  if (ts.isConditionalExpression(node)) {
    return drawsNoText(node.whenTrue, icons) && drawsNoText(node.whenFalse, icons);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return drawsNoText(node.right, icons);
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isJsxSelfClosingElement(node)) {
    const name = node.tagName.getText();
    return isIconTag(name, icons) || name === 'span' || name === 'div';
  }
  if (ts.isJsxElement(node)) {
    const name = node.openingElement.tagName.getText();
    if (node.openingElement.attributes.getText().includes('sr-only')) return true;
    return (name === 'span' || name === 'div') && node.children.every((c) => drawsNoText(c, icons));
  }
  if (ts.isJsxFragment(node)) return node.children.every((c) => drawsNoText(c, icons));
  return false;
}

function isFixed(expr: ts.Expression): boolean {
  if (ts.isStringLiteralLike(expr)) return true;
  if (ts.isParenthesizedExpression(expr)) return isFixed(expr.expression);
  return ts.isConditionalExpression(expr) && isFixed(expr.whenTrue) && isFixed(expr.whenFalse);
}

/** The control's name when it is a fixed string, otherwise null. */
function fixedName(attrs: ts.JsxAttributes): string | null {
  for (const wanted of NAME_ATTRS) {
    for (const attr of attrs.properties) {
      if (!ts.isJsxAttribute(attr) || attr.name.getText() !== wanted || !attr.initializer) continue;
      if (wanted === 'aria-labelledby') return null;
      if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
      const expr = ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : undefined;
      return expr && isFixed(expr) ? expr.getText().replace(/['"`]/g, '') : null;
    }
  }
  return null;
}

/** The name of an icon-only control whose name is fixed, otherwise null. */
function fixedIconControl(node: ts.Node, icons: Set<string>): string | null {
  let open: ts.JsxOpeningLikeElement;
  if (ts.isJsxElement(node)) open = node.openingElement;
  else if (ts.isJsxSelfClosingElement(node)) open = node;
  else return null;
  if (!CONTROL_TAGS.has(open.tagName.getText())) return null;
  if (open.attributes.properties.some((a) => ts.isJsxAttribute(a) && a.name.getText() === 'asChild')) return null;
  if (ts.isJsxElement(node) && !node.children.every((c) => drawsNoText(c, icons))) return null;
  return fixedName(open.attributes) ?? (ts.isJsxElement(node) ? hiddenText(node) : null);
}

/** The literal text of a visually hidden child, which names the control too. */
function hiddenText(node: ts.JsxElement): string | null {
  for (const child of node.children) {
    if (!ts.isJsxElement(child) || !child.openingElement.attributes.getText().includes('sr-only')) continue;
    if (child.children.every(ts.isJsxText)) return child.children.map((c) => c.getText()).join('').trim() || null;
  }
  return null;
}

const MAPPERS = new Set(['map', 'flatMap']);

/** The row renderer passed to .map(fn), .flatMap(fn) or Array.from(x, fn). */
function rowCallback(node: ts.Node): ts.Expression | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  const method = node.expression.name.text;
  if (MAPPERS.has(method)) return node.arguments[0] ?? null;
  if (method === 'from' && node.expression.expression.getText() === 'Array') return node.arguments[1] ?? null;
  return null;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** Components and helpers a region renders: JSX tags and plain calls. */
function renderedNames(region: ts.Node): string[] {
  const names: string[] = [];
  walk(region, (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      if (/^[A-Z]/.test(tag)) names.push(tag);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      names.push(node.expression.text);
    }
  });
  return names;
}

/** Function and component declarations by name, wherever they are declared. */
function declarations(files: ts.SourceFile[]): Map<string, ts.Node[]> {
  const byName = new Map<string, ts.Node[]>();
  const add = (name: string, body: ts.Node) => byName.set(name, [...(byName.get(name) ?? []), body]);
  for (const sf of files) {
    walk(sf, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name) add(node.name.text, node);
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = node.initializer;
        // A component, a render helper, or one wrapped in memo / useCallback / forwardRef.
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || ts.isCallExpression(init)) {
          add(node.name.text, init);
        }
      }
    });
  }
  return byName;
}

function repeatedRegions(files: ts.SourceFile[]): Set<ts.Node> {
  const byName = declarations(files);
  const regions = new Set<ts.Node>();
  const queue: ts.Node[] = [];
  const enter = (name: string) => queue.push(...(byName.get(name) ?? []));
  for (const sf of files) {
    walk(sf, (node) => {
      const callback = rowCallback(node);
      if (!callback) return;
      if (ts.isIdentifier(callback)) enter(callback.text);
      else if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) queue.push(callback);
    });
  }
  for (let region = queue.pop(); region; region = queue.pop()) {
    if (regions.has(region)) continue;
    regions.add(region);
    renderedNames(region).forEach(enter);
  }
  return regions;
}

function scan(sources: Record<string, string>): string[] {
  const files = Object.entries(sources).map(([file, text]) => parse(file.replace(/^\.\.\//, ''), text));
  const hits = new Set<string>();
  for (const region of repeatedRegions(files)) {
    const sf = region.getSourceFile();
    const icons = lucideNames(sf);
    walk(region, (node) => {
      const name = fixedIconControl(node, icons);
      if (name !== null) hits.add(`${sf.fileName}: ${name}`);
    });
  }
  return [...hits].sort();
}

describe('icon-only buttons in repeated rows are named with their row', () => {
  const hits = scan(SOURCES);

  it('no repeated icon-only control has a fixed name', () => {
    expect(hits.filter((hit) => !(hit in ALLOWED))).toEqual([]);
  });

  it('every allowlist entry still matches a control', () => {
    expect(Object.keys(ALLOWED).filter((key) => !hits.includes(key))).toEqual([]);
  });

  it('flags fixed names in rows and passes row names, text buttons and single controls', () => {
    const icon = "import { X } from 'lucide-react';\n";
    const fixed = `${icon}export const A = () => items.map((i) => <Button key={i} aria-label="Delete"><X /></Button>);`;
    const named = `${icon}export const A = () => items.map((i) => <Button key={i} aria-label={\`Delete \${i}\`}><X /></Button>);`;
    const text = `${icon}export const A = () => items.map((i) => <Button key={i} title="Delete"><X />Delete</Button>);`;
    const single = `${icon}export const A = () => <Button aria-label="Close"><X /></Button>;`;
    expect(scan({ 'a.tsx': fixed })).toEqual(['a.tsx: Delete']);
    expect(scan({ 'a.tsx': named })).toEqual([]);
    expect(scan({ 'a.tsx': text })).toEqual([]);
    expect(scan({ 'a.tsx': single })).toEqual([]);
    const glyph = 'export const A = () => items.map((i) => <button key={i} aria-label="Remove">×</button>);';
    expect(scan({ 'a.tsx': glyph })).toEqual(['a.tsx: Remove']);
  });

  it('follows a row component into another file', () => {
    const list = 'export const L = () => items.map((i) => <Card key={i} />);';
    const card = "import { X } from 'lucide-react';\nexport function Card() { return <Menu />; }\nfunction Menu() { return <button title=\"More\"><X /></button>; }";
    expect(scan({ 'list.tsx': list, 'card.tsx': card })).toEqual(['card.tsx: More']);
  });
});
