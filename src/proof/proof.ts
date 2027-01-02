// Proof: before-and-after video from each device, and test results.
// To reach the right screen, the AI engineer drives the device while it records,
// within a time limit. An optional deep link opens the app on the right screen first.
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DRIVE_SCHEMA, drivePrompt, READY_SECONDS, readRepoSkills } from '../agent/prompt.ts';
import { agentEnv, type Config } from '../config.ts';
import { firstLine, shell, type Exec } from '../exec.ts';
import { installPackages } from '../packages.ts';
import { cut, redact, writePrivate } from '../redact.ts';
import { deviceSession, devicesEnv, endDeviceSession, NO_DEVICE_TOOLS, openInSession, startDeviceSession, type DeviceSession, type DeviceTools } from '../devices/tools.ts';
import type { Activity, Agent, AgentResult, DeviceProvider, Lessons, Source, Task } from '../types.ts';
import { withoutKeys, type JobKeys } from '../app-keys.ts';
import { discardChanges, hasChanges } from '../worktree.ts';
import { canAsk, hasKeys, keyedEnv, keyItNames, NeedsKey } from './keyed.ts';
import { clearReports, readReports } from './native-results.ts';
import { checkVideo, recordWhenAsked, RecordingFailed, waitForApp } from './recording.ts';

/** Extra time a filming run gets past `proof.seconds`, so one that runs a little long still reports what it saw. */
const DRIVE_GRACE_SECONDS = 90;

export interface Video {
  platform: 'ios' | 'android';
  phase: 'before' | 'after';
  file: string;
  /** The AI engineer could not show the change, so this video is only an attempt, not proof. */
  attempt?: boolean;
  /** Whether the problem happened on screen (after the fix: still happened), when the AI engineer could tell. */
  reproduced?: boolean;
  /** What the AI engineer did on the device. */
  steps?: string[];
  /** Before the fix, why the problem did not happen; after it, what still went wrong. */
  reason?: string;
}

/** The after video saw the problem happen again: a FAIL, not something left unchecked. */
export const stillBroken = (v: Video) => v.phase === 'after' && v.reproduced === true;

export interface TestResult {
  command: string;
  passed: boolean;
  code: number;
  timedOut: boolean;
  tail: string;
  file: string;
}

export interface ProofContext {
  config: Config;
  exec: Exec;
  agent: Agent;
  devices: DeviceProvider[];
  activity: Activity;
  /** Gridbuild's lessons, so the AI engineer driving the app knows its device tips too. */
  lessons?: Lessons;
  /** Where tasks come from, to ask who wrote one before a lesson from it is saved. */
  sources?: Source[];
  /** agent-device and Argent, when installed; found once at start. */
  deviceTools?: DeviceTools;
  /** The keys the app's builds get, for an app that reads any. */
  keys?: JobKeys;
  /** Where the AI engineer works when the app is built in a folder it can't open. */
  workdir?: string;
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
}

export function videoName(platform: string, phase: string, label?: string): string {
  return `${platform}-${phase}${label ? `-${label}` : ''}.mp4`;
}

/** Builds and tests run code the AI engineer wrote, so they get its environment too. */
function commandEnv(ctx: Pick<ProofContext, 'config'>, extra: Record<string, string> = {}) {
  return { env: { ...agentEnv(ctx.config.agent.env, process.env, ctx.config.stateDir), ...extra }, cleanEnv: true };
}

/**
 * What a `run` command gets on top of that. The AI engineer is told to set the same when it builds, so
 * its build and Gridbuild's reuse each other's work. A variable the user passes with `agent.env` wins.
 */
export async function deviceEnv(config: Config, device: DeviceProvider, deviceId: string, worktree: string): Promise<Record<string, string>> {
  const own = agentEnv(config.agent.env);
  const build = Object.entries((await device.buildEnv?.(deviceId, worktree)) ?? {}).filter(([name]) => !(name in own));
  return { GRIDBUILD_DEVICE_ID: deviceId, ...Object.fromEntries(build) };
}

/** The `run` command failed: the app didn't build, install or start. */
export class BuildFailed extends Error {
  output: string;
  constructor(message: string, output: string) {
    super(message);
    this.output = output;
  }
}

