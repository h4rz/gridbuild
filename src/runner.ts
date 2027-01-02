// The runner: one task end to end (worktree, before video, plan, fix, tests, after video, PR).
// Every step goes to the activity log. Each task's progress is saved after every phase, so a
// restart resumes where it stopped.
import { verifyRegression, regressionCheck, parseRegression, restoreRegression } from './proof/regression.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { FIX_SCHEMA, fixPrompt, PLAN_SCHEMA, planPrompt, PR_SCHEMA, prPrompt, readPrTemplate, readRepoRules, readRepoSkills, type FixDevice, type FixSummary, type Plan } from './agent/prompt.ts';
import { checkApprovals, waitingMessage } from './approval.ts';
import type { Config } from './config.ts';
import { atStop, firstLine, type Exec } from './exec.ts';
import type { Job } from './job.ts';
import { addSpend, everyProject, monthCapMessage, NO_SPEND, SpendingCapHit, taskBudget, taskSpend, type Spend, type TaskBudget } from './limits.ts';
import { DEFAULT_PR_TEMPLATE, fillPrBody, prBody, prFacts, prTitle, taskTrailer, type BodyInput } from './pr/body.ts';
import type { PrHost } from './pr/host.ts';
import { AI_LABEL, openPrCap, TaskTimeLimit, taskClock } from './public-repo.ts';
import { checkDevices, checkVideos, fixChecks, type Check } from './proof/checks.ts';
import { toClip, videoLink } from './proof/clip.ts';
import { deviceSession, devicesEnv, endDeviceSession, endLeftoverDeviceSessions, NO_DEVICE_TOOLS, startDeviceSession, type DeviceTools } from './devices/tools.ts';
import { agentEvent, deviceEnv, recordPhase, runTests, type TestResult, type Video } from './proof/proof.ts';
import { installPackages } from './packages.ts';
import { hideSavedKeys, jobKeys, jobWaits, knowAllKeys, mayUseKeys, writeLog, type JobKeys } from './app-keys.ts';
import { missingAppSettings } from './doctor.ts';
import { keyCame, keyMessage, resumeJobs } from './needs/jobs.ts';
import { makeReady, readyKeys } from './trial.ts';
import { dropKeyed, hasKeys, keyedCheckout, NeedsKey, refuseKeyInCommits, withBuilds } from './proof/keyed.ts';
import { cut, hideKeysInState, redact } from './redact.ts';
import { readState, writeState } from './state-file.ts';
import type { Activity, Agent, AgentResult, DeviceProvider, Lessons, PullRequest, Queue, QueueItem, Source, Task } from './types.ts';
import { baseCommit, commitCode, createDetachedWorktree, createWorktree, discardChanges, dropBuild, dropChanges, git, hasChanges, head, isAt, isPristine, onlyCodeChanged, removeDetachedWorktree, stopServers, type Worktree } from './worktree.ts';

