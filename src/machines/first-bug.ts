// The end of `gridbuild machines add`: shows a few open issues that look like bugs in the app, and asks which one to
// fix now and whether to keep watching. It only reads from GitHub, and starts nothing without a clear yes.
import { readKeys } from '../app-keys.ts';
import type { Exec } from '../exec.ts';
import { steeringCheck } from '../github.ts';
import { isMac } from '../platform.ts';
import { hideKeys } from '../redact.ts';
import { BLOCKED, FAILED, WORKING } from '../watch.ts';
import { bold, yellow, type Screen } from './screen.ts';
import { plain } from './ssh.ts';

export interface Bug {
  number: number;
  title: string;
  by: string;
  /** In a public repo, someone without write access wrote part of it. */
  stranger: boolean;
}

interface GhIssue {
  number: number;
  title: string;
  labels?: { name: string }[];
  author?: { login?: string };
  comments?: { author?: { login?: string } }[];
}

const SHOWN = 5;
const NOT_A_BUG = /^(enhancement|feature|feature request|question|documentation|docs|duplicate|invalid|wontfix)$/i;
const BUG_WORDS = /\b(bugs?|crash\w*|broken|breaks?|fails?|failing|error|freez\w*|frozen|stuck|wrong|missing|blank|overlap\w*|cut off|(does|do|is|are|can|won)(n't| not|'t|not)|no longer|not (work|show|load|open|sav)\w*)\b/i;

/** Up to five open issues that look like bugs, the ones labelled as a bug first. Undefined when GitHub won't show them. */
export async function findBugs(exec: Exec, repo: string): Promise<Bug[] | undefined> {
  const [list, view] = await Promise.all([
    exec('gh', ['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,labels,author,comments'], { timeoutMs: 60_000 }),
    exec('gh', ['repo', 'view', repo, '--json', 'visibility', '--jq', '.visibility'], { timeoutMs: 30_000 }),
  ]);
  if (list.code !== 0) return undefined;
  let issues: GhIssue[];
  try { issues = JSON.parse(list.stdout) as GhIssue[]; } catch { return undefined; }
  const labelled = (i: GhIssue) => !!i.labels?.some((l) => /\bbug\b/i.test(l.name));
  const open = issues.filter((i) => !i.labels?.some((l) => [WORKING, FAILED, BLOCKED].includes(l.name) || NOT_A_BUG.test(l.name)));
  const bugs = [...open.filter(labelled), ...open.filter((i) => !labelled(i) && BUG_WORDS.test(i.title))].slice(0, SHOWN);
  const everyoneIn = view.code === 0 && ['PRIVATE', 'INTERNAL'].includes(view.stdout.trim());
  const canWrite = steeringCheck(exec, async () => repo);
  // Someone may have pasted a key into a title. When the saved ones can't be read, nothing could tell.
  const known = !isMac() || await readKeys(exec, repo).then(() => true, () => false);
  return Promise.all(bugs.map(async (i) => {
    const authors = [...new Set([i, ...(i.comments ?? [])].map((x) => x.author?.login ?? ''))];
    return {
      number: i.number, title: known ? hideKeys(plain(i.title)) : '(title not shown: the saved keys can\'t be read)', by: plain(i.author?.login ?? '') || 'someone',
      stranger: !everyoneIn && (await Promise.all(authors.map(canWrite))).includes(false),
    };
  }));
}

export interface FirstBugOptions {
  exec: Exec;
  screen: Screen;
  interactive: boolean;
  /** This folder's repo, when it is one the team works on and has its gridbuild.json. */
  repo?: string;
  /** The label `gridbuild watch` looks for. Undefined when it can't watch here: from a fork, or in a dry run. */
  watchLabel?: string;
  /** From flags: an issue number, or "none". */
  firstBug?: string;
  watch?: boolean;
  write: (line: string) => void;
  once: (issue: string) => Promise<number>;
  keepWatching: () => Promise<number>;
}

const LATER = 'When you want it to work on its own, run `gridbuild watch` in your app\'s folder.';

/** Returns the exit code. */
export async function firstBug(o: FirstBugOptions): Promise<number> {
  const { screen, write, repo } = o;
  if (!repo) {
    if (o.watch || (o.firstBug && o.firstBug !== 'none')) {
      write('Nothing was started: this folder isn\'t one of your team\'s repos with a gridbuild.json. Run it in your app\'s folder.');
      return 1;
    }
    write(LATER);
    return 0;
  }
  let code = 0;
  let issue = o.firstBug;
  let ask = o.interactive && !!o.watchLabel;
  if (!issue && o.interactive) {
    const bugs = await findBugs(o.exec, repo);
    if (bugs?.length) issue = await pick(o, repo, bugs);
    else {
      write(bugs ? `\nNo open issue in ${repo} looks like a bug in the app.` : `\nCouldn't read the issues of ${repo}. Check that \`gh\` is signed in and can see it.`);
      ask = false;
    }
  }
  if (issue && issue !== 'none') {
    // The job gets the terminal back, so Ctrl-C stops it cleanly.
    screen.pause?.();
    code = await o.once(issue);
  }
  // Ctrl-C while it worked.
  if (code === 130) return code;
  const watch = o.watch ?? (ask && await screen.confirm(`\nKeep watching ${repo}? This machine fixes issues labelled "${o.watchLabel}" until you press Ctrl-C.`, false));
  if (watch) {
    screen.pause?.();
    return await o.keepWatching() || code;
  }
  if (o.watchLabel) write(LATER);
  return code;
}

async function pick(o: FirstBugOptions, repo: string, bugs: Bug[]): Promise<string | undefined> {
  o.write(`\n${bold('Which bug should it fix first?')} From ${repo}.`);
  if (bugs.some((b) => b.stranger)) o.write(yellow('"From outside": someone without write access wrote part of it. The AI reads that too, so read the issue first.'));
  const note = (b: Bug) => `${b.stranger ? 'from outside · ' : ''}by ${b.by}`;
  // The title gives way, so who wrote it always fits on the line.
  const room = Math.max(16, (process.stdout.columns || 80) - 5 - Math.max(...bugs.map((b) => note(b).length)));
  const cut = (t: string) => (t.length > room ? `${t.slice(0, room - 1)}…` : t);
  const at = await o.screen.one([
    ...bugs.map((b) => ({ text: cut(`#${b.number} ${b.title}`), note: note(b) })),
    { text: 'None for now' },
  ], bugs.length);
  const bug = bugs[at];
  if (!bug) return undefined;
  return await o.screen.confirm(`Fix #${bug.number} now? It runs your coding agent on this machine and opens a pull request.`, false) ? String(bug.number) : undefined;
}
