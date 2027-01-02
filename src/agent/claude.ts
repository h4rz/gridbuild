// The Claude Code adapter: runs `claude -p` headless in the task's worktree, prompt on stdin,
// and reads cost, duration and the structured answer from its JSON output. It gets only the
// allowlisted environment (`agentEnv`), without Gridbuild's own credentials and with gh, gcloud
// and git pointed away from this Mac's logins. That reduces what it can reach; it is no sandbox.
import { agentEnv } from '../config.ts';
import { firstLine, run, type Exec } from '../exec.ts';
import type { Agent, AgentResult, ModelUsage } from '../types.ts';

export interface ClaudeOptions {
  command: string;
  args: string[];
  model?: string;
  /** Extra environment variable names to pass through (`agent.env`). */
  env?: string[];
  /** The state folder, for the empty gh and gcloud config folders (`isolatedEnv`). */
  stateDir?: string;
}

/**
 * Claude Code also loads the accounts connected to the user's Claude login (claude.ai connectors, such
 * as mail or documents). The AI engineer reads issue text strangers can write, so they stay off
 * unless `agent.env` lists this variable.
 */
const CONNECTORS_ENV = 'ENABLE_CLAUDEAI_MCP_SERVERS';

/** Finds Claude Code's final `result` object in its output. */
export function parseClaudeOutput(stdout: string): Record<string, any> | undefined {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value) && value.type === 'result') return value;
    } catch { /* not JSON */ }
  }
  try {
    const value = JSON.parse(stdout);
    if (Array.isArray(value)) return value.findLast((v) => v?.type === 'result');
  } catch { /* not JSON */ }
  return undefined;
}

/** The last ```json block in a reply, for answers given as text instead of structured output. */
export function lastJsonBlock(text: string): unknown {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  const last = blocks.at(-1);
  if (!last) return undefined;
  try { return JSON.parse(last[1]); } catch { return undefined; }
}

const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

/** Cost and tokens model by model, from `modelUsage`; without it, the whole cost goes to the model asked for. */
export function claudeModels(out: Record<string, any>, model: string | undefined): ModelUsage[] {
  const usage = out.modelUsage && typeof out.modelUsage === 'object' ? Object.entries(out.modelUsage as Record<string, any>) : [];
  if (usage.length) {
    return usage.map(([name, u]) => ({
      model: name,
      costUsd: num(u?.costUSD),
      inputTokens: (num(u?.inputTokens) ?? 0) + (num(u?.cacheReadInputTokens) ?? 0) + (num(u?.cacheCreationInputTokens) ?? 0),
      outputTokens: num(u?.outputTokens),
    }));
  }
  const u = out.usage ?? {};
  const input = num(u.input_tokens);
  return [{
    model: model ?? 'default',
    costUsd: num(out.total_cost_usd),
    inputTokens: input === undefined ? undefined : input + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0),
    outputTokens: num(u.output_tokens),
  }];
}

export function claudeAgent(opts: ClaudeOptions, exec: Exec = run): Agent {
  return {
    name: 'claude',
    async run(job): Promise<AgentResult> {
      const model = job.model ?? opts.model;
      const args = ['-p', '--output-format', 'json'];
      if (model) args.push('--model', model);
      if (job.schema) args.push('--json-schema', JSON.stringify(job.schema));
      if (job.maxUsd !== undefined) args.push('--max-budget-usd', String(Math.max(0.01, Math.floor(job.maxUsd * 100) / 100)));
      args.push(...opts.args);
      const env = { ...agentEnv(opts.env ?? [], process.env, opts.stateDir), ...job.env };
      if (!opts.env?.includes(CONNECTORS_ENV)) env[CONNECTORS_ENV] = 'false';
      const r = await exec(opts.command, args, { cwd: job.cwd, input: job.prompt, timeoutMs: job.timeoutMs, env, cleanEnv: true, signal: job.signal, onStart: job.onStart });
      const out = parseClaudeOutput(r.stdout);
      if (!out) {
        const why = r.timedOut ? `timed out after ${Math.round(job.timeoutMs / 1000)}s` : firstLine(r.stderr || r.stdout) || `exit code ${r.code}`;
        return { ok: false, text: '', error: `Claude Code gave no result: ${why}` };
      }
      const text = typeof out.result === 'string' ? out.result : '';
      const failed = r.code !== 0 || out.is_error === true || (typeof out.subtype === 'string' && out.subtype !== 'success');
      return {
        ok: !failed,
        text,
        data: out.structured_output ?? lastJsonBlock(text),
        costUsd: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : undefined,
        durationMs: typeof out.duration_ms === 'number' ? out.duration_ms : undefined,
        turns: typeof out.num_turns === 'number' ? out.num_turns : undefined,
        models: claudeModels(out, model),
        error: failed ? `Claude Code stopped: ${out.subtype ?? 'error'}${r.timedOut ? ' (timed out)' : ''}${text ? ` (${firstLine(text)})` : ''}` : undefined,
      };
    },
  };
}
