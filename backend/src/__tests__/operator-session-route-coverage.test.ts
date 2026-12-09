/**
 * The operator-sessions refusal set must stay in step with the routes the node
 * gates with `requireUserSession`. This scans the route sources and the mount
 * table in `index.ts` instead of trusting a hand-written list, so a new
 * session-gated route in a proxied router fails here until the classifier is
 * updated, while hub-only, exempt and non-session routes must stay unrefused.
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { isHubOnlyPath, isProxyExemptPath } from '../helpers/proxyExemptPaths';
import { isOperatorSessionAdminRoute } from '../helpers/operatorSessionRoutes';

const SRC = path.resolve(__dirname, '..');
const ROUTES_DIR = path.join(SRC, 'routes');
const INDEX_FILE = path.join(SRC, 'index.ts');
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

interface Route {
  router: string;
  method: string;
  paths: string[];
  handlers: string[];
}

interface Guard {
  /** Methods the guard leaves open (for example GET and HEAD). */
  openMethods: string[];
  /** Mount-relative paths the guard explicitly exempts. */
  exemptPaths: string[];
  /** Mount-relative path prefixes the guard explicitly exempts. */
  exemptPrefixes: string[];
}

interface CoverageRow {
  file: string;
  method: string;
  fullPath: string;
  sessionGated: boolean;
  proxied: boolean;
}

function sourceFile(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function isRouterInitializer(node: ts.Expression | undefined): boolean {
  return !!node
    && ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === 'Router';
}

function routerNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && isRouterInitializer(node.initializer)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

function literalPaths(node: ts.Expression | undefined): string[] {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) => (
      ts.isStringLiteral(element)
      || ts.isNoSubstitutionTemplateLiteral(element)
      || ts.isArrayLiteralExpression(element)
        ? literalPaths(element as ts.Expression)
        : []
    ));
  }
  return [];
}

function parseGuard(text: string): Guard {
  const methods = /\[([^\]]*)\]\.includes\(\s*req\.method\s*\)/.exec(text);
  return {
    openMethods: methods
      ? [...methods[1].matchAll(/['"]([A-Za-z]+)['"]/g)].map((match) => match[1].toUpperCase())
      : [],
    exemptPaths: [...text.matchAll(/req\.path\s*!==\s*['"]([^'"]+)['"]/g)].map((match) => match[1]),
    exemptPrefixes: [...text.matchAll(/req\.path\.startsWith\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]),
  };
}

function collect(source: ts.SourceFile, routers: Set<string>): {
  routes: Route[];
  guards: Map<string, Guard>;
} {
  const routes: Route[] = [];
  const guards = new Map<string, Guard>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && routers.has(node.expression.expression.text)
    ) {
      const router = node.expression.expression.text;
      const method = node.expression.name.text.toLowerCase();
      if (ROUTE_METHODS.has(method) && node.arguments.length >= 2) {
        routes.push({
          router,
          method,
          paths: literalPaths(node.arguments[0]),
          handlers: node.arguments.slice(1).map((argument) => argument.getText(source)),
        });
      } else if (method === 'use') {
        const text = node.arguments.map((argument) => argument.getText(source)).join('\n');
        if (text.includes('requireUserSession(')) guards.set(router, parseGuard(text));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { routes, guards };
}

/**
 * Whether a handler calls `requireUserSession` directly at its own top level.
 * A call nested inside a branch (`license.ts` does this only for hardened
 * images) is conditional, not a route-wide session gate, and must not be
 * treated as one.
 */
function hasTopLevelSessionGuard(handler: string): boolean {
  const bodyStart = handler.indexOf('{');
  if (bodyStart === -1) return false;
  let depth = 0;
  for (let i = bodyStart; i < handler.length; i += 1) {
    const char = handler[i];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 1 && handler.startsWith('requireUserSession', i)) {
      return handler.slice(i + 'requireUserSession'.length).trimStart().startsWith('(');
    }
  }
  return false;
}

function mountedRouters(): Map<string, string[]> {
  const source = sourceFile(INDEX_FILE);
  const mounts = new Map<string, string[]>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'app'
      && node.expression.name.text === 'use'
      && node.arguments.length >= 2
      && ts.isStringLiteral(node.arguments[0])
      && ts.isIdentifier(node.arguments[1])
    ) {
      const mount = node.arguments[0].text;
      const router = node.arguments[1].text;
      const existing = mounts.get(router) ?? [];
      if (!existing.includes(mount)) existing.push(mount);
      mounts.set(router, existing);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return mounts;
}

describe('operator-sessions route coverage', () => {
  const mounts = mountedRouters();
  const sessionFiles = fs.readdirSync(ROUTES_DIR)
    .filter((name) => name.endsWith('.ts'))
    .filter((name) => fs.readFileSync(path.join(ROUTES_DIR, name), 'utf8').includes('requireUserSession'));

  const rows: CoverageRow[] = [];
  for (const file of sessionFiles) {
    const source = sourceFile(path.join(ROUTES_DIR, file));
    const routers = routerNames(source);
    const { routes, guards } = collect(source, routers);
    for (const route of routes) {
      const routeMounts = mounts.get(route.router) ?? [];
      expect(routeMounts, `${file} ${route.router} is not mounted in index.ts`).not.toHaveLength(0);
      for (const mount of routeMounts) {
        const guard = guards.get(route.router);
        for (const routePath of route.paths) {
          const fullPath = `${mount}${routePath}`;
          // Classify the mounted route, not the bare mount: an exempt prefix
          // such as `/api/auth/` does not match the mount string `/api/auth`.
          const proxied = !isProxyExemptPath(fullPath) && !isHubOnlyPath(fullPath);
          const sessionGated = guard
            ? !guard.openMethods.includes(route.method.toUpperCase())
              && !guard.exemptPaths.includes(routePath)
              && !guard.exemptPrefixes.some((prefix) => routePath.startsWith(prefix))
            : route.handlers.some((handler) => (
              handler.trim() === 'requireUserSession' || hasTopLevelSessionGuard(handler)
            ));
          rows.push({
            file,
            method: route.method,
            fullPath,
            sessionGated,
            proxied,
          });
        }
      }
    }
  }

  it('finds the routes it is meant to check', () => {
    expect(rows.filter((row) => row.proxied && row.sessionGated).length).toBeGreaterThan(10);
    expect(rows.filter((row) => !row.proxied && row.sessionGated).length).toBeGreaterThan(0);
  });

  it('refuses exactly the proxied session-gated routes', () => {
    const mismatches: string[] = [];
    for (const row of rows) {
      const stripped = row.fullPath.replace(/^\/api(?=\/|$)/, '') || '/';
      const caught = isOperatorSessionAdminRoute(row.method, stripped);
      const expected = row.proxied && row.sessionGated;
      if (caught !== expected) {
        mismatches.push(
          `${row.file}: ${row.method.toUpperCase()} ${row.fullPath} -> `
          + `${caught ? 'refused' : 'allowed'}, expected ${expected ? 'refused' : 'allowed'} `
          + `(${row.proxied ? 'proxied' : 'not proxied'}, ${row.sessionGated ? 'session-gated' : 'not session-gated'})`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });
});
