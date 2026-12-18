import { lazy } from 'react';

/**
 * Lazy-loaded Monaco. Replaces the eager imports that used to live in
 * `main.tsx`. The 3 MB monaco-editor + @monaco-editor/react chunk no longer
 * loads on cold app start; it loads the first time any consumer renders an
 * editor, and subsequent editor mounts reuse the already-loaded module.
 *
 * `setupMonaco` registers the locally bundled Monaco with @monaco-editor/react
 * (so it does not fetch from the CDN, which the CSP `script-src 'self'` blocks)
 * and wires the editor worker. The setup runs at most once per process; the
 * shared promise dedupes concurrent first mounts.
 */

declare global {
  interface Window {
    MonacoEnvironment?: { getWorker: (workerId: string, label: string) => Worker };
  }
}

let setupPromise: Promise<void> | null = null;

function setupMonaco(): Promise<void> {
  if (!setupPromise) {
    setupPromise = (async () => {
      const [monacoMod, reactMonaco, editorWorkerMod, jsonWorkerMod, cssWorkerMod, htmlWorkerMod, tsWorkerMod] = await Promise.all([
        import('monaco-editor'),
        import('@monaco-editor/react'),
        import('monaco-editor/editor/editor.worker?worker'),
        import('monaco-editor/language/json/json.worker?worker'),
        import('monaco-editor/language/css/css.worker?worker'),
        import('monaco-editor/language/html/html.worker?worker'),
        import('monaco-editor/language/typescript/ts.worker?worker'),
      ]);
      window.MonacoEnvironment = {
        // Each bundled language service asks for its own worker by label.
        // Handing one the generic editor worker makes every file in that
        // language log "Missing requestHandler" errors; the languages with no
        // service (yaml, ini, shell, ...) only need the editor worker.
        getWorker(_workerId: string, label: string): Worker {
          switch (label) {
            case 'json':
              return new jsonWorkerMod.default();
            case 'css':
            case 'scss':
            case 'less':
              return new cssWorkerMod.default();
            case 'html':
            case 'handlebars':
            case 'razor':
              return new htmlWorkerMod.default();
            case 'typescript':
            case 'javascript':
              return new tsWorkerMod.default();
            default:
              return new editorWorkerMod.default();
          }
        },
      };
      reactMonaco.loader.config({ monaco: monacoMod });
    })();
  }
  return setupPromise;
}

export const Editor = lazy(async () => {
  await setupMonaco();
  const mod = await import('@monaco-editor/react');
  return { default: mod.default };
});

export const DiffEditor = lazy(async () => {
  await setupMonaco();
  const mod = await import('@monaco-editor/react');
  return { default: mod.DiffEditor };
});