/** Runs the platform's `run` command in a checkout. `check` then waits until the app is open and stays open. */
export async function buildAndOpen(
  ctx: Pick<ProofContext, 'config' | 'exec' | 'keys'>,
  o: { device: DeviceProvider; deviceId: string; run: string; worktree: string; outDir: string; step: string },
): Promise<{ check(): ReturnType<typeof waitForApp> }> {
  const since = Date.now();
  const own = commandEnv(ctx, await deviceEnv(ctx.config, o.device, o.deviceId, o.worktree));
  const build = await shell(ctx.exec, o.run, {
    cwd: o.worktree,
    timeoutMs: ctx.config.proof.buildMinutes * 60_000,
    ...own,
    ...(hasKeys(ctx) ? { env: { ...own.env, ...(await keyedEnv(o.worktree, ctx.keys!, own.env)) } } : {}),
  });
  // The same for the log, the AI engineer and whoever reads why it failed.
  const output = await withoutKeys(ctx.exec, build.stdout + build.stderr);
  await writePrivate(join(o.outDir, `build-${o.step}.log`), output);
  if (build.code !== 0) {
    throw new BuildFailed(`the app did not build and launch${build.timedOut ? ` within ${ctx.config.proof.buildMinutes} minutes` : ` (exit code ${build.code})`}; see build-${o.step}.log`, output);
  }
  return { check: () => waitForApp(o.device, o.deviceId, since) };
}

/**
 * Records one phase (before or after the fix) on every device. Problems become "not checked" notes.
 * Discards uncommitted changes in `worktree` afterwards: pass a throwaway worktree, or one with no uncommitted work.
 * `label` keeps the recordings of each device in `proof.devices` apart.
 * Throws `NeedsKey` when a person can add the key it can't go on without.
 */