export interface RunnerDeps {
  config: Config;
  exec: Exec;
  queue: Queue;
  activity: Activity;
  lessons: Lessons;
  agent: Agent;
  devices: DeviceProvider[];
  /** The devices in `proof.devices`, each filmed after the fix. */
  deviceChecks?: DeviceProvider[];
  /** agent-device and Argent, when installed; the filming prompt gives each its job. */
  deviceTools?: DeviceTools;
  host: PrHost;
  /** Where tasks come from: GitHub issues. */
  sources: Source[];
  dryRun: boolean;
  /** The keys this job's builds get, and the folder its AI engineer works in. */
  keys?: JobKeys;
  workdir?: string;
  /** Takes this machine for one job. Throws JobCantStart when it is taken or has no room. `once` and `check` run inside one; `watch` takes one for each piece of work. */
  startJob?: () => Promise<Job>;
  /** What other machines have spent on the task. */
  spentElsewhere?: Spend;
  /** The job is from a team's list, so a machine that has the key it needs can go on with it. */
  inTeam?: boolean;
  /** Called each time a fix is committed and saved in the task's progress. */
  fixCommitted?: () => Promise<void>;
  /** Aborted on Ctrl-C. Work stops without failing the task, and resumes on the next start. */
  signal?: AbortSignal;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function asFixSummary(data: unknown, text: string): FixSummary {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  return {
    regression: parseRegression(d.regression),
    wrong: str(d.wrong),
    changed: str(d.changed) || cut(text.trim(), 2000),
    tested: str(d.tested),
    notChecked: Array.isArray(d.notChecked) ? d.notChecked.filter((n): n is string => typeof n === 'string') : [],
  };
}

/** The phases of a task, in order. The last one finished is saved in the task's progress.json. */
const PHASES = ['started', 'filmed-before', 'planned', 'fixed', 'tested', 'filmed-after', 'checked-devices', 'pushed', 'pr-opened'] as const;
type Phase = (typeof PHASES)[number];

interface Filmed {
  videos: Video[];
  notChecked: string[];
  /** Platforms whose app build failed. */
  buildFailed?: string[];
  /** The build changed a lockfile, since put back. */
  lockChanged?: boolean;
}

/** The plan made before fixing. `needsApproval`: bigger than `plan.threshold`, so a person approves it first. */
export interface PlanRecord extends Plan {
  at: string;
  needsApproval: boolean;
  posted?: boolean;
}

export interface Progress {
  phase: Phase;
  /** The commit the task branch starts from. */
  base: string;
  fix?: string;
  summary?: FixSummary;
  /** Set while the before video is made in the task's worktree. Still set later: Gridbuild was killed then, and no build may go on from that one. */
  filmingBefore?: true;
  before?: Filmed;
  plan?: PlanRecord;
  tests?: TestResult;
  regression?: Check;
  after?: Filmed;
  /** The after video came from a clean checkout, so the device checks must too. */
  cleanBuild?: boolean;
  /** How many times the AI engineer tried again after the after video showed the fix not working. */
  retries?: number;
  /** The after-state on each device in `proof.devices`. */
  deviceChecks?: Check[];
  links?: Record<string, string>;
  pr?: PullRequest;
}

class Stopped extends Error {}

/**
 * Runs a step that builds, tests, films or edits in `dir`, which has no changes when it starts: so all it finds there
 * after the step, or after Ctrl-C cut it short, came from the step, and `tidy` may throw it away. On a resume nobody
 * can tell any more, so there nothing is.
 */
async function tidied<T>(d: RunnerDeps, tidy: (exec: Exec) => Promise<void>, step: () => Promise<T>): Promise<T> {
  // `shutdown` waits for it, once the commands that could still write there are gone.
  const undo = atStop(() => tidy((cmd, args, o) => d.exec(cmd, args, { ...o, whileStopping: true })));
  try {
    return await step();
  } finally {
    await undo();
  }
}

/** A new fix commit. Everything that was tested, filmed or uploaded shows an older one, so none of it is kept. */
function newFix(p: Progress, fix: string, summary?: FixSummary): void {
  for (const key of ['tests', 'regression', 'after', 'cleanBuild', 'deviceChecks', 'links'] as const) delete p[key];
  Object.assign(p, { fix, summary, phase: 'fixed' });
}

const films = (d: RunnerDeps) => d.devices.some((x) => d.config.proof[x.platform] && !x.unsupported);

/**
 * Films the app before the fix. The task's worktree is still the base commit, so it is filmed there and the
 * builds after the fix only redo what changed. A worktree with anything else in it is left alone.
 */
async function filmBefore(d: RunnerDeps, task: Task, wt: Worktree, p: Progress, persist: () => Promise<void>, runDir: string): Promise<Filmed> {
  const { exec, config } = d;
  const film = (worktree: string) => recordPhase(d, { task, worktree, outDir: join(runDir, 'proof'), phase: 'before' });
  if (!films(d)) return film(wt.path);
  if (hasKeys(d)) {
    const before = await film(await keyedCheckout(d, task.id, p.base));
    // The fix builds on this one, so only when it went well.
    if (before.buildFailed || before.lockChanged) await dropKeyed(d, task.id);
    return before;
  }
  /** A new checkout of the base, dropping all the build left. */
  const startOver = async () => {
    await git(exec, wt.path, ['reset', '--hard', '-q', p.base]);
    await removeDetachedWorktree(exec, config.repoDir, wt.path);
    await createWorktree(exec, { repoDir: config.repoDir, stateDir: config.stateDir, taskId: task.id, baseRef: p.base });
  };
  const atBase = async () => (await head(exec, wt.path)) === p.base;

  if (p.filmingBefore || !(await atBase()) || !(await isPristine(exec, wt.path))) {
    const path = join(config.stateDir, 'before', task.id);
    await createDetachedWorktree(exec, { repoDir: config.repoDir, path, commit: p.base });
    try {
      return await film(path);
    } finally {
      await removeDetachedWorktree(exec, config.repoDir, path);
    }
  }
  p.filmingBefore = true;
  await persist();
  const before = await tidied(d, async (late) => {
    if (!d.signal?.aborted) return;
    await dropBuild(late, wt.path);
    delete p.filmingBefore;
    await persist();
  }, () => film(wt.path)).catch(async (err) => {
    // It starts again from here with the key, in another folder: nothing of this build may look like a fix.
    if (err instanceof NeedsKey) { await stopServers(exec, wt.path); await startOver(); delete p.filmingBefore; await persist(); }
    throw err;
  });
  if (d.signal?.aborted) throw new Stopped();
  await stopServers(exec, wt.path);
  // The build is kept only for a fix to build on, and only when it left the checkout as it was.
  if (before.buildFailed || before.lockChanged || notReproduced(before) || !(await atBase()) || (await hasChanges(exec, wt.path))) {
    await startOver();
  }
  delete p.filmingBefore;
  await persist();
  return before;
}

/** The app didn't build, or the fix wasn't seen: a build on top of an older one could be why. */
export const fixNotSeen = (f: Filmed) => !!f.buildFailed || f.videos.some((v) => v.attempt);

/**
 * Films committed work: in the task's worktree when a build there is sure to show it, else in a clean
 * checkout, where the app is built from nothing. The video must never show the old app, so when `doubt`
 * says the fix wasn't seen in the task's worktree, a clean build has the last word.
 * `clean` skips the task's worktree. `keep` leaves a good clean checkout for the next call, and `reuse` takes it.
 */
export async function filmFix<T>(
  d: RunnerDeps,
  o: { task: Task; worktree: string; base: string; clean?: boolean; keep?: () => boolean; reuse?: boolean; doubt?: (filmed: T) => boolean },
  film: (worktree: string) => Promise<T>,
): Promise<T> {
  const { exec, config } = d;
  if (!films(d)) return film(o.worktree);
  if (hasKeys(d)) {
    const commit = await head(exec, o.worktree);
    const inClosed = async (fresh?: boolean) => {
      const path = await keyedCheckout(d, o.task.id, commit, fresh);
      const filmed = await film(path);
      if (!d.signal?.aborted && (await head(exec, path)) !== commit) throw new Error(`The closed checkout moved to another commit while ${commit.slice(0, 12)} was filmed there, so that proof was dropped. Run it again to film it again.`);
      return filmed;
    };
    const filmed = await inClosed(o.clean && !o.reuse);
    if (d.signal?.aborted || !o.doubt?.(filmed)) return filmed;
    await d.activity.log('proof.clean-build', { task: o.task.id, reason: 'the fix was not seen in a build on top of an older one' });
    return inClosed(true);
  }
  await stopServers(exec, o.worktree);
  if (!o.clean && (await onlyCodeChanged(exec, o.worktree, o.base))) {
    const filmed = await film(o.worktree);
    if (d.signal?.aborted || !o.doubt?.(filmed)) return filmed;
    await d.activity.log('proof.clean-build', { task: o.task.id, reason: 'the fix was not seen in a build on top of an older one' });
    await stopServers(exec, o.worktree);
  }
  const path = join(config.stateDir, 'after', o.task.id);
  const commit = await head(exec, o.worktree);
  const ready = o.reuse && existsSync(join(path, '.git')) && (await head(exec, path)) === commit && !(await hasChanges(exec, path));
  if (!ready) await createDetachedWorktree(exec, { repoDir: config.repoDir, path, commit });
  let kept = false;
  try {
    const filmed = await film(path);
    // Checking the task's worktree says nothing about this one.
    if (!d.signal?.aborted && (await head(exec, path)) !== commit) {
      throw new Error(`The clean checkout moved to another commit while ${commit.slice(0, 12)} was filmed there, so that proof was dropped. Run it again to film it again.`);
    }
    kept = !!o.keep?.() && !d.signal?.aborted && !o.doubt?.(filmed);
    return filmed;
  } finally {
    // Ctrl-C: a checkout that was already built is still good for the resume.
    if (!kept && !(ready && d.signal?.aborted)) await removeDetachedWorktree(exec, config.repoDir, path);
  }
}

/**
 * The devices the AI engineer can build the app on and check its fix with while it works. A device that
 * won't start is left out: the after video still tries it.
 */
async function fixDevices(d: RunnerDeps, task: Task, step: string, worktree: string): Promise<FixDevice[]> {
  const devices: FixDevice[] = [];
  for (const device of d.devices) {
    const setup = d.config.proof[device.platform];
    if (!setup || device.unsupported) continue;
    try {
      const id = await device.prepare();
      const { session, problem } = await startDeviceSession(d.exec, d.deviceTools ?? NO_DEVICE_TOOLS, {
        stateDir: d.config.stateDir, name: deviceSession(basename(d.config.stateDir), task.id, `${step}-${device.platform}`), platform: device.platform, deviceId: id,
      });
      if (problem) await d.activity.log('device.tools', { task: task.id, step, problem });
      devices.push({ name: device.name, platform: device.platform, id, run: setup.run, env: await deviceEnv(d.config, device, id, worktree), session });
    } catch (err) {
      await d.activity.log('device.skipped', { task: task.id, step, reason: (err as Error).message });
    }
  }
  return devices;
}

/** Lets the AI engineer fix the task. An app that needs keys is built by Gridbuild, each time it asks. */
async function fixOn(d: RunnerDeps, o: { task: Task; worktree: string; runDir: string; devices: FixDevice[] }, work: (devices: FixDevice[]) => Promise<AgentResult>): Promise<AgentResult> {
  if (!hasKeys(d) || !o.devices.length) return work(o.devices);
  const devices = o.devices.map((x) => ({ device: d.devices.find((y) => y.platform === x.platform)!, id: x.id, run: x.run }));
  return withBuilds(d, { task: o.task.id, worktree: o.worktree, runDir: o.runDir, devices }, (ask) => work(o.devices.map((x) => ({ ...x, ask: ask[x.platform], env: {} }))));
}

/** No device reproduced the problem, and at least one said so plainly. A failed build or recording proves nothing either way. */
function notReproduced(before: Filmed): boolean {
  const tried = before.videos.filter((v) => v.reproduced !== undefined);
  return tried.length > 0 && !before.videos.some((v) => v.reproduced === true || (!v.attempt && v.reproduced === undefined));
}

/** Asks the AI engineer for a plan and a size estimate, without changing any files. */
async function makePlan(d: RunnerDeps, task: Task, worktree: string, runDir: string, timeoutMs = d.config.agent.minutes * 60_000): Promise<PlanRecord> {
  const prompt = planPrompt({ task, rules: await readRepoRules(worktree), lessons: await d.lessons.read(worktree), skills: await readRepoSkills(worktree) });
  const dirty = await hasChanges(d.exec, worktree);
  await d.activity.log('agent.started', { task: task.id, step: 'plan', agent: d.agent.name });
  const result = await d.agent.run({ prompt, cwd: worktree, timeoutMs, schema: PLAN_SCHEMA, model: d.config.agent.models.plan, keyedApp: true });
  await writeLog(d.exec, join(runDir, 'plan.txt'), result.text || result.error || '');
  await d.activity.log('agent.finished', agentEvent(task.id, 'plan', result));
  // Planning must never change the code. Changes from before it are someone's work: the fix step stops for those.
  if (!dirty) await discardChanges(d.exec, worktree);
  if (d.signal?.aborted) throw new Stopped();
  if (!result.ok) throw new Error(result.error ?? 'The AI engineer stopped before finishing the plan');
  const data = (result.data && typeof result.data === 'object' ? result.data : {}) as Record<string, unknown>;
  const lines = Number(data.estimatedLines);
  if (!Number.isFinite(lines) || lines < 0) throw new Error('The AI engineer gave no size estimate for the plan');
  const plan: PlanRecord = {
    plan: typeof data.plan === 'string' && data.plan.trim() ? data.plan.trim() : cut(result.text.trim(), 4000),
    files: Array.isArray(data.files) ? data.files.filter((f): f is string => typeof f === 'string') : [],
    estimatedLines: Math.round(lines),
    at: new Date().toISOString(),
    needsApproval: lines > d.config.plan.threshold,
  };
  await d.activity.log('plan.made', { task: task.id, estimatedLines: plan.estimatedLines, threshold: d.config.plan.threshold, needsApproval: plan.needsApproval });
  return plan;
}

function planNote(d: RunnerDeps, task: Task, plan: PlanRecord): string {
  const canApproveThere = !!d.sources.find((s) => s.name === task.source)?.approval;
  return [
    `Gridbuild planned this before writing any code. It looks bigger than usual (about ${plan.estimatedLines} lines changed; the limit is ${d.config.plan.threshold}), so it is waiting for a go-ahead.`,
    `Plan:\n${plan.plan}`,
    plan.files.length ? `Files: ${plan.files.join(', ')}` : '',
    `To go ahead, ${canApproveThere ? `someone with write access adds the \`${d.config.approval.label}\` label or replies \`approve\`, or ` : ''}run \`gridbuild approve ${task.id}\` on the machine running Gridbuild.`,
  ].filter(Boolean).join('\n\n');
}

