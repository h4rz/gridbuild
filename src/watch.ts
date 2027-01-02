// `gridbuild watch`: works the repo's labelled issues one at a time, and updates its own pull
// requests when a reviewer asks for changes. Each check costs no AI: it only reads GitHub and this
// Mac's process list, and the AI engineer starts only when there is work and the Mac is free.
//
// Several Macs can watch one repo. An issue is claimed by creating its branch, gridbuild/github-<n>,
// on GitHub: creating a branch that exists fails, so only one Mac gets each issue. Macs set up as a
// team with `gridbuild machines` share one list of jobs instead (see grid/).
import { basename, join } from 'node:path';
import { FIX_SCHEMA, fixPrompt, readRepoRules, readRepoSkills } from './agent/prompt.ts';
import { checkApprovals } from './approval.ts';
import { BLOCKED, connect, createLabels, FAILED, labels, watchedIssues, WORKING, type GitHub } from './backlog.ts';
import { checkBusy } from './busy.ts';
import { firstLine } from './exec.ts';
import { takeCharge } from './grid/charge.ts';
import { NO_JOB } from './grid/jobs.ts';
import type { Team } from './grid/team.ts';
import { lookForJob, ownTasks, takeJob, type Own } from './grid/work.ts';
import { JobCantStart, type Job } from './job.ts';
import { steeringCheck } from './github.ts';
import { hideSavedKeys, jobKeys, knowAllKeys, mayUseKeys, writeLog } from './app-keys.ts';
import { missingAppSettings } from './doctor.ts';
import { endedSignIn, resumeJobs, type Need } from './needs/jobs.ts';
import { watchNeeds } from './needs/needs.ts';
import { dropKeyed, hasKeys, refuseKeyInCommits } from './proof/keyed.ts';
import { makeReady, readyKeys } from './trial.ts';
import { everyProject, monthCapMessage, taskBudget, taskSpend } from './limits.ts';
import { installPackages } from './packages.ts';
import { prTitle, taskTrailer } from './pr/body.ts';
import { videoLink } from './proof/clip.ts';
import { recordPhase, runTests, agentEvent, stillBroken, testLine } from './proof/proof.ts';
import { openPrCap } from './public-repo.ts';
import { hideKeysInState, redact } from './redact.ts';
import { filmFix, fixNotSeen, publishVideos, stillPublished, runOnce, type Progress, type RunnerDeps } from './runner.ts';
import { noteWatch } from './queue.ts';
import { readState, writeState } from './state-file.ts';
import type { QueueItem, Task } from './types.ts';
import { baseCommit, branchFor, commitCode, createWorktree, discardChanges, git, hasChanges, head, isAt } from './worktree.ts';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Runs until Ctrl-C, or one step with `once`. With a `team`, the jobs come from its shared list. */
export async function watch(d: RunnerDeps, o: { once?: boolean; team?: Team; sleep?: (ms: number) => Promise<void>; /** Settled on the page for another project: its key is tried here, unless that one runs. */ elsewhere?: (need: Need) => Promise<void> } = {}): Promise<void> {
  if (d.config.github.fork) throw new Error('`gridbuild watch` works issues in a repo you can push to. From a fork, run `gridbuild once <issue>` for each issue.');
  if (d.dryRun) throw new Error('`gridbuild watch` claims issues on GitHub, so it has no dry run. Try `gridbuild once <issue> --dry-run`.');
  const github = await connect(d);
  await createLabels(github);
  const { label } = d.config.watch;
  // In a team a look costs GitHub next to nothing: the machine in charge keeps the list.
  const minutes = o.team ? 1 : d.config.watch.minutes;
  await d.activity.log('watch.started', { repo: github.repo, label, minutes });
  if (!o.once) noteWatch(d.config.stateDir);
  let poked = false;
  let wakeUp = () => {};
  const others: { need: Need; done: () => void }[] = [];
  // Settled on the page: look again now, not in a few minutes.
  const needs = watchNeeds({ exec: d.exec, config: d.config, log: (type, data) => d.activity.log(type, data), poke: (need) => new Promise<void>((done) => { if (need.at && need.at.stateDir !== d.config.stateDir) others.push({ need, done }); else done(); poked = true; wakeUp(); }) });
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => {
    if (poked) return done();
    const wake = () => { clearTimeout(timer); d.signal?.removeEventListener('abort', wake); done(); };
    const timer = setTimeout(wake, ms);
    wakeUp = wake;
    d.signal?.addEventListener('abort', wake, { once: true });
  }));
  const charge = o.team?.jobs && takeCharge(d, { ...o.team, jobs: o.team.jobs }, github);
  await charge?.ready;
  try {
    await look();
  } finally {
    await charge?.stop();
    await needs.close();
  }

  async function look(): Promise<void> {
    let last = '';
    while (!d.signal?.aborted) {
      let did: string;
      let finished = false;
      poked = false;
      // Never during a job: both would use the same simulator.
      for (const { need, done } of others.splice(0)) { try { await o.elsewhere?.(need); } finally { done(); } }
      try {
        did = await watchStep(d, github, o.team);
        const id = /^(?:worked|reviewed) (\S+)$/.exec(did)?.[1];
        finished = !!id && (await d.queue.list()).some((i) => i.task.id === id && i.state === 'done');
      } catch (err) {
        did = `error: ${message(err)}`;
      }
      // Waiting is logged once, not every few minutes.
      if (did !== last) await d.activity.log('watch.step', { did });
      last = did;
      // With `once` it is over before anyone could answer an alert.
      if (o.once || d.signal?.aborted) return;
      await needs.look().catch((err) => d.activity.log('needs.failed', { error: message(err) }));
      // More may be waiting, so look again now. Only after finished work: a done task isn't picked up
      // again and a review is handled once. Anything that failed waits, so it can't spend in a tight loop.
      if (finished) continue;
      await sleep(minutes * 60_000);
    }
  }
}