export async function recordPhase(
  ctx: ProofContext,
  o: { task: Task; worktree: string; outDir: string; phase: 'before' | 'after'; label?: string },
): Promise<{ videos: Video[]; notChecked: string[]; built?: string[]; buildFailed?: string[]; lockChanged?: boolean }> {
  const videos: Video[] = [];
  const notChecked: string[] = [];
  /** Platforms whose `run` command failed: the app itself didn't build, not the device. */
  const buildFailed: string[] = [];
  const built: string[] = [];
  /** The build changed a lockfile: once that is put back, what it installed no longer matches. */
  let lockChanged = false;
  await mkdir(o.outDir, { recursive: true });

  for (const device of ctx.devices) {
    const setup = ctx.config.proof[device.platform];
    if (!setup) {
      if (o.phase === 'before') notChecked.push(`${device.name}: no \`proof.${device.platform}.run\` command in gridbuild.json, so no video.`);
      continue;
    }
    if (device.unsupported) {
      notChecked.push(`${device.name} ${o.phase} video: ${device.unsupported}`);
      continue;
    }
    const step = `${device.platform}-${o.phase}${o.label ? `-${o.label}` : ''}`;
    const tools = ctx.deviceTools ?? NO_DEVICE_TOOLS;
    let session: DeviceSession | undefined;
    try {
      // For each device: the clean-up after the last one may have taken files the install made.
      // A `run` command may install them in its own way, so a failure here is told, and the build still tried.
      const noPackages = await installPackages(ctx, { task: o.task.id, dir: o.worktree });
      const deviceId = await device.prepare();
      // Before the build opens the app, so the runner agent-device starts doesn't cover it.
      const pinned = await startDeviceSession(ctx.exec, tools, { stateDir: ctx.config.stateDir, name: deviceSession(basename(ctx.config.stateDir), o.task.id, step), platform: device.platform, deviceId });
      session = pinned.session;
      if (pinned.problem) await ctx.activity.log('device.tools', { task: o.task.id, step, problem: pinned.problem });
      const opened = await buildAndOpen(ctx, { device, deviceId, run: setup.run, worktree: o.worktree, outDir: o.outDir, step }).catch((err) => {
        if (!(err instanceof BuildFailed)) throw err;
        const { key, why } = keyItNames(ctx.keys, err.output);
        if (key) throw new NeedsKey(key);
        buildFailed.push(device.platform);
        throw new Error(`${why ? `${why}. ` : ''}${noPackages ? `${noPackages}. Then ` : ''}${err.message}`);
      });
      built.push(device.platform);
      const { app, problem } = await opened.check();
      if (problem) await ctx.activity.log('app.closed', { task: o.task.id, step, problem });
      const file = join(o.outDir, videoName(device.platform, o.phase, o.label));
      const env = tools.agentDevice ? devicesEnv([{ platform: device.platform, session }]) : undefined;
      const held = session;
      const film = async (again = false) => {
        // A second go may find the app closed, or on another screen: start it afresh.
        if (app && tools.agentDevice) await openInSession(ctx.exec, held, app, again);
        // A link would open a closed app before anyone films why it closed.
        if (ctx.config.proof.deepLink && !problem) await device.openUrl(deviceId, ctx.config.proof.deepLink);
        return filmOnce(ctx, { ...o, device, deviceId, step, file, tools, env, problem });
      };
      const { tried, shown } = await film().catch(async (err) => {
        if (!(err instanceof RecordingFailed)) throw err;
        await ctx.activity.log('proof.retry', { task: o.task.id, step, reason: err.message });
        return film(true);
      });
      if (shown.ok) {
        videos.push({ platform: device.platform, phase: o.phase, file, ...tried });
        await ctx.activity.log('proof.recorded', { task: o.task.id, step, file });
      } else {
        // Kept so a reviewer can see what happened, but it proves nothing.
        const video: Video = { platform: device.platform, phase: o.phase, file, attempt: true, ...tried };
        videos.push(video);
        if (!stillBroken(video)) notChecked.push(`${device.name} ${o.phase} video: the AI engineer could not show ${o.phase === 'before' ? 'the problem' : 'the fix'} (${shown.why}). The video is only an attempt.`);
        await ctx.activity.log('proof.failed', { task: o.task.id, step, file, reason: shown.why });
      }
    } catch (err) {
      if (err instanceof NeedsKey) { await discardChanges(ctx.exec, o.worktree).catch(() => {}); throw err; }
      const why = (err as Error).message;
      notChecked.push(`${device.name} ${o.phase} video: ${why}`);
      await ctx.activity.log('proof.skipped', { task: o.task.id, step, reason: why });
    } finally {
      // Also when the build or the recording failed, or the session keeps the device from the next step.
      if (session) await endDeviceSession(ctx.exec, tools, session, { activity: ctx.activity, task: o.task.id, step });
    }
    const touched = await ctx.exec('git', ['diff', '--name-only', 'HEAD'], { cwd: o.worktree, timeoutMs: 60_000 });
    if (/lock[^/\n]*$/im.test(touched.stdout)) lockChanged = true;
    // Building and filming must never change the fix.
    await discardChanges(ctx.exec, o.worktree);
  }
  return { videos, notChecked, ...(built.length ? { built } : {}), ...(buildFailed.length ? { buildFailed } : {}), ...(lockChanged ? { lockChanged } : {}) };
}

