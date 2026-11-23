import type { ProviderId } from './agents';

/**
 * Versioned list prices in USD per million tokens, used for *estimated* cost.
 * Provider-reported token counts are always stored alongside, so costs can be
 * recomputed if a price changes. Update the version when editing entries.
 *
 * Models not listed here are recorded with cost 0 and priceTableVersion
 * "unpriced" — the dashboard shows them as "not priced" rather than guessing.
 * Prices must be checked against each provider's pricing page before relying on them.
 */
export const PRICE_TABLE_VERSION = '2025-10-a';

interface Price {
  input: number;
  output: number;
  /** Price for cache-read input tokens, if the provider discounts them. */
  cachedInput?: number;
}

/** Matched by longest prefix of the model id. */
const PRICES: Record<ProviderId, Record<string, Price>> = {
  anthropic: {
    'claude-opus-4-1': { input: 15, output: 75, cachedInput: 1.5 },
    'claude-opus-4': { input: 15, output: 75, cachedInput: 1.5 },
    'claude-sonnet-4-5': { input: 3, output: 15, cachedInput: 0.3 },
    'claude-sonnet-4': { input: 3, output: 15, cachedInput: 0.3 },
    'claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.1 },
    'claude-3-5-haiku': { input: 0.8, output: 4, cachedInput: 0.08 },
  },
  openai: {
    'gpt-4.1-nano': { input: 0.1, output: 0.4, cachedInput: 0.025 },
    'gpt-4.1-mini': { input: 0.4, output: 1.6, cachedInput: 0.1 },
    'gpt-4.1': { input: 2, output: 8, cachedInput: 0.5 },
    'gpt-4o-mini': { input: 0.15, output: 0.6, cachedInput: 0.075 },
    'gpt-4o': { input: 2.5, output: 10, cachedInput: 1.25 },
    'gpt-5-nano': { input: 0.05, output: 0.4, cachedInput: 0.005 },
    'gpt-5-mini': { input: 0.25, output: 2, cachedInput: 0.025 },
    'gpt-5': { input: 1.25, output: 10, cachedInput: 0.125 },
  },
  google: {
    'gemini-2.5-pro': { input: 1.25, output: 10, cachedInput: 0.31 },
    'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cachedInput: 0.025 },
    'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.075 },
    'gemini-2.0-flash': { input: 0.1, output: 0.4, cachedInput: 0.025 },
  },
};

export function findPrice(provider: ProviderId, model: string): Price | null {
  const table = PRICES[provider];
  let best: string | null = null;
  for (const prefix of Object.keys(table)) {
    if (model.startsWith(prefix) && (!best || prefix.length > best.length)) best = prefix;
  }
  return best ? table[best]! : null;
}

/** Estimated cost in micro-USD (1e-6 USD), or null if the model isn't priced. */
export function estimateCostMicros(
  provider: ProviderId,
  model: string,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number | null },
): number | null {
  const p = findPrice(provider, model);
  if (!p) return null;
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const uncached = usage.inputTokens - cached;
  // $/MTok * tokens = micro-dollars exactly (1e6 cancels).
  return Math.round(uncached * p.input + cached * (p.cachedInput ?? p.input) + usage.outputTokens * p.output);
}

/** Rough token estimate (~4 chars/token) used only when a provider reports nothing. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
