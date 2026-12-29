// Pull requests show a short version of each video, which plays inline on GitHub: stretches where
// nothing happens are cut and the rest is sped up. The full videos stay on this machine.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { firstLine, type Exec } from '../exec.ts';

/**
 * The last picture is held for 2 seconds first: the iOS Simulator records only when the screen changes, so
 * the result of the last tap is one frame at the very end, which ffmpeg would otherwise drop.
 */
const FRAMES = 'tpad=stop_mode=clone:stop_duration=2,fps=30';

/** Lets through what changes, and the first 60 frames (2 seconds) of a still screen. */
const moving = (hi: number) => `mpdecimate=keep=60:hi=${hi}:lo=320:frac=0.33`;

/**
 * Finds the frames worth keeping, looking twice. The first look sees any clear change, but a changed digit can be
 * fainter than a blinking text cursor, so it has to miss both. The second sees faint ones too: it takes the
 * brightest value each pixel has in about a second, which stays the same while a cursor blinks. ffmpeg gives that
 * the time the second starts; 16 frames later is its middle, so what comes after a change is kept long enough to read.
 */
const FIND = `${FRAMES},scale=360:-2,format=gray,split[a][b];[a]${moving(6144)}[clear];[b]tmedian=radius=16:percentile=1,setpts=PTS+16,${moving(192)}[faint]`;

/** Said under the videos, so nobody takes them for the full recordings. */
export const CLIP_NOTE = 'Waits are cut and the videos play at 1.5x speed.';

/** Makes `<video>-short.mp4` next to the video and returns its path. */
export async function toClip(exec: Exec, video: string): Promise<string> {
  const clip = video.replace(/\.[^./]+$/, '') + '-short.mp4';
  const ffmpeg = async (args: string[]) => {
    const r = await exec('ffmpeg', ['-v', 'error', '-y', '-i', video, ...args], { timeoutMs: 5 * 60_000 });
    if (r.code !== 0) throw new Error(`ffmpeg could not shorten ${basename(video)}${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout) || `exit code ${r.code}`}`);
    return r.stdout;
  };
  const keep = keptRanges(await ffmpeg(['-filter_complex', FIND, '-map', '[clear]', '-map', '[faint]', '-f', 'framecrc', '-']));
  if (!keep.length) throw new Error(`ffmpeg could not shorten ${basename(video)}: it found no pictures in it`);
  // Written back at 45 frames a second, 30 play 1.5 times as fast.
  const filter = `${FRAMES},select='${keep.map(([from, to]) => `between(pts,${from},${to})`).join('+')}',scale=720:-2,setpts=N/45/TB,fps=30`;
  await ffmpeg(['-an', '-vf', filter, '-c:v', 'libx264', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clip]);
  if (!existsSync(clip)) throw new Error(`ffmpeg could not shorten ${basename(video)}: it wrote no video`);
  return clip;
}

/** The frames either look kept, as ranges, from ffmpeg's list of them ("stream, dts, pts, duration, size, checksum"). */
function keptRanges(list: string): [number, number][] {
  const frames = new Set([...list.matchAll(/^\d+, *-?\d+, *(\d+),/gm)].map((m) => Number(m[1])));
  const ranges: [number, number][] = [];
  for (const n of [...frames].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges;
}

/** A video in a pull request or issue. GitHub plays an uploaded video when its link stands alone; a local path is a plain link. */
export function videoLink(name: string, url: string): string {
  return url.startsWith('https://') ? url : `[${name}](${/\s/.test(url) ? `<${url}>` : url})`;
}
