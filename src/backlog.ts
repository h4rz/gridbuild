// The repo's labelled issues on GitHub: which are free to work, and the labels that say how each one is going.
import { firstLine, type RunResult } from './exec.ts';
import { mentionedIssues, resolveRepo, steeringCheck, type OpenPr } from './github.ts';
import type { RunnerDeps } from './runner.ts';
import type { Task } from './types.ts';
import { branchFor } from './worktree.ts';

export const WORKING = 'gridbuild-working';
export const FAILED = 'gridbuild-failed';
export const BLOCKED = 'gridbuild-blocked';

const LABELS: [string, string, string][] = [
  [WORKING, '0e8a16', 'Gridbuild is working on this'],
  [FAILED, 'b60205', 'Gridbuild tried and stopped. Remove this label to let it try again'],
  [BLOCKED, 'fbca04', 'Gridbuild needs a person: read its note, then remove this label to let it try again'],
];

export interface GitHub {
  repo: string;
  gh(args: string[]): Promise<RunResult>;
  /** Like `gh`, but throws when the command fails. */
  must(args: string[]): Promise<string>;
  canSteer(login: string): Promise<boolean>;
}

export async function connect(d: RunnerDeps): Promise<GitHub> {
  const repo = await resolveRepo(d.exec, d.config.repoDir, d.config.github.repo);
  if (!repo) throw new Error('Cannot tell which GitHub repo to watch: `origin` is not a GitHub remote. Set "github.repo" in gridbuild.json.');
  const gh = (args: string[]) => d.exec('gh', args, { cwd: d.config.repoDir, timeoutMs: 60_000 });
  return {
    repo,
    gh,
    async must(args) {
      const r = await gh(args);
      if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
      return r.stdout;
    },
    canSteer: steeringCheck(d.exec, async () => repo, d.config.approval.allowedUsers),
  };
}

/** Creates Gridbuild's labels in the repo, or updates them. */
export async function createLabels(github: GitHub): Promise<void> {
  for (const [name, color, description] of LABELS) {
    await github.must(['label', 'create', name, '--repo', github.repo, '--color', color, '--description', description, '--force']);
  }
}

/** False when GitHub didn't take it. */
export async function labels(github: GitHub, task: Task, add: string[], remove: string[]): Promise<boolean> {
  const args = ['issue', 'edit', task.ref, '--repo', github.repo];
  for (const l of add) args.push('--add-label', l);
  for (const l of remove) args.push('--remove-label', l);
  return (await github.gh(args)).code === 0;
}

/**
 * The tasks that already have an open pull request, from one list. Only for skipping issues cheaply: it holds
 * the newest 1000 pull requests, and none when GitHub can't list them, so an issue missing here still needs its own check.
 */
async function tasksWithPrs(github: GitHub): Promise<Set<string>> {
  const r = await github.gh(['pr', 'list', '--repo', github.repo, '--state', 'open', '--json', 'url,title,body,headRefName,isCrossRepository', '--limit', '1000']);
  let prs: OpenPr[] = [];
  try {
    if (r.code === 0) prs = JSON.parse(r.stdout) as OpenPr[];
  } catch {
    // Cut short: too long for one command's output.
  }
  const found = new Set<string>();
  for (const pr of prs) {
    for (const ref of mentionedIssues(pr)) found.add(`github-${ref}`);
    // Gridbuild's own, from any machine. A fork's branch of the same name claims nothing.
    if (pr.isCrossRepository === false && pr.headRefName?.startsWith(branchFor(''))) found.add(pr.headRefName.slice(branchFor('').length));
  }
  return found;
}

export interface Issue {
  number: number;
  title: string;
  labels?: { name: string }[];
  createdAt: string;
}

/** The open issues with the watch label, oldest first. `free` gives the task for one that nobody is on. */
export async function watchedIssues(d: RunnerDeps, github: GitHub): Promise<{ issues: Issue[]; free(issue: Issue): Promise<Task | undefined> }> {
  const { label } = d.config.watch;
  const issues = JSON.parse(await github.must(['issue', 'list', '--repo', github.repo, '--label', label, '--state', 'open', '--json', 'number,title,labels,createdAt', '--limit', '1000'])) as Issue[];
  issues.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const source = d.sources.find((s) => s.name === 'github');
  let withPrs: Set<string> | undefined;
  // Write access itself: approval.allowedUsers may approve plans, not start work.
  const canWrite = steeringCheck(d.exec, async () => github.repo);
  return {
    issues,
    async free(issue) {
      // Labelled by Gridbuild: worked on somewhere, or waiting for a person to remove the label.
      if (issue.labels?.some((l) => [WORKING, FAILED, BLOCKED].includes(l.name))) return undefined;
      const task: Task = { id: `github-${issue.number}`, source: 'github', ref: String(issue.number), title: issue.title, body: '' };
      withPrs ??= await tasksWithPrs(github);
      if (withPrs.has(task.id)) return undefined;
      // About to start, so ask about this one issue: the list may be incomplete or minutes old.
      if ((await source?.openPullRequests?.(task))?.length) return undefined;
      // In a public repo the label can come from someone who can't write, such as through an issue form that sets it.
      if (d.config.publicRepo) {
        const by = (await github.must(['api', `repos/${github.repo}/issues/${issue.number}/events`, '--paginate', '--jq', `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | .actor.login // ""`])).trim().split('\n').at(-1)!;
        if (!(await canWrite(by))) return undefined;
      }
      return task;
    },
  };
}
