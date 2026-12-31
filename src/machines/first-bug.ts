// The end of `gridbuild machines add`: shows a few open issues that look like bugs in the app, and asks which one to
// fix now and whether to keep watching. It only reads from GitHub, and starts nothing without a clear yes.
import type { Exec } from '../exec.ts';
import { steeringCheck } from '../github.ts';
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
export async function findBugs(exec: Exec, repo: string, allowedUsers: string[] = []): Promise<Bug[] | undefined> {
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
  const canWrite = steeringCheck(exec, async () => repo, allowedUsers);
  return Promise.all(bugs.map(async (i) => {
    const authors = [...new Set([i, ...(i.comments ?? [])].map((x) => x.author?.login ?? ''))];
    return {
      number: i.number, title: plain(i.title), by: plain(i.author?.login ?? '') || 'someone',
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
  allowedUsers?: string[];
  /** False from a fork: `gridbuild watch` needs a repo you can push to. */
  canWatch: boolean;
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
  let issue = o.firstBug === 'none' ? undefined : o.firstBug;
  if (!o.firstBug && o.interactive) issue = await pick(o, repo);
  if (issue) code = await o.once(issue);
  // Ctrl-C while it worked.
  if (code === 130) return code;
  const watch = o.watch ?? (o.interactive && o.canWatch && await screen.confirm(`\nKeep watching ${repo}? This machine fixes issues labelled "gridbuild" until you press Ctrl-C.`, false));
  if (watch) return await o.keepWatching() || code;
  if (o.canWatch) write(LATER);
  return code;
}

async function pick(o: FirstBugOptions, repo: string): Promise<string | undefined> {
  const bugs = await findBugs(o.exec, repo, o.allowedUsers);
  if (!bugs?.length) {
    o.write(bugs ? `\nNo open issue in ${repo} looks like a bug in the app.` : `\nCouldn't read the issues of ${repo}. Check that \`gh\` is signed in and can see it.`);
    return undefined;
  }
  o.write(`\n${bold('Which bug should it fix first?')} From ${repo}.`);
  if (bugs.some((b) => b.stranger)) o.write(yellow('"From outside": someone without write access wrote part of it. The AI reads that too, so read the issue first.'));
  const at = await o.screen.one([
    ...bugs.map((b) => ({ text: `#${b.number} ${b.title.length > 48 ? `${b.title.slice(0, 47)}…` : b.title}`, note: `by ${b.by}${b.stranger ? ' · from outside' : ''}` })),
    { text: 'None for now' },
  ], bugs.length);
  const bug = bugs[at];
  if (!bug) return undefined;
  return await o.screen.confirm(`Fix #${bug.number} now? It runs your coding agent on this machine and opens a pull request.`, false) ? String(bug.number) : undefined;
}
