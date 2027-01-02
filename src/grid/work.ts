// A machine in a team working one job from the shared list: the same steps as `gridbuild once`, except
// that the job can be taken away, the fix is saved on the machine in charge as soon as it is committed,
// and that machine opens the pull request.
import { appendFileSync, existsSync } from 'node:fs';
import { hasLogin } from '../agent/account.ts';
import { hasMarked, hideAllKeys, jobGoesOn, jobWaits, keyMark, keysRepo, knowAllKeys, openedAt, savedAt, UNREADABLE, withoutKeyNames, type KeyMark } from '../app-keys.ts';
import { waitingMessage } from '../approval.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { freeRoom } from '../job.ts';
import { everyProject, monthOf, monthSpend, taskSpend } from '../limits.ts';
import type { PrHost } from '../pr/host.ts';
import { workTask, type Progress, type RunnerDeps } from '../runner.ts';
import { dropKeyed, refuseKeyInCommits } from '../proof/keyed.ts';
import { hideKeys, hideKeysInState, redact } from '../redact.ts';
import { UNKNOWN } from '../queue.ts';
import { readState, writeState } from '../state-file.ts';
import type { PullRequest, QueueItem, Task } from '../types.ts';
import { branchFor, createWorktree, git, hasChanges, setAside, stopLeftovers } from '../worktree.ts';
import { NEEDS_KEY, NO_JOB, type Job, type Outcome, type PackedFix, type Platform, type Work } from './jobs.ts';
import { keepClaim, Unreachable } from './messages.ts';
import type { Team } from './team.ts';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const LOST = 'This job is no longer this machine\'s: another one has it, or a person moved or stopped it.';
/** What a reply over SSH can carry, with room to spare: `exec` keeps the first 20 MB of a command's output. */
const MAX_BUNDLE = 10 * 1024 * 1024;

const runDir = (d: RunnerDeps, id: string) => join(d.config.stateDir, 'runs', id);
const progressFile = (d: RunnerDeps, id: string) => join(runDir(d, id), 'progress.json');
/** Which attempt the files of a task on this machine belong to. */
const attemptFile = (d: RunnerDeps, id: string) => join(runDir(d, id), 'attempt.json');
/** The process groups started for that attempt, one per line. */
const groupsFile = (d: RunnerDeps, id: string) => join(runDir(d, id), 'processes');
/** `authors`: everyone whose words its work so far was made from. */
const attemptOf = async (d: RunnerDeps, id: string) => ((await readState(attemptFile(d, id)).catch(() => undefined)) ?? {}) as { attempt?: number; authors?: string[] };
const savedAttempt = async (d: RunnerDeps, id: string) => (await attemptOf(d, id)).attempt;
const spentOn = async (d: RunnerDeps, id: string) => taskSpend(await d.activity.read(), id);
const prNumber = (url: string) => Number(url.split('/').pop());
const jobId = (repo: string, task: Task) => `${repo}#${task.ref}`;

/** The platforms the repo films, so a machine needs them. */
export const platformsOf = (d: RunnerDeps): Platform[] => d.devices.filter((x) => d.config.proof[x.platform]).map((x) => x.platform);

/** Whether the coding agent would start here. One that is signed out would fail every job in the list, one after the other. */
async function canRun(d: RunnerDeps): Promise<boolean> {
  const { provider, command, env } = d.config.agent;
  // Keys, gateways and commands of your own can't be checked.
  return command !== provider || env.some((name) => process.env[name]) || (await hasLogin(d.exec, provider));
}

/** Whether the key a job stopped for is here, and the app opens with it, or a person said to go on without. `item`: that job on this machine. */
const keySettled = (app: string | undefined, mark: KeyMark, item?: QueueItem): boolean => item?.state !== 'needs-key'
  && (!!item?.skippedKeys?.some((name) => keyMark(name, mark.salt).hash === mark.hash) || (!!app && hasMarked(app, mark) && (!!openedAt(app) || !!item?.skippedKeys?.length)));

