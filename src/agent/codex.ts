// The Codex adapter: runs `codex exec --json` headless in the task's worktree, prompt on stdin,
// and reads the final message and token use from its JSON lines. A structured answer goes
// through `--output-schema`. Like Claude Code it gets only the allowlisted environment
// (`agentEnv`), without Gridbuild's own credentials and with gh, gcloud and git pointed away
// from this Mac's logins. That reduces what it can reach; it is no sandbox.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentEnv } from '../config.ts';
import { CUT, firstLine, run, type Exec } from '../exec.ts';
import { codexCost } from '../models.ts';
import type { Agent, AgentResult } from '../types.ts';
import { lastJsonBlock } from './claude.ts';

export interface CodexOptions {
  command: string;
  args: string[];
  model?: string;
  /** Extra environment variable names to pass through (`agent.env`). */
  env?: string[];
  /** The state folder, for the empty gh and gcloud config folders (`isolatedEnv`). */
  stateDir?: string;
  /** Never use a ChatGPT login: only an API key (`agent.companyAccountOnly`). */
  companyAccountOnly?: boolean;
}

export interface CodexOutput {
  /** The last message from the agent. */
  text: string;
  /** True once a turn finished. */
  completed: boolean;
  error?: string;
  inputTokens: number;
  /** Part of `inputTokens`. */
  cachedTokens: number;
  outputTokens: number;
  /** Any JSON line seen at all. */
  events: number;
}

/** Reads `codex exec --json` output: one event per line. */
export function parseCodexOutput(stdout: string): CodexOutput {
  const out: CodexOutput = { text: '', completed: false, inputTokens: 0, cachedTokens: 0, outputTokens: 0, events: 0 };
  for (const line of stdout.split('\n')) {
    // The final message may be in the part left out, so an earlier one can't stand in for it.
    if (line === CUT) out.text = '';
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || typeof e.type !== 'string') continue;
    out.events++;
    if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') out.text = e.item.text;
    else if (e.type === 'turn.completed') {
      out.completed = true;
      out.inputTokens += typeof e.usage?.input_tokens === 'number' ? e.usage.input_tokens : 0;
      out.cachedTokens += typeof e.usage?.cached_input_tokens === 'number' ? e.usage.cached_input_tokens : 0;
      out.outputTokens += typeof e.usage?.output_tokens === 'number' ? e.usage.output_tokens : 0;
    } else if (e.type === 'turn.failed') out.error = e.error?.message ?? 'the turn failed';
    else if (e.type === 'error' && typeof e.message === 'string') out.error = e.message;
  }
  return out;
}

/**
 * OpenAI's structured outputs need every object closed and every property required, so an
 * optional property becomes "this type or null". `dropNulls` undoes that on the answer.
 */
export function strictSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, any> = { ...schema };
  if (out.items) out.items = strictSchema(out.items);
  if (out.type === 'object' && out.properties) {
    const required = new Set<string>(out.required ?? []);
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([key, value]) => {
      const p = strictSchema(value);
      if (required.has(key) || typeof p?.type !== 'string') return [key, p];
      return [key, { ...p, type: [p.type, 'null'], ...(Array.isArray(p.enum) ? { enum: [...p.enum, null] } : {}) }];
    }));
    out.required = Object.keys(out.properties);
    out.additionalProperties = false;
  }
  return out;
}

export function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, dropNulls(v)]));
}

function parseAnswer(text: string): unknown {
  try { return dropNulls(JSON.parse(text)); } catch { return lastJsonBlock(text); }
}

export function codexAgent(opts: CodexOptions, exec: Exec = run): Agent {
  return {
    name: 'codex',
    async run(job): Promise<AgentResult> {
      const model = job.model ?? opts.model;
      const args = ['exec', '--json', '--color', 'never'];
      if (model) args.push('--model', model);
      if (opts.companyAccountOnly) args.push('-c', 'forced_login_method="api"');
      const dir = job.schema ? await mkdtemp(join(tmpdir(), 'gridbuild-codex-')) : undefined;
      try {
        if (dir) {
          await writeFile(join(dir, 'schema.json'), JSON.stringify(strictSchema(job.schema)));
          args.push('--output-schema', join(dir, 'schema.json'));
        }
        args.push(...opts.args, '-');
        const env = { ...agentEnv([...(opts.env ?? []), 'CODEX_HOME'], process.env, opts.stateDir), ...job.env };
        // `codex exec` reads an API key from CODEX_API_KEY.
        if (!env.CODEX_API_KEY && env.OPENAI_API_KEY) env.CODEX_API_KEY = env.OPENAI_API_KEY;
        const began = Date.now();
        const r = await exec(opts.command, args, { cwd: job.cwd, input: job.prompt, timeoutMs: job.timeoutMs, env, cleanEnv: true, signal: job.signal, onStart: job.onStart });
        const durationMs = Date.now() - began;
        const out = parseCodexOutput(r.stdout);
        if (!out.events) {
          const why = r.timedOut ? `timed out after ${Math.round(job.timeoutMs / 1000)}s` : firstLine(r.stderr || r.stdout) || `exit code ${r.code}`;
          return { ok: false, text: '', durationMs, error: `Codex gave no result: ${why}` };
        }
        const costUsd = codexCost(model, out);
        const failed = r.code !== 0 || !out.completed || !!out.error;
        const why = out.error ?? (r.timedOut ? 'timed out' : !out.completed ? 'the turn did not finish' : `exit code ${r.code}`);
        return {
          ok: !failed,
          text: out.text,
          data: out.text ? parseAnswer(out.text) : undefined,
          durationMs,
          costUsd,
          models: [{ model: model ?? 'default', costUsd, inputTokens: out.inputTokens, outputTokens: out.outputTokens }],
          error: failed ? `Codex stopped: ${firstLine(why)}${r.timedOut && out.error ? ' (timed out)' : ''}` : undefined,
        };
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