/** One go at filming: the AI engineer gets the app ready, starts the recording and shows the problem or the fix. */
export async function filmOnce(
  ctx: ProofContext,
  o: { task: Task; worktree: string; phase: 'before' | 'after'; device: DeviceProvider; deviceId: string; step: string; file: string; tools: DeviceTools; env?: Record<string, string>; problem?: string },
): Promise<{ tried: Pick<Video, 'reproduced' | 'steps' | 'reason'>; shown: { ok: boolean; why?: string } }> {
  const { device, deviceId, step } = o;
  const tried: Pick<Video, 'reproduced' | 'steps' | 'reason'> = {};
  let shown: { ok: boolean; why?: string };
  // An earlier video must never pass for this one.
  await rm(o.file, { force: true });
  const cwd = ctx.workdir ?? o.worktree;
  const clean = cwd !== o.worktree && !(await hasChanges(ctx.exec, cwd));
  const recording = await recordWhenAsked(device, deviceId, o.file);
  let recorded: boolean;
  let lesson: string | undefined;
  let needsKey: NeedsKey | undefined;
  /** An app may show a key it can't use, and nothing can take that out of a video. */
  let keyOnScreen = false;
  try {
    const prompt = drivePrompt({
      task: o.task,
      deviceName: device.name,
      platform: device.platform,
      deviceId,
      phase: o.phase,
      seconds: ctx.config.proof.seconds,
      deepLink: ctx.config.proof.deepLink,
      lessons: await ctx.lessons?.read(o.worktree),
      tools: o.tools,
      startFilming: recording.command,
      problem: o.problem,
      skills: await readRepoSkills(o.worktree),
      keys: ctx.keys?.names,
    });
    // `seconds` is for moving through the app; the grace covers starting up and writing the answer.
    const result = await ctx.agent.run({ prompt, cwd, keyedApp: hasKeys(ctx), timeoutMs: (READY_SECONDS + ctx.config.proof.seconds + DRIVE_GRACE_SECONDS) * 1000, schema: DRIVE_SCHEMA, env: o.env });
    const answer = (result.data && typeof result.data === 'object' ? result.data : {}) as Record<string, unknown>;
    // Nobody can tell whether it saw a key on the screen, so that video goes too.
    keyOnScreen = !!result.unread;
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const note = text(answer.note);
    if (result.ok && o.phase === 'before' && typeof answer.reproduced === 'boolean') {
      tried.reproduced = answer.reproduced;
      if (!answer.reproduced) tried.reason = text(answer.reason) ?? note ?? 'the problem did not happen';
    }
    // After the fix, only a video that failed to show the fix and saw the problem again counts as still broken.
    if (result.ok && o.phase === 'after' && answer.shown === false && answer.reproduced === true) {
      tried.reproduced = true;
      tried.reason = text(answer.reason) ?? note ?? 'the problem still happened';
    }
    if (Array.isArray(answer.steps)) tried.steps = answer.steps.filter((x): x is string => typeof x === 'string' && !!x.trim());
    lesson = text(answer.processLesson);
    shown = !result.ok
      ? { ok: false, why: result.error ?? 'the AI engineer stopped' }
      : tried.reproduced === false ? { ok: false, why: `it could not reproduce the problem: ${tried.reason}` }
      : o.phase === 'after' && tried.reproduced ? { ok: false, why: `the problem still happens: ${tried.reason}` }
      : answer.shown === false ? { ok: false, why: note ?? 'it could not reach the screen' } : { ok: true };
    const missing = (answer.missingKey && typeof answer.missingKey === 'object' ? answer.missingKey : {}) as Record<string, unknown>;
    const said = (v: unknown) => { const t = text(v); return t && !/^(none|null|undefined|n\/?a|no|-)\.?$/i.test(t) ? t : undefined; };
    const [name, seen] = [said(missing.name), said(missing.seen)];
    // Also when it names no key: what it saw may still have one in it.
    if (name || seen) {
      // What it saw came from the missing key, so it says nothing about the problem or the fix.
      delete tried.reproduced;
      delete tried.reason;
      // Whatever else it answered, and also when this build got none, or no key is known any more: the app may still show one it kept from before.
      keyOnScreen = true;
      const ask = result.ok && answer.shown === false && name && ctx.keys?.names.includes(name) ? canAsk(ctx.keys, name) : { ok: false, why: undefined };
      if (ctx.keys && name && ask.ok) needsKey = new NeedsKey({ repo: ctx.keys.repo, repoDir: ctx.keys.repoDir, name, why: cut(seen ?? note ?? 'The app can\'t get past this screen without it.', 300), wrong: name in ctx.keys.values });
      shown = { ok: false, why: ask.why || 'a key for this screen was missing' };
    }
    // Last: if the log can't be written, a video with a key in it still has to go.
    await ctx.activity.log('agent.finished', agentEvent(o.task.id, `drive-${step}`, result));
  } finally {
    try {
      recorded = await recording.finish();
    } catch (err) {
      // A recorder that fails can still leave a video. What the AI engineer saw counts either way.
      if (!keyOnScreen) throw err;
      recorded = false;
      await ctx.activity.log('recording.failed', { task: o.task.id, step, error: (err as Error).message }).catch(() => {});
    } finally {
      if (keyOnScreen) await rm(o.file, { force: true });
      // Also when the recording failed: that is often what the lesson is about.
      await saveProcessLesson(ctx, o.task, step, lesson);
      // It may only look: what it changed next to the app goes, as it does when it works in the app's own folder.
      if (clean) await discardChanges(ctx.exec, cwd).catch((err) => { if (!needsKey) throw err; });
    }
  }
  if (needsKey) throw needsKey;
  if (keyOnScreen) throw new Error(shown.why);
  if (recorded) {
    await checkVideo(ctx.exec, o.file);
    return { tried, shown };
  }
  // It says what it saw, but nobody can check that without a video.
  if (shown.ok || tried.reproduced !== undefined) throw new RecordingFailed('the AI engineer never started the recording');
  throw new Error(o.problem ?? `the app was not ready to film: ${shown.why}`);
}