/**
 * The AI engineer fills in the repo's pull request template (Gridbuild's own when there is none) from what
 * happened, and Gridbuild puts in the proof. Undefined when that fails: Gridbuild then writes its own body.
 */
async function writePullRequest(d: RunnerDeps, worktree: string, input: BodyInput): Promise<{ title: string; body: string } | undefined> {
  const { task } = input;
  const models = d.config.agent.models;
  const agent = `${d.agent.name === 'codex' ? 'Codex CLI' : 'Claude Code'}${models.plan || models.write ? ` (${[...new Set([models.plan, models.write].filter(Boolean))].join(', ')})` : ''}`;
  try {
    const prompt = prPrompt({ task, rules: await readRepoRules(worktree), template: await readPrTemplate(worktree), defaultTemplate: DEFAULT_PR_TEMPLATE, facts: prFacts({ ...input, agent }) });
    await d.activity.log('agent.started', { task: task.id, step: 'write-pr', agent: d.agent.name });
    const result = await d.agent.run({ prompt, cwd: worktree, timeoutMs: 10 * 60_000, schema: PR_SCHEMA, keyedApp: true });
    await d.activity.log('agent.finished', agentEvent(task.id, 'write-pr', result));
    const data = (result.data && typeof result.data === 'object' ? result.data : {}) as { title?: unknown; body?: unknown };
    const body = result.ok && typeof data.body === 'string' ? fillPrBody(data.body, input) : undefined;
    if (!body) return undefined;
    const title = typeof data.title === 'string' && data.title.trim() ? cut(data.title.trim().replace(/\s+/g, ' '), 120) : prTitle(task);
    return { title, body: redact(body) };
  } catch (err) {
    await d.activity.log('pr.write-failed', { task: task.id, error: message(err) });
    return undefined;
  }
}