/** One look for work, and that work done. Returns what it did, such as "idle" or "worked github-5". */
export async function watchStep(d: RunnerDeps, github: GitHub, team?: Team): Promise<string> {
  let job: Job | undefined;
  try {
    // Taken only once there is work, so looking never keeps another project's job from starting.
    return await step(d, github, async () => { job ??= await d.startJob?.(); }, team);
  } catch (err) {
    if (err instanceof JobCantStart) return `waiting: ${err.message}`;
    throw err;
  } finally {
    await job?.release();
  }
}

/** `start` takes the machine. It comes before anything is claimed or changed. */
async function step(d: RunnerDeps, github: GitHub, start: () => Promise<void>, team?: Team): Promise<string> {
  // Also when this machine takes no work now: nobody should be asked about a job that went elsewhere.
  if (team) await ownTasks(d, team, github.repo);
  await hideSavedKeys(d.exec, d.config);
  const look = team && await lookForJob(d, team, github.repo);
  await checkApprovals(d);
  const capped = monthCapMessage(d.config, await everyProject(d.config, await d.activity.read()));
  if (capped) return `waiting: ${capped}`;
  const busy = await checkBusy(d.exec, d.config.watch.busy);
  if (busy) return `waiting: ${busy}`;
  const signIn = await endedSignIn(d.exec, d.config.agent);
  if (signIn) return `waiting: sign in to ${signIn.name} again with \`${signIn.command}\``;
  // Only a machine where the app opens with its keys takes its jobs.
  await resumeJobs(d); // told to go on without a key, it may be ready already
  const notReady = await makeReady({ ...d, locked: true, start });
  await resumeJobs(d);

  // This Mac's own unfinished tasks first: one stopped by Ctrl-C or a crash, or a plan just approved.
  // In a team the shared list decides about them, except what was started before there was a team.
  const own: Own[] = team ? await ownTasks(d, team, github.repo) : (await d.queue.list()).map((item) => ({ item }));
  const items = own.map((o) => o.item);
  /** One told to go on without a key may start where the app's other jobs can't. */
  const may = async (i: QueueItem) => !notReady || (!!i.skippedKeys && !await makeReady({ ...d, locked: true, start, skipped: i.skippedKeys }));
  let unfinished: QueueItem | undefined;
  for (const { item: i, job } of own) {
    if (!job && i.task.source === 'github' && !i.dryRun && (i.state === 'queued' || i.state === 'claimed') && await may(i)) { unfinished = i; break; }
  }
  if (!unfinished && notReady) {
    if (!team) return `waiting: ${notReady}`;
    const without: Own[] = [];
    for (const x of own) if (x.item.skippedKeys && await may(x.item)) without.push(x);
    return fromTeam({ own: without, look: look && without.some((x) => x.job?.state === 'working') ? look : { wait: notReady } });
  }
  if (unfinished) {
    await start();
    return `worked ${await work(d, github, unfinished.task)}`;
  }

  const review = await nextReview(d, github, items);
  if (review) {
    await start();
    return `reviewed ${await rework(d, github, review)}`;
  }

  if (look) return fromTeam({ own, look });

  const prCap = await openPrCap(d);
  if (prCap) return `waiting: ${prCap}`;
  const task = await claimNext(d, github, items, start);
  return task ? `worked ${await work(d, github, task)}` : 'idle';

  async function fromTeam(o: { own: Own[]; look: Awaited<ReturnType<typeof lookForJob>> }): Promise<string> {
    const did = await takeJob(d, team!, { ...o, repo: github.repo, start });
    return 'task' in did ? `worked ${did.task}` : did.wait === NO_JOB ? 'idle' : `waiting: ${did.wait}`;
  }
}

