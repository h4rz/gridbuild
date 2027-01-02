// The checks in the pull request body: tests, a video per platform, and the after-state on each
// device in `proof.devices`. Each one is PASS, FAIL or NOT CHECKED, with the reason.
import { basename, join } from 'node:path';
import type { DeviceProvider, Task } from '../types.ts';
import { videoLink } from './clip.ts';
import { recordPhase, stillBroken, videoName, type ProofContext, type TestResult, type Video } from './proof.ts';

export type CheckState = 'PASS' | 'FAIL' | 'NOT CHECKED';

export interface Check {
  name: string;
  state: CheckState;
  reason?: string;
  /** The video that backs it up, published next to the other videos. */
  video?: string;
  /** One of `proof.devices`, shown in the Devices table. */
  device?: boolean;
}

interface Filmed {
  videos: Video[];
  notChecked: string[];
}

/** The result for one device's after video. */
function videoCheck(device: DeviceProvider, filmed: Filmed, outDir: string, label: string | undefined, name: string): Check {
  const file = join(outDir, videoName(device.platform, 'after', label));
  const video = filmed.videos.find((v) => v.file === file);
  if (video && !video.attempt) return { name, state: 'PASS', video: file };
  if (video && stillBroken(video)) return { name, state: 'FAIL', reason: `the problem still happens: ${video.reason}`, video: file };
  const prefix = `${device.name} after video: `;
  const note = filmed.notChecked.find((n) => n.startsWith(prefix))?.slice(prefix.length);
  return { name, state: 'NOT CHECKED', reason: note ?? 'no video was recorded', video: video?.file };
}

/**
 * Tests and the after video on each platform in gridbuild.json. An app that works after the fix proves the fix
 * only if the problem was seen there before it, so without that video the check isn't a PASS.
 */
export function fixChecks(ctx: ProofContext, o: { tests?: TestResult; before: Filmed; after: Filmed; outDir: string }): Check[] {
  const checks: Check[] = [];
  if (o.tests) {
    checks.push(o.tests.passed
      ? { name: 'Tests', state: 'PASS' }
      : { name: 'Tests', state: 'FAIL', reason: `\`${o.tests.command}\` ${o.tests.timedOut ? 'timed out' : `exited with code ${o.tests.code}`}` });
  }
  for (const device of ctx.devices) {
    if (!ctx.config.proof[device.platform]) continue;
    const check = videoCheck(device, o.after, o.outDir, undefined, `${device.name} video`);
    const seenBefore = o.before.videos.some((v) => v.platform === device.platform && !v.attempt);
    checks.push(check.state === 'PASS' && !seenBefore
      ? { ...check, state: 'NOT CHECKED', reason: 'it works in the after video, but the problem was not filmed before the fix' }
      : check);
  }
  return checks;
}

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'device';
}

/**
 * Films the after-state on each device in `proof.devices`, one at a time, putting back each
 * device's settings after. A device that isn't installed is NOT CHECKED, with the reason.
 */
export async function checkDevices(ctx: ProofContext, o: { task: Task; worktree: string; outDir: string; devices: DeviceProvider[] }): Promise<Check[]> {
  const checks: Check[] = [];
  for (const device of o.devices) {
    if (!ctx.config.proof[device.platform]) {
      checks.push({ name: device.name, state: 'NOT CHECKED', reason: `no \`proof.${device.platform}.run\` command in gridbuild.json`, device: true });
      continue;
    }
    const problems = await device.check().catch((err: Error) => [err.message]);
    if (problems.length) {
      checks.push({ name: device.name, state: 'NOT CHECKED', reason: problems.join(' '), device: true });
      await ctx.activity.log('proof.device-skipped', { task: o.task.id, device: device.name, reason: problems.join(' ') });
      continue;
    }
    const label = slug(device.name);
    let filmed: Filmed;
    try {
      filmed = await recordPhase({ ...ctx, devices: [device] }, { task: o.task, worktree: o.worktree, outDir: o.outDir, phase: 'after', label });
    } finally {
      // On Ctrl-C they are released once everything that could start them again is gone.
      if (!ctx.signal?.aborted) await device.release?.().catch(async (err: Error) => ctx.activity.log('proof.device-release-failed', { device: device.name, error: err.message }));
    }
    checks.push({ ...videoCheck(device, filmed, o.outDir, label, device.name), device: true });
  }
  return checks;
}

/** Every video the checks point to, for `publishProof`. */
export function checkVideos(checks: Check[]): string[] {
  return [...new Set(checks.flatMap((c) => (c.video ? [c.video] : [])))];
}

const cell = (text: string) => text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');

function result(c: Check): string {
  return `${c.state}${c.reason ? `: ${cell(c.reason)}` : ''}`;
}

/** The checks table, for the PR body. */
export function checksSection(checks: Check[]): string {
  const main = checks.filter((c) => !c.device);
  if (!checks.length) return 'Nothing was checked: set "test" or proof.ios / proof.android in gridbuild.json.';
  const passed = checks.filter((c) => c.state === 'PASS').length;
  const head = passed === checks.length ? `All ${checks.length} check${checks.length === 1 ? '' : 's'} passed.` : `${passed} of ${checks.length} checks passed.`;
  const rows = main.map((c) => `| ${cell(c.name)} | ${result(c)} |`);
  return [head, rows.length ? ['| Check | Result |', '|---|---|', ...rows].join('\n') : ''].filter(Boolean).join('\n\n');
}

/** The `proof.devices` table, or '' when none are set. */
export function devicesSection(checks: Check[], links: Record<string, string>): string {
  const link = (file: string) => (links[basename(file)] ? videoLink(basename(file), links[basename(file)]) : `\`${basename(file)}\``);
  const rows = checks.filter((c) => c.device).map((c) => `| ${cell(c.name)} | ${result(c)} | ${c.video ? link(c.video) : '-'} |`);
  return rows.length ? ['| Device | Result | Video |', '|---|---|---|', ...rows].join('\n') : '';
}
