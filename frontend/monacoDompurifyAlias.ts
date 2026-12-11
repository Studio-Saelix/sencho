import type { Plugin } from 'vite'
import { isMonacoVendoredDompurify } from './monacoDompurifyMatch.ts'

/** Re-exported so the plugin's matching rule has one definition. */
export { isMonacoVendoredDompurify }

/**
 * monaco-editor 0.57 ships its own DOMPurify copy under
 * `esm/vs/base/browser/dompurify/dompurify.js` and imports that relative file.
 * Its `dompurify` dependency, and therefore the npm override on it, never
 * reaches the bundle: the shipped copy stays whatever monaco vendored.
 *
 * Point that one import at the installed `dompurify` package so the bundle
 * carries the version the override resolves. Scoped by both the importer and
 * the specifier so no other relative import is rewritten.
 */
export function monacoDompurifyAlias(): Plugin {
  return {
    name: 'sencho-monaco-dompurify-alias',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!isMonacoVendoredDompurify(source, importer)) return null
      return this.resolve('dompurify', importer, { skipSelf: true })
    },
  }
}
