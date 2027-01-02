// Spending limits: a cap per task and per calendar month, counted from the cost of each AI
// engineer run in the activity log. The month counts every project on this machine. Codex reports
// tokens, so its cost is worked out from OpenAI's prices (see models.ts); a run with no cost even
// then counts as unknown: never guessed, and the caps can't count it.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileActivity } from './activity.ts';
import { gridbuildHome, type Config } from './config.ts';
import type { Activity, ActivityEvent, Agent } from './types.ts';

export interface Spend {
  usd: number;
  runs: number;
  /** Runs with no cost reported. */
  unknown: number;
}

export const NO_SPEND: Spend = { usd: 0, runs: 0, unknown: 0 };
export const addSpend = (a: Spend, b: Spend): Spend => ({ usd: a.usd + b.usd, runs: a.runs + b.runs, unknown: a.unknown + b.unknown });

/** Where projects with a state folder of their own keep it, one path per line, so their spending counts too. */
const elsewhere = () => join(gridbuildHome(), 'state-folders');
const readElsewhere = (): string[] => {
  try { return readFileSync(elsewhere(), 'utf8').split('\n').filter(Boolean); } catch { return []; }
};

const folderFile = (stateDir: string) => join(stateDir, 'project-folder');
/** Where the project that keeps its state here is, when it has worked since Gridbuild notes that. */
export const projectFolder = (stateDir: string): string | undefined => { try { return readFileSync(folderFile(stateDir), 'utf8').trim() || undefined; } catch { return undefined; } };

/** Call when a project starts work, so the others count what it spends, and a page opened elsewhere can say where its commands go. */
export function rememberProject(config: Config): void {
  const dir = resolve(config.stateDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(folderFile(dir), `${config.repoDir}\n`);
  if (dirname(dir) === gridbuildHome() || readElsewhere().includes(dir)) return;
  mkdirSync(gridbuildHome(), { recursive: true });
  appendFileSync(elsewhere(), `${dir}\n`);
}

/** Where the projects on this machine may keep their state: every folder in ~/.gridbuild, and those elsewhere. */
export function projectFolders(): string[] {
  let names: string[] = [];
  try { names = readdirSync(gridbuildHome()); } catch { /* none yet */ }
  return [...new Set([...names.map((n) => join(gridbuildHome(), n)), ...readElsewhere()])];
}

/** The activity of every project on this machine. */
export async function everyProject(config: Config, events: ActivityEvent[]): Promise<ActivityEvent[]> {
  const others = projectFolders().filter((dir) => dir !== resolve(config.stateDir));
  return [events, ...(await Promise.all(others.map((dir) => fileActivity(dir).read())))].flat();
}

export function spend(events: ActivityEvent[], keep: (e: ActivityEvent) => boolean = () => true): Spend {
  const s: Spend = { usd: 0, runs: 0, unknown: 0 };
  for (const e of events) {
    if (e.type !== 'agent.finished' || !keep(e)) continue;
    s.runs++;
    if (typeof e.costUsd === 'number') s.usd += e.costUsd;
    else s.unknown++;
  }
  return s;
}

/** "2026-11", in local time: the month resets at local midnight on the 1st. */
export function monthOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export const monthSpend = (events: ActivityEvent[], now = new Date()) => spend(events, (e) => monthOf(new Date(e.ts)) === monthOf(now));
export const taskSpend = (events: ActivityEvent[], taskId: string) => spend(events, (e) => e.task === taskId);

export const usd = (n: number) => `$${n.toFixed(2)}`;
const unknownNote = (s: Spend) => (s.unknown ? ` (+${s.unknown} run${s.unknown === 1 ? '' : 's'} with unknown cost)` : '');

/** The month-to-date line for `gridbuild status`. */
export function monthLine(config: Config, events: ActivityEvent[], now = new Date()): string {
  const s = monthSpend(events, now);
  const cap = config.limits.perMonthUsd;
  const limit = cap === undefined ? '' : s.usd >= cap ? `, limit ${usd(cap)} reached: no new tasks start until next month` : `, limit ${usd(cap)}`;
  const unknown = s.unknown && (cap !== undefined || config.limits.perTaskUsd !== undefined)
    ? '\n  Runs with unknown cost are not counted against the limits: the coding agent did not report a cost for them.'
    : '';
  return `This month (${monthOf(now)}): ${usd(s.usd)} over ${s.runs} run${s.runs === 1 ? '' : 's'}${unknownNote(s)}${limit}${unknown}`;
}

/** Why new tasks can't start: the month's cap is reached. Undefined when they can. */
export function monthCapMessage(config: Config, events: ActivityEvent[], now = new Date()): string | undefined {
  return monthCap(config.limits.perMonthUsd, monthSpend(events, now));
}

export function monthCap(cap: number | undefined, s: Spend): string | undefined {
  if (cap === undefined || s.usd < cap) return undefined;
  return `Gridbuild has spent ${usd(s.usd)} on AI this month${unknownNote(s)}, which reaches the monthly limit of ${usd(cap)} (limits.perMonthUsd). No new tasks start until next month, or until you raise the limit.`;
}

/** The task's cap is hit: the run stopped there. */
export class SpendingCapHit extends Error {}

export interface TaskBudget {
  /** The coding agent, stopped at the task's cap. */
  agent: Agent;
  /** Why the task stopped, once its cap is hit. */
  hit(): string | undefined;
}

/**
 * Wraps the agent for one task. Each run may spend what is left of `limits.perTaskUsd` (Claude
 * Code stops itself there); a run that starts with nothing left doesn't start. `spent` is what
 * the task cost before, from the activity log.
 */
export function taskBudget(o: { config: Config; agent: Agent; activity: Activity; taskId: string; spent: Spend; next?: string }): TaskBudget {
  const cap = o.config.limits.perTaskUsd;
  let spent = o.spent.usd;
  let hit: string | undefined;
  const why = () => `This task has used ${usd(spent)} of AI, which reaches its limit of ${usd(cap!)} (limits.perTaskUsd), so Gridbuild stopped it. To go on, raise the limit in gridbuild.json, then ${o.next ?? `run \`gridbuild once ${o.taskId}\``}.`;
  const check = () => {
    if (cap !== undefined && spent >= cap) hit ??= why();
  };
  check();
  return {
    hit: () => hit,
    agent: {
      name: o.agent.name,
      async run(job) {
        check();
        if (hit) return { ok: false, text: '', error: hit };
        const result = await o.agent.run(cap === undefined ? job : { ...job, maxUsd: cap - spent });
        if (typeof result.costUsd === 'number') {
          spent += result.costUsd;
        } else if (hasLimits(o.config)) {
          await o.activity.log('limits.not-enforced', {
            task: o.taskId,
            reason: `the coding agent (${o.agent.name}) reported no cost for this run, so the spending limits can't count it`,
          });
        }
        check();
        return result;
      },
    },
  };
}

/** Whether any limit is set. */
export const hasLimits = (config: Config) => config.limits.perTaskUsd !== undefined || config.limits.perMonthUsd !== undefined;
