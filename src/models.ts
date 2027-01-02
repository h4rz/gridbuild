// The models `gridbuild machines add` offers, best at coding first. The first one is the default.
// Refresh the list, and the date, when a new model comes out.
import type { AgentProvider } from './config.ts';

export const MODELS_CHECKED = '2026-12-31';

export interface Model {
  agent: AgentProvider;
  /** What the coding agent's `--model` takes. Claude Code's short names always mean the newest version. */
  model: string;
  name: string;
  note?: string;
}

/** OpenAI's prices in US dollars per million tokens: input, cached input, output. From https://developers.openai.com/api/docs/pricing */
const PRICES: Record<string, [number, number, number]> = {
  'gpt-6.3-astra': [8, 0.4, 40],
  'gpt-6.2-astra': [8, 0.4, 40],
  'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-luna': [0.1, 0.01, 0.5],
};

/**
 * About what a Codex run cost, since Codex reports only tokens. On a ChatGPT plan it's what the API would have
 * charged, as Claude Code reports too. Undefined for a model with no price here.
 */
export function codexCost(model: string | undefined, t: { inputTokens: number; cachedTokens: number; outputTokens: number }): number | undefined {
  const price = model && Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
  return price && ((t.inputTokens - t.cachedTokens) * price[0] + t.cachedTokens * price[1] + t.outputTokens * price[2]) / 1e6;
}

export const MODELS: Model[] = [
  { agent: 'claude', model: 'opus', name: 'Claude Opus' },
  { agent: 'claude', model: 'sonnet', name: 'Claude Sonnet', note: 'costs less' },
  { agent: 'claude', model: 'fable', name: 'Claude Fable', note: 'costs the most' },
  { agent: 'codex', model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
  { agent: 'codex', model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', note: 'costs the least' },
];
