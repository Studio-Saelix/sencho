import { defineConfig, type PluginOption } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { visualizer } from 'rollup-plugin-visualizer'
import { createHash } from 'crypto'
import { readFileSync, readdirSync, writeFileSync } from 'fs'
import path from 'path'
import { monacoDompurifyAlias } from './monacoDompurifyAlias.ts'

const rootPkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf-8'));

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** Read a file, or return undefined when it does not exist. */
function readFileIfPresent(filePath: string): Buffer | undefined {
  try {
    return readFileSync(filePath)
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

/**
 * Injects the built shell into the service worker after Vite writes dist.
 * The worker still lives in public/sw.js, and the dev server serves it
 * unchanged even though registration is disabled in development; a production
 * build replaces its placeholder list with the shell
 * that index.html loads (entry and preloaded chunks, CSS, fonts, icons and
 * theme-init), plus a version derived from those files. Lazy route chunks are
 * deliberately left to the network so an install does not pull the whole
 * build. A new deploy installs a fresh cache before activation.
 */
function pwaShellServiceWorker(): PluginOption {
  return {
    name: 'sencho-pwa-shell',
    apply: 'build',
    closeBundle() {
      const outDir = path.resolve(__dirname, 'dist')
      const swPath = path.join(outDir, 'sw.js')
      const indexPath = path.join(outDir, 'index.html')
      const swSource = readFileIfPresent(swPath)
      const indexSource = readFileIfPresent(indexPath)
      if (!swSource || !indexSource) {
        throw new Error('PWA shell: dist/sw.js or dist/index.html is missing')
      }

      const urls = new Set(['/', '/index.html'])
      const addFile = (url: string) => {
        if (!url.startsWith('/') || url.startsWith('//') || url.includes('?')) return
        if (url === '/' || url.endsWith('/') || url === '/sw.js') return
        if (readFileIfPresent(path.join(outDir, url))) urls.add(url)
      }

      const indexHtml = indexSource.toString('utf8')
      const entryMatch = /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(indexHtml)
      if (!entryMatch) {
        throw new Error('PWA shell: dist/index.html has no module entry script')
      }
      const entryCode = readFileSync(path.join(outDir, entryMatch[1]), 'utf8')
      if (!entryCode.includes('serviceWorker') || !entryCode.includes('/sw.js')) {
        throw new Error('PWA shell: the entry bundle does not register the service worker')
      }

      for (const match of indexHtml.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
        addFile(match[1])
      }

      const manifestSource = readFileIfPresent(path.join(outDir, 'manifest.webmanifest'))
      if (manifestSource) {
        const manifest = JSON.parse(manifestSource.toString('utf8')) as { icons?: Array<{ src?: string }> }
        for (const icon of manifest.icons ?? []) {
          if (icon.src) addFile(icon.src)
        }
      }

      const assetsDir = path.join(outDir, 'assets')
      let assetEntries: string[] = []
      try {
        assetEntries = readdirSync(assetsDir)
      } catch (error) {
        if (!isEnoent(error)) throw error
      }
      for (const entry of assetEntries) {
        if (!entry.endsWith('.css')) continue
        const css = readFileSync(path.join(assetsDir, entry), 'utf8')
        for (const match of css.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g)) {
          const url = match[2]
          if (url.startsWith('./')) addFile(`/assets/${url.slice(2)}`)
          else addFile(url)
        }
      }

      const precache = [...urls].sort()
      const versionHash = createHash('sha256').update(JSON.stringify(precache))
      for (const url of precache) {
        if (url === '/') continue
        const file = readFileIfPresent(path.join(outDir, url))
        if (file) versionHash.update(url).update(file)
      }
      const version = versionHash.digest('hex').slice(0, 12)
      const source = swSource.toString('utf8')
      const marker = "const PRECACHE_URLS = ['/'];"
      if (!source.includes(marker) || !source.includes('__SENCHO_BUILD__')) {
        throw new Error('PWA shell: service worker placeholders are missing')
      }
      const generated = source
        .replace(marker, `const PRECACHE_URLS = ${JSON.stringify(precache)};`)
        .replace('__SENCHO_BUILD__', version)
      writeFileSync(swPath, generated)
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    monacoDompurifyAlias(),
    react(),
    tailwindcss(),
    pwaShellServiceWorker(),
    // ANALYZE=true npm run build emits dist/stats.html for ad-hoc bundle
    // inspection. Off by default so CI / production builds skip the work.
    process.env.ANALYZE === 'true' && (visualizer({ filename: 'dist/stats.html', gzipSize: true, brotliSize: true }) as PluginOption),
  ].filter(Boolean) as PluginOption[],
  define: {
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    // Disable the module-preload polyfill inline script.
    // Vite injects a small inline <script> for module preloading that violates
    // our CSP (script-src 'self' blocks all inline scripts). All modern browsers
    // support <link rel="modulepreload"> natively, so the polyfill is unnecessary.
    modulePreload: { polyfill: false },
    // The monaco chunk is intentionally large (~3 MB minified). Bumping the
    // warning ceiling so the always-firing 500 KB limit does not drown out a
    // genuine future regression.
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        // Group heavyweight vendor libraries into stable chunks so a small
        // app-code change does not bust their cache key. Each chunk is
        // independently large enough to justify its own HTTP/2 stream.
        // Function form (rather than the object form) because Vite 8's
        // OutputOptions overload narrows manualChunks to the function shape.
        manualChunks(id) {
          if (id.includes('node_modules/monaco-editor') || id.includes('node_modules/@monaco-editor/react')) return 'monaco';
          if (id.includes('node_modules/@xterm/')) return 'xterm';
          if (id.includes('node_modules/recharts')) return 'charts';
          if (id.includes('node_modules/@xyflow/react') || id.includes('node_modules/@dagrejs/dagre')) return 'flow';
          if (id.includes('node_modules/motion/')) return 'motion';
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:1852',
        changeOrigin: true,
        ws: true,
      },
      '/ws': {
        target: 'http://localhost:1852',
        changeOrigin: true,
        ws: true,
      },
    },
  },
})