/** Uploading the videos and writing take minutes, and someone may push in between: the proof isn't about their commit. */
export async function stillPublished(d: RunnerDeps, wt: Worktree, commit: string | undefined): Promise<void> {
  if (!d.host.head || (await d.host.head({ branch: wt.branch, worktree: wt.path })) === commit) return;
  throw new Error(`${wt.branch} on GitHub is no longer at the commit that was tested and filmed (${commit?.slice(0, 12)}), so nothing was written on GitHub about it. Merge that branch into this machine's copy (${wt.path}), then run Gridbuild again to test and film it.`);
}

/**
 * Publishes a short version of each video; the full videos stay on this machine.
 * Returns video file name -> link. A video ffmpeg can't convert gets no link.
 */
export async function publishVideos(d: RunnerDeps, taskId: string, videos: string[]): Promise<Record<string, string>> {
  const clips: [string, string][] = [];
  for (const video of videos) {
    try {
      clips.push([basename(video), await toClip(d.exec, video)]);
    } catch (err) {
      await d.activity.log('proof.clip-failed', { task: taskId, file: video, error: message(err) });
    }
  }
  if (!clips.length) return {};
  const links = await d.host.publishProof(taskId, clips.map(([, clip]) => clip));
  return Object.fromEntries(clips.flatMap(([name, clip]) => (links[basename(clip)] ? [[name, links[basename(clip)]]] : [])));
}

async function notReproducedNote(d: RunnerDeps, task: Task, before: Filmed): Promise<string> {
  const tried = before.videos.filter((v) => v.reproduced === false || v.attempt);
  let links: Record<string, string> = {};
  try {
    links = await publishVideos(d, task.id, tried.map((v) => v.file));
  } catch (err) {
    await d.activity.log('proof.publish-failed', { task: task.id, error: message(err) });
  }
  const lines = tried.map((v) => {
    const device = d.devices.find((x) => x.platform === v.platform)?.name ?? v.platform;
    const link = links[basename(v.file)];
    const end = (text: string) => text.trim().replace(/[.\s]+$/, '');
    return [
      `- ${device}: ${v.steps?.length ? v.steps.map(end).join('; ') : 'opened the app and followed the task'}.`,
      v.reason ? ` What happened: ${end(v.reason)}.` : '',
      link ? `\n\n  ${videoLink(basename(v.file), link)}` : '',
    ].join('');
  });
  return [
    'Gridbuild could not reproduce this, so it did not try a fix or open a pull request.',
    `What it tried:\n${lines.join('\n')}`,
    `If it still happens, add the exact steps (and the device or app version) here, then run \`gridbuild once ${task.id}\` to try again.`,
  ].join('\n\n');
}

