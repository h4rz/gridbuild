// GitHub: one issue for `gridbuild once <number>`, read with `gh issue view`, notes a person must
// read posted back on the issue, and plan approvals from people with write access (or listed in
// approval.allowedUsers): the approval label, or an `approve` reply.
import { firstLine, run, type Exec } from './exec.ts';
import type { Source, Task } from './types.ts';

const FIELDS = 'number,title,body,url,labels,author,comments';
/** The newest comments the AI engineer reads, each cut to a length that keeps the prompt small. */
const MAX_COMMENTS = 30;
const MAX_COMMENT_CHARS = 2_000;
/** GitHub's own levels: it reports maintain, and custom roles that can write, as write. */
const WRITE_LEVELS = new Set(['admin', 'write']);

interface GhIssue {
  number: number;
  title: string;
  body?: string;
  url?: string;
  labels?: { name: string }[];
  author?: { login?: string };
  comments?: { author?: { login?: string }; body?: string; createdAt?: string }[];
}

/** Everyone who wrote part of an issue, blank and cut comments included. '' when GitHub doesn't say who. */
const issueAuthors = (issue: Pick<GhIssue, 'author' | 'comments'>) => [...new Set([issue, ...(issue.comments ?? [])].map((x) => x.author?.login ?? ''))];

export function issueToTask(issue: GhIssue): Task {
  const labels = (issue.labels ?? []).map((l) => l.name);
  // Every comment, oldest first: a later decision in the thread often changes what the issue asks for.
  const comments = (issue.comments ?? []).filter((c) => c.body?.trim()).slice(-MAX_COMMENTS).map((c) => {
    const text = c.body!.trim();
    return `${c.author?.login ?? 'someone'}${c.createdAt ? ` (${c.createdAt.slice(0, 10)})` : ''}: ${text.length > MAX_COMMENT_CHARS ? `${text.slice(0, MAX_COMMENT_CHARS)} [cut]` : text}`;
  });
  const thread = comments.length ? `Comments, oldest first (a newer comment overrides older ones and the description):\n\n${comments.join('\n\n')}` : '';
  const body = [issue.body?.trim() ?? '', labels.length ? `Labels: ${labels.join(', ')}` : '', thread].filter(Boolean).join('\n\n');
  return { id: `github-${issue.number}`, source: 'github', ref: String(issue.number), title: issue.title, body, url: issue.url, authors: issueAuthors(issue) };
}

/**
 * "owner/repo" from a GitHub remote, including SSH host aliases such as `git@github.com-work:owner/repo.git`. The
 * whole address counts: another host with github.com in its path or name isn't GitHub, and must not get an app's keys.
 */
export function parseRemote(url: string): string | undefined {
  const host = '(?:www\\.|ssh\\.)?github\\.com';
  const from = `(?:(?:https?|git)://(?:[^@/\\s]+@)?${host}(?::\\d+)?/|ssh://(?:[^@/\\s]+@)?${host}(?:-[\\w-]+)?(?::\\d+)?/|(?:[^@/:\\s]+@)?${host}(?:-[\\w-]+)?:/?)`;
  return new RegExp(`^${from}([^/\\s]+/[^/\\s]+?)(?:\\.git)?/?$`).exec(url.trim())?.[1];
}

/**
 * The GitHub repo to work on: the configured one, else the repo behind `origin`.
 * Always passed to gh explicitly, so a fork's PRs and issues never go to its upstream.
 */
export async function resolveRepo(exec: Exec, repoDir: string, configured?: string): Promise<string | undefined> {
  if (configured) return configured;
  const r = await exec('git', ['remote', 'get-url', 'origin'], { cwd: repoDir, timeoutMs: 15_000 });
  return r.code === 0 ? parseRemote(r.stdout) : undefined;
}

/**
 * Whether someone may steer the AI engineer: write, maintain or admin permission on the repo,
 * or listed in `allowedUsers`. Answers are cached for the run; a failed check is asked again next time.
 */
