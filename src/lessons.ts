// Gridbuild's own lessons about its process (a missing tap tool, a recording that failed, a build
// command it had to learn), kept in lessons.md in the state folder. That file never touches the
// customer's code. A lesson the AI engineer wrote itself while driving a device (where it reads
// untrusted task text) waits in lessons-pending.md until a person runs `gridbuild lessons approve`.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Lessons } from './types.ts';

/** Where older versions saved every lesson, in the target repo. No longer written. */
export const LEGACY_LESSONS_PATH = '.gridbuild/lessons.md';
export const DEFAULT_MAX_LESSONS = 30;

const PROCESS_HEADER = `# Gridbuild lessons

Problems with how Gridbuild itself worked, so it does better next time. Short and pruned to the newest few.
`;

const PENDING_HEADER = `# Gridbuild lessons waiting for review

Lessons the AI engineer wrote while filming. None is used until you run \`gridbuild lessons approve\`.
`;

const today = () => new Date().toISOString().slice(0, 10);
/** The rule alone, without its "(from ..., date)" or "(date)" tail. */
const ruleOf = (line: string) => line.replace(/^\s*-\s*/, '').replace(/\s*\((?:from|\d{4}-)[^()]*\)\s*$/, '').trim();
const oneLine = (s: string) => s.trim().replace(/\s*\n\s*/g, ' ');
/** The rule without its "(from ..., date)" tail, lowercased and stripped of punctuation, to spot repeats. */
const key = (line: string) => line.replace(/^\s*-\s*/, '').replace(/\s*\((?:from|\d{4}-)[^()]*\)\s*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Gridbuild's lessons, plus the pending ones for `gridbuild lessons`. */
export interface FileLessons extends Lessons {
  addPending(rule: string, from?: string): Promise<boolean>;
  /** Lessons waiting for review, oldest first, as their lines without the leading "- ". */
  pending(): Promise<string[]>;
  /** Moves pending lessons into lessons.md: the given 1-based numbers, or all. Returns the rules moved. */
  approvePending(numbers?: number[]): Promise<string[]>;
  /** Deletes pending lessons: the given 1-based numbers, or all. Returns the rules dropped. */
  dropPending(numbers?: number[]): Promise<string[]>;
}

export function fileLessons(stateDir: string, max = DEFAULT_MAX_LESSONS): FileLessons {
  const processFile = join(stateDir, 'lessons.md');
  const pendingFile = join(stateDir, 'lessons-pending.md');
  const readProcess = () => readFile(processFile, 'utf8').catch(() => '');
  const readPending = async () => (await readFile(pendingFile, 'utf8').catch(() => '')).split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  const writePending = async (lines: string[]) => {
    await mkdir(dirname(pendingFile), { recursive: true });
    await writeFile(pendingFile, `${PENDING_HEADER}${lines.length ? `\n${lines.map((l) => `- ${l}`).join('\n')}\n` : ''}`);
  };
  /** Splits the pending lessons into the chosen ones and the rest. */
  const choose = async (numbers?: number[]) => {
    const lines = await readPending();
    const bad = (numbers ?? []).filter((n) => !Number.isInteger(n) || n < 1 || n > lines.length);
    if (bad.length) throw new Error(`No pending lesson ${bad.join(', ')}. There ${lines.length === 1 ? 'is 1' : `are ${lines.length}`}; see \`gridbuild lessons\`.`);
    const picked = (_: string, i: number) => !numbers?.length || numbers.includes(i + 1);
    return { chosen: lines.filter(picked), rest: lines.filter((l, i) => !picked(l, i)) };
  };
  const legacy = async (repoDir: string) => (await readFile(join(repoDir, LEGACY_LESSONS_PATH), 'utf8').catch(() => '')).trim();
  const lessons: FileLessons = {
    async read(repoDir) {
      const own = (await readProcess()).trim();
      const old = await legacy(repoDir);
      return [own, old && `## From the old ${LEGACY_LESSONS_PATH} (still followed until moved into the repo's rules file)\n\n${old}`].filter(Boolean).join('\n\n');
    },
    legacy,
    async addProcess(rule) {
      const text = oneLine(rule);
      if (!text) return false;
      const lines = (await readProcess()).split('\n').filter((l) => l.startsWith('- '));
      if (lines.some((l) => key(l) === key(text))) return false;
      lines.push(`- ${text} (${today()})`);
      await mkdir(dirname(processFile), { recursive: true });
      await writeFile(processFile, `${PROCESS_HEADER}\n${lines.slice(-Math.max(1, max)).join('\n')}\n`);
      return true;
    },
    async addPending(rule, from) {
      const text = oneLine(rule);
      if (!text) return false;
      const lines = await readPending();
      const approved = (await readProcess()).split('\n').filter((l) => l.startsWith('- '));
      if ([...lines, ...approved].some((l) => key(l) === key(text))) return false;
      lines.push(`${text} (${from ? `from ${from}, ` : ''}${today()})`);
      await writePending(lines.slice(-Math.max(1, max)));
      return true;
    },
    pending: readPending,
    async approvePending(numbers) {
      const { chosen, rest } = await choose(numbers);
      const moved: string[] = [];
      for (const line of chosen) if (await lessons.addProcess(ruleOf(line))) moved.push(ruleOf(line));
      await writePending(rest);
      return moved;
    },
    async dropPending(numbers) {
      const { chosen, rest } = await choose(numbers);
      await writePending(rest);
      return chosen.map(ruleOf);
    },
  };
  return lessons;
}
