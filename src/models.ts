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

export const MODELS: Model[] = [
  { agent: 'claude', model: 'opus', name: 'Claude Opus' },
  { agent: 'claude', model: 'sonnet', name: 'Claude Sonnet', note: 'costs less' },
  { agent: 'claude', model: 'fable', name: 'Claude Fable', note: 'costs the most' },
  { agent: 'codex', model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
  { agent: 'codex', model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', note: 'costs the least' },
];
