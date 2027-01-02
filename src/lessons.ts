// Gridbuild's own lessons about itself and its tools (an emulator that needs a cold start, a tap that
// needs a snapshot first): one lessons.md in Gridbuild's folder, which every project's jobs read and add to.
// Never about one repo or app, and never written to the repo. The user can edit the file by hand.
// Who may add one is decided before it gets here: see `saveProcessLesson` in proof/proof.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gridbuildHome } from './config.ts';
import { hideKeys, redact } from './redact.ts';
import type { Lessons } from './types.ts';

/** Where older versions saved every lesson, in the target repo. No longer written. */
export const LEGACY_LESSONS_PATH = '.gridbuild/lessons.md';
/** The most lessons kept; the oldest are dropped. */
export const MAX_LESSONS = 30;
const MAX_LESSON_CHARS = 300;

const HEADER = `# Gridbuild lessons

What Gridbuild learned about itself and its tools, in any project. Every job reads this. Edit it as you like; the oldest lessons go when there are more than ${MAX_LESSONS}.
`;

/** How older versions started a project's own list, so no other lessons.md is taken for one. */
const OLD_HEADER = '# Gridbuild lessons\n\nProblems with how Gridbuild itself worked';

const today = () => new Date().toISOString().slice(0, 10);
const isLesson = (line: string) => line.startsWith('- ');
/** The rule without its "(date)" tail, lowercased and stripped of punctuation, to spot repeats. */
const key = (line: string) => line.replace(/^\s*-\s*/, '').replace(/\s*\((?:from|\d{4}-)[^()]*\)\s*$/, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The file's text, or '' when there is none. Any other problem throws, so a file that can't be read is never replaced. */
function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code!)) return '';
    throw err;
  }
}

/** Creates `lock`. False when it is already there. */
function take(lock: string): boolean {
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** Runs `fn` while no other Gridbuild process changes `file`. `fn` can't wait for anything, so a lock is held for milliseconds. */
async function locked<T>(file: string, fn: () => T): Promise<T> {
  const lock = `${file}.lock`;
  // This old, it was left by a process that was killed.
  const left = () => Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > 10_000;
  const giveUp = Date.now() + 30_000;
  while (!take(lock)) {
    // One process at a time clears it, or a second one could delete the lock the first has just taken.
    if (left() && take(`${lock}.old`)) {
      if (left()) rmSync(lock, { force: true });
      rmSync(`${lock}.old`, { force: true });
    } else if (Date.now() > giveUp) throw new Error(`${file} stays locked. If no Gridbuild is running, delete ${lock} and ${lock}.old.`);
    else await sleep(20);
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Adds the lines that aren't there yet, and leaves the rest of the file as the user has it. `older` lines go
 * before the lessons already there, so they are the first to be dropped. Returns how many were new.
 */
function addLines(file: string, added: string[], older = false): number {
  const lines = (readText(file) || HEADER).trimEnd().split('\n');
  const seen = new Set(lines.filter(isLesson).map(key));
  const fresh = added.filter((line) => key(line) && !seen.has(key(line)) && seen.add(key(line)));
  if (!fresh.length) return 0;
  const first = lines.findIndex(isLesson);
  if (older && first >= 0) lines.splice(first, 0, ...fresh);
  else lines.push(...(isLesson(lines.at(-1)!) ? [] : ['']), ...fresh);
  let extra = lines.filter(isLesson).length - MAX_LESSONS;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, lines.filter((l) => !(isLesson(l) && extra-- > 0)).join('\n') + '\n');
  renameSync(tmp, file);
  return fresh.length;
}

/** `canHide`: whether every app's keys are known now. An older lesson may have one in it, so without that none are read. */
export function fileLessons(home = gridbuildHome(), canHide: () => Promise<boolean> = async () => true): Lessons {
  const file = join(home, 'lessons.md');
  const legacy = async (repoDir: string) => (await readFile(join(repoDir, LEGACY_LESSONS_PATH), 'utf8').catch(() => '')).trim();
  return {
    async read(repoDir) {
      if (!(await canHide())) return '';
      const own = hideKeys(await readFile(file, 'utf8').catch(() => '')).trim();
      const old = hideKeys(await legacy(repoDir));
      return [own, old && `## From the old ${LEGACY_LESSONS_PATH} (still followed until moved into the repo's rules file)\n\n${old}`].filter(Boolean).join('\n\n');
    },
    legacy,
    async list() {
      return readText(file).split('\n').filter(isLesson).map((l) => l.slice(2));
    },
    async addProcess(rule) {
      if (!(await canHide())) return false;
      const text = redact(rule).trim().replace(/\s*\n\s*/g, ' ');
      if (!text || text.length > MAX_LESSON_CHARS) return false;
      mkdirSync(home, { recursive: true });
      return (await locked(file, () => addLines(file, [`- ${text} (${today()})`]))) > 0;
    },
  };
}

/**
 * Moves the lessons older versions kept per project into the shared list, oldest first. Each old file is
 * renamed after, so it is moved once. Lessons that were still waiting for approval are left alone.
 */
export async function adoptProjectLessons(stateDir: string, home = gridbuildHome()): Promise<number> {
  const shared = resolve(home, 'lessons.md');
  const folders = existsSync(home) ? readdirSync(home).map((name) => join(home, name)) : [];
  const find = () => [...new Set([...folders, stateDir].map((dir) => resolve(dir, 'lessons.md')))].filter((f) => f !== shared && readText(f).startsWith(OLD_HEADER));
  if (!find().length) return 0;
  mkdirSync(home, { recursive: true });
  return locked(shared, () => {
    // Looked for again: another process may have just moved them.
    const files = find();
    const date = (line: string) => /\((\d{4}-\d\d-\d\d)\)\s*$/.exec(line)?.[1] ?? '';
    const lines = files.flatMap((f) => readText(f).split('\n').filter(isLesson)).map((l) => redact(l).trimEnd());
    const added = addLines(shared, lines.sort((a, b) => date(a).localeCompare(date(b))), true);
    for (const f of files) renameSync(f, f.replace(/\.md$/, '-moved.md'));
    return added;
  });
}
