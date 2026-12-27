// Proof: before-and-after video from each device, and test results.
// To reach the right screen, the AI engineer drives the device while it records,
// within a time limit. An optional deep link opens the app on the right screen first.
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DRIVE_SCHEMA, drivePrompt, readRepoSkills } from '../agent/prompt.ts';
import { agentEnv, type Config } from '../config.ts';
import { firstLine, shell, type Exec } from '../exec.ts';
import { installPackages } from '../packages.ts';
import { redact, writePrivate } from '../redact.ts';
import { deviceSession, endDeviceSession, NO_DEVICE_TOOLS, warmUpDeviceTools, type DeviceTools } from '../devices/tools.ts';
import type { Activity, Agent, AgentResult, DeviceProvider, Lessons, Task } from '../types.ts';
import { discardChanges } from '../worktree.ts';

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
  /** agent-device and Argent, when installed; found once at start. */
  deviceTools?: DeviceTools;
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

/**
 * Records one phase (before or after the fix) on every device. Problems become "not checked" notes.
 * Discards uncommitted changes in `worktree` afterwards: pass a throwaway worktree, or one with no uncommitted work.
 * `label` keeps the recordings of each device in `proof.devices` apart.
 */
export async function recordPhase(
  ctx: ProofContext,
  o: { task: Task; worktree: string; outDir: string; phase: 'before' | 'after'; label?: string },
): Promise<{ videos: Video[]; notChecked: string[]; buildFailed?: string[]; lockChanged?: boolean }> {
  const videos: Video[] = [];
  const notChecked: string[] = [];
  /** Platforms whose `run` command failed: the app itself didn't build, not the device. */
  const buildFailed: string[] = [];
  /** The build changed a lockfile: once that is put back, what it installed no longer matches. */
  let lockChanged = false;
  await mkdir(o.outDir, { recursive: true });
  const films = ctx.devices.some((d) => ctx.config.proof[d.platform] && !d.unsupported);
  // A `run` command may install them in its own way, so a failure here is told, and the build still tried.
  const noPackages = films ? await installPackages(ctx, { task: o.task.id, dir: o.worktree }) : undefined;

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
    try {
      const deviceId = await device.prepare();
      // Before the build opens the app, so the runner agent-device starts doesn't cover it.
      const tools = ctx.deviceTools ?? NO_DEVICE_TOOLS;
      const session = deviceSession(basename(ctx.config.stateDir), o.task.id, step);
      const warm = await warmUpDeviceTools(ctx.exec, tools, device.platform, deviceId, session);
      if (warm) await ctx.activity.log('device.tools', { task: o.task.id, step, problem: warm });
      const build = await shell(ctx.exec, setup.run, {
        cwd: o.worktree,
        timeoutMs: ctx.config.proof.buildMinutes * 60_000,
        ...commandEnv(ctx, await deviceEnv(ctx.config, device, deviceId, o.worktree)),
      });
      await writePrivate(join(o.outDir, `build-${step}.log`), build.stdout + build.stderr);
      if (build.code !== 0) {
        buildFailed.push(device.platform);
        throw new Error(`${noPackages ? `${noPackages}. Then ` : ''}the app did not build and launch${build.timedOut ? ` within ${ctx.config.proof.buildMinutes} minutes` : ` (exit code ${build.code})`}; see build-${step}.log`);
      }

      const file = join(o.outDir, videoName(device.platform, o.phase, o.label));
      const tried: Pick<Video, 'reproduced' | 'steps' | 'reason'> = {};
      const recording = await device.record(deviceId, file);
      let shown: { ok: boolean; why?: string };
      try {
        if (ctx.config.proof.deepLink) await device.openUrl(deviceId, ctx.config.proof.deepLink);
        const prompt = drivePrompt({
          task: o.task,
          deviceName: device.name,
          platform: device.platform,
          deviceId,
          phase: o.phase,
          seconds: ctx.config.proof.seconds,
          deepLink: ctx.config.proof.deepLink,
          lessons: await ctx.lessons?.read(o.worktree),
          tools,
          session,
          skills: await readRepoSkills(o.worktree),
        });
        // `seconds` is for moving through the app; the grace covers starting up and writing the answer.
        const result = await ctx.agent.run({ prompt, cwd: o.worktree, timeoutMs: (ctx.config.proof.seconds + DRIVE_GRACE_SECONDS) * 1000, schema: DRIVE_SCHEMA });
        await ctx.activity.log('agent.finished', agentEvent(o.task.id, `drive-${step}`, result));
        const answer = (result.data && typeof result.data === 'object' ? result.data : {}) as Record<string, unknown>;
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
        await saveProcessLesson(ctx, o.task.id, step, text(answer.processLesson));
        shown = !result.ok
          ? { ok: false, why: result.error ?? 'the AI engineer stopped' }
          : tried.reproduced === false ? { ok: false, why: `it could not reproduce the problem: ${tried.reason}` }
          : o.phase === 'after' && tried.reproduced ? { ok: false, why: `the problem still happens: ${tried.reason}` }
          : answer.shown === false ? { ok: false, why: note ?? 'it could not reach the screen' } : { ok: true };
      } finally {
        // The session ends even when the recording failed, or it keeps the device from the next step.
        try { await recording.stop(); } finally { await endDeviceSession(ctx.exec, tools, session); }
      }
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
      const why = (err as Error).message;
      notChecked.push(`${device.name} ${o.phase} video: ${why}`);
      await ctx.activity.log('proof.skipped', { task: o.task.id, step, reason: why });
    }
    const touched = await ctx.exec('git', ['diff', '--name-only', 'HEAD'], { cwd: o.worktree, timeoutMs: 60_000 });
    if (/lock[^/\n]*$/im.test(touched.stdout)) lockChanged = true;
    // Building and filming must never change the fix.
    await discardChanges(ctx.exec, o.worktree);
  }
  return { videos, notChecked, ...(buildFailed.length ? { buildFailed } : {}), ...(lockChanged ? { lockChanged } : {}) };
}

/**
 * A problem with filming itself, never saved to the repo. The AI engineer wrote it after reading
 * untrusted task text, so it waits in lessons-pending.md until a person runs `gridbuild lessons approve`.
 */
async function saveProcessLesson(ctx: ProofContext, task: string, step: string, rule: string | undefined): Promise<void> {
  if (!rule || !ctx.lessons?.addPending) return;
  const clean = redact(rule);
  if (await ctx.lessons.addPending(clean, `${task} ${step}`)) await ctx.activity.log('lesson.pending', { task, step, kind: 'process', rules: [clean] });
}

/** Runs the repo's test command and keeps the full output next to the videos. */
export async function runTests(ctx: ProofContext, o: { worktree: string; outDir: string; name?: string; timeoutMs?: number; cleanup?: boolean }): Promise<TestResult | undefined> {
  const command = ctx.config.test;
  if (!command) return undefined;
  const r = await shell(ctx.exec, command, { cwd: o.worktree, timeoutMs: Math.min(ctx.config.testMinutes * 60_000, o.timeoutMs ?? Infinity), ...commandEnv(ctx) });
  const output = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trimEnd();
  const file = join(o.outDir, o.name ?? 'tests.txt');
  await mkdir(o.outDir, { recursive: true });
  await writePrivate(file, `$ ${command}\n${output}\n\nexit code ${r.code}${r.timedOut ? ' (timed out)' : ''}\n`);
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
