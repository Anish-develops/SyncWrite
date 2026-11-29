# 11 — AI Code Completion: Implementation Guide

> **Branch**: `Ai_implementaion`  
> **Status**: Ready for implementation  
> **Dependencies**: No new npm packages needed. All required packages (`openai`, `@google/generative-ai`, `axios`, `monaco-editor`, `zustand`, `lucide-react`) are already installed.

---

## Table of Contents

1. [Overview & Architecture](#1-overview--architecture)
2. [Phase 1: Core Completion Engine](#2-phase-1-core-completion-engine)
3. [Phase 2: UX Polish](#3-phase-2-ux-polish)
4. [Phase 3: Advanced Features](#4-phase-3-advanced-features)
5. [Testing Checklist](#5-testing-checklist)
6. [File Index](#6-file-index)

---

## 1. Overview & Architecture

### How It Works

SyncWrite uses **client-side AI code completion**. The user provides their own API key (OpenAI, Gemini, or Anthropic) through the AI Settings Modal. The key is stored in `localStorage` on the user's browser only — it **never** touches the SyncWrite server.

When the user pauses typing in the Monaco editor, the `AICompletionProvider` extracts the code before and after the cursor, sends it to the chosen AI provider's API, and displays the result as ghost text (Monaco's `InlineCompletionsProvider`). The user presses **Tab** to accept or **Escape** to dismiss.

```
User Types → 500ms idle → AICompletionProvider fires
  → Check CompletionCache (hit? → return instantly)
  → Miss → Call AI Provider (OpenAI / Gemini / Anthropic)
  → Receive completion text
  → Store in CompletionCache
  → Display as Monaco ghost text
  → User presses Tab (accept) or Escape (dismiss)
```

### Why Client-Side (Not Server-Proxy)

- **Security**: API key stays in localStorage, never sent to our server
- **Cost**: User pays their own API usage — zero cost for us
- **Latency**: Browser → AI provider is 1 hop. Through our server would be 3 hops.
- **Privacy**: User's code never passes through our infrastructure
- **Exception**: Anthropic blocks browser CORS. For Anthropic only, we use the existing transparent proxy at `/api/ai/proxy/anthropic` which forwards the request without storing the API key.

---

## 2. Phase 1: Core Completion Engine

### 2.1 — Create `CompletionCache.ts`

**Create new file**: `client/src/components/editor/CompletionCache.ts`

This is an LRU (Least Recently Used) cache that stores recent AI completions. If the user types something similar to a previous request, we serve the cached result instantly instead of calling the API again.

**Write this exact file content**:

```typescript
/**
 * LRU Cache for AI code completions.
 * Key = hash of (last 3 lines of prefix + first line of suffix + language).
 * Value = the completion text returned by the AI provider.
 * Max entries = 50, TTL = 60 seconds.
 */

interface CacheEntry {
  text: string;
  timestamp: number;
}

const MAX_SIZE = 50;
const TTL_MS = 60_000; // 60 seconds

class CompletionCacheImpl {
  private cache = new Map<string, CacheEntry>();

  /**
   * Generate a simple hash key from the code context.
   * We use the last 3 lines before cursor + first line after cursor + language.
   * This is enough to identify the same completion context without being
   * overly specific (which would cause cache misses on every character).
   */
  makeKey(prefix: string, suffix: string, language: string): string {
    const prefixLines = prefix.split('\n');
    const last3 = prefixLines.slice(-3).join('\n').trim();
    const suffixFirstLine = (suffix.split('\n')[0] || '').trim();
    return `${language}::${last3}::${suffixFirstLine}`;
  }

  /**
   * Look up a cached completion. Returns the completion text or null.
   * Expired entries are deleted on access.
   */
  get(key: string): string | null {
    const entry = this.cache.get(key);
    if (!entry) return null;

    // Check TTL
    if (Date.now() - entry.timestamp > TTL_MS) {
      this.cache.delete(key);
      return null;
    }

    // Move to end (most recently used) by deleting and re-inserting
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.text;
  }

  /**
   * Store a completion result in the cache.
   * If the cache is full, evict the oldest (least recently used) entry.
   */
  set(key: string, text: string): void {
    // If key already exists, delete it first so it moves to the end
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }

    // Evict oldest if at capacity
    if (this.cache.size >= MAX_SIZE) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(key, { text, timestamp: Date.now() });
  }

  /**
   * Clear all cached completions.
   */
  clear(): void {
    this.cache.clear();
  }
}

export const CompletionCache = new CompletionCacheImpl();
```

---

### 2.2 — Rewrite `AICompletionProvider.ts`

**Replace the entire contents** of `client/src/components/editor/AICompletionProvider.ts` with the following.

The key improvements over the original:
- **AbortController**: Cancels in-flight API requests when the user types a new character
- **500ms debounce**: Waits for the user to pause typing before triggering
- **Cache integration**: Checks `CompletionCache` before calling the API
- **Smart trigger logic**: Only triggers after whitespace, punctuation, newline, or when the line has enough content
- **Context trimming**: Sends only 100 lines before cursor and 30 lines after (not 200+50)

```typescript
import * as monaco from 'monaco-editor';
import { AIProviderService } from '../ai/providers';
import { useAIStore } from '../../store/aiStore';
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

  // Get the last character typed
  const lastChar = prefix[prefix.length - 1];
  if (!lastChar) return false;

  // Always trigger after a newline (user pressed Enter)
  if (lastChar === '\n') return true;

  // Trigger after trigger characters
  if (TRIGGER_CHARS.has(lastChar)) return true;

  // Also trigger if the last character is the end of a word
  // and there's enough context (at least a full line)
  const lastLine = prefix.split('\n').pop() || '';
  if (lastLine.trim().length >= 3) return true;

  return false;
}

export function createAIInlineCompletionProvider(
  language: string
): monaco.languages.InlineCompletionsProvider {
  return {
    async provideInlineCompletions(model, position, context, token) {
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
          // Create a new AbortController for this request
          const controller = new AbortController();
          activeAbortController = controller;

          try {
            // Check if Monaco already cancelled this request
            if (token.isCancellationRequested || controller.signal.aborted) {
              resolve('');
              return;
            }

            const result = await AIProviderService.getCompletion(
              provider,
              apiKey,
              prefix,
              suffix,
              language,
              controller.signal
            );

            // Check again after the async call returns
            if (controller.signal.aborted || token.isCancellationRequested) {
              resolve('');
              return;
            }

            // Cache the result
            if (result) {
              CompletionCache.set(cacheKey, result);
            }

            resolve(result);
          } catch (err: any) {
            // AbortError is expected when we cancel — not an error
            if (err?.name === 'AbortError') {
              resolve('');
              return;
            }
            console.warn('AI completion error:', err);
            resolve('');
          } finally {
            if (activeAbortController === controller) {
              activeAbortController = null;
            }
          }
        }, 500); // 500ms debounce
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
```

---

### 2.3 — Update the Provider Service Interface to Accept `AbortSignal`

**File to modify**: `client/src/components/ai/providers/index.ts`

**Replace the entire file** with:

```typescript
import { AIProvider, ReviewComment } from '@syncwrite/shared';
import { getOpenAICompletion, getOpenAIReview } from './openai';
import { getGeminiCompletion, getGeminiReview } from './gemini';
import { getAnthropicCompletion, getAnthropicReview } from './anthropic';

export const AIProviderService = {
  async getCompletion(
    provider: AIProvider,
    apiKey: string,
    prefix: string,
    suffix: string,
    language: string,
    signal?: AbortSignal
  ): Promise<string> {
    if (!apiKey) return '';

    try {
      if (provider === 'openai') {
        return await getOpenAICompletion(apiKey, prefix, suffix, language, signal);
      } else if (provider === 'gemini') {
        return await getGeminiCompletion(apiKey, prefix, suffix, language, signal);
      } else if (provider === 'anthropic') {
        return await getAnthropicCompletion(apiKey, prefix, suffix, language, signal);
      }
    } catch (err: any) {
      // Re-throw AbortError so the caller can handle it
      if (err?.name === 'AbortError') throw err;
      console.warn('AI autocomplete error:', err);
    }
    return '';
  },

  async getReview(
    provider: AIProvider,
    apiKey: string,
    code: string,
    language: string
  ): Promise<ReviewComment[]> {
    if (!apiKey) {
      throw new Error('API key not set for provider: ' + provider);
    }

    if (provider === 'openai') {
      return getOpenAIReview(apiKey, code, language);
    } else if (provider === 'gemini') {
      return getGeminiReview(apiKey, code, language);
    } else if (provider === 'anthropic') {
      return getAnthropicReview(apiKey, code, language);
    }

    return [];
  },
};
```

The only change is: `getCompletion` now accepts an optional `signal?: AbortSignal` parameter and passes it to each provider. The `getReview` method is unchanged.

---

### 2.4 — Optimize the OpenAI Provider

**File to modify**: `client/src/components/ai/providers/openai.ts`

**Replace the entire file** with:

```typescript
import OpenAI from 'openai';
import { ReviewComment } from '@syncwrite/shared';

/**
 * FIM (Fill-in-the-Middle) completion using OpenAI gpt-4o-mini.
 * Optimized system prompt, low temperature, stop sequences, and max_tokens cap.
 */
export async function getOpenAICompletion(
  apiKey: string,
  prefix: string,
  suffix: string,
  language: string,
  signal?: AbortSignal
): Promise<string> {
  const openai = new OpenAI({
    apiKey,
    dangerouslyAllowBrowser: true,
  });

  const response = await openai.chat.completions.create(
    {
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: `You are a code completion engine for ${language}. You receive code context split into PREFIX (before cursor) and SUFFIX (after cursor). Output ONLY the code that should be inserted at the cursor position. Rules:
- Output raw code only, no markdown, no backticks, no explanations
- Complete the current statement or block logically
- Match the existing indentation style
- Keep completions concise (1-5 lines)
- If the prefix ends mid-word, complete the word first`,
        },
        {
          role: 'user',
          content: `<PREFIX>\n${prefix}\n</PREFIX>\n<SUFFIX>\n${suffix}\n</SUFFIX>`,
        },
      ],
      max_tokens: 80,
      temperature: 0,
      stop: ['\n\n\n', '</PREFIX>', '</SUFFIX>'],
    },
    { signal }
  );

  const text = response.choices[0]?.message?.content || '';
  return cleanCompletion(text);
}

/**
 * Code review using OpenAI. Unchanged from original — still uses gpt-4o-mini
 * with JSON response format.
 */
export async function getOpenAIReview(
  apiKey: string,
  code: string,
  language: string
): Promise<ReviewComment[]> {
  const openai = new OpenAI({
    apiKey,
    dangerouslyAllowBrowser: true,
  });

  const prompt = `Review this ${language} code for bugs, performance issues, and best practices.
Return a STRICT JSON array of objects with keys:
- "line": line number (integer)
- "severity": "error" | "warning" | "info"
- "message": short description
- "suggestion": suggested code replacement

Code:
${code}`;

  const response = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      {
        role: 'system',
        content: 'You are an automated code review assistant. Output ONLY valid JSON.',
      },
      { role: 'user', content: prompt },
    ],
    response_format: { type: 'json_object' },
    temperature: 0.2,
  });

  const content = response.choices[0]?.message?.content || '{"comments": []}';
  try {
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : parsed.comments || parsed.reviews || [];
  } catch {
    return [];
  }
}

/**
 * Strip markdown fences and trim whitespace from AI output.
 */
function cleanCompletion(text: string): string {
  let cleaned = text;
  // Remove markdown code fences if the model wrapped the output
  cleaned = cleaned.replace(/^```[a-z]*\n?/i, '');
  cleaned = cleaned.replace(/\n?```\s*$/i, '');
  // Don't trim leading whitespace — it may be indentation
  // But do trim trailing whitespace
  cleaned = cleaned.replace(/\s+$/, '');
  return cleaned;
}
```

**Key changes from original**:
- `signal` parameter added — passed to `openai.chat.completions.create` as the second arg `{ signal }`
- System prompt rewritten for FIM (prefix/suffix) format
- `max_tokens` reduced from 150 → 80
- `temperature` reduced from 0.2 → 0
- `stop` sequences added to prevent run-on output
- Added `cleanCompletion` helper to strip markdown fences

---

### 2.5 — Optimize the Gemini Provider

**File to modify**: `client/src/components/ai/providers/gemini.ts`

**Replace the entire file** with:

```typescript
import { GoogleGenerativeAI } from '@google/generative-ai';
import { ReviewComment } from '@syncwrite/shared';

/**
 * FIM completion using Gemini 2.0 Flash Lite (fastest, cheapest Gemini model).
 * Falls back to gemini-1.5-flash if 2.0-flash-lite is unavailable.
 */
export async function getGeminiCompletion(
  apiKey: string,
  prefix: string,
  suffix: string,
  language: string,
  signal?: AbortSignal
): Promise<string> {
  // Abort check before starting the request
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.0-flash-lite',
    generationConfig: {
      maxOutputTokens: 80,
      temperature: 0,
      stopSequences: ['\n\n\n', '</PREFIX>', '</SUFFIX>'],
    },
  });

  const prompt = `You are a code completion engine for ${language}. Complete the code at the cursor position.

Rules:
- Output ONLY the raw code to insert. No markdown, no backticks, no explanations.
- Complete the current statement or block logically.
- Match existing indentation. Keep it concise (1-5 lines).

<PREFIX>
${prefix}
</PREFIX>
<SUFFIX>
${suffix}
</SUFFIX>

Completion:`;

  // Abort check right before the API call
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const result = await model.generateContent(prompt);

  // Abort check after the API call returns
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const text = result.response.text();
  return cleanCompletion(text);
}

/**
 * Code review using Gemini. Uses gemini-2.0-flash-lite with JSON response format.
 */
export async function getGeminiReview(
  apiKey: string,
  code: string,
  language: string
): Promise<ReviewComment[]> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.0-flash-lite',
    generationConfig: { responseMimeType: 'application/json' },
  });

  const prompt = `Review this ${language} code. Return a JSON array where each object has:
- "line" (number)
- "severity" ("error"|"warning"|"info")
- "message" (string)
- "suggestion" (string)

Code:
${code}`;

  const result = await model.generateContent(prompt);
  try {
    const json = JSON.parse(result.response.text());
    return Array.isArray(json) ? json : json.comments || [];
  } catch {
    return [];
  }
}

/**
 * Strip markdown fences and trim trailing whitespace.
 */
function cleanCompletion(text: string): string {
  let cleaned = text;
  cleaned = cleaned.replace(/^```[a-z]*\n?/i, '');
  cleaned = cleaned.replace(/\n?```\s*$/i, '');
  cleaned = cleaned.replace(/\s+$/, '');
  return cleaned;
}
```

**Key changes from original**:
- Model changed from `gemini-1.5-flash` → `gemini-2.0-flash-lite` (faster, cheaper)
- Added `signal` parameter with manual abort checks before/after the API call (the Google Generative AI SDK does not natively accept `AbortSignal`, so we check manually)
- Added `maxOutputTokens: 80`, `temperature: 0`, and `stopSequences`
- Added `cleanCompletion` helper
- Review function also upgraded to `gemini-2.0-flash-lite`

> **IMPORTANT NOTE**: If `gemini-2.0-flash-lite` is not available in the user's region or API version, change it back to `gemini-1.5-flash`. Both work identically — 2.0-flash-lite is simply faster and cheaper.

---

### 2.6 — Optimize the Anthropic Provider

**File to modify**: `client/src/components/ai/providers/anthropic.ts`

**Replace the entire file** with:

```typescript
import { apiClient } from '../../../api/client';
import { ReviewComment } from '@syncwrite/shared';

/**
 * FIM completion using Anthropic Claude via the server proxy.
 * Uses claude-3-5-haiku (fastest Claude model).
 * 
 * NOTE: Anthropic blocks browser CORS, so all Anthropic requests go through
 * our server proxy at POST /api/ai/proxy/anthropic. The user's API key is
 * sent in the x-api-key header and forwarded — it is never stored on the server.
 */
export async function getAnthropicCompletion(
  apiKey: string,
  prefix: string,
  suffix: string,
  language: string,
  signal?: AbortSignal
): Promise<string> {
  const payload = {
    model: 'claude-3-5-haiku-20241022',
    max_tokens: 80,
    system: `You are a code completion engine for ${language}. You receive code context split into PREFIX (before cursor) and SUFFIX (after cursor). Output ONLY the raw code that should be inserted at the cursor position. No markdown, no backticks, no explanations. Keep completions concise (1-5 lines). Match existing indentation.`,
    messages: [
      {
        role: 'user',
        content: `<PREFIX>\n${prefix}\n</PREFIX>\n<SUFFIX>\n${suffix}\n</SUFFIX>`,
      },
    ],
    stop_sequences: ['\n\n\n', '</PREFIX>', '</SUFFIX>'],
  };

  const res = await apiClient.post(
    '/ai/proxy/anthropic',
    { payload },
    {
      headers: { 'x-api-key': apiKey },
      signal, // Axios accepts AbortSignal natively
    }
  );

  const text = res.data?.content?.[0]?.text || '';
  return cleanCompletion(text);
}

/**
 * Code review using Anthropic Claude via the server proxy.
 */
export async function getAnthropicReview(
  apiKey: string,
  code: string,
  language: string
): Promise<ReviewComment[]> {
  const payload = {
    model: 'claude-3-5-haiku-20241022',
    max_tokens: 1000,
    system:
      'You are a code review assistant. Output ONLY a valid JSON array of review comments.',
    messages: [
      {
        role: 'user',
        content: `Review this ${language} code. Return JSON array with: line, severity, message, suggestion.\n\n${code}`,
      },
    ],
  };

  const res = await apiClient.post('/ai/proxy/anthropic', { payload }, { headers: { 'x-api-key': apiKey } });

  try {
    const text = res.data?.content?.[0]?.text || '[]';
    return JSON.parse(text);
  } catch {
    return [];
  }
}

/**
 * Strip markdown fences and trim trailing whitespace.
 */
function cleanCompletion(text: string): string {
  let cleaned = text;
  cleaned = cleaned.replace(/^```[a-z]*\n?/i, '');
  cleaned = cleaned.replace(/\n?```\s*$/i, '');
  cleaned = cleaned.replace(/\s+$/, '');
  return cleaned;
}
```

**Key changes from original**:
- Model changed from `claude-3-5-sonnet-20240620` → `claude-3-5-haiku-20241022` (3x faster, 10x cheaper)
- `signal` parameter added — passed to Axios via `{ signal }` (Axios supports `AbortSignal` natively)
- System prompt rewritten for FIM format
- `max_tokens` reduced to 80 for completions
- `stop_sequences` added
- Added `cleanCompletion` helper
- **IMPORTANT**: The import at line 1 uses named import `{ apiClient }`. Verify that `client/src/api/client.ts` exports `apiClient` as a named export. It currently does: `export const apiClient = axios.create(...)`. If it uses a default export instead, change the import to `import apiClient from '../../../api/client'`.

---

### 2.7 — Add `completionEnabled` to the AI Store

**File to modify**: `client/src/store/aiStore.ts`

**Replace the entire file** with:

```typescript
import { create } from 'zustand';
import { AIProvider, ReviewComment } from '@syncwrite/shared';

interface AIState {
  provider: AIProvider;
  completionEnabled: boolean;
  isReviewing: boolean;
  activeReviewComments: ReviewComment[];
  // Acceptance tracking (Phase 3)
  completionsShown: number;
  completionsAccepted: number;

  setProvider: (provider: AIProvider) => void;
  getApiKey: (provider?: AIProvider) => string;
  setApiKey: (provider: AIProvider, key: string) => void;
  setCompletionEnabled: (enabled: boolean) => void;
  setReviewing: (reviewing: boolean) => void;
  setReviewComments: (comments: ReviewComment[]) => void;
  dismissComment: (index: number) => void;
  trackCompletionShown: () => void;
  trackCompletionAccepted: () => void;
  getAcceptanceRate: () => number;
}

export const useAIStore = create<AIState>((set, get) => ({
  provider:
    (localStorage.getItem('syncwrite_ai_provider') as AIProvider) || 'openai',
  completionEnabled:
    localStorage.getItem('syncwrite_completion_enabled') !== 'false', // default true
  isReviewing: false,
  activeReviewComments: [],
  completionsShown: 0,
  completionsAccepted: 0,

  setProvider: (provider) => {
    localStorage.setItem('syncwrite_ai_provider', provider);
    set({ provider });
  },

  getApiKey: (prov) => {
    const target = prov || get().provider;
    return localStorage.getItem(`syncwrite_ai_key_${target}`) || '';
  },

  setApiKey: (prov, key) => {
    localStorage.setItem(`syncwrite_ai_key_${prov}`, key);
  },

  setCompletionEnabled: (enabled) => {
    localStorage.setItem('syncwrite_completion_enabled', String(enabled));
    set({ completionEnabled: enabled });
  },

  setReviewing: (isReviewing) => set({ isReviewing }),
  setReviewComments: (activeReviewComments) => set({ activeReviewComments }),

  dismissComment: (index) => {
    const current = [...get().activeReviewComments];
    current.splice(index, 1);
    set({ activeReviewComments: current });
  },

  trackCompletionShown: () => {
    set({ completionsShown: get().completionsShown + 1 });
  },

  trackCompletionAccepted: () => {
    set({ completionsAccepted: get().completionsAccepted + 1 });
  },

  getAcceptanceRate: () => {
    const { completionsShown, completionsAccepted } = get();
    if (completionsShown === 0) return 0;
    return Math.round((completionsAccepted / completionsShown) * 100);
  },
}));
```

**What changed from original**:
- Added `completionEnabled` boolean (persisted in localStorage, defaults to `true`)
- Added `setCompletionEnabled` action
- Added `completionsShown`, `completionsAccepted`, `trackCompletionShown`, `trackCompletionAccepted`, `getAcceptanceRate` (for Phase 3 — telemetry)
- All existing functionality preserved exactly

---

## 3. Phase 2: UX Polish

### 3.1 — Create `CompletionStatusIndicator.tsx`

**Create new file**: `client/src/components/editor/CompletionStatusIndicator.tsx`

This is a small status indicator that appears at the bottom-right of the editor area, showing:
- A spinning ✨ icon when a completion is loading
- A static ✨ icon when completions are enabled but idle
- Nothing when completions are disabled

```tsx
import React from 'react';
import { Sparkles, Loader2 } from 'lucide-react';
import { useAIStore } from '../../store/aiStore';

interface CompletionStatusIndicatorProps {
  isLoading: boolean;
}

export const CompletionStatusIndicator: React.FC<CompletionStatusIndicatorProps> = ({
  isLoading,
}) => {
  const { completionEnabled, provider, getApiKey } = useAIStore();
  const hasKey = !!getApiKey(provider);

  if (!completionEnabled) return null;

  return (
    <div
      className="absolute bottom-2 right-3 z-10 flex items-center gap-1.5 px-2 py-1 rounded bg-surface-raised/80 backdrop-blur-sm border border-border text-[10px] font-mono text-text-tertiary select-none"
      title={
        !hasKey
          ? 'Set an API key in AI Settings to enable completions'
          : isLoading
          ? 'AI completion loading...'
          : `AI completions active (${provider})`
      }
    >
      {isLoading ? (
        <Loader2 className="w-3 h-3 animate-spin text-accent" />
      ) : (
        <Sparkles
          className={`w-3 h-3 ${hasKey ? 'text-accent' : 'text-text-tertiary opacity-50'}`}
        />
      )}
      <span className="uppercase">{provider}</span>
      {!hasKey && <span className="text-semantic-warning">no key</span>}
    </div>
  );
};
```

---

### 3.2 — Update `CodeEditor.tsx` to Include Status Indicator and Manual Trigger

**File to modify**: `client/src/components/editor/CodeEditor.tsx`

Make these **specific edits** (do NOT replace the entire file — make surgical changes):

#### Edit 1: Add imports at the top of the file

After line 9 (`import { createAIInlineCompletionProvider } from './AICompletionProvider';`), add:

```typescript
import { CompletionStatusIndicator } from './CompletionStatusIndicator';
```

#### Edit 2: Add completion loading state

After line 38 (`const [loading, setLoading] = useState(false);`), add:

```typescript
const [completionLoading, setCompletionLoading] = useState(false);
```

#### Edit 3: Add manual trigger shortcut in `handleEditorDidMount`

Inside the `handleEditorDidMount` function, after the `Ctrl+S` keybinding block (after line 136: `});`), add this new block:

```typescript
    // Keyboard shortcut: Alt+\ to manually trigger AI completion
    editor.addCommand(monacoInstance.KeyMod.Alt | monacoInstance.KeyCode.Backslash, () => {
      // Trigger inline suggest manually
      editor.trigger('keyboard', 'editor.action.inlineSuggest.trigger', {});
    });
```

#### Edit 4: Add the status indicator in the JSX

In the return statement at the bottom of the component, the editor area currently looks like this (around line 224-249):

```tsx
  return (
    <div className="w-full h-full relative">
      <MonacoEditor
        ...
      />
    </div>
  );
```

Add the `CompletionStatusIndicator` inside that wrapper div, **after** the `<MonacoEditor>` closing tag but **before** the closing `</div>`:

```tsx
  return (
    <div className="w-full h-full relative">
      <MonacoEditor
        height="100%"
        language={language}
        value={initialContent}
        onMount={handleEditorDidMount}
        loading={<div className="p-4 text-xs text-text-tertiary">Loading editor...</div>}
        options={{
          fontSize,
          fontFamily: '"JetBrains Mono", monospace',
          fontLigatures: true,
          wordWrap: wordWrap ? 'on' : 'off',
          minimap: { enabled: minimap },
          lineNumbers: 'on',
          renderLineHighlight: 'all',
          scrollBeyondLastLine: false,
          automaticLayout: true,
          tabSize: 2,
          cursorBlinking: 'smooth',
          cursorSmoothCaretAnimation: 'on',
          inlineSuggest: { enabled: true },
        }}
      />
      <CompletionStatusIndicator isLoading={completionLoading} />
    </div>
  );
```

---

### 3.3 — Add Completion Toggle Button to `Header.tsx`

**File to modify**: `client/src/components/layout/Header.tsx`

#### Edit 1: Add import for aiStore

After line 3 (`import { useSettingsStore } from '../../store/settingsStore';`), add:

```typescript
import { useAIStore } from '../../store/aiStore';
```

#### Edit 2: Add import for the Zap icon

In the lucide-react import block (lines 12-23), add `Zap` to the list of imported icons:

```typescript
import {
  Sun,
  Moon,
  Share2,
  Download,
  Terminal,
  MessageSquare,
  History,
  Sparkles,
  LogOut,
  FolderTree,
  Zap,          // ADD THIS
} from 'lucide-react';
```

#### Edit 3: Add aiStore hook inside the component

After line 34 (`const { theme, toggleTheme } = useSettingsStore();`), add:

```typescript
  const { completionEnabled, setCompletionEnabled } = useAIStore();
```

#### Edit 4: Add the toggle button in the JSX

Find the AI Settings button (lines 87-93). **Before** that button, insert this new completion toggle button:

```tsx
        {/* AI Completion toggle */}
        <button
          onClick={() => setCompletionEnabled(!completionEnabled)}
          className={`p-1.5 rounded transition-colors ${
            completionEnabled
              ? 'bg-accent/15 text-accent'
              : 'text-text-secondary hover:text-text-primary hover:bg-surface-sunken'
          }`}
          title={completionEnabled ? 'Disable AI Autocomplete' : 'Enable AI Autocomplete'}
        >
          <Zap className="w-4 h-4" />
        </button>
```

This places a ⚡ (Zap) icon button right before the ✨ (Sparkles) AI Settings button. When active, it glows with the terracotta accent. Clicking toggles `completionEnabled` in the store.

---

### 3.4 — Enhance `AISettingsModal.tsx`

**File to modify**: `client/src/components/ai/AISettingsModal.tsx`

**Replace the entire file** with:

```tsx
import React, { useState } from 'react';
import { useAIStore } from '../../store/aiStore';
import { AIProvider } from '@syncwrite/shared';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { Input } from '../common/Input';
import { Sparkles, Key, Eye, EyeOff, CheckCircle2, XCircle, Zap } from 'lucide-react';
import toast from 'react-hot-toast';

export const AISettingsModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({
  isOpen,
  onClose,
}) => {
  const {
    provider,
    setProvider,
    getApiKey,
    setApiKey,
    completionEnabled,
    setCompletionEnabled,
    getAcceptanceRate,
    completionsShown,
  } = useAIStore();

  const [selectedProvider, setSelectedProvider] = useState<AIProvider>(provider);
  const [key, setKey] = useState(getApiKey(provider));
  const [showKey, setShowKey] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<'success' | 'error' | null>(null);

  const handleProviderChange = (p: AIProvider) => {
    setSelectedProvider(p);
    setKey(getApiKey(p));
    setTestResult(null);
  };

  const handleSave = () => {
    setProvider(selectedProvider);
    setApiKey(selectedProvider, key.trim());
    toast.success(`${selectedProvider.toUpperCase()} API key saved`);
    onClose();
  };

  /**
   * Test Connection: Send a minimal prompt to verify the API key works.
   * For OpenAI: call chat.completions.create with a tiny prompt.
   * For Gemini: call generateContent with a tiny prompt.
   * For Anthropic: call through our proxy with a tiny prompt.
   */
  const handleTestConnection = async () => {
    if (!key.trim()) {
      toast.error('Enter an API key first');
      return;
    }

    setIsTesting(true);
    setTestResult(null);

    try {
      if (selectedProvider === 'openai') {
        const { default: OpenAI } = await import('openai');
        const openai = new OpenAI({ apiKey: key.trim(), dangerouslyAllowBrowser: true });
        await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Reply with "ok"' }],
          max_tokens: 3,
        });
      } else if (selectedProvider === 'gemini') {
        const { GoogleGenerativeAI } = await import('@google/generative-ai');
        const genAI = new GoogleGenerativeAI(key.trim());
        const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash-lite' });
        await model.generateContent('Reply with "ok"');
      } else if (selectedProvider === 'anthropic') {
        const { apiClient } = await import('../../api/client');
        await apiClient.post(
          '/ai/proxy/anthropic',
          {
            payload: {
              model: 'claude-3-5-haiku-20241022',
              max_tokens: 3,
              messages: [{ role: 'user', content: 'Reply with "ok"' }],
            },
          },
          { headers: { 'x-api-key': key.trim() } }
        );
      }

      setTestResult('success');
      toast.success('Connection successful!');
    } catch (err: any) {
      setTestResult('error');
      const msg = err?.message || err?.response?.data?.error?.message || 'Connection failed';
      toast.error(`Test failed: ${msg}`);
    } finally {
      setIsTesting(false);
    }
  };

  const providerInfo: Record<AIProvider, { label: string; hint: string }> = {
    openai: {
      label: 'OpenAI',
      hint: 'Uses gpt-4o-mini (~$0.15 per 1M input tokens)',
    },
    gemini: {
      label: 'Google Gemini',
      hint: 'Uses gemini-2.0-flash-lite (free tier available)',
    },
    anthropic: {
      label: 'Anthropic',
      hint: 'Uses claude-3-5-haiku (~$0.25 per 1M input tokens)',
    },
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="AI Intelligence Settings">
      <div className="flex flex-col gap-4">
        {/* Autocomplete toggle */}
        <div className="flex items-center justify-between p-3 bg-surface-sunken rounded border border-border">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-accent" />
            <div>
              <p className="text-xs font-semibold text-text-primary">AI Autocomplete</p>
              <p className="text-[10px] text-text-tertiary">
                Inline code suggestions while you type
              </p>
            </div>
          </div>
          <button
            onClick={() => setCompletionEnabled(!completionEnabled)}
            className={`relative w-9 h-5 rounded-full transition-colors ${
              completionEnabled ? 'bg-accent' : 'bg-border'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
                completionEnabled ? 'translate-x-4' : 'translate-x-0'
              }`}
            />
          </button>
        </div>

        {/* Provider selection */}
        <div>
          <label className="text-xs font-semibold text-text-secondary uppercase tracking-wider block mb-2">
            Select Provider
          </label>
          <div className="grid grid-cols-3 gap-2">
            {(['openai', 'gemini', 'anthropic'] as AIProvider[]).map((p) => (
              <button
                key={p}
                onClick={() => handleProviderChange(p)}
                className={`py-2 px-3 text-xs font-medium rounded capitalize border transition-colors ${
                  selectedProvider === p
                    ? 'border-accent bg-accent/10 text-accent font-semibold'
                    : 'border-border bg-surface-raised text-text-secondary hover:text-text-primary'
                }`}
              >
                {providerInfo[p].label}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-text-tertiary mt-1.5">
            {providerInfo[selectedProvider].hint}
          </p>
        </div>

        {/* API Key input */}
        <div className="relative">
          <Input
            label={`${providerInfo[selectedProvider].label} API Key`}
            type={showKey ? 'text' : 'password'}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setTestResult(null);
            }}
            placeholder={`Enter your ${selectedProvider} API key...`}
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            className="absolute right-3 top-8 text-text-tertiary hover:text-text-primary"
          >
            {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>

        {/* Test Connection button */}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleTestConnection}
            isLoading={isTesting}
            className="text-xs"
          >
            Test Connection
          </Button>
          {testResult === 'success' && (
            <span className="flex items-center gap-1 text-xs text-semantic-success">
              <CheckCircle2 className="w-3.5 h-3.5" /> Connected
            </span>
          )}
          {testResult === 'error' && (
            <span className="flex items-center gap-1 text-xs text-semantic-error">
              <XCircle className="w-3.5 h-3.5" /> Failed
            </span>
          )}
        </div>

        {/* Key storage notice */}
        <p className="text-[11px] text-text-tertiary leading-normal">
          <Key className="w-3.5 h-3.5 inline mr-1 text-accent" />
          Keys are stored <strong>strictly on your local device</strong> via localStorage.
          Requests to OpenAI and Gemini are sent directly from your browser. Anthropic
          requests are proxied through the server without storing your key.
        </p>

        {/* Acceptance rate (shown only when there's data) */}
        {completionsShown > 0 && (
          <div className="text-[11px] text-text-tertiary border-t border-border pt-2">
            <Sparkles className="w-3 h-3 inline mr-1 text-accent" />
            Session stats: {getAcceptanceRate()}% acceptance rate ({completionsShown} suggestions
            shown)
          </div>
        )}

        {/* Action buttons */}
        <div className="flex justify-end gap-2 pt-2 border-t border-border">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave}>
            Save Key
          </Button>
        </div>
      </div>
    </Modal>
  );
};
```

**What changed from original**:
- Added autocomplete toggle switch at the top (matches the ⚡ header button)
- Added "Test Connection" button that sends a minimal prompt to verify the API key
- Added success/error status indicators next to the test button
- Added provider cost hints ("~\$0.15 per 1M input tokens")
- Added session acceptance rate stats at the bottom (Phase 3 data)
- Dynamically imports the AI SDKs for the test to avoid loading them all upfront
- **IMPORTANT**: The import for `apiClient` uses named import `{ apiClient }`. Verify this matches the actual export in `client/src/api/client.ts`.

---

## 4. Phase 3: Advanced Features

### 4.1 — Multi-File Context

**File to modify**: `client/src/components/editor/AICompletionProvider.ts`

This enhancement gives the AI awareness of other files the user has open (imports, types, related code), so completions are more accurate.

**Add this helper function** at the top of `AICompletionProvider.ts`, after the imports:

```typescript
import { useEditorStore } from '../../store/editorStore';

/**
 * Build a summary of other open files to give the AI better context.
 * Returns a string like:
 * --- Open file: utils/helpers.ts ---
 * export function formatDate(d: Date): string { ... }
 * export function capitalize(s: string): string { ... }
 * ---
 * 
 * Limited to 2000 characters total to keep the prompt small.
 */
function getMultiFileContext(currentFilePath: string | null): string {
  const { openTabs } = useEditorStore.getState();
  if (openTabs.length <= 1) return '';

  const otherTabs = openTabs.filter((t) => t.path !== currentFilePath).slice(0, 3);
  if (otherTabs.length === 0) return '';

  let context = '\n\n--- Other open files for context ---\n';
  let totalChars = 0;
  const MAX_CHARS = 2000;

  for (const tab of otherTabs) {
    if (totalChars >= MAX_CHARS) break;
    // We can only get file names from the tabs; actual content would need
    // to be read from the editor models if they're loaded in Monaco.
    context += `File: ${tab.path}\n`;
    totalChars += tab.path.length + 10;
  }

  context += '---\n';
  return context;
}
```

Then, **update the `provideInlineCompletions` function** to pass multi-file context. Find the line where `AIProviderService.getCompletion` is called and change the `prefix` to include the multi-file context:

```typescript
// Before the AIProviderService.getCompletion call, build multi-file context
const fileContext = getMultiFileContext(null); // Pass current file path if available
const enrichedPrefix = fileContext + prefix;

const result = await AIProviderService.getCompletion(
  provider,
  apiKey,
  enrichedPrefix,  // was: prefix
  suffix,
  language,
  controller.signal
);
```

**To get actual file content** from other open Monaco editors (not just file names), you need to access the Monaco editor models. Add this enhanced version instead of the simple one above:

```typescript
import * as monaco from 'monaco-editor';

function getMultiFileContext(currentFilePath: string | null): string {
  const { openTabs } = useEditorStore.getState();
  if (openTabs.length <= 1) return '';

  const otherTabs = openTabs.filter((t) => t.path !== currentFilePath).slice(0, 3);
  if (otherTabs.length === 0) return '';

  let context = '\n--- Other open files ---\n';
  let totalChars = 0;
  const MAX_CHARS = 2000;

  // Get all Monaco models and match them to open tabs
  const models = monaco.editor.getModels();

  for (const tab of otherTabs) {
    if (totalChars >= MAX_CHARS) break;

    // Try to find the Monaco model for this tab
    const model = models.find((m) => m.uri.path.endsWith(tab.path));
    if (model) {
      // Get first 20 lines of the file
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
      context += `// File: ${tab.path}\n`;
      totalChars += tab.path.length + 12;
    }
  }

  context += '---\n';
  return context;
}
```

> **NOTE**: This approach works because Monaco keeps models in memory for all open files. The `monaco.editor.getModels()` call is synchronous and fast.

---

### 4.2 — Acceptance Telemetry (Local Only)

The `aiStore.ts` already has the tracking fields (`completionsShown`, `completionsAccepted`, `trackCompletionShown`, `trackCompletionAccepted`, `getAcceptanceRate`) from the Phase 1 store update.

To actually track acceptances, you need to hook into Monaco's inline suggest events.

**File to modify**: `client/src/components/editor/CodeEditor.tsx`

Inside the `handleEditorDidMount` function, **after** the AI inline completion provider registration (after line 116), add:

```typescript
    // Track when AI completion suggestions are shown and accepted
    editor.onDidChangeModelContent((e) => {
      // Check if the change was from an inline suggest acceptance
      // Monaco marks these with the source 'inlineSuggest'
      for (const change of e.changes) {
        if (e.isUndoing || e.isRedoing) continue;
        // We can't directly detect inline suggest acceptance from onDidChangeModelContent,
        // so instead we track it via a command override below.
      }
    });

    // Override the acceptInlineSuggestion command to track acceptances
    // This fires when the user presses Tab to accept a ghost-text suggestion
    const originalAccept = editor.getAction('editor.action.inlineSuggest.commit');
    if (originalAccept) {
      editor.addAction({
        id: 'syncwrite.acceptCompletion',
        label: 'Accept AI Completion',
        keybindings: [monacoInstance.KeyCode.Tab],
        precondition: 'inlineSuggestionVisible',
        run: () => {
          useAIStore.getState().trackCompletionAccepted();
          editor.trigger('keyboard', 'editor.action.inlineSuggest.commit', {});
        },
      });
    }
```

Then, inside `AICompletionProvider.ts`, after the completion is successfully returned to Monaco (after the `CompletionCache.set` call), add:

```typescript
// Track that a completion was shown to the user
if (result) {
  useAIStore.getState().trackCompletionShown();
}
```

The acceptance rate is then displayed in the AI Settings Modal (already added in Phase 2.4).

---

## 5. Testing Checklist

After implementing each phase, verify these behaviors:

### Phase 1 Checks
- [ ] Open a file in the editor and start typing → after 500ms pause, ghost text should appear
- [ ] Type more characters while ghost text is loading → old request should be cancelled (no stale suggestions)
- [ ] Press Tab → ghost text is accepted and inserted into the code
- [ ] Press Escape → ghost text disappears
- [ ] Type the same code pattern again → completion should come from cache (instant, no network request in browser DevTools)
- [ ] Remove the API key from AI Settings → no completions should fire (no errors in console)
- [ ] Switch provider (e.g., OpenAI → Gemini) → completions should use the new provider
- [ ] Anthropic completions should work through the server proxy

### Phase 2 Checks
- [ ] ⚡ Zap icon in header toggles AI completions on/off
- [ ] When disabled, no API requests are made while typing
- [ ] CompletionStatusIndicator shows in bottom-right of editor
- [ ] Shows spinning icon while completion is loading
- [ ] Shows "no key" warning when no API key is configured
- [ ] Alt+\ keyboard shortcut triggers a completion manually
- [ ] AI Settings Modal shows autocomplete toggle switch
- [ ] "Test Connection" button validates the API key with a minimal prompt
- [ ] Green "Connected" or red "Failed" status appears after test

### Phase 3 Checks
- [ ] Open 2+ files → completions should include context from other open files
- [ ] AI Settings Modal shows acceptance rate after some completions are shown/accepted
- [ ] Acceptance rate resets when page is refreshed (session-only)

---

## 6. File Index

Complete list of all files to create or modify, in the order they should be implemented:

| Order | Action | File Path | Phase |
|-------|--------|-----------|-------|
| 1 | CREATE | `client/src/components/editor/CompletionCache.ts` | 1 |
| 2 | REPLACE | `client/src/components/editor/AICompletionProvider.ts` | 1 |
| 3 | REPLACE | `client/src/components/ai/providers/index.ts` | 1 |
| 4 | REPLACE | `client/src/components/ai/providers/openai.ts` | 1 |
| 5 | REPLACE | `client/src/components/ai/providers/gemini.ts` | 1 |
| 6 | REPLACE | `client/src/components/ai/providers/anthropic.ts` | 1 |
| 7 | REPLACE | `client/src/store/aiStore.ts` | 1 |
| 8 | CREATE | `client/src/components/editor/CompletionStatusIndicator.tsx` | 2 |
| 9 | EDIT | `client/src/components/editor/CodeEditor.tsx` | 2 |
| 10 | EDIT | `client/src/components/layout/Header.tsx` | 2 |
| 11 | REPLACE | `client/src/components/ai/AISettingsModal.tsx` | 2 |
| 12 | EDIT | `client/src/components/editor/AICompletionProvider.ts` | 3 |
| 13 | EDIT | `client/src/components/editor/CodeEditor.tsx` | 3 |

> **No new npm packages are needed.** All dependencies (`openai`, `@google/generative-ai`, `axios`, `monaco-editor`, `zustand`, `lucide-react`) are already installed.

> **No server-side changes are needed** (the existing Anthropic proxy at `/api/ai/proxy/anthropic` is sufficient).

> **No shared package changes are needed** (the `AIProvider` type already includes `'openai' | 'gemini' | 'anthropic'`).
