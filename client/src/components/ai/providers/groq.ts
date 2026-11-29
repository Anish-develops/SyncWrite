import OpenAI from 'openai';
import { ReviewComment, ReviewSeverity } from '@syncwrite/shared';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';

function normalizeSeverity(raw: unknown): ReviewSeverity {
  const val = String(raw || '').toLowerCase();
  if (val === 'error' || val === 'high' || val === 'critical') return 'error';
  if (val === 'warning' || val === 'medium') return 'warning';
  return 'info';
}

function cleanCompletion(text: string): string {
  let cleaned = text;
  cleaned = cleaned.replace(/^```[a-z]*\n?/i, '');
  cleaned = cleaned.replace(/\n?```\s*$/i, '');
  cleaned = cleaned.replace(/<CURSOR\s*\/>/g, '');
  cleaned = cleaned.replace(/\s+$/, '');
  return cleaned;
}

/**
 * FIM inline completion using Groq (OpenAI-compatible API, CORS-enabled).
 * Uses <CURSOR/> marker with low reasoning effort so gpt-oss-120b returns
 * only the exact text to insert at cursor without repeating the prefix.
 */
export async function getGroqCompletion(
  apiKey: string,
  prefix: string,
  suffix: string,
  language: string,
  signal?: AbortSignal
): Promise<string> {
  const client = new OpenAI({
    apiKey,
    baseURL: GROQ_BASE_URL,
    dangerouslyAllowBrowser: true,
  });

  const payload = {
    model: GROQ_DEFAULT_MODEL,
    messages: [
      {
        role: 'system',
        content: `You are an inline code autocomplete engine for ${language}. You will receive code containing a single <CURSOR/> marker. Output ONLY the exact code characters to insert at <CURSOR/>. Rules:
- Do NOT repeat any code before or after <CURSOR/>
- Output raw code only: no markdown, no backticks, no explanations
- Keep completions concise (1-4 lines) and match existing indentation`,
      },
      {
        role: 'user',
        content: `${prefix}<CURSOR/>${suffix}`,
      },
    ],
    max_completion_tokens: 256,
    reasoning_effort: 'low',
    temperature: 0,
    stop: ['\n\n\n', '<CURSOR/>'],
  };

  const response = await client.chat.completions.create(payload as any, { signal });
  const text = response.choices[0]?.message?.content || '';
  return cleanCompletion(text);
}

/**
 * Code review using Groq (openai/gpt-oss-120b) with strict JSON output.
 */
export async function getGroqReview(
  apiKey: string,
  code: string,
  language: string
): Promise<ReviewComment[]> {
  const client = new OpenAI({
    apiKey,
    baseURL: GROQ_BASE_URL,
    dangerouslyAllowBrowser: true,
  });

  const prompt = `Review this ${language} code for bugs, security issues, performance problems, and best practices.
Return a JSON object with a "comments" array where each item has:
- "line": positive integer line number
- "severity": MUST be one of "error", "warning", or "info"
- "message": short clear explanation
- "suggestion": replacement code for that line

Code:
${code}`;

  const payload = {
    model: GROQ_DEFAULT_MODEL,
    messages: [
      {
        role: 'system',
        content:
          'You are an automated code review assistant. Output ONLY a valid JSON object with key "comments".',
      },
      { role: 'user', content: prompt },
    ],
    response_format: { type: 'json_object' },
    max_completion_tokens: 1024,
    reasoning_effort: 'low',
    temperature: 0.2,
  };

  const response = await client.chat.completions.create(payload as any);
  const content = response.choices[0]?.message?.content || '{"comments": []}';

  try {
    const parsed = JSON.parse(content);
    const rawList: any[] = Array.isArray(parsed)
      ? parsed
      : parsed.comments || parsed.reviews || [];

    return rawList.map((item) => ({
      line: Math.max(1, parseInt(item.line, 10) || 1),
      severity: normalizeSeverity(item.severity),
      message: String(item.message || ''),
      suggestion: item.suggestion ? String(item.suggestion) : undefined,
    }));
  } catch {
    return [];
  }
}
