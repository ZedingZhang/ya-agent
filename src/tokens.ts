import type { ChatMessage, TokenUsage } from "./types";

function isUsage(value: unknown): value is TokenUsage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const counter = (usage: TokenUsage, key: string): number => typeof usage[key] === "number" ? usage[key] : 0;

/** Everything the model read, cached or not. Covers both DeepSeek APIs: the Messages API counts cached input separately. */
export function inputTokens(usage: TokenUsage): number {
  return counter(usage, "prompt_tokens") + counter(usage, "input_tokens") + counter(usage, "cache_creation_input_tokens") + counter(usage, "cache_read_input_tokens");
}

/** Everything the model wrote, reasoning included. */
export function outputTokens(usage: TokenUsage): number {
  return counter(usage, "completion_tokens") + counter(usage, "output_tokens");
}

/** DeepSeek's rule of thumb: 0.3 tokens for an English character, 0.6 for a Chinese one. Images are not counted. */
export function estimateTokens(messages: ChatMessage[]): number {
  let tokens = 0;
  for (const { content, reasoning_content: reasoning, tool_calls: calls } of messages) {
    for (const text of [content, reasoning, calls && JSON.stringify(calls)]) {
      if (typeof text === "string") tokens += 0.3 * text.length + 0.3 * text.replace(/[\x00-\x7f]+/gu, "").length;
    }
  }
  return Math.ceil(tokens);
}

/** One line for people, or undefined when the provider reported nothing. Covers both DeepSeek APIs. */
export function formatUsage(usage: TokenUsage): string | undefined {
  const cached = counter(usage, "prompt_cache_hit_tokens") + counter(usage, "cache_read_input_tokens");
  const input = inputTokens(usage);
  const output = outputTokens(usage);
  if (!input && !output) return undefined;
  return `${input.toLocaleString("en-US")} input tokens (${input ? Math.round(cached / input * 100) : 0}% cached), ${output.toLocaleString("en-US")} output tokens`;
}

/** Add provider counters, including nested cache/reasoning counters. */
export function sumUsage(...usages: TokenUsage[]): TokenUsage {
  const totals = new Map<string, unknown>();
  for (const usage of usages) {
    for (const [key, value] of Object.entries(usage)) {
      const previous = totals.get(key);
      if (typeof value === "number" && Number.isFinite(value)) {
        totals.set(key, (typeof previous === "number" ? previous : 0) + value);
      } else if (isUsage(value)) {
        totals.set(key, sumUsage(isUsage(previous) ? previous : {}, value));
      } else {
        totals.set(key, value);
      }
    }
  }
  return Object.fromEntries(totals);
}
