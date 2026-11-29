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
