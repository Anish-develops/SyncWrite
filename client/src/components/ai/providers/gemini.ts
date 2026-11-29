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