/** The jobs of this repo that stopped for a key, here or elsewhere, and can go on here. */
async function keysFor(d: RunnerDeps, t: Team, repo: string) {
  const app = await keysRepo(d.exec, d.config.repoDir);
  const items = (await d.queue.list()).filter((i) => i.task.source === 'github' && !i.dryRun);
  if (!(app && openedAt(app)) && !items.some((i) => i.skippedKeys?.length)) return undefined;
  const { jobs } = await t.grid('status', {});
  const stops = jobs.filter((j) => j.repo.toLowerCase() === repo.toLowerCase()).flatMap((j) => {
    const mark = j.needsKey ?? j.neededKey;
    return mark && keySettled(app, mark, items.find((i) => i.task.ref === j.task.ref)) ? [mark.salt] : [];
  });
  return { opened: (app && openedAt(app)) ?? 'not yet', stops };
}

/** What this machine tells the one in charge about itself. */
export async function describeMachine(d: RunnerDeps, t: Team, repo: string) {
  const room = await freeRoom([homedir()], d.exec);
  const gb = (bytes: number | undefined) => (bytes === undefined ? undefined : Math.floor(bytes / 1024 ** 3));
  return {
    platforms: d.devices.filter((x) => !x.unsupported).map((x) => x.platform),
    agents: (await canRun(d)) ? [d.config.agent.provider] : [], repos: [repo],
    freeMemoryGb: gb(room.memory), freeDiskGb: gb(room.disks[0]?.free),
    month: monthOf(new Date()), spent: monthSpend(await everyProject(d.config, await d.activity.read())),
    keysFor: await keysFor(d, t, repo),
  };
}

/** A task on this machine, and its job in the shared list. Without one, it was started before there was a team. */
export interface Own {
  item: QueueItem;
  job?: Job;
}

const clean = (text: string) => withoutKeyNames(hideKeys(text));
/** What the AI engineer said about its fix, without keys and their names. A test it named has to stay exact, so one with a key in its name isn't told. */
const shared = (summary: Progress['summary']) => summary && hideKeysInState({
  ...summary, regression: clean(JSON.stringify(summary.regression ?? '')) === JSON.stringify(summary.regression ?? '') ? summary.regression : undefined,
  wrong: withoutKeyNames(summary.wrong), changed: withoutKeyNames(summary.changed), tested: withoutKeyNames(summary.tested), notChecked: summary.notChecked.map(withoutKeyNames),
});

/** Another machine has it, or nobody. What was built here with keys goes, and it no longer waits for one here. */
async function giveUp(d: RunnerDeps, item: QueueItem): Promise<void> {
  await d.queue.fail(item.task.id, LOST);
  if (item.needsKey) await jobGoesOn(item.needsKey.repo, item.task.id);
  await dropKeyed(d, item.task.id);
}

/**
 * Brings this machine's own list of tasks in line with the shared one, and returns the tasks that are this
 * machine's: only those may be worked on, or updated after a review.
 */
export async function ownTasks(d: RunnerDeps, t: Team, repo: string): Promise<Own[]> {
  const local = (await d.queue.list()).filter((i) => i.task.source === 'github' && !i.dryRun);
  if (!local.length) return [];
  const { jobs } = await t.grid('status', {});
  const own: Own[] = [];
  for (const item of local) {
    const { id } = item.task;
    const job = jobs.find((j) => j.id.toLowerCase() === jobId(repo, item.task).toLowerCase());
    if (!job && !existsSync(attemptFile(d, id)) && existsSync(progressFile(d, id))) {
      own.push({ item });
      continue;
    }
    const mine = !!job && job.attempts.at(-1)?.machine === t.me && job.attempts.length === (await savedAttempt(d, id));
    if (mine) own.push({ item, job });
    if (mine && job.needsKey && item.state === 'claimed') await askAgain(d, item, job.needsKey);
    if (!['claimed', 'queued', 'needs-key', 'plan-proposed'].includes(item.state)) continue;
    // Gridbuild stopped here while the job went on without it.
    if (mine && job.state === 'done') await d.queue.done(id, { url: job.pr!, number: prNumber(job.pr!), branch: branchFor(id), worktree: join(d.config.stateDir, 'worktrees', id) });
    else if (!mine || !['working', 'publishing', 'blocked'].includes(job.state)) await giveUp(d, item);
  }
  return own;
}

/**
 * Asks whether there is a job for this machine, without taking it. It also tells the machine in charge what this
 * one spent this month, so call it before anything that checks or may reach the limit.
 */
export const lookForJob = async (d: RunnerDeps, t: Team, repo: string) => t.grid('ask', { ...(await describeMachine(d, t, repo)), look: true });

