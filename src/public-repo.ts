// Guard rails for public repos, automatic on GitHub or enabled with `publicRepo` in gridbuild.json: draft pull requests, an
// `ai-assisted` label and disclosure line (see pr/host.ts and pr/body.ts), a cap on open pull
// requests, and a time limit per task.
import { ConfigError, PUBLIC_REPO_DEFAULTS, type Config } from './config.ts';
import type { Exec } from './exec.ts';
import type { Activity } from './types.ts';
import type { PrHost } from './pr/host.ts';

/** The label on every pull request Gridbuild opens on a public repo. */
export const AI_LABEL = 'ai-assisted';
export const AI_LABEL_DESCRIPTION = 'Written by an AI engineer (Gridbuild)';

export async function readRepoPrivacy(exec: Exec, repo: string): Promise<boolean | undefined> {
  try {
    const r = await exec('gh', ['api', `repos/${repo}`, '--jq', '{private}'], { timeoutMs: 20_000 });
    const info = r.code === 0 ? JSON.parse(r.stdout) : undefined;
    return typeof info?.private === 'boolean' ? info.private : undefined;
  } catch {
    return undefined;
  }
}

export async function withPublicRepoDefaults(config: Config, exec: Exec, repo?: string): Promise<Config> {
  if (config.publicRepo !== undefined || !repo) return config;
  const privateRepo = await readRepoPrivacy(exec, repo);
  if (privateRepo === undefined) {
    throw new ConfigError(`Could not read GitHub visibility for ${repo}. Check gh access or configure "publicRepo" explicitly.`);
  }
  return privateRepo ? config : { ...config, publicRepo: { ...PUBLIC_REPO_DEFAULTS } };
}

export const capMessage = (open: number, max: number) =>
  `Gridbuild has ${open} open pull request${open === 1 ? '' : 's'}, which reaches the limit of ${max} (publicRepo.maxOpenPrs). No new work starts until one is merged or closed.`;

/**
 * Why no new work may start: Gridbuild's open pull requests reach `publicRepo.maxOpenPrs`.
 * Undefined when work may start. If GitHub can't be asked, nothing starts. The cap is logged once
 * each time it is reached, and again once it clears.
 */
export async function openPrCap(d: { config: Config; activity: Activity; host: PrHost }): Promise<string | undefined> {
  const max = d.config.publicRepo?.maxOpenPrs;
  if (max === undefined || !d.host.openPrs) return undefined;
  let open: number;
  try {
    open = await d.host.openPrs();
  } catch (err) {
    await d.activity.log('publicrepo.cap-check-failed', { error: err instanceof Error ? err.message : String(err) });
    return 'Gridbuild could not count its open pull requests, so no new work starts (publicRepo.maxOpenPrs).';
  }
  const events = await d.activity.read();
  const last = events.findLast((e) => e.type === 'publicrepo.cap-reached' || e.type === 'publicrepo.cap-cleared');
  if (open < max) {
    if (last?.type === 'publicrepo.cap-reached') await d.activity.log('publicrepo.cap-cleared', { open, limit: max });
    return undefined;
  }
  const message = capMessage(open, max);
  if (last?.type !== 'publicrepo.cap-reached') await d.activity.log('publicrepo.cap-reached', { open, limit: max, reason: message });
  return message;
}

/** `gridbuild status`: how many pull requests are open against the cap. */
export async function openPrLine(config: Config, host: PrHost): Promise<string | undefined> {
  const max = config.publicRepo?.maxOpenPrs;
  if (max === undefined || !host.openPrs) return undefined;
  try {
    const open = await host.openPrs();
    return `Public repo: ${open} of ${max} open pull requests${open >= max ? '. At the cap: no new work starts until one is merged or closed' : ''}`;
  } catch (err) {
    return `Public repo: could not count open pull requests (${err instanceof Error ? err.message : String(err)})`;
  }
}

/** The time limit for one run of a task, from when it starts. Undefined when `publicRepo` is off. */
export interface TaskClock {
  /** Why the task must stop, once its limit is reached. */
  hit(): string | undefined;
  /** Milliseconds left, to cap a step's own limit. */
  remainingMs(): number;
}

export class TaskTimeLimit extends Error {}

export function taskClock(config: Config, now: () => number = Date.now): TaskClock | undefined {
  const minutes = config.publicRepo?.taskMinutes;
  if (minutes === undefined) return undefined;
  const end = now() + minutes * 60_000;
  return {
    remainingMs: () => Math.max(0, end - now()),
    hit: () => (now() >= end ? `This task reached its time limit of ${minutes} minutes (publicRepo.taskMinutes). Its progress is saved. Run \`gridbuild once <task id>\` to start a fresh clock and go on.` : undefined),
  };
}
