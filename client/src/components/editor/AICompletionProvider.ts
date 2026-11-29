import * as monaco from 'monaco-editor';
import { AIProviderService } from '../ai/providers';
import { useAIStore } from '../../store/aiStore';
import { useEditorStore } from '../../store/editorStore';
import { CompletionCache } from './CompletionCache';

// Track the current in-flight request and pending debounce promise so we cancel cleanly
let activeAbortController: AbortController | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingResolve: ((value: string) => void) | null = null;

const TRIGGER_CHARS = new Set([
  ' ', '\n', '\t', '.', '(', '{', '[', ',', ':', ';',
  '=', '+', '-', '*', '/', '>', '<', '|', '&', '!', '?',
]);

function shouldTrigger(prefix: string): boolean {
  if (!prefix || prefix.trim().length < 5) return false;

  const lastChar = prefix[prefix.length - 1];
  if (!lastChar) return false;

  if (lastChar === '\n') return true;
  if (TRIGGER_CHARS.has(lastChar)) return true;

  const lastLine = prefix.split('\n').pop() || '';
  if (lastLine.trim().length >= 3) return true;

  return false;
}

function getMultiFileContext(currentFilePath: string | null): string {
  const { openTabs } = useEditorStore.getState();
  if (openTabs.length <= 1) return '';

  const otherTabs = openTabs.filter((t) => t.path !== currentFilePath).slice(0, 3);
  if (otherTabs.length === 0) return '';

  let context = '\n--- Other open files ---\n';
  let totalChars = 0;
  const MAX_CHARS = 2000;

  const models = monaco.editor.getModels();

  for (const tab of otherTabs) {
    if (totalChars >= MAX_CHARS) break;

    const model = models.find((m) => m.uri.path.endsWith(tab.path));
    if (model) {
      const lineCount = Math.min(model.getLineCount(), 20);
      const snippet = model.getValueInRange({
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: lineCount,
        endColumn: model.getLineMaxColumn(lineCount),
      });
      const entry = `// File: ${tab.path}\n${snippet}\n\n`;
      if (totalChars + entry.length > MAX_CHARS) break;
      context += entry;
      totalChars += entry.length;
    } else {
      const entry = `// File: ${tab.path}\n`;
      if (totalChars + entry.length > MAX_CHARS) break;
      context += entry;
      totalChars += entry.length;
    }
  }

  context += '---\n';
  return context;
}

function cancelPendingRequest() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (pendingResolve) {
    pendingResolve('');
    pendingResolve = null;
  }
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
}

export function createAIInlineCompletionProvider(
  language: string,
  onLoadingChange?: (loading: boolean) => void
): monaco.languages.InlineCompletionsProvider {
  return {
    async provideInlineCompletions(model, position, _context, token) {
      const { provider, getApiKey, completionEnabled } = useAIStore.getState();
      if (!completionEnabled) return { items: [] };

      const apiKey = getApiKey(provider);
      if (!apiKey) return { items: [] };

      const startLine = Math.max(1, position.lineNumber - 100);
      const endLine = Math.min(model.getLineCount(), position.lineNumber + 30);

      const prefix = model.getValueInRange({
        startLineNumber: startLine,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      });

      const suffix = model.getValueInRange({
        startLineNumber: position.lineNumber,
        startColumn: position.column,
        endLineNumber: endLine,
        endColumn: model.getLineMaxColumn(endLine),
      });

      if (!shouldTrigger(prefix)) return { items: [] };

      const cacheKey = CompletionCache.makeKey(prefix, suffix, language);
      const cached = CompletionCache.get(cacheKey);
      if (cached) {
        useAIStore.getState().trackCompletionShown();
        return {
          items: [
            {
              insertText: cached,
              range: new monaco.Range(
                position.lineNumber,
                position.column,
                position.lineNumber,
                position.column
              ),
            },
          ],
        };
      }

      cancelPendingRequest();

      const completionText = await new Promise<string>((resolve) => {
        pendingResolve = resolve;

        const cancelDisposable = token.onCancellationRequested(() => {
          if (pendingResolve === resolve) {
            cancelPendingRequest();
          }
        });

        debounceTimer = setTimeout(async () => {
          debounceTimer = null;
          const controller = new AbortController();
          activeAbortController = controller;

          try {
            if (token.isCancellationRequested || controller.signal.aborted) {
              resolve('');
              return;
            }

            onLoadingChange?.(true);

            const currentFilePath = useEditorStore.getState().activeTabPath;
            const fileContext = getMultiFileContext(currentFilePath);
            const enrichedPrefix = fileContext + prefix;

            const result = await AIProviderService.getCompletion(
              provider,
              apiKey,
              enrichedPrefix,
              suffix,
              language,
              controller.signal
            );

            if (controller.signal.aborted || token.isCancellationRequested) {
              resolve('');
              return;
            }

            if (result) {
              CompletionCache.set(cacheKey, result);
              useAIStore.getState().trackCompletionShown();
            }

            resolve(result);
          } catch (err: any) {
            if (err?.name === 'AbortError') {
              resolve('');
              return;
            }
            console.warn('AI completion error:', err);
            resolve('');
          } finally {
            cancelDisposable.dispose();
            onLoadingChange?.(false);
            if (pendingResolve === resolve) {
              pendingResolve = null;
            }
            if (activeAbortController === controller) {
              activeAbortController = null;
            }
          }
        }, 500);
      });

      if (!completionText) return { items: [] };

      return {
        items: [
          {
            insertText: completionText,
            range: new monaco.Range(
              position.lineNumber,
              position.column,
              position.lineNumber,
              position.column
            ),
          },
        ],
      };
    },

    freeInlineCompletions() {
      // Nothing to dispose
    },
  };
}
