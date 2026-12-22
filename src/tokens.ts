import type { TokenUsage } from "./types";

function isUsage(value: unknown): value is TokenUsage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One line for people, or undefined when the provider reported nothing. Covers both DeepSeek APIs. */
export function formatUsage(usage: TokenUsage): string | undefined {
  const count = (key: string): number => typeof usage[key] === "number" ? usage[key] : 0;
  const cached = count("prompt_cache_hit_tokens") + count("cache_read_input_tokens");
  // The Messages API counts cached input separately.
  const input = count("prompt_tokens") + count("input_tokens") + count("cache_creation_input_tokens") + count("cache_read_input_tokens");
  const output = count("completion_tokens") + count("output_tokens");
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
