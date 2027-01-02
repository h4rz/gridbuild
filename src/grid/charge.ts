// What the machine in charge does besides its own jobs, while `gridbuild watch` runs: puts labelled issues in
// the list, opens the pull requests of finished jobs, and keeps the labels on GitHub right.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hideAllKeys, keyStamp, knowAllKeys, UNREADABLE, withoutKeyNames } from '../app-keys.ts';
import { BLOCKED, FAILED, labels, watchedIssues, WORKING, type GitHub } from '../backlog.ts';
import { AI_DISCLOSURE } from '../pr/body.ts';
import { KeyInCommit, refuseKeyInCommits } from '../proof/keyed.ts';
import { hideKeys, redact } from '../redact.ts';
import { AI_LABEL, capMessage } from '../public-repo.ts';
import type { RunnerDeps } from '../runner.ts';
import type { Task } from '../types.ts';
import { branchFor, git } from '../worktree.ts';
import type { JobList, JobState, PackedFix, Tended } from './jobs.ts';
import { platformsOf } from './work.ts';
import type { Team } from './team.ts';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** How long it tries to open a pull request before it gives up: GitHub may be down. */
const PUBLISH_MS = 60 * 60_000;

const LABEL_FOR: Partial<Record<JobState, string>> = { working: WORKING, publishing: WORKING, failed: FAILED, blocked: BLOCKED };

/** The list on this machine, looked after until `stop`. `ready` settles after the first look. */
export function takeCharge(d: RunnerDeps, t: Team & { jobs: JobList }, github: GitHub, o: { only?: string } = {}): { ready: Promise<void>; stop(): Promise<void> } {
  const { jobs } = t;
  const { repo } = github;
  const every = t.pace?.tend ?? 30_000;
  const first = new Map<string, number>();
  let lastLook = 0;
  // Until GitHub says how many are open, nothing new starts.
  const counting: Tended = { hold: 'Gridbuild could not count its open pull requests (publicRepo.maxOpenPrs)' };
  const max = d.host.openPrs && d.config.publicRepo?.maxOpenPrs;
  let pulls: Tended = max === undefined ? {} : counting;
  let logged = '';
  let stopped = false;
  let wake = () => {};

  /** Each step on its own, so GitHub failing at one doesn't hold up the rest. Trouble is logged once. */
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step();
    } catch (err) {
      const line = `${what}: ${message(err)}`;
      if (line !== logged) await d.activity.log('charge.problem', { what, error: message(err) });
      logged = line;
    }
  };

  const tend = () => {
    jobs.tend(repo, { ...pulls, perMonthUsd: d.config.limits.perMonthUsd, only: o.only });
  };

  /** Someone may have pasted a key of this machine into an issue or a fix. */
  const keysKnown = async () => {
    const stamp = keyStamp();
    await knowAllKeys(d.exec);
    jobs.hide(hideKeys, stamp);
    return stamp;
  };

  /** A key may be saved here after a fix was: another machine gets that fix only once it was searched. */
  const search = async () => {
    const stamp = await keysKnown();
    for (const { id, task, fix } of jobs.unsearchedFixes(repo)) {
      await attempt(`the saved fix of ${id}`, async () => {
        try {
          await fetchFix(d, task, fix);
          jobs.searchedFix(id, fix.commit, stamp, false);
        } catch (err) {
          if (!(err instanceof KeyInCommit)) throw err;
          jobs.searchedFix(id, fix.commit, stamp, true);
          await d.activity.log('job.fix-dropped', { task: task.id, error: message(err) });
        } finally {
          await forgetFix(d, task);
        }
      });
    }
  };

  const look = async () => {
    await keysKnown();
    if (max !== undefined) {
      pulls = counting;
      const open = await d.host.openPrs!();
      pulls = open >= max ? { hold: capMessage(open, max) } : { room: max - open };
    }
    if (o.only) return;
    const known = jobs.status().jobs.filter((j) => j.repo.toLowerCase() === repo.toLowerCase());
    const { issues, free } = await watchedIssues(d, github);
    for (const job of known) {
      const issue = issues.find((i) => String(i.number) === job.task.ref);
      // The same checks as for a new one: who added the label now, and whether someone else is on it.
      if (issue && (!['stopped', 'failed', 'blocked'].includes(job.state) || !(await free(issue)))) continue;
      if (jobs.seen(job, issue && (issue.labels ?? []).map((l) => l.name))) await d.activity.log('job.again', { task: job.task.id });
    }
    for (const issue of issues) {
      if (known.some((j) => j.task.ref === String(issue.number))) continue;
      const task = await free(issue);
      if (task && jobs.add({ repo, task: { ...task, title: withoutKeyNames(redact(task.title)) }, platforms: platformsOf(d), agent: d.config.agent.provider, labelled: true })) await d.activity.log('job.added', { task: task.id });
    }
  };

  const publish = async () => {
    await keysKnown();
    for (const job of jobs.unpublished(repo)) {
      const id = job.task.id;
      if (!first.has(job.id)) first.set(job.id, Date.now());
      try {
        const pr = await openPr(d, job);
        // It counts toward the limit from now on, and no longer as a job.
        if (pulls.room !== undefined) pulls.room--;
        tend();
        jobs.published(job.id, job.attempt, { pr });
        await d.activity.log('pr.opened', { task: id, url: pr });
      } catch (err) {
        // Stopping: the next start does it.
        if (d.signal?.aborted) return;
        const given = err instanceof Refused || Date.now() - first.get(job.id)! > PUBLISH_MS;
        // The other machines read it.
        const error = await hideAllKeys(d.exec) ? withoutKeyNames(redact(message(err))) : UNREADABLE;
        await d.activity.log('publish.failed', { task: id, error, again: !given });
        if (!given) continue;
        jobs.published(job.id, job.attempt, { error });
      }
      first.delete(job.id);
    }
  };

  const label = async () => {
    for (const job of jobs.status().jobs) {
      const want = LABEL_FOR[job.state];
      if (job.repo.toLowerCase() !== repo.toLowerCase() || job.label === want) continue;
      if (await labels(github, job.task, want ? [want] : [], job.label ? [job.label] : [])) jobs.setLabel(job.id, want);
    }
  };

  const round = async () => {
    await attempt('list', async () => tend());
    if (Date.now() - lastLook >= d.config.watch.minutes * 60_000) {
      lastLook = Date.now();
      await attempt('issues', look);
      await attempt('list', async () => tend());
    }
    await attempt('saved fixes', search);
    await attempt('pull requests', publish);
    await attempt('labels', label);
  };
  let began = () => {};
  const ready = new Promise<void>((done) => { began = done; });
  const running = (async () => {
    while (!stopped && !d.signal?.aborted) {
      await round();
      began();
      if (stopped) break;
      await new Promise<void>((done) => { const timer = setTimeout(done, every); wake = () => { clearTimeout(timer); done(); }; });
    }
    began();
    // What ended just now gets its label.
    if (!d.signal?.aborted) await attempt('labels', label);
  })();
  return { ready, async stop() { stopped = true; wake(); await running; } };
}

