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

/** A GIF in a pull request or issue, as markdown, so `gh --attach` can swap a local path for the uploaded file. */
export function gifImage(name: string, url: string): string {
  return `![${name.replace(/\.[^.]+$/, '')}](${/\s/.test(url) ? `<${url}>` : url})`;
}

/**
 * `--attach` for each GIF the text shows from this machine (an absolute path that exists). gh uploads it
 * to GitHub like a file dragged into the page and puts its link in place of the path; no repo stores it.
 */
export function attachArgs(text: string): string[] {
  const files = new Set<string>();
  for (const m of text.matchAll(/!\[[^\]]*\]\(<?(\/[^)>]+?)>?\)/g)) if (existsSync(m[1])) files.add(m[1]);
  return [...files].flatMap((f) => ['--attach', f]);
}
