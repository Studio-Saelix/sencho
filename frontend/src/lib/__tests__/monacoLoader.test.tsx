import { Suspense } from 'react';
import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

class EditorWorkerStub { readonly kind = 'editor'; }
class JsonWorkerStub { readonly kind = 'json'; }
class CssWorkerStub { readonly kind = 'css'; }
class HtmlWorkerStub { readonly kind = 'html'; }
class TsWorkerStub { readonly kind = 'ts'; }

vi.mock('monaco-editor', () => ({}));
vi.mock('monaco-editor/editor/editor.worker?worker', () => ({ default: EditorWorkerStub }));
vi.mock('monaco-editor/language/json/json.worker?worker', () => ({ default: JsonWorkerStub }));
vi.mock('monaco-editor/language/css/css.worker?worker', () => ({ default: CssWorkerStub }));
vi.mock('monaco-editor/language/html/html.worker?worker', () => ({ default: HtmlWorkerStub }));
vi.mock('monaco-editor/language/typescript/ts.worker?worker', () => ({ default: TsWorkerStub }));
vi.mock('@monaco-editor/react', () => ({
  default: () => <div data-testid="editor" />,
  DiffEditor: () => <div data-testid="diff" />,
  loader: { config: vi.fn() },
}));

import { Editor } from '../monacoLoader';

describe('monacoLoader worker routing', () => {
  afterEach(() => {
    delete window.MonacoEnvironment;
  });

  it('serves each bundled language service its own worker and the editor worker for the rest', async () => {
    render(
      <Suspense fallback={null}>
        <Editor />
      </Suspense>,
    );
    await waitFor(() => expect(window.MonacoEnvironment).toBeDefined());
    const workerFor = (label: string) =>
      window.MonacoEnvironment!.getWorker('1', label) as unknown as { kind: string };

    expect(workerFor('json').kind).toBe('json');
    for (const label of ['css', 'scss', 'less']) expect(workerFor(label).kind).toBe('css');
    for (const label of ['html', 'handlebars', 'razor']) expect(workerFor(label).kind).toBe('html');
    for (const label of ['typescript', 'javascript']) expect(workerFor(label).kind).toBe('ts');
    expect(workerFor('editorWorkerService').kind).toBe('editor');
    expect(workerFor('yaml').kind).toBe('editor');
  });
});
