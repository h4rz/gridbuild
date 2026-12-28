// Recordings that are worth watching: the app is open before anyone films, the recording starts when the
// AI engineer has got past the app's first screens, and a video that can't be played is caught at once.
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstLine, type Exec } from '../exec.ts';
import type { DeviceProvider, Recording } from '../types.ts';

/** The recording itself went wrong, not the app or the AI engineer: worth one more try. */
export class RecordingFailed extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits until an app is open and stays open. `problem` says why none is: the AI engineer still gets to look,
 * since a crash at launch can be the very thing to film. Empty when the device can't tell.
 */
export async function waitForApp(device: DeviceProvider, deviceId: string, since: number, pollMs = 1000): Promise<{ app?: string; problem?: string }> {
  if (!device.frontApp) return {};
  let seen: string | undefined;
  let steady = 0;
  for (let polls = 0; polls < 20 && steady < 3; polls++) {
    if (polls) await sleep(pollMs);
    const app = await device.frontApp(deviceId, since);
    steady = app && app === seen ? steady + 1 : app ? 1 : 0;
    seen = app ?? seen;
  }
  if (steady >= 3) return { app: seen };
  return {
    problem: seen
      ? `the app (${seen}) opened and then closed, so it probably crashed`
      : `the \`proof.${device.platform}.run\` command finished, but no app stayed open on the device`,
  };
}

/**
 * Starts recording when the AI engineer runs `command`, which returns once the device records.
 * `finish` ends the recording, and is false when the AI engineer never asked for one.
 */
export async function recordWhenAsked(device: DeviceProvider, deviceId: string, file: string): Promise<{ command: string; finish(): Promise<boolean> }> {
  const dir = await mkdtemp(join(tmpdir(), 'gridbuild-film-'));
  const ready = join(dir, 'ready');
  const answer = join(dir, 'answer');
  let over = false;
  let recording: Recording | undefined;
  let failed: Error | undefined;
  const watching = (async () => {
    while (!over && !existsSync(ready)) await sleep(200);
    if (over) return;
    // A recorder that won't start gets one more try here, while the app is still where it should be.
    for (let tries = 0; tries < 2 && !recording; tries++) {
      try { recording = await device.record(deviceId, file); } catch (err) { failed = err as Error; }
    }
    await writeFile(answer, recording ? 'Recording. Show it now.\n' : 'The recording could not start. Stop here.\n');
  })();
  return {
    command: `touch '${ready}'; until [ -s '${answer}' ]; do sleep 0.2; done; cat '${answer}'`,
    async finish() {
      over = true;
      try {
        await watching;
        if (recording) {
          try { await recording.stop(); } catch (err) { throw new RecordingFailed((err as Error).message); }
          return true;
        }
        if (failed) throw failed;
        return false;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Reads the video through, so an empty, cut-off or damaged one is never shown as proof. */
export async function checkVideo(exec: Exec, file: string): Promise<void> {
  const size = await stat(file).then((s) => s.size, () => 0);
  if (!size) throw new RecordingFailed('the recording came out empty');
  const r = await exec('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-f', 'framecrc', '-'], { timeoutMs: 3 * 60_000 });
  if (r.code === 127) return; // no ffmpeg: publishing the video says so
  // One line per picture, after the header lines that start with "#".
  if (r.code === 0 && r.stdout.split('\n').some((l) => l && !l.startsWith('#'))) return;
  throw new RecordingFailed(`the recording can't be played: ${firstLine(r.stderr) || 'it has no pictures'}`);
}
