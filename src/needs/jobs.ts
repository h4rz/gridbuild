// What waits for a person: a key an app needs, a plan to approve, a sign-in that ended. Everything is read from
// files, so the page works whether `gridbuild watch` runs or not, and a change is a note for the next look.
import { readFile, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { isReady, jobGoesOn, jobWaits, readiness, savedAt, type Readiness } from '../app-keys.ts';
import { isWaiting } from '../approval.ts';
import type { Config } from '../config.ts';
import type { Exec } from '../exec.ts';
import { projectFolder, projectFolders } from '../limits.ts';
import { fileQueue, watched } from '../queue.ts';
import { hideKeys } from '../redact.ts';
import type { RunnerDeps } from '../runner.ts';
import { readState, writeState } from '../state-file.ts';
import type { QueueItem } from '../types.ts';

export interface Need {
  /** Stays the same for as long as it waits. */
  id: string;
  kind: 'key' | 'plan' | 'sign-in';
  /** "Job 42". */
  job?: string;
  /** The app's name, or the machine to sign in on. */
  where: string;
  /** What it is, in a few words. Never the key's name: this may end up in an alert. */
  title: string;
  key?: { repo: string; repoDir: string; name: string; why: string; wrong: boolean; saved: boolean; app: Readiness };
  plan?: { lines: number; text: string };
  signIn?: { name: string; command: string };
  /** Where its task is kept. */
  at?: { stateDir: string; task: string; since: string; /** The repo, or else the folder: two apps may both be called "mobile". */ repo: string; /** The project's folder, where its commands are run. */ folder?: string };
}

/** "Job 42" for an issue, and the file's name for a task file. Never a title: it may say what the app is about. */
export const jobName = (item: Pick<QueueItem, 'task'>) => (item.task.source === 'github' ? `Job ${item.task.ref}` : `Job ${item.task.id.replace(/^file-/, '')}`);
/** "octo/pocket-budget" as "Pocket Budget". */
export const appName = (repo: string) => repo.split('/').at(-1)!.replace(/[-_]+/g, ' ').trim().replace(/(^| )[a-z]/g, (c) => c.toUpperCase()) || repo;

/** Every state folder on this machine. */
export async function stateFolders(own?: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of new Set([...(own ? [resolve(own)] : []), ...projectFolders()])) {
    if (await readFile(join(dir, 'queue.json')).then(() => true, () => false)) found.push(dir);
  }
  return found;
}

export async function jobNeeds(stateDir: string): Promise<Need[]> {
  const needs: Need[] = [];
  for (const item of await fileQueue(stateDir).list()) {
    const folder = item.needsKey?.repoDir ?? projectFolder(stateDir);
    const repo = item.needsKey?.repo ?? /github\.com\/([^/]+\/[^/]+)\//.exec(item.task.url ?? '')?.[1] ?? folder ?? basename(stateDir).replace(/-[0-9a-f]{8}$/, '');
    const at = { stateDir, repo, task: item.task.id, since: item.waitingSince ?? '', folder };
    const id = `${basename(stateDir)}/${item.task.id}/${at.since}`;
    const job = jobName(item);
    if (item.state === 'needs-key' && item.needsKey) {
      const k = item.needsKey;
      // Told to go on without it: it only has to be picked up.
      if (await readState(skipFile(stateDir, item.task.id)).catch(() => undefined)) continue;
      needs.push({ id, kind: 'key', job, where: appName(k.repo), title: `${job} needs 1 key`, at, key: { ...k, saved: (savedAt(k.repo, k.name) ?? '') > at.since, app: readiness(k.repo) } });
    } else if (isWaiting(item)) {
      if (await readState(join(stateDir, 'approvals', `${encodeURIComponent(item.task.id)}.json`)).catch(() => undefined)) continue;
      const progress = (await readState(join(stateDir, 'runs', item.task.id, 'progress.json')).catch(() => undefined)) as { plan?: { plan?: string; estimatedLines?: number } } | undefined;
      needs.push({ id, kind: 'plan', job, where: appName(repo), title: `${job} has a plan to approve`, at, plan: { lines: progress?.plan?.estimatedLines ?? 0, text: hideKeys(progress?.plan?.plan ?? '') } });
    }
  }
  return needs;
}

export async function runningJobs(stateDir: string): Promise<number> {
  return (await fileQueue(stateDir).list()).filter((i) => i.state === 'claimed' || i.state === 'queued').length;
}