/** Works one claimed task end to end, resuming from its last finished phase. Returns the PR, or undefined. */
export async function workTask(d: RunnerDeps, item: QueueItem): Promise<PullRequest | undefined> {
  const { config, exec, activity } = d;
  const task = item.task;
  const runDir = join(config.stateDir, 'runs', task.id);
  const proofDir = join(runDir, 'proof');
  const progressFile = join(runDir, 'progress.json');
  await mkdir(runDir, { recursive: true });
  // Every AI engineer run in this task counts against `limits.perTaskUsd`.
  const budget: TaskBudget = taskBudget({ config, agent: d.agent, activity, taskId: task.id, spent: addSpend(taskSpend(await activity.read(), task.id), d.spentElsewhere ?? NO_SPEND) });
  d = { ...d, agent: budget.agent };
  // On a public repo, one run of a task has a time limit too, checked between steps.
  const clock = taskClock(config);
  const timeHit = () => clock?.hit();
  /** A step's own limit, cut to the time the task has left. */
  const stepMs = (extraMs = 0) => Math.min(config.agent.minutes * 60_000 + extraMs, Math.max(clock?.remainingMs() ?? Infinity, 1000));
  /** A fix step that builds the app on the devices gets the build time on top. */
  const fixMs = (devices: FixDevice[]) => stepMs(devices.length ? config.proof.buildMinutes * 60_000 : 0);
  const endSessions = (devices: FixDevice[], step: string) => Promise.all(devices.map((x) => endDeviceSession(exec, d.deviceTools ?? NO_DEVICE_TOOLS, x.session, { activity, task: task.id, step: `${step}-${x.platform}` })));
  const agentDevices = (devices: FixDevice[]) => (d.deviceTools?.agentDevice ? devicesEnv(devices) : {});

  /**
   * A note a person needs to read, posted on the issue. A dry run keeps it in the run folder instead,
   * and so does a fork: nothing is posted on someone else's issue on your behalf.
   */
  const report = async (text: string) => {
    const source = d.sources.find((s) => s.name === task.source);
    try {
      await knowAllKeys(exec);
      if (d.dryRun || config.github.fork) {
        const file = join(runDir, 'issue-note.md');
        await writeFile(file, redact(text) + '\n');
        if (!d.dryRun) await activity.log('note.saved', { task: task.id, file });
      } else if (source?.report) await source.report(task, redact(text));
    } catch (err) {
      await activity.log('report.failed', { task: task.id, error: message(err) });
    }
  };

  let saved: Progress | null = null;
  let unreadable: string | undefined;
  try {
    saved = hideKeysInState((await readState(progressFile)) as Progress | undefined) ?? null;
  } catch (err) {
    unreadable = message(err);
  }
  await activity.log('task.claimed', { task: task.id, title: task.title, attempt: item.attempts, resumeFrom: saved?.phase });
  const leftover = await endLeftoverDeviceSessions(exec, d.deviceTools ?? NO_DEVICE_TOOLS, config.stateDir, basename(config.stateDir), task.id);
  if (leftover.length) await activity.log('device.tools', { task: task.id, ended: leftover.join(', ') });
  try {
    // A damaged progress file: never guess where the task was.
    if (unreadable) throw new Error(`Can't tell where this task stopped: ${unreadable}`);
    if (budget.hit()) throw new SpendingCapHit();
    const p: Progress = saved ?? { phase: 'started', base: await baseCommit(exec, config.repoDir, config.baseBranch, !d.dryRun, config.github.fork?.remote) };
    const finished = (phase: Phase) => PHASES.indexOf(p.phase) >= PHASES.indexOf(phase);
    const persist = () => writeState(progressFile, hideKeysInState(p));
    const save = async (phase: Phase, update: Partial<Progress> = {}) => {
      // A phase cut short by Ctrl-C, or by the task's spending limit, is never recorded as finished.
      if (d.signal?.aborted) throw new Stopped();
      if (budget.hit()) throw new SpendingCapHit();
      if (timeHit()) throw new TaskTimeLimit();
      Object.assign(p, update, { phase });
      await persist();
    };

    const wt = await createWorktree(exec, { repoDir: config.repoDir, stateDir: config.stateDir, taskId: task.id, baseRef: p.base });
    await activity.log('worktree.ready', { task: task.id, branch: wt.branch, path: wt.path, base: p.base });
    if (!saved) await save('started');

    // A dry run starts from the local branch, which may have commits GitHub doesn't. Going on for real would publish those too.
    if (saved && !d.dryRun) {
      const published = await baseCommit(exec, config.repoDir, config.baseBranch, true, config.github.fork?.remote);
      if ((await exec('git', ['merge-base', '--is-ancestor', p.base, published], { cwd: config.repoDir, timeoutMs: 30_000 })).code !== 0) {
        throw new Error(`This task starts from commits that ${config.baseBranch} on GitHub doesn't have, and its pull request would publish them too. Push them to ${config.baseBranch} first, or go on with --dry-run.`);
      }
    }
    /** Also right after each fix, before anything else can stop the task: a key may be changed here before it goes on. */
    const refuseKeys = () => refuseKeyInCommits(exec, { worktree: wt.path, base: p.base, runDir });
    /** Looked up again after each fix: it may read a setting the app didn't read before. */
    const findKeys = async () => {
      const keys = await readyKeys(d, async () => jobKeys({ exec, config, names: await missingAppSettings(exec, wt.path, config), allowed: () => mayUseKeys(d.sources, task), skipped: item.skippedKeys, inTeam: d.inTeam }));
      d = { ...d, keys, workdir: hasKeys({ keys }) ? wt.path : undefined };
      // The last one was removed: what was built with it goes too, and the server that still has it.
      if (!hasKeys(d)) await dropKeyed(d, task.id);
      return keys;
    };
    await refuseKeys();
    const keys = await findKeys();
    if (keys) await activity.log('keys.checked', { task: task.id, given: Object.keys(keys.values).length, refused: keys.refused });
    const push = async () => {
      await refuseKeys();
      await atFix();
      await d.host.push({ branch: wt.branch, worktree: wt.path });
    };

    // Something that would stop the pull request at the end stops the task now, before the filming and the AI spend.
    if (d.host.refusal && !finished('checked-devices')) {
      const films = d.devices.some((x) => config.proof[x.platform] && !x.unsupported);
      const { reason, unchecked } = await d.host.refusal({ branch: wt.branch, worktree: wt.path, films });
      for (const error of unchecked) await activity.log('publish.check-failed', { task: task.id, error });
      if (reason) throw new Error(reason);
    }

    if (!finished('filmed-before')) {
      const before = await filmBefore(d, task, wt, p, persist, runDir);
      if (d.signal?.aborted) throw new Stopped();
      // The app didn't build on any platform: the after video would fail the same way, so stop before paying for a fix.
      const filming = d.devices.filter((x) => config.proof[x.platform] && !x.unsupported);
      // Told to go on without a key, it does, and the pull request says what wasn't checked.
      if (!item.skippedKeys?.length && filming.length && !before.videos.length && filming.every((x) => before.buildFailed?.includes(x.platform))) {
        const reason = `The app did not build before the fix (${before.notChecked.join('; ')}). Fix the \`run\` command in gridbuild.json, then run \`gridbuild once ${task.id}\` again.`;
        await d.queue.needsAttention(task.id, reason);
        await activity.log('task.needs-attention', { task: task.id, reason });
        return undefined;
      }
      if (budget.hit()) throw new SpendingCapHit();
      if (timeHit()) throw new TaskTimeLimit();
      // Never guess at a fix for a bug nobody could make happen. Not saved as filmed, so `once` films again.
      if (notReproduced(before)) {
        const reason = 'The AI engineer could not reproduce the problem, so it did not try a fix.';
        await report(await notReproducedNote(d, task, before));
        await d.queue.notReproduced(task.id, reason);
        await activity.log('task.not-reproduced', {
          task: task.id,
          tried: before.videos.filter((v) => v.reproduced === false || v.attempt).map((v) => ({ platform: v.platform, file: v.file, steps: v.steps, reason: v.reason })),
        });
        return undefined;
      }
      await save('filmed-before', { before });
    }

    if (!finished('planned')) {
      const plan = config.plan.check && (await head(exec, wt.path)) === p.base ? await makePlan(d, task, wt.path, runDir, stepMs()) : undefined;
      await save('planned', { plan });
    }
    // A bigger task waits for a person to approve its plan before any code is written.
    if (p.plan?.needsApproval && !(item.planApproved && item.planApproved.at >= p.plan.at)) {
      const planFile = join(runDir, 'plan.md');
      if (!p.plan.posted) {
        const note = planNote(d, task, p.plan);
        // Kept on this machine too, for tasks with no issue to post on, such as a task file.
        await writeLog(exec, planFile, redact(note) + '\n');
        await report(note);
        p.plan.posted = true;
        await persist();
      }
      const reason = `Plan of about ${p.plan.estimatedLines} lines (over ${config.plan.threshold}) is waiting for approval: read ${planFile}, then \`gridbuild approve ${task.id}\`.`;
      await d.queue.awaitPlanApproval(task.id, reason);
      await activity.log('plan.proposed', { task: task.id, estimatedLines: p.plan.estimatedLines, threshold: config.plan.threshold });
      return undefined;
    }

    /** Nobody can tell who made these changes, so they wait for a person. */
    const leftAlone = async (what: string): Promise<undefined> => {
      const reason = `${what} Gridbuild left them as they are. Look at them, commit or discard them, then run \`gridbuild once ${task.id}\` again.`;
      await d.queue.needsAttention(task.id, reason);
      await activity.log('task.needs-attention', { task: task.id, reason });
    };

    if (!finished('fixed')) {
      // Never reset or clean a worktree with work in it: an interrupted fix waits for a person.
      if (await hasChanges(exec, wt.path)) {
        return await leftAlone(`An earlier fix was interrupted and left uncommitted changes in ${wt.path}.`);
      }
      let summary: FixSummary | undefined;
      if ((await head(exec, wt.path)) !== p.base) {
        await activity.log('fix.found', { task: task.id, note: 'the branch already has commits beyond the base; using them as the fix' });
      } else {
        await installPackages(d, { task: task.id, dir: wt.path });
        // Nothing the install left behind may reach the fix.
        await discardChanges(exec, wt.path);
        const devices = await fixDevices(d, task, 'fix', wt.path);
        const [rules, skills, lessons] = [await readRepoRules(wt.path), await readRepoSkills(wt.path), await d.lessons.read(wt.path)];
        const prompt = (devices: FixDevice[]) => fixPrompt({
          task,
          rules,
          skills,
          lessons,
          test: config.test,
          branch: wt.branch,
          plan: p.plan?.plan,
          devices, tools: d.deviceTools, buildMinutes: config.proof.buildMinutes,
        });
        await activity.log('agent.started', { task: task.id, step: 'fix', agent: d.agent.name });
        const result = await fixOn(d, { task, worktree: wt.path, runDir, devices }, (on) => d.agent.run({ prompt: prompt(on), cwd: wt.path, keyedApp: hasKeys(d), timeoutMs: fixMs(devices), schema: FIX_SCHEMA, env: agentDevices(devices) })).finally(() => endSessions(devices, 'fix'));
        // First: what it cost counts, whatever comes next.
        await activity.log('agent.finished', agentEvent(task.id, 'fix', result));
        await refuseKeys(); // it may have made a commit itself
        await writeLog(exec, join(runDir, 'agent.txt'), result.text || result.error || '');
        if (d.signal?.aborted) throw new Stopped();
        if (!result.ok) throw new Error(result.error ?? 'The AI engineer stopped without finishing');

        const commitMessage = `${prTitle(task)}\n\n${taskTrailer(task.id, d.config.pr.attribution)}${task.url ? `\n${task.url}` : ''}`;
        if (!(await commitCode(exec, wt.path, commitMessage))) {
          throw new Error(`The AI engineer made no changes. It said: ${firstLine(result.text) || '(nothing)'}`);
        }
        await refuseKeys();
        summary = asFixSummary(result.data, result.text);
      }
      // The fix is committed, so only leftovers go.
      await dropChanges(exec, wt.path);
      const fix = await head(exec, wt.path);
      // Kept even when a limit or Ctrl-C stops the task right here: a resume finds the commit, not the summary.
      summary ??= p.fix === fix ? p.summary : undefined;
      Object.assign(p, { fix, summary });
      await persist();
      await save('fixed');
      await activity.log('fix.committed', { task: task.id, branch: wt.branch, commit: p.fix });
      // Saved first: if it stops for a key now, another machine can go on from this fix.
      await d.fixCommitted?.();
      await findKeys();
    } else {
      if (p.fix && (await exec('git', ['merge-base', '--is-ancestor', p.fix, 'HEAD'], { cwd: wt.path, timeoutMs: 30_000 })).code !== 0) {
        throw new Error(`The fix commit ${p.fix.slice(0, 12)} is no longer on ${wt.branch}. To start this task over, delete ${progressFile}.`);
      }
      // Only committed work is tested and filmed. Each step tidies up after itself, so these are someone's, or Gridbuild was killed.
      if (await hasChanges(exec, wt.path)) return await leftAlone(`There are uncommitted changes in ${wt.path}: someone's, or from a build or test that was cut off.`);
      await restoreRegression(exec, { worktree: wt.path, outDir: proofDir, fix: p.fix });
      const now = await head(exec, wt.path);
      if (now !== p.fix) {
        newFix(p, now);
        await persist();
        await activity.log('fix.found', { task: task.id, commit: now, note: 'the branch has newer commits than the ones tested and filmed; testing and filming again' });
      }
    }

    /** Before any proof is saved or published: it must show the fix commit. */
    const atFix = async () => {
      if (await isAt(exec, wt.path, wt.branch, p.fix)) return;
      // Nobody can tell which commit the proof shows, so none of it may come back once the branch is put right.
      if (p.fix) newFix(p, p.fix, p.summary);
      await persist();
      throw new Error(`${wt.branch} is not at the commit that was tested and filmed (${p.fix?.slice(0, 12)}), so it was not published. Run \`gridbuild once ${task.id}\` again to test and film it again.`);
    };
    const tidy = async (late: Exec) => {
      await dropChanges(late, wt.path);
      // The named test may have been on the old code. Ends here too, so a resume has nothing to put back.
      if ((await head(late, wt.path)) === p.fix) await restoreRegression(late, { worktree: wt.path, outDir: proofDir, fix: p.fix });
    };
    const test = async () => {
      const { tests, regression } = await tidied(d, tidy, runAllTests);
      await atFix();
      await save('tested', { tests, regression });
    };
    const runAllTests = async () => {
      if (config.test) await installPackages(d, { task: task.id, dir: wt.path });
      const tests = await runTests(d, { worktree: wt.path, outDir: proofDir });
      if (tests) await activity.log('tests.finished', { task: task.id, passed: tests.passed, code: tests.code });
      const regression = await verifyRegression(d, {
        task: task.id, test: p.summary?.regression, base: p.base, fix: p.fix, tests, worktree: wt.path,
        outDir: proofDir, timeoutMs: stepMs(),
      });
      await activity.log('regression.finished', { task: task.id, state: regression.state, reason: regression.reason });
      return { tests, regression };
    };
    const filmAfter = async () => {
      let clean = false;
      const after = await tidied(d, tidy, () => filmFix(d, {
        task, worktree: wt.path, base: p.base, clean: p.filmingBefore,
        keep: () => !!d.deviceChecks?.length && !budget.hit() && !timeHit(),
        // Once per task: if a clean build didn't show the first fix either, the old build wasn't the reason.
        doubt: (f: Filmed) => !p.retries && !budget.hit() && !timeHit() && fixNotSeen(f),
      }, (worktree) => {
        clean = worktree !== wt.path;
        return recordPhase(d, { task, worktree, outDir: proofDir, phase: 'after' });
      }));
      await atFix();
      await save('filmed-after', { after, cleanBuild: clean || undefined });
    };
    if (!finished('tested')) await test();
    if (!finished('filmed-after')) await filmAfter();

    // The after video shows the fix doesn't work: tell the AI engineer what the device showed, and let it try again.
    while (!finished('checked-devices') && (p.retries ?? 0) < config.proof.retries) {
      // Only when a device showed the problem still happening, not when something kept the AI engineer from looking.
      const seen = (p.after?.videos ?? []).filter((v) => v.reproduced === true).map((v) => `${v.platform}: ${v.reason}`);
      if (!seen.length) break;
      p.retries = (p.retries ?? 0) + 1;
      await persist();
      const devices = await fixDevices(d, task, `fix-again-${p.retries}`, wt.path);
      const [rules, skills, lessons] = [await readRepoRules(wt.path), await readRepoSkills(wt.path), await d.lessons.read(wt.path)];
      const prompt = (devices: FixDevice[]) => fixPrompt({
        task, rules, skills, lessons, test: config.test, branch: wt.branch,
        plan: p.plan?.plan, retry: seen.join('\n'), devices, tools: d.deviceTools, buildMinutes: config.proof.buildMinutes,
      });
      await activity.log('agent.started', { task: task.id, step: `fix-again-${p.retries}`, agent: d.agent.name });
      const result = await tidied(d, tidy, async () => {
        const r = await fixOn(d, { task, worktree: wt.path, runDir, devices }, (on) => d.agent.run({ prompt: prompt(on), cwd: wt.path, keyedApp: hasKeys(d), timeoutMs: fixMs(devices), schema: FIX_SCHEMA, env: agentDevices(devices) })).finally(() => endSessions(devices, `fix-again-${p.retries}`));
        await activity.log('agent.finished', agentEvent(task.id, `fix-again-${p.retries}`, r));
        await refuseKeys();
        await writeLog(exec, join(runDir, `agent-again-${p.retries}.txt`), r.text || r.error || '');
        if (d.signal?.aborted) throw new Stopped();
        return r.ok && (await commitCode(exec, wt.path, `${prTitle(task)}: make the fix work on the device\n\n${taskTrailer(task.id, d.config.pr.attribution)}`)) ? r : undefined;
      });
      await refuseKeys();
      if (!result) break;
      // Saved right away: a stop during the tests must not leave the first try's proof with this commit.
      newFix(p, await head(exec, wt.path), asFixSummary(result.data, result.text));
      await persist();
      await activity.log('fix.committed', { task: task.id, branch: wt.branch, commit: p.fix, retry: p.retries });
      await d.fixCommitted?.();
      await findKeys();
      await test();
      await filmAfter();
    }
    if (!finished('checked-devices')) {
      const devices = d.deviceChecks ?? [];
      const check = (worktree: string) => checkDevices(d, { task, worktree, outDir: proofDir, devices });
      const deviceChecks = devices.length ? await tidied(d, tidy, () => filmFix(d, { task, worktree: wt.path, base: p.base, clean: p.cleanBuild, reuse: true }, check)) : [];
      await atFix();
      await save('checked-devices', { deviceChecks });
    }

    // Again after a stop too: git refuses when someone added commits on GitHub since, which nobody here tested or filmed.
    if (!finished('pr-opened')) {
      await push();
      await save('pushed');
      await activity.log('branch.pushed', { task: task.id, branch: wt.branch, dryRun: d.dryRun || undefined });
    }

    if (!finished('pr-opened')) {
      const before = p.before ?? { videos: [], notChecked: [] };
      const after = p.after ?? { videos: [], notChecked: [] };
      const videos = [...before.videos, ...after.videos];
      const fixed = fixChecks(d, { tests: p.tests, before, after, outDir: proofDir });
      const deviceChecks = p.deviceChecks ?? [];
      const checks: Check[] = [...fixed, p.regression ?? regressionCheck('NOT CHECKED', 'the task was tested before regression verification was available'), ...deviceChecks];
      // Failing tests, or a device that still shows the problem: not ready for review.
      const failed = [...fixed, ...deviceChecks].some((c) => c.state === 'FAIL');
      if (!p.links) {
        p.links = await publishVideos(d, task.id, [...new Set([...videos.map((v) => v.file), ...checkVideos(checks)])]);
        await persist();
      }
      const input: BodyInput = {
        task,
        summary: p.summary,
        tests: p.tests,
        videos,
        links: p.links,
        notChecked: [...before.notChecked, ...after.notChecked],
        attribution: d.config.pr.attribution,
        aiAssisted: !!config.publicRepo,
        checks,
      };
      const written = await writePullRequest(d, wt.path, input);
      await stillPublished(d, wt, p.fix);
      await knowAllKeys(exec);
      const pr = await d.host.open({ task, branch: wt.branch, worktree: wt.path, title: redact(written?.title ?? prTitle(task)), body: redact(written?.body ?? prBody(input)), draft: !!config.publicRepo?.draft || failed, labels: config.publicRepo ? [AI_LABEL] : undefined, runDir });
      await save('pr-opened', { pr });
      await activity.log('pr.opened', { task: task.id, url: pr.url, dryRun: d.dryRun || undefined });
    }

    const pr = p.pr!;
    await d.queue.done(task.id, pr);
    await activity.log('task.done', { task: task.id, pr: pr.url });
    return pr;
  } catch (err) {
    // Ctrl-C: the claim is given back and the next start resumes from the last finished phase.
    if (err instanceof Stopped || d.signal?.aborted) return undefined;
    // Parked with its progress saved, so it goes on from here once the key is there. Other tasks go on.
    if (err instanceof NeedsKey) {
      await d.queue.awaitKey(task.id, err.key);
      await jobWaits(err.key.repo, task.id, err.key.name);
      await activity.log('task.needs-key', { task: task.id, key: err.key.name, wrong: err.key.wrong });
      return undefined;
    }
    // The spending limit: parked with its progress saved, so `once` goes on after the limit is raised.
    const capHit = budget.hit();
    if (capHit) {
      await d.queue.needsAttention(task.id, capHit);
      await activity.log('limits.task-cap', { task: task.id, limit: config.limits.perTaskUsd, reason: capHit });
      await report(capHit);
      return undefined;
    }
    // The time limit (public repos): parked like the spending cap, progress saved.
    const late = timeHit();
    if (late) {
      await d.queue.needsAttention(task.id, late);
      await activity.log('publicrepo.task-time', { task: task.id, limit: config.publicRepo?.taskMinutes, reason: late });
      await report(late);
      return undefined;
    }
    await d.queue.fail(task.id, message(err));
    await activity.log('task.failed', { task: task.id, error: message(err) });
    return undefined;
  } finally {
    await dropKeyed(d, task.id);
  }
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'task';
}