export function steeringCheck(exec: Exec, repo: () => Promise<string>, allowedUsers: string[] = []): (login: string) => Promise<boolean> {
  const allowed = new Set(allowedUsers.map((u) => u.toLowerCase()));
  const cache = new Map<string, boolean>();
  return async (login) => {
    if (!login) return false;
    if (allowed.has(login.toLowerCase())) return true;
    const known = cache.get(login);
    if (known !== undefined) return known;
    const r = await exec('gh', ['api', `repos/${await repo()}/collaborators/${encodeURIComponent(login)}/permission`, '--jq', '.permission'], { timeoutMs: 30_000 });
    // 404 means not a collaborator; other failures are not cached, so the next poll asks again.
    if (r.code !== 0 && !/HTTP 404/.test(r.stderr)) return false;
    const ok = r.code === 0 && WRITE_LEVELS.has(r.stdout.trim());
    cache.set(login, ok);
    return ok;
  };
}

/**
 * Contributing to a repo you can't push to: issues and pull requests are on `upstream` ("github.repo"),
 * branches go to your fork behind `origin`, and `remote` is the git remote that points at upstream.
 */
export interface Fork {
  upstream: string;
  fork: string;
  /** The fork's owner, for `--head <owner>:<branch>`. */
  owner: string;
  remote: string;
}

/**
 * How `github.repo` relates to `origin`. The same repo, or none configured: nothing to say.
 * Origin a fork of github.repo: a `fork`. Anything else: a `problem`, since branches are pushed to origin.
 */
export async function checkRepo(exec: Exec, repoDir: string, configured: string | undefined): Promise<{ fork?: Fork; problem?: string }> {
  if (!configured) return {};
  const r = await exec('git', ['remote', 'get-url', 'origin'], { cwd: repoDir, timeoutMs: 15_000 });
  const origin = r.code === 0 ? parseRemote(r.stdout) : undefined;
  if (origin?.toLowerCase() === configured.toLowerCase()) return {};
  const where = r.code === 0 ? (origin ? `github.com/${origin}` : 'not a GitHub repo') : 'missing';
  const mismatch = `"github.repo" is ${configured}, but origin is ${where}, which is neither that repo nor your fork of it. Gridbuild pushes branches to origin. Point origin at ${configured}, or at your fork of it (\`gh repo fork ${configured} --clone\`).`;
  if (!origin) return { problem: mismatch };
  const parent = await exec('gh', ['api', `repos/${origin}`, '--jq', '.parent.full_name // ""'], { timeoutMs: 30_000 });
  if (parent.code !== 0) return { problem: `Could not ask GitHub whether ${origin} is a fork of ${configured}: ${firstLine(parent.stderr || parent.stdout)}` };
  if (parent.stdout.trim().toLowerCase() !== configured.toLowerCase()) return { problem: mismatch };
  const remotes = await exec('git', ['remote', '-v'], { cwd: repoDir, timeoutMs: 15_000 });
  const remote = remotes.stdout.split('\n').map((l) => l.split(/\s+/)).find(([, url, kind]) => kind === '(fetch)' && parseRemote(url ?? '')?.toLowerCase() === configured.toLowerCase())?.[0];
  if (!remote) return { problem: `origin is your fork ${origin}, but no git remote points at ${configured}, so Gridbuild can't branch from its latest code. Run \`git remote add upstream https://github.com/${configured}.git\`.` };
  return { fork: { upstream: configured, fork: origin, owner: origin.split('/')[0], remote } };
}

/** A reply that approves: its first line is "approve", "approved" or "/approve". */
export const APPROVE_REPLY = /^\s*\/?approved?\s*[.!]?\s*$/i;

export interface OpenPr {
  url: string;
  title?: string;
  body?: string;
  headRefName?: string;
  isCrossRepository?: boolean;
}