/** Claims the oldest open issue with the watch label that no one is working on. */
async function claimNext(d: RunnerDeps, github: GitHub, items: QueueItem[], start: () => Promise<void>): Promise<Task | undefined> {
  const { issues, free } = await watchedIssues(d, github);
  let base: string | undefined;
  for (const issue of issues) {
    const known = items.find((i) => i.task.id === `github-${issue.number}`);
    if (known?.state === 'done' || known?.state === 'plan-proposed' || known?.state === 'needs-key') continue;
    const task = await free(issue);
    if (!task) continue;
    base ??= await baseCommit(d.exec, d.config.repoDir, d.config.baseBranch, true);
    await start();
    const claim = await github.gh(['api', '-X', 'POST', `repos/${github.repo}/git/refs`, '-f', `ref=refs/heads/${branchFor(task.id)}`, '-f', `sha=${base}`]);
    if (claim.code !== 0) {
      // Another Mac claimed it first.
      if (/Reference already exists|HTTP 422/i.test(claim.stderr + claim.stdout)) continue;
      throw new Error(`Couldn't claim issue #${issue.number}: ${firstLine(claim.stderr || claim.stdout)}`);
    }
    await labels(github, task, [WORKING], []);
    await d.activity.log('watch.claimed', { task: task.id, branch: branchFor(task.id) });
    return task;
  }
  return undefined;
}

/** Works one claimed issue with `once`, then labels it by how that went. */
async function work(d: RunnerDeps, github: GitHub, task: Task): Promise<string> {
  let error: string | undefined;
  try {
    await runOnce(d, task.ref);
  } catch (err) {
    error = message(err);
  }
  // Ctrl-C: the claim stays, and this Mac resumes the task on its next start.
  if (d.signal?.aborted) return task.id;
  const item = (await d.queue.list()).find((i) => i.task.id === task.id);
  // Still a dry run's: this one stopped before it began, and no later look would pick it up.
  const state = item?.dryRun ? undefined : item?.state;
  if (state === 'done') {
    await labels(github, task, [], [WORKING]);
  } else if (state !== 'plan-proposed' && state !== 'needs-key' && state !== 'queued' && state !== 'claimed') {
    // It needs a person (not reproduced, a limit reached, changes left behind), or it failed:
    // give the issue back. A person removing the label lets a Mac try again.
    await releaseClaim(d, github, task);
    await labels(github, task, [state === 'not-reproduced' || state === 'needs-attention' ? BLOCKED : FAILED], [WORKING]);
    await d.activity.log('watch.released', { task: task.id, state, error });
  }
  return task.id;
}

