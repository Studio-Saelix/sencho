import { describe, it, expect } from 'vitest';
import dompurify from 'dompurify';
import { isMonacoVendoredDompurify } from '../../../monacoDompurifyMatch';
// The vendored copy has no type declarations; only its runtime version is read.
// @ts-expect-error monaco-editor ships this file without types
import vendoredDomPurify from 'monaco-editor/base/browser/dompurify/dompurify.js';

function atLeast(version: string, floor: string): boolean {
  const left = version.split('.').map(Number);
  const right = floor.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

describe('monaco DOMPurify resolution', () => {
  it('ships the installed patched package, not the copy monaco vendors', () => {
    // monaco-editor 0.57 imports its own vendored 3.4.15 file, so the override
    // on the npm package never reached the bundle. The Vite alias redirects
    // that import; this pins the two versions the redirect depends on.
    expect(vendoredDomPurify.version).not.toBe(dompurify.version);
    expect(atLeast(dompurify.version, '3.5.0')).toBe(true);
  });

  it('matches only the monaco vendored import', () => {
    const monacoImporter =
      '/repo/node_modules/monaco-editor/esm/vs/base/browser/domSanitize.js';
    expect(isMonacoVendoredDompurify('./dompurify/dompurify.js', monacoImporter)).toBe(true);
    expect(isMonacoVendoredDompurify('./dompurify/dompurify.js', '/repo/src/app.tsx')).toBe(false);
    expect(isMonacoVendoredDompurify('dompurify', monacoImporter)).toBe(false);
  });
});