/** False when the key it stopped for was taken away again before the job got to it. Then a person is asked again. */
async function mayGoOn(d: RunnerDeps, { item, job }: Own): Promise<boolean> {
  if (!job?.needsKey || keySettled(await keysRepo(d.exec, d.config.repoDir), job.needsKey, item)) return true;
  await askAgain(d, item, job.needsKey);
  return false;
}
async function askAgain(d: RunnerDeps, { state, givenKeys, task }: QueueItem, mark: KeyMark): Promise<void> {
  const key = givenKeys?.find((k) => keyMark(k.name, mark.salt).hash === mark.hash);
  if (!key || (state !== 'queued' && state !== 'claimed')) return;
  // Still saved, so it is another one that is missing: then it counts as given, and the app's next try says which.
  const saved = savedAt(key.repo, key.name);
  await d.queue.awaitKey(task.id, key, saved && new Date(Date.parse(saved) - 1).toISOString());
  await jobWaits(key.repo, task.id, key.name);
}

/**
 * Takes a job and works it. `look` is from `lookForJob`. `start` takes the machine, once there is something to do. `issue` asks for that
 * one only, as a person did. Returns the task it worked, or why there was nothing.
 */
export async function takeJob(d: RunnerDeps, t: Team, o: { repo: string; look: Awaited<ReturnType<typeof lookForJob>>; own: Own[]; start: () => Promise<void>; issue?: Task }): Promise<{ task: string } | { wait: string }> {
  // A person said yes to its plan, or wants it to go on after it stopped.
  const again = o.own.find(({ item, job }) => (o.issue
    ? item.task.ref === o.issue.ref && (job?.state === 'blocked' || job?.state === 'failed')
    : item.state === 'queued' && job?.state === 'blocked'));
  if (again && await mayGoOn(d, again)) {
    const { task } = again.item;
    if (again.item.state === 'plan-proposed') throw new Error(waitingMessage(again.item));
    await o.start();
    const work = await t.grid('resume', { job: again.job!.id, attempt: again.job!.attempts.length, spent: await spentOn(d, task.id) });
    if ('job' in work) return { task: await workJob(d, t, work, true) };
    // Held back for now. The yes to its plan is kept, for the next look.
    if (o.issue) return work;
  }
  if ('wait' in o.look && !o.issue) return o.look;
  const about = await describeMachine(d, t, o.repo);
  await o.start();
  // Nothing waits between this look and the sending, here and below.
  if (o.issue) await knowAllKeys(d.exec);
  const ask = { ...about, job: o.issue && { repo: o.repo, platforms: platformsOf(d), agent: d.config.agent.provider, issue: o.issue.ref, title: withoutKeyNames(redact(o.issue.title)) || o.issue.ref } };
  const work = await t.grid('ask', ask);
  return 'job' in work ? { task: await workJob(d, t, work) } : { wait: 'wait' in work ? work.wait : NO_JOB };
}