const skipFile = (stateDir: string, task: string) => join(stateDir, 'skips', `${encodeURIComponent(task)}.json`);
/** A note for the next look: only the process with the state folder's lock changes the task list. */
export const requestSkip = (stateDir: string, task: string) => writeState(skipFile(stateDir, task), { at: new Date().toISOString() });

/** Whether the key this job waits for was given since it stopped. */
export const keyCame = (item: QueueItem): boolean => item.state === 'needs-key' && !!item.needsKey && (savedAt(item.needsKey.repo, item.needsKey.name) ?? '') > (item.waitingSince ?? '');

/** Queues again the tasks whose key is here and works, and the ones to go on without. */
export async function resumeJobs(d: Pick<RunnerDeps, 'queue' | 'activity' | 'config'>): Promise<void> {
  for (const item of await d.queue.list()) {
    const file = skipFile(d.config.stateDir, item.task.id);
    const skip = !!(await readState(file).catch(() => ({})));
    const k = item.state === 'needs-key' ? item.needsKey : undefined;
    const app = k ? readiness(k.repo) : undefined;
    /** Another key the app's build stopped for. */
    const other = k && app?.state === 'failed' && app.needs && app.needs.name !== k.name ? app.needs : undefined;
    const ready = !!k && (isReady(k.repo) || (!!other && !!item.skippedKeys?.includes(other.name)));
    if (k && (skip || (keyCame(item) && ready))) {
      await d.queue.keySettled(item.task.id, skip);
      await jobGoesOn(k.repo, item.task.id);
      await d.activity.log(skip ? 'task.key-skipped' : 'task.key-added', { task: item.task.id });
    } else if (k && other && keyCame(item)) {
      // The key is fine, and the app's build stopped for another one: ask for that.
      await d.queue.awaitKey(item.task.id, { ...k, ...other, why: other.wrong ? 'The app\'s build says it isn\'t right.' : 'The app didn\'t build without it.' });
      await jobWaits(k.repo, item.task.id, other.name);
      await d.activity.log('task.needs-key', { task: item.task.id, key: other.name, wrong: other.wrong });
    }
    if (skip) await rm(file, { force: true });
  }
}

export const keyMessage = (item: QueueItem): string =>
  `${jobName(item)} needs the key ${item.needsKey?.name}. Add it, or go on without it: run \`gridbuild needs-you\`. Or: \`gridbuild secret add ${item.needsKey?.name}\`.`;

export interface SignIn { name: string; command: string }
const AGENTS = { claude: { name: 'Claude', command: 'claude auth login' }, codex: { name: 'Codex', command: 'codex login' } } as const;

/** The sign-in this machine's jobs need and no longer have. Only when the tool says so itself: anything else isn't proof. */
export async function endedSignIn(exec: Exec, agent: Config['agent'], env: NodeJS.ProcessEnv = process.env): Promise<{ name: string; command: string } | undefined> {
  const has = (...names: string[]) => names.some((n) => env[n] && agent.env.includes(n));
  if (agent.provider === 'claude' && agent.command === 'claude' && !has('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN')) {
    const r = await exec('claude', ['auth', 'status', '--json'], { timeoutMs: 15_000 });
    try { if (JSON.parse(r.stdout).loggedIn === false) return AGENTS.claude; } catch { /* it didn't say */ }
  }
  if (agent.provider === 'codex' && agent.command === 'codex' && !has('OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL')) {
    const r = await exec('codex', ['login', 'status'], { timeoutMs: 15_000 });
    if (r.code === 1 && /not logged in/i.test(r.stdout + r.stderr)) return AGENTS.codex;
  }
  return undefined;
}
const signInFile = (stateDir: string) => join(stateDir, 'sign-in.json');
/** `watch` notes at each look what it found, for a page opened elsewhere: which sign-in a project needs depends on its settings and its environment. */
export const noteSignIn = (stateDir: string, s: SignIn | undefined): Promise<void> => (s ? writeState(signInFile(stateDir), s) : rm(signInFile(stateDir), { force: true }));
export const notedSignIn = async (stateDir: string): Promise<SignIn | undefined> => (watched(stateDir) ? (await readState(signInFile(stateDir)).catch(() => undefined)) as SignIn | undefined : undefined);

export const signInNeed = (machine: string, s: SignIn): Need => ({ id: `sign-in/${machine}/${s.name}`, kind: 'sign-in', where: machine, title: `Sign in to ${s.name} again`, signIn: s });