/**
 * Saves a lesson the AI engineer wrote while filming, for every project's jobs. It wrote it after reading the
 * task, so a stranger's text could plant a bad one: it is saved only from a task file on this machine, or an
 * issue where everyone who wrote has write access. Anything else, `gridbuild check` included, saves nothing.
 */
async function saveProcessLesson(ctx: ProofContext, task: Task, step: string, rule: string | undefined): Promise<void> {
  if (!rule || !ctx.lessons) return;
  const event = { task: task.id, step, kind: 'process', rules: [redact(rule)] };
  try {
    const trusted = task.source === 'file' || (await ctx.sources?.find((s) => s.name === task.source)?.onlyWriters?.(task));
    if (!trusted) await ctx.activity.log('lesson.skipped', { ...event, reason: 'not sure that everyone who wrote the task has write access to the repo' });
    else if (await ctx.lessons.addProcess(rule)) await ctx.activity.log('lesson.saved', event);
  } catch (err) {
    // A lesson is never worth failing the task for.
    await ctx.activity.log('lesson.skipped', { ...event, reason: (err as Error).message });
  }
}

/** Runs the repo's test command and keeps the full output next to the videos. */
export async function runTests(ctx: ProofContext, o: { worktree: string; outDir: string; name?: string; timeoutMs?: number; cleanup?: boolean }): Promise<TestResult | undefined> {
  const command = ctx.config.test;
  if (!command) return undefined;
  const fresh = await clearReports(ctx.exec, o.worktree);
  const r = await shell(ctx.exec, command, { cwd: o.worktree, timeoutMs: Math.min(ctx.config.testMinutes * 60_000, o.timeoutMs ?? Infinity), ...commandEnv(ctx) });
  const reports = fresh ? await readReports(ctx.exec, o.worktree) : '';
  const output = await withoutKeys(ctx.exec, (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trimEnd());
  const file = join(o.outDir, o.name ?? 'tests.txt');
  await mkdir(o.outDir, { recursive: true });
  await writePrivate(file, `$ ${command}\n${output}\n\nexit code ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${await withoutKeys(ctx.exec, reports)}`);
  // Files the tests leave behind (snapshots, reports) must not end up in a later commit.
  if (o.cleanup !== false) await discardChanges(ctx.exec, o.worktree);
  return { command, passed: r.code === 0, code: r.code, timedOut: r.timedOut, tail: output.split('\n').slice(-40).join('\n'), file };
}

export function testLine(t: TestResult | undefined): string {
  if (!t) return 'No test command is set in gridbuild.json, so no tests were run.';
  if (t.passed) return `\`${t.command}\` passed.`;
  return `\`${t.command}\` failed${t.timedOut ? ' (timed out)' : ` with exit code ${t.code}`}: ${firstLine(t.tail.split('\n').slice(-1)[0] ?? '')}`;
}

export function agentEvent(task: string, step: string, r: Pick<AgentResult, 'ok' | 'costUsd' | 'durationMs' | 'turns' | 'error' | 'models'>) {
  return { task, step, ok: r.ok, costUsd: r.costUsd, durationMs: r.durationMs, turns: r.turns, error: r.error, models: r.models };
}
