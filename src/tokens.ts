import type { TokenUsage } from "./types";

function isUsage(value: unknown): value is TokenUsage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