/** Works a job this machine holds, and tells the machine in charge how it went. `again`: a person wants it to go on. Returns the task's id. */
async function workJob(d: RunnerDeps, t: Team, work: Work, again = false): Promise<string> {
  const { id, ref } = work.task;
  const claim = { job: work.job, attempt: work.attempt };
  const spent = () => spentOn(d, id);
  const kept = keepClaim(t.grid, claim, spent, t.pace?.renew);
  const gone = new AbortController();
  const lost = AbortSignal.any([kept.lost, gone.signal]);
  const signal = d.signal ? AbortSignal.any([lost, d.signal]) : lost;

  /** Sends again until the machine in charge answers: it may be restarting. */
  const sure = async <T>(send: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await send();
      } catch (err) {
        if (!(err instanceof Unreachable) || signal.aborted) throw err;
        await new Promise((r) => setTimeout(r, t.pace?.retry ?? 15_000));
      }
    }
  };
  const held = (still: boolean) => {
    if (still) return;
    gone.abort();
    throw new Error(LOST);
  };
  const end = async (state: Outcome['state'], reason = '', needsKey?: Outcome['needsKey']) => {
    await sure(async () => {
      const total = await spent();
      const said = await hideAllKeys(d.exec) ? withoutKeyNames(redact(reason)) : UNREADABLE;
      await t.grid('end', { ...claim, spent: total, outcome: { state, reason: said || undefined, needsKey } });
    });
  };

  /** Everything about the fix that another machine needs to go on from it. Made again for each try: a key may be saved while it waits. */
  const pack = async (): Promise<PackedFix> => {
    const p = (await readState(progressFile(d, id))) as Progress;
    const branch = await git(d.exec, d.config.repoDir, ['rev-parse', `refs/heads/${branchFor(id)}`]);
    if (branch !== p.fix) throw new Error(`${branchFor(id)} has a commit that isn't part of the fix Gridbuild made, so it wasn't sent.`);
    const file = join(runDir(d, id), 'fix.bundle');
    await git(d.exec, d.config.repoDir, ['bundle', 'create', file, `refs/heads/${branchFor(id)}`, `^${p.base}`], 120_000);
    const data = await readFile(file);
    if (data.length > MAX_BUNDLE) throw new Error(`The fix is ${Math.ceil(data.length / 1024 ** 2)} MB, too big to send to ${t.inCharge}.`);
    const { authors } = await attemptOf(d, id);
    // Last, and it learns of new keys, so the text below is without them too.
    await refuseKeyInCommits(d.exec, { worktree: d.config.repoDir, base: p.base, head: p.fix, runDir: runDir(d, id) });
    return { base: p.base, commit: p.fix!, summary: shared(p.summary), authors, bundle: data.toString('base64') };
  };
  const sendFix = async () => { const total = await spent(); const fix = await pack(); return t.grid('renew', { ...claim, spent: total, fix }); };

  const host: PrHost = {
    publishProof: (task, files) => d.host.publishProof(task, files),
    refusal: d.host.refusal && ((req) => d.host.refusal!(req)),
    // The machine in charge pushes the branch and opens the pull request together.
    async push() {},
    async open(req): Promise<PullRequest> {
      held(await sure(async () => {
        const total = await spent();
        const fix = await pack();
        return t.grid('ready', { ...claim, spent: total, fix, pr: { title: redact(req.title), body: redact(req.body), draft: req.draft, labels: req.labels ?? [] } });
      }));
      await d.activity.log('job.ready', { task: id, commit: ((await readState(progressFile(d, id))) as Progress).fix, to: t.inCharge });
      for (;;) {
        const job = (await sure(() => t.grid('status', {}))).jobs.find((j) => j.id === work.job);
        if (job?.state === 'done') return { url: job.pr!, number: prNumber(job.pr!), branch: req.branch, worktree: req.worktree };
        if (job?.state !== 'publishing' || job.attempts.length !== work.attempt) throw new Error(job?.reason ?? LOST);
        if (signal.aborted) throw new Error(LOST);
        await new Promise((r) => setTimeout(r, t.pace?.retry ?? 15_000));
      }
    },
  };

  let { task } = work;
  try {
    // Nothing here has changed yet, so when GitHub can't be reached the job goes back for later.
    try {
      // Its title goes into commits and commands.
      const now = (await d.sources.find((s) => s.name === 'github')!.get(ref)) ?? work.task;
      await knowAllKeys(d.exec);
      task = hideKeysInState(now);
      if (work.fix) await git(d.exec, d.config.repoDir, ['fetch', 'origin', d.config.baseBranch], 300_000);
    } catch (err) {
      await d.activity.log('job.put-back', { task: id, error: message(err) });
      await end('waiting');
      return id;
    }
    const resumed = await prepare(d, work, again);
    // Someone may have taken back a comment since, but the work so far was made from it. 
    const earlier = resumed ? [(await attemptOf(d, id)).authors] : work.fix ? [work.fix.authors] : [];
    task = { ...task, authors: [...new Set([task.authors, ...earlier].flatMap((a) => a ?? [UNKNOWN]))] };
    await d.queue.add(task);
    const before = (await d.queue.list()).find((i) => i.task.id === id)!;
    // It ended here, but Gridbuild stopped before the machine in charge knew.
    const settled = resumed && !again && ['failed', 'needs-attention', 'not-reproduced', 'plan-proposed', 'needs-key'].includes(before.state);
    if (!settled) {
      // The plan of an earlier attempt waits for a yes, and this one makes its own.
      if (before.state === 'plan-proposed' || before.state === 'needs-key') await giveUp(d, before);
      const item = await d.queue.claim(id);
      if (!item) throw new Error(`Task ${id} is being worked on by another Gridbuild process`);
      // Only now: how the last attempt ended, still in the queue until here, must not pass for this one's.
      await writeState(attemptFile(d, id), { attempt: work.attempt, authors: task.authors });
      const onStart = (group: number) => appendFileSync(groupsFile(d, id), `${group}\n`);
      await d.activity.log('job.taken', { task: id, attempt: work.attempt, from: t.inCharge, resumed, fix: work.fix?.commit });
      await workTask({
        ...d, signal, host, spentElsewhere: work.spentElsewhere, inTeam: true,
        // Ctrl-C has its own order of stopping commands.
        exec: (cmd, args, o) => d.exec(cmd, args, { ...o, signal: lost, onStart }),
        agent: { ...d.agent, run: (job) => d.agent.run({ ...job, signal: lost, onStart }) },
        fixCommitted: async () => {
          try {
            held(await sendFix());
          } catch (err) {
            // It is sent again with the pull request.
            if (!(err instanceof Unreachable)) throw err;
            await d.activity.log('job.fix-not-saved', { task: id, error: message(err) });
          }
        },
      }, { ...item, task, planApproved: resumed ? item.planApproved : undefined });
    }
  } catch (err) {
    if (d.signal?.aborted) return id;
    await d.queue.add(task);
    await d.queue.fail(id, message(err));
  } finally {
    kept.stop();
  }

  // Ctrl-C: the claim stays. This machine goes on with the job if it is back in time.
  if (d.signal?.aborted) return id;
  if (signal.aborted) {
    // Another machine may have it by now, so it starts nothing here on its own.
    if ((await d.queue.list()).some((i) => i.task.id === id)) await d.queue.fail(id, LOST);
    await d.activity.log('job.lost', { task: id, attempt: work.attempt });
    return id;
  }
  const item = (await d.queue.list()).find((i) => i.task.id === id)!;
  if (item.state === 'needs-key') {
    // Maybe the list was out of reach when it was committed, and another machine may go on from here.
    try {
      if (((await readState(progressFile(d, id))) as Progress | undefined)?.fix) await sure(sendFix);
    } catch (err) {
      await d.activity.log('job.fix-not-saved', { task: id, error: message(err) });
    }
    await end('blocked', NEEDS_KEY, { ...keyMark(item.needsKey!.name), opened: openedAt(item.needsKey!.repo) });
  } else if (item.state !== 'done') await end(item.state === 'failed' ? 'failed' : 'blocked', item.error);
  return id;
}

