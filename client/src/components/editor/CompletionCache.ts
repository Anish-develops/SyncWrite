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