/** Deletes the claim branch on GitHub, unless the fix was already pushed to it or it holds anyone's commits. */
async function releaseClaim(d: RunnerDeps, github: GitHub, task: Task): Promise<void> {
  let progress: Progress | undefined;
  try {
    progress = (await readState(join(d.config.stateDir, 'runs', task.id, 'progress.json'))) as Progress | undefined;
  } catch {
    // Unreadable: keep the branch.
    return;
  }
  if (progress?.phase === 'pushed' || progress?.phase === 'pr-opened') return;
  // Only a branch known to hold nothing beyond the base goes: someone may have pushed their own work to it.
  const ahead = await github.gh(['api', `repos/${github.repo}/compare/${d.config.baseBranch}...${branchFor(task.id)}`, '--jq', '.ahead_by']);
  if (ahead.code !== 0 || ahead.stdout.trim() !== '0') {
    await d.activity.log('watch.branch-kept', { task: task.id, branch: branchFor(task.id) });
    return;
  }
  await github.gh(['api', '-X', 'DELETE', `repos/${github.repo}/git/refs/heads/${branchFor(task.id)}`]);
}

interface Review {
  item: QueueItem;
  pr: { number: number; url: string };
  feedback: string;
  /** The newest review comment handled, and by whom. */
  at: string;
  by: string;
  round: number;
  /** Everyone whose words are in `feedback`. */
  from: string[];
}

/** How many times each pull request was updated after a review, and the newest review handled. */
type Reviewed = Record<string, { at: string; rounds: number; /** Someone without write access asked for a change, so no build of it gets the app's keys. */ noKeys: boolean }>;
const reviewedFile = (d: RunnerDeps) => join(d.config.stateDir, 'reviews.json');

interface GhReview {
  author?: { login?: string };
  state?: string;
  body?: string;
  submittedAt?: string;
}

/** A pull request this Mac opened, where someone with write access asked for changes it hasn't made yet. */
async function nextReview(d: RunnerDeps, github: GitHub, items: QueueItem[]): Promise<Review | undefined> {
  const prs = JSON.parse(await github.must(['pr', 'list', '--repo', github.repo, '--state', 'open', '--json', 'number,url,headRefName,reviewDecision,reviews', '--limit', '100'])) as
    { number: number; url: string; headRefName: string; reviewDecision?: string; reviews?: GhReview[] }[];
  const reviewed = ((await readState(reviewedFile(d))) as Reviewed | undefined) ?? {};
  for (const pr of prs) {
    if (pr.reviewDecision !== 'CHANGES_REQUESTED' || !pr.headRefName.startsWith('gridbuild/')) continue;
    // Only pull requests opened from this Mac: the task's worktree and videos are here. The number too, because
    // a fork can have a branch with the same name.
    const item = items.find((i) => i.state === 'done' && branchFor(i.task.id) === pr.headRefName && i.pr?.number === pr.number);
    if (!item) continue;
    const seen = reviewed[item.task.id] ?? { at: '', rounds: 0, noKeys: false };
    const fromSteerers = async <T extends { author?: { login?: string } }>(list: T[]) => {
      const keep: T[] = [];
      for (const x of list) if (await github.canSteer(x.author?.login ?? '')) keep.push(x);
      return keep;
    };
    const asks = await fromSteerers((pr.reviews ?? []).filter((r) => r.state === 'CHANGES_REQUESTED' && (r.submittedAt ?? '') > seen.at));
    if (!asks.length) continue;
    const latest = asks.reduce((a, b) => ((a.submittedAt ?? '') > (b.submittedAt ?? '') ? a : b));
    if (seen.rounds >= d.config.watch.reviewRounds) {
      // Said once per new review, then over to a person.
      reviewed[item.task.id] = { ...seen, at: latest.submittedAt ?? seen.at };
      await writeState(reviewedFile(d), reviewed);
      await github.gh(['pr', 'comment', String(pr.number), '--repo', github.repo, '--body', `Gridbuild has already updated this pull request ${seen.rounds} time${seen.rounds === 1 ? '' : 's'} after reviews (the limit is \`watch.reviewRounds\`), so the next changes are over to a person.`]);
      await d.activity.log('review.limit', { task: item.task.id, pr: pr.url, rounds: seen.rounds });
      continue;
    }
    const comments = JSON.parse(await github.must(['api', `repos/${github.repo}/pulls/${pr.number}/comments?per_page=100`])) as
      { user?: { login?: string }; body?: string; path?: string; line?: number; created_at?: string }[];
    const inline = await fromSteerers(comments.filter((c) => (c.created_at ?? '') > seen.at && c.body?.trim()).map((c) => ({ ...c, author: c.user })));
    const said = await fromSteerers((pr.reviews ?? []).filter((r) => (r.submittedAt ?? '') > seen.at && r.body?.trim()));
    const feedback = [
      ...said.map((r) => ({ at: r.submittedAt ?? '', text: `${r.author?.login}: ${r.body!.trim()}` })),
      ...inline.map((c) => ({ at: c.created_at ?? '', text: `${c.author?.login} on ${c.path}${c.line ? `:${c.line}` : ''}: ${c.body!.trim()}` })),
    ].sort((a, b) => a.at.localeCompare(b.at)).map((f) => f.text).join('\n\n');
    return { item, pr, feedback: feedback || `${latest.author?.login} asked for changes without saying which.`, at: latest.submittedAt ?? '', by: latest.author?.login ?? 'a reviewer', round: seen.rounds + 1, from: [...new Set([latest, ...said, ...inline].map((x) => x.author?.login ?? ''))] };
  }
  return undefined;
}

