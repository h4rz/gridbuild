// Pull requests show a short version of each video, which plays inline on GitHub: stretches where
// nothing happens are cut and the rest is sped up. The full videos stay on this machine.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { firstLine, type Exec } from '../exec.ts';

/**
 * The last picture is held for 2 seconds first: the iOS Simulator records only when the screen changes, so
 * the result of the last tap is one frame at the very end, which ffmpeg would otherwise drop.
 * At 30 frames a second, a still screen is cut after 60 frames; written back at 45 frames a second, the rest
 * plays 1.5 times as fast. `hi` is high enough that a blinking text cursor counts as still, but a changed digit doesn't.
 */
const FILTER = 'tpad=stop_mode=clone:stop_duration=2,fps=30,scale=720:-2,mpdecimate=keep=60:hi=4608:lo=320:frac=0.33,setpts=N/45/TB,fps=30';

/** Said under the videos, so nobody takes them for the full recordings. */
export const CLIP_NOTE = 'Waits are cut and the videos play at 1.5x speed.';

/** Makes `<video>-short.mp4` next to the video and returns its path. */
export async function toClip(exec: Exec, video: string): Promise<string> {
  const clip = video.replace(/\.[^./]+$/, '') + '-short.mp4';
  const r = await exec('ffmpeg', ['-v', 'error', '-y', '-i', video, '-an', '-vf', FILTER, '-c:v', 'libx264', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clip], { timeoutMs: 5 * 60_000 });
  if (r.code !== 0 || !existsSync(clip)) {
    throw new Error(`ffmpeg could not shorten ${basename(video)}${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout) || `exit code ${r.code}`}`);
  }
  return clip;
}

/** A video in a pull request or issue. GitHub plays an uploaded video when its link stands alone; a local path is a plain link. */
export function videoLink(name: string, url: string): string {
  return url.startsWith('https://') ? url : `[${name}](${/\s/.test(url) ? `<${url}>` : url})`;
}
