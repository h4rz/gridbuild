// Pull requests show each video as a small GIF, so it plays inline on GitHub with no upload by hand.
// Only the GIFs are published; the full videos stay on this machine.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { firstLine, type Exec } from '../exec.ts';

/** 8 frames a second at 320 pixels wide, with a palette made for the video: a 2-minute recording stays around 1 MB. */
const FILTER = 'fps=8,scale=320:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle';

/** Makes `<video>.gif` next to the video and returns its path. */
export async function toGif(exec: Exec, video: string): Promise<string> {
  const gif = video.replace(/\.[^./]+$/, '') + '.gif';
  const r = await exec('ffmpeg', ['-v', 'error', '-y', '-i', video, '-vf', FILTER, gif], { timeoutMs: 5 * 60_000 });
  if (r.code !== 0 || !existsSync(gif)) {
    throw new Error(`ffmpeg could not make a GIF of ${basename(video)}${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout) || `exit code ${r.code}`}`);
  }
  return gif;
}

/** A published GIF in a pull request or issue: shown inline, small enough to sit in a table cell. */
export function gifImage(name: string, url: string): string {
  return `<img src="${url}" width="270" alt="${name.replace(/\.[^.]+$/, '')}">`;
}