/** The issues a pull request mentions, by number. The one its own Gridbuild branch is for doesn't count. */
export function mentionedIssues(pr: OpenPr): string[] {
  const refs = [...`${pr.title ?? ''}\n${pr.body ?? ''}`.matchAll(/(?:#|\/issues\/)(\d+)/g)].map((m) => m[1]);
  return refs.filter((ref) => pr.headRefName !== `gridbuild/github-${ref}`);
}

export function githubSource(opts: { repoDir: string; repo?: string; allowedUsers?: string[]; approvalLabel?: string; exec?: Exec }): Source {
  const exec = opts.exec ?? run;
  let repo: string | undefined;

  async function repoName(): Promise<string> {
    repo ??= await resolveRepo(exec, opts.repoDir, opts.repo);
    if (!repo) throw new Error('Cannot tell which GitHub repo to use: `origin` is not a GitHub remote. Set "github.repo" in gridbuild.json.');
    return repo;
  }

  async function gh(args: string[]): Promise<string> {
    const r = await exec('gh', args, { cwd: opts.repoDir, timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
    return r.stdout;
  }

  const canSteer = steeringCheck(exec, repoName, opts.allowedUsers);

  return {
    name: 'github',
    // The person at this machine chose the issue, so no label check.
    async get(ref) {
      return issueToTask(JSON.parse(await gh(['issue', 'view', ref, '--json', FIELDS, '--repo', await repoName()])));
    },
    // Someone else's open pull request for this issue: Gridbuild doesn't open a second one.
    async openPullRequests(task) {
      const prs = JSON.parse(await gh(['pr', 'list', '--repo', await repoName(), '--state', 'open', '--search', `${task.ref} in:title,body`, '--json', 'url,title,body,headRefName', '--limit', '50'])) as OpenPr[];
      return prs.filter((pr) => mentionedIssues(pr).includes(task.ref)).map((pr) => pr.url);
    },
    // Only notes a person must read (a plan, a bug it could not reproduce): the PR already links the issue.
    async report(task, message) {
      const r = await exec('gh', ['issue', 'comment', task.ref, '--repo', await repoName(), '--body-file', '-'], { cwd: opts.repoDir, timeoutMs: 300_000, input: message });
      if (r.code !== 0) throw new Error(`gh issue comment failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
    },
    async approval(task, since) {
      const repo = await repoName();
      const label = opts.approvalLabel ?? 'gridbuild-approved';
      const events = (await gh(['api', `repos/${repo}/issues/${task.ref}/events`, '--paginate', '--jq', '.[] | select(.event == "labeled") | {label: .label.name, login: .actor.login, at: .created_at}']))
        .split('\n').filter(Boolean).map((l) => JSON.parse(l) as { label?: string; login?: string; at?: string });
      const comments = (await gh(['api', `repos/${repo}/issues/${task.ref}/comments`, '--paginate', '--jq', '.[] | {login: .user.login, body, at: .created_at}']))
        .split('\n').filter(Boolean).map((l) => JSON.parse(l) as { login?: string; body?: string; at?: string });
      const after = (at: string | undefined) => !!at && Date.parse(at) >= Date.parse(since);
      const candidates = [
        ...events.filter((e) => e.label === label && after(e.at)),
        ...comments.filter((c) => after(c.at) && APPROVE_REPLY.test((c.body ?? '').split('\n')[0])),
      ];
      for (const c of candidates) if (c.login && (await canSteer(c.login))) return c.login;
      return undefined;
    },
    async onlyWriters(task) {
      if (!task.authors) return false;
      // Asked again too: the AI engineer can open the issue's link and read what was added since.
      const now = JSON.parse(await gh(['issue', 'view', task.ref, '--json', 'author,comments', '--repo', await repoName()])) as GhIssue;
      // Write access itself, asked now: approval.allowedUsers may approve plans, not teach every project.
      const canWrite = steeringCheck(exec, repoName);
      for (const login of new Set([...task.authors, ...issueAuthors(now)])) if (!(await canWrite(login))) return false;
      return true;
    },
  };
}