/** A task from a Markdown file: the first line is the title, the rest is the description. */
export function fileTask(path: string): Task {
  const lines = readFileSync(path, 'utf8').split('\n');
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) throw new Error(`${path} is empty`);
  return {
    id: `file-${slug(basename(path, extname(path)))}`,
    source: 'file',
    ref: resolve(path),
    title: lines[first].replace(/^#+\s*/, '').trim(),
    body: lines.slice(first + 1).join('\n').trim(),
  };
}

/** Finds a task from what the user typed after `gridbuild once`. */
export async function resolveTask(d: RunnerDeps, ref: string): Promise<Task> {
  if (existsSync(ref) && statSync(ref).isFile()) return fileTask(ref);
  const known = (await d.queue.list()).find((i) => i.task.id === ref);
  if (known) return known.task;

  const m = /^(?:github:|#)?(\d+)$/.exec(ref);
  if (!m) throw new Error(`Can't tell what "${ref}" is. Use a GitHub issue number (42) or a path to a .md file.`);
  const github = d.sources.find((s) => s.name === 'github');
  if (!github) throw new Error('GitHub is not set up');
  const task = await github.get(m[1]);
  if (!task) throw new Error(`No GitHub issue ${m[1]}`);
  return task;
}

/** A new task that someone already has an open pull request for: stop, so no one gets a second PR for one issue. */
export async function refuseDuplicate(d: RunnerDeps, task: Task): Promise<void> {
  const source = d.sources.find((s) => s.name === task.source);
  let others: string[] = [];
  try {
    others = (await source?.openPullRequests?.(task)) ?? [];
  } catch (err) {
    await d.activity.log('prs.check-failed', { task: task.id, error: message(err) });
  }
  if (others.length) throw new Error(`${task.url ?? task.id} already has an open pull request: ${others.join(', ')}. Gridbuild won't open a second one.`);
}

/** Only a machine where the app opens with its keys takes its jobs. Throws when this one can't start the task, or the task waits for a key. */
export async function readyFor(d: RunnerDeps, task: Task): Promise<void> {
  await resumeJobs(d); // told to go on without a key, it may be ready already
  const job = async () => (await d.queue.list()).find((i) => i.task.id === task.id);
  const before = await job();
  // A key that just came has to be tried, also for a job told to go on without another one.
  let notReady = await makeReady({ ...d, locked: true, skipped: before && keyCame(before) ? undefined : before?.skippedKeys });
  await resumeJobs(d);
  const now = await job();
  const waits = now?.state === 'needs-key' ? now : undefined;
  if (now?.skippedKeys?.length && !waits) notReady = undefined;
  if (waits && !notReady) throw new Error(keyMessage(waits));
  if (notReady) throw new Error(`${notReady.replace(/\.$/, '')}. Nothing was started.`);
}

/** `gridbuild once <task>`: work one task now. */
export async function runOnce(d: RunnerDeps, ref: string): Promise<PullRequest | undefined> {
  await hideSavedKeys(d.exec, d.config);
  const task = await resolveTask(d, ref);
  await checkApprovals(d);
  const existing = (await d.queue.list()).find((i) => i.task.id === task.id);
  if (existing?.state === 'done') throw new Error(`Task ${task.id} is already done: ${existing.pr?.url}`);
  if (existing?.state === 'plan-proposed') throw new Error(waitingMessage(existing));
  await readyFor(d, task);
  if (!existing) await refuseDuplicate(d, task);
  // GitHub took its time, and the title is kept.
  await knowAllKeys(d.exec);
  if (await d.queue.add(task, d.dryRun)) await d.activity.log('task.queued', { task: task.id, source: task.source, title: task.title });
  const capped = monthCapMessage(d.config, await everyProject(d.config, await d.activity.read()));
  if (capped) throw new Error(capped);
  const prCap = await openPrCap(d);
  if (prCap) throw new Error(prCap);
  const item = await d.queue.claim(task.id, d.dryRun);
  if (!item) throw new Error(`Task ${task.id} is being worked on by another Gridbuild process`);
  return workTask(d, item);
}