/**
 * Gets this machine's files ready for the attempt: as they were when it is the same one, and otherwise from
 * nothing or from the saved fix. Returns whether it goes on from where it stopped.
 */
async function prepare(d: RunnerDeps, work: Work, again: boolean): Promise<boolean> {
  const { exec, config, activity } = d;
  const { repoDir, stateDir } = config;
  const id = work.task.id;
  const worktree = join(stateDir, 'worktrees', id);
  const there = existsSync(join(worktree, '.git'));
  if (there) await stopLeftovers(exec, worktree, new Set((await readFile(groupsFile(d, id), 'utf8').catch(() => '')).split('\n').filter(Boolean)));
  // Changes that were never committed may be half a fix, so that attempt starts over too. When the job stopped for a
  // person they may be that person's, so the runner leaves them alone and says so.
  if ((await savedAttempt(d, id)) === work.attempt && (again || !(there && (await hasChanges(exec, worktree))))) return true;

  const old = await setAside(exec, { repoDir, stateDir, taskId: id });
  if (old) await activity.log('job.set-aside', { task: id, as: old });
  // Filled in once the task is claimed here. Files from before there was a team have none.
  await writeState(attemptFile(d, id), {});
  if (work.fix) {
    const { bundle, summary, base, commit } = work.fix;
    const branch = `refs/heads/${branchFor(id)}`;
    try {
      const file = join(runDir(d, id), 'fix.bundle');
      await writeFile(file, Buffer.from(bundle, 'base64'));
      await git(exec, repoDir, ['fetch', file, `${branch}:${branch}`], 120_000);
      if ((await git(exec, repoDir, ['rev-parse', branch])) !== commit) throw new Error('The saved fix is not the commit it should be');
      await createWorktree(exec, { repoDir, stateDir, taskId: id, baseRef: base });
      // Only the fix is kept: every video and test is made again here.
      await writeState(progressFile(d, id), { phase: 'started', base, fix: commit, summary } as Progress);
    } catch (err) {
      await activity.log('job.fix-not-used', { task: id, error: message(err) });
      await setAside(exec, { repoDir, stateDir, taskId: id });
    }
  }
  return false;
}
