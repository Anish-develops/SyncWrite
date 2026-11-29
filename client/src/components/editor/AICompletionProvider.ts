import * as monaco from 'monaco-editor';
import { AIProviderService } from '../ai/providers';
import { useAIStore } from '../../store/aiStore';
import { useEditorStore } from '../../store/editorStore';
import { CompletionCache } from './CompletionCache';

// Track the current in-flight request so we can cancel it
let activeAbortController: AbortController | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

// Characters that should trigger a completion after them
const TRIGGER_CHARS = new Set([
  ' ', '\n', '\t', '.', '(', '{', '[', ',', ':', ';',
  '=', '+', '-', '*', '/', '>', '<', '|', '&', '!', '?',
]);

/**
 * Determines whether we should trigger a completion at this position.
 * We skip completion when:
 * - The line is empty
 * - The user is in the middle of typing a word (wait for a space/punctuation)
 * - The prefix is too short (less than 10 characters of actual code)
 */
function shouldTrigger(prefix: string): boolean {
  if (!prefix || prefix.trim().length < 10) return false;

  const lastChar = prefix[prefix.length - 1];
  if (!lastChar) return false;

  if (lastChar === '\n') return true;
  if (TRIGGER_CHARS.has(lastChar)) return true;

  const lastLine = prefix.split('\n').pop() || '';
  if (lastLine.trim().length >= 3) return true;

  return false;
}

/**
 * Build a summary of other open files to give the AI better context.
 * Uses Monaco models when loaded, falling back to file paths.
 * Limited to 2000 characters total to keep the prompt small.
 */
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

export function createAIInlineCompletionProvider(
  language: string,
  onLoadingChange?: (loading: boolean) => void
): monaco.languages.InlineCompletionsProvider {
  return {
    async provideInlineCompletions(model, position, _context, token) {
      // ---- Guard: Is AI completion enabled? ----
      const { provider, getApiKey, completionEnabled } = useAIStore.getState();
      if (!completionEnabled) return { items: [] };

      const apiKey = getApiKey(provider);
      if (!apiKey) return { items: [] };

      // ---- Extract prefix & suffix ----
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

      // ---- Guard: Should we trigger? ----
      if (!shouldTrigger(prefix)) return { items: [] };

      // ---- Check cache first ----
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

      // ---- Cancel previous request ----
      if (activeAbortController) {
        activeAbortController.abort();
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }

      // ---- Debounce: wait 500ms of idle ----
      const completionText = await new Promise<string>((resolve) => {
        debounceTimer = setTimeout(async () => {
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
            onLoadingChange?.(false);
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
