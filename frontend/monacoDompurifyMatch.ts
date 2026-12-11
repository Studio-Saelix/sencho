/**
 * Whether an import is monaco-editor's own vendored DOMPurify copy. Kept in a
 * module with no Vite dependency so a unit test can exercise it without
 * pulling Node globals into the app's type program.
 */
export function isMonacoVendoredDompurify(source: string, importer: string | undefined): boolean {
  if (!importer) return false
  const fromMonacoBrowser = /(?:^|\/)monaco-editor\/esm\/vs\/base\/browser\/[^/]+$/.test(
    importer.replace(/\\/g, '/'),
  )
  if (!fromMonacoBrowser) return false
  return /(?:^|\/)dompurify\/dompurify\.js$/.test(source.replace(/\\/g, '/'))
}
