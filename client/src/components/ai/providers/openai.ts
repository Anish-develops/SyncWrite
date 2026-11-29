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