/** Makes the changes a review asked for on the same branch, tests and films them, pushes, and says what changed on the pull request. */
async function rework(d: RunnerDeps, github: GitHub, r: Review): Promise<string> {
  const { config, exec, activity } = d;
  const task = r.item.task;
  const runDir = join(config.stateDir, 'runs', task.id);
  const outDir = join(runDir, 'proof', `review-${r.round}`);
  // Counted before the work, so a crash can't loop on the same review.
  const reviewed = ((await readState(reviewedFile(d))) as Reviewed | undefined) ?? {};
  // Write access itself: `approval.allowedUsers` may ask for changes, but not use the app's keys. What one of them asked
  // for stays in the code, so it counts for later rounds too.
  const writes = steeringCheck(exec, async () => github.repo);
  // From before this was noted, nobody knows who asked.
  const before = reviewed[task.id];
  const noKeys = (!!before?.rounds && before.noKeys !== false) || !(await Promise.all(r.from.map(writes))).every(Boolean);
  reviewed[task.id] = { at: r.at, rounds: r.round, noKeys };
  await writeState(reviewedFile(d), reviewed);
  await activity.log('review.started', { task: task.id, pr: r.pr.url, by: r.by, round: r.round });
  try {
    const progress = hideKeysInState((await readState(join(runDir, 'progress.json'))) as Progress | undefined);
    if (!progress) throw new Error(`No progress file for ${task.id}`);
    const wt = await createWorktree(exec, { repoDir: config.repoDir, stateDir: config.stateDir, taskId: task.id, baseRef: progress.base });
    if (await hasChanges(exec, wt.path)) throw new Error(`${wt.path} has uncommitted changes`);
    // Someone may have pushed to the branch since: start from what's on GitHub.
    if ((await exec('git', ['remote', 'get-url', 'origin'], { cwd: wt.path, timeoutMs: 15_000 })).code === 0) {
      await git(exec, wt.path, ['fetch', 'origin', wt.branch], 300_000);
      await git(exec, wt.path, ['merge', '--ff-only', 'FETCH_HEAD']);
    }
    const budget = taskBudget({ config, agent: d.agent, activity, taskId: task.id, spent: taskSpend(await activity.read(), task.id) });
    const capHit = budget.hit();
    if (capHit) throw new Error(capHit);
    await installPackages(d, { task: task.id, dir: wt.path });
    // Nothing the install left behind may reach the fix.
    await discardChanges(exec, wt.path);
    const refuseKeys = () => refuseKeyInCommits(exec, { worktree: wt.path, base: progress.base, runDir });
    const prompt = fixPrompt({ task, rules: await readRepoRules(wt.path), skills: await readRepoSkills(wt.path), lessons: await d.lessons.read(wt.path), test: config.test, branch: wt.branch, review: r.feedback });
    await activity.log('agent.started', { task: task.id, step: 'review', agent: d.agent.name });
    const result = await budget.agent.run({ prompt, cwd: wt.path, timeoutMs: config.agent.minutes * 60_000, schema: FIX_SCHEMA, keyedApp: true });
    await activity.log('agent.finished', agentEvent(task.id, 'review', result));
    await refuseKeys(); // it may have made a commit itself
    await writeLog(exec, join(runDir, `review-${r.round}.txt`), result.text || result.error || '');
    if (!result.ok) throw new Error(result.error ?? 'The AI engineer stopped without finishing');
    if (!(await commitCode(exec, wt.path, `Address review on ${prTitle(task)}\n\n${taskTrailer(task.id, config.pr.attribution)}`))) {
      throw new Error(`The AI engineer made no changes. It said: ${firstLine(result.text) || '(nothing)'}`);
    }
    await refuseKeys();
    await discardChanges(exec, wt.path);
    const fix = await head(exec, wt.path);
    const allowed = async () => !noKeys && await mayUseKeys(d.sources, task);
    const keys = await readyKeys(d, async () => jobKeys({ exec, config, names: await missingAppSettings(exec, wt.path, config), allowed, skipped: r.item.skippedKeys }));
    if (keys) await activity.log('keys.checked', { task: task.id, given: Object.keys(keys.values).length, refused: keys.refused });
    // No one is asked for a key here: the pull request is open, and the comment says what wasn't filmed.
    const ctx = { ...d, agent: budget.agent, keys: keys && { ...keys, skipped: keys.names }, workdir: hasKeys({ keys }) ? wt.path : undefined };
    // Again only if the change needs other packages.
    if (config.test) await installPackages(ctx, { task: task.id, dir: wt.path });
    const tests = await runTests(ctx, { worktree: wt.path, outDir });
    const after = await filmFix(ctx, { task, worktree: wt.path, base: progress.base, doubt: fixNotSeen }, (worktree) => recordPhase(ctx, { task, worktree, outDir, phase: 'after' }));
    await refuseKeys();
    if (!(await isAt(exec, wt.path, wt.branch, fix))) throw new Error(`${wt.branch} is not at the commit that was tested and filmed, so it was not published`);
    await d.host.push({ branch: wt.branch, worktree: wt.path });
    const links = await publishVideos(d, `${task.id}-review-${r.round}`, after.videos.map((v) => v.file));
    const data = (result.data && typeof result.data === 'object' ? result.data : {}) as { changed?: unknown };
    const changed = typeof data.changed === 'string' && data.changed.trim() ? data.changed.trim() : firstLine(result.text);
    const videos = after.videos.filter((v) => links[basename(v.file)]).flatMap((v) => [
      ...(stillBroken(v) ? ['The problem still happens in this one:'] : v.attempt ? ['Only an attempt, it doesn\'t show the change:'] : []),
      videoLink(basename(v.file), links[basename(v.file)]),
    ]);
    await stillPublished(d, wt, fix);
    await knowAllKeys(exec);
    const comment = redact([
      `Updated after the review from @${r.by}.`,
      changed,
      tests ? `Tests: ${testLine(tests)}` : 'Tests: not run (no test command).',
      videos.length ? `After the change:\n\n${videos.join('\n\n')}` : '',
      after.notChecked.map((n) => `- NOT CHECKED: ${n}`).join('\n'),
    ].filter(Boolean).join('\n\n'));
    await github.must(['pr', 'comment', String(r.pr.number), '--repo', github.repo, '--body', comment]);
    await activity.log('review.done', { task: task.id, pr: r.pr.url, round: r.round });
  } catch (err) {
    if (d.signal?.aborted) return task.id;
    await activity.log('review.failed', { task: task.id, pr: r.pr.url, round: r.round, error: message(err) });
    await github.gh(['pr', 'comment', String(r.pr.number), '--repo', github.repo, '--body', `Gridbuild tried to make the changes @${r.by} asked for, but stopped. Over to a person for this one.`]);
    return `${task.id}, but stopped`;
  } finally {
    await dropKeyed(d, task.id);
  }
  return task.id;
}