/** Trying again would not help. */
class Refused extends Error {}

const publishDir = (config: RunnerDeps['config'], task: Task) => join(config.stateDir, 'publish', task.id);
const fixRef = (task: Task) => `refs/gridbuild/${task.id}`;
/** Gets a saved fix into this repo, under a name of its own, and looks for this machine's keys in its commits. */
async function fetchFix({ exec, config }: RunnerDeps, task: Task, fix: PackedFix): Promise<string> {
  const dir = publishDir(config, task);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'fix.bundle');
  await writeFile(file, Buffer.from(fix.bundle, 'base64'));
  // Into refs of its own: a job on this machine may be fetching too.
  const fetch = (from: string, head: string, to: string) => git(exec, config.repoDir, ['fetch', '--no-write-fetch-head', '--no-tags', '--refmap=', from, `+refs/heads/${head}:${to}`], 300_000);
  const ref = fixRef(task);
  await fetch('origin', config.baseBranch, 'refs/gridbuild/base');
  await fetch(file, branchFor(task.id), ref);
  if ((await git(exec, config.repoDir, ['rev-parse', ref])) !== fix.commit) throw new Refused('What arrived is not the commit that was tested and filmed');
  await refuseKeyInCommits(exec, { worktree: config.repoDir, base: fix.base, head: fix.commit, runDir: dir });
  return dir;
}
async function forgetFix({ exec, config }: RunnerDeps, task: Task): Promise<void> {
  await git(exec, config.repoDir, ['update-ref', '-d', fixRef(task)]);
  await rm(publishDir(config, task), { recursive: true, force: true });
}

/** Pushes the exact commit that was tested and filmed, and opens its pull request, or finds the one a run before a restart opened. */
async function openPr(d: RunnerDeps, job: ReturnType<JobList['unpublished']>[number]): Promise<string> {
  const { exec, config } = d;
  const { task, fix } = job;
  const branch = branchFor(task.id);
  const others = (await d.sources.find((s) => s.name === task.source)?.openPullRequests?.(task)) ?? [];
  if (others.length) throw new Refused(`There is another open pull request for it already: ${others.join(', ')}`);
  const dir = await fetchFix(d, task, fix).catch((err) => { throw err instanceof KeyInCommit ? new Refused(message(err)) : err; });
  // Without the repo's own hooks: they would look at the code in this folder, which is not what is pushed.
  const push = await exec('git', ['push', '--no-verify', 'origin', `${fix.commit}:refs/heads/${branch}`], { cwd: config.repoDir, timeoutMs: 300_000 });
  if (push.code !== 0) {
    const why = push.stderr.split('\n').map((l) => l.trim()).find((l) => /^(error:|fatal:|! \[)/.test(l)) ?? push.stderr.trim();
    throw new (/\[rejected\]/.test(push.stderr) ? Refused : Error)(`git push failed: ${why}`);
  }
  const at = { branch, worktree: config.repoDir };
  if (d.host.head && (await d.host.head(at)) !== fix.commit) throw new Refused(`${branch} on GitHub is no longer at the commit that was tested and filmed`);
  // What a public repo needs holds whatever the settings were on the machine that wrote it.
  const { publicRepo } = config;
  const [title, body] = [redact(job.pr.title), redact(job.pr.body)];
  const pr = await d.host.open({
    task, ...at, title, runDir: dir,
    body: publicRepo && !body.includes(AI_DISCLOSURE) ? `${AI_DISCLOSURE}\n\n${body}` : body,
    draft: job.pr.draft || !!publicRepo?.draft,
    labels: publicRepo ? [...new Set([...job.pr.labels, AI_LABEL])] : job.pr.labels,
  });
  await forgetFix(d, task);
  return pr.url;
}

