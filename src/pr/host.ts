// Where pull requests go. `githubHost` uses `gh` and `git push`; `dryRunHost` (dryrun.ts)
// writes everything to a local folder instead.
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { firstLine, run, type Exec, type RunOptions } from '../exec.ts';
import type { PullRequest, Task } from '../types.ts';
import { knowAllKeys } from '../app-keys.ts';
import { AI_LABEL_DESCRIPTION } from '../public-repo.ts';
import { redact } from '../redact.ts';
import { resolveRepo, type Fork } from '../github.ts';
import { branchFor } from '../worktree.ts';

export interface OpenRequest {
  task: Task;
  branch: string;
  worktree: string;
  title: string;
  body: string;
  draft: boolean;
  /** Labels to put on the pull request. Each is created first if the repo has none by that name. */
  labels?: string[];
  /** The task's local folder for logs, proof and PR files. */
  runDir: string;
}

export interface PrHost {
  /** Puts proof files where the PR body can show them. Returns file name -> link. */
  publishProof(taskId: string, files: string[]): Promise<Record<string, string>>;
  /** Opens the PR for a pushed branch, or returns the one already open for it (in any state). */
  open(req: OpenRequest): Promise<PullRequest>;
  push(pr: Pick<PullRequest, 'branch' | 'worktree'>): Promise<void>;
  /** The commit the pushed branch is at now. Undefined when the branch is gone. */
  head?(pr: Pick<PullRequest, 'branch' | 'worktree'>): Promise<string | undefined>;
  /**
   * Asked before the expensive steps: why `push` or `open` would be refused at the end, if that is already
   * certain. A check that can't tell (offline, a GitHub error, a timeout) is listed in `unchecked` and stops nothing.
   * `films`: the pull request will show videos, and only an account with write access can attach them.
   */
  refusal?(req: Pick<PullRequest, 'branch' | 'worktree'> & { films: boolean }): Promise<{ reason?: string; unchecked: string[] }>;
  /**
   * How many pull requests count toward the cap, drafts included: Gridbuild's own `gridbuild/` branches
   * in this repo, or, from a fork, every pull request you have open on the upstream repo.
   */
  openPrs?(): Promise<number>;
}

/**
 * The videos are uploaded to GitHub like files dragged into the page, and stored in no repo. With `fork`,
 * the branch is in your fork and the pull request goes to the upstream repo, always as a draft, with no
 * labels: you can't add them there. You check the diff and mark it ready yourself.
 */
export function githubHost(opts: { repoDir: string; baseBranch: string; stateDir: string; repo?: string; publicRepo?: boolean; fork?: Fork; exec?: Exec }): PrHost {
  const exec = opts.exec ?? run;
  let repoName: string | undefined;

  async function repo(): Promise<string> {
    repoName ??= await resolveRepo(exec, opts.repoDir, opts.repo);
    if (!repoName) throw new Error('Cannot tell which GitHub repo to use: `origin` is not a GitHub remote. Set "github.repo" in gridbuild.json.');
    return repoName;
  }

  async function cmd(command: string, args: string[], o: RunOptions = {}): Promise<string> {
    const r = await exec(command, args, { cwd: opts.repoDir, timeoutMs: 60_000, ...o });
    if (r.code !== 0) {
      // git push starts with a "To <remote>" line; the reason is on a later error or rejected line.
      const out = r.stderr || r.stdout;
      const why = out.split('\n').map((l) => l.trim()).find((l) => /^(error:|fatal:|! \[)/.test(l)) ?? firstLine(out);
      throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed${r.timedOut ? ' (timed out)' : ''}: ${why}`);
    }
    return r.stdout.trim();
  }
  const gh = (args: string[], o?: RunOptions) => cmd('gh', args, o);
  const git = (args: string[], o?: RunOptions) => cmd('git', args, o);

  /** Creates each label the repo doesn't have yet. An existing label is left as it is. */
  async function ensureLabels(target: string, labels: string[]): Promise<void> {
    for (const name of labels) {
      const have = JSON.parse(await gh(['label', 'list', '--repo', target, '--search', name, '--json', 'name', '--limit', '100']) || '[]') as { name: string }[];
      if (have.some((l) => l.name.toLowerCase() === name.toLowerCase())) continue;
      const r = await exec('gh', ['label', 'create', name, '--repo', target, '--color', '8250df', '--description', AI_LABEL_DESCRIPTION], { cwd: opts.repoDir, timeoutMs: 60_000 });
      if (r.code !== 0 && !/already exists/i.test(r.stderr + r.stdout)) throw new Error(`gh label create failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
    }
  }

  const fork = opts.fork;

  /** Our pull requests for a branch: the open one, or, with none open, why a closed or merged one stops us. */
  async function findPr(branch: string, o?: RunOptions): Promise<{ open?: { url: string; number: number }; ended?: string }> {
    // Only a pull request from our own branch counts: anyone can open one from a fork with the same branch name.
    const found = JSON.parse(await gh(['pr', 'list', '--repo', await repo(), '--head', branch, '--state', 'all', '--json', 'url,number,state,isCrossRepository,headRepositoryOwner', '--limit', '10'], o) || '[]') as { url: string; number: number; state?: string; isCrossRepository?: boolean; headRepositoryOwner?: { login?: string } }[];
    const ours = found.filter((p) => fork ? p.isCrossRepository && p.headRepositoryOwner?.login?.toLowerCase() === fork.owner.toLowerCase() : !p.isCrossRepository);
    const open = ours.find((p) => !p.state || p.state === 'OPEN');
    if (open) return { open };
    // A closed or merged pull request was someone's decision: don't edit it or open the same one again.
    const ended = ours.find((p) => p.state && p.state !== 'OPEN');
    return ended ? { ended: `The pull request for ${branch} is ${(ended.state ?? '').toLowerCase()}: ${ended.url}. Reopen it on GitHub to update it, then run Gridbuild again.` } : {};
  }

  /** Whether git would refuse to push the branch as it is now. Sends nothing, and runs no hooks. */
  async function pushRefusal(branch: string, worktree: string, o: RunOptions): Promise<string | undefined> {
    const r = await exec('git', ['push', '--dry-run', '--porcelain', '--no-verify', 'origin', branch], { ...o, cwd: worktree });
    if (r.code === 0) return undefined;
    if (/^!/m.test(r.stdout)) return `${branch} on GitHub has commits that this machine's copy (${worktree}) doesn't have, so git would refuse to push the fix. Merge that branch into this machine's copy, or delete it on GitHub if nobody needs it (that closes its pull request), then run Gridbuild again.`;
    const denied = r.stderr.split('\n').find((l) => /Permission to \S+ denied/.test(l));
    if (denied) return `git can't push to origin: ${denied.trim()} Give that account write access, then run Gridbuild again.`;
    throw new Error(`git push --dry-run failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
  }

  /** Whether GitHub would refuse the videos in `publishProof`. The permission is empty for a GitHub App. */
  async function attachRefusal(o: RunOptions): Promise<string | undefined> {
    const target = await repo();
    const permission = await gh(['repo', 'view', target, '--json', 'viewerPermission', '--jq', '.viewerPermission'], o);
    return ['READ', 'TRIAGE'].includes(permission) ? `The GitHub account \`gh\` is signed in with can't write to ${target}, so it can't attach the videos to a pull request. Give it write access, or sign in with an account that has it, then run Gridbuild again.` : undefined;
  }

  return {
    async publishProof(_taskId, files) {
      if (!files.length) return {};
      // The endpoint behind `gh --attach`. It needs write access to the repo it is told about, so from a
      // fork that is your fork; the links work in any pull request.
      const target = fork?.fork ?? (await repo());
      const id = await gh(['api', `repos/${target}`, '--jq', '.id']);
      const links: Record<string, string> = {};
      for (const file of files) {
        const query = new URLSearchParams({ name: basename(file), content_type: 'video/mp4', repository_id: id });
        const url = await gh(['api', '-X', 'POST', `https://uploads.github.com/user-attachments/assets?${query}`, '-H', 'Content-Type: application/octet-stream', '--input', file, '--jq', '.url'], { timeoutMs: 300_000 }).catch((err: Error) => {
          // GitHub answers 404, not 403, to an account that can't write.
          throw /HTTP 404/.test(err.message) ? new Error(`Could not upload ${basename(file)}: the GitHub account \`gh\` uses has no write access to ${target}.`) : err;
        });
        if (!url.startsWith('https://')) throw new Error(`GitHub gave no link for ${basename(file)}.`);
        links[basename(file)] = url;
      }
      return links;
    },

    async open(req) {
      const target = await repo();
      const toPr = (url: string, n?: number) => ({ url, number: n ?? Number(url.split('/').pop()), branch: req.branch, worktree: req.worktree });
      // After a restart the PR may already exist; never open a second one for the branch.
      const { open: existing, ended } = await findPr(req.branch);
      if (ended) throw new Error(ended);
      const labels = fork ? [] : req.labels ?? [];
      if (labels.length) await ensureLabels(target, labels);
      const bodyFile = join(req.runDir, 'pr-body.md');
      // Last of all: a key may have been saved during the push, or while GitHub answered.
      await knowAllKeys(exec);
      const title = redact(req.title);
      await writeFile(bodyFile, redact(req.body));
      if (existing) {
        // Refresh the title and description, so proof filmed after a resume shows up on the PR.
        await gh(['pr', 'edit', String(existing.number), '--repo', target, '--title', title, '--body-file', bodyFile, ...labels.flatMap((l) => ['--add-label', l])], { timeoutMs: 300_000 });
        return toPr(existing.url, existing.number);
      }
      const head = fork ? `${fork.owner}:${req.branch}` : req.branch;
      const out = await gh(['pr', 'create', '--repo', target, '--base', opts.baseBranch, '--head', head, '--title', title, '--body-file', bodyFile, ...(req.draft || fork ? ['--draft'] : []), ...labels.flatMap((l) => ['--label', l])], { timeoutMs: 300_000 });
      const url = out.split('\n').reverse().find((l) => l.startsWith('https://'));
      if (!url) throw new Error(`gh pr create gave no URL: ${firstLine(out)}`);
      const pr = toPr(url);
      // On a public repo the branch must live in this repo, unless you are contributing from your fork.
      if (opts.publicRepo && !fork && (await gh(['pr', 'view', String(pr.number), '--repo', target, '--json', 'isCrossRepository', '--jq', '.isCrossRepository'])) !== 'false') {
        throw new Error(`Pull request ${url} comes from a fork. On a public repo Gridbuild pushes its branches to ${target} itself and never opens a pull request from a fork.`);
      }
      return pr;
    },

    async refusal(req) {
      const o = { timeoutMs: 20_000 };
      const checks = await Promise.allSettled([
        findPr(req.branch, o).then((pr) => pr.ended),
        pushRefusal(req.branch, req.worktree, o),
        // From a fork, the videos are uploaded through the fork, which you can write to.
        req.films && !fork ? attachRefusal(o) : undefined,
      ]);
      return {
        reason: checks.flatMap((c) => (c.status === 'fulfilled' && c.value ? [c.value] : []))[0],
        unchecked: checks.flatMap((c) => (c.status === 'rejected' ? [c.reason instanceof Error ? c.reason.message : String(c.reason)] : [])),
      };
    },

    async push(pr) {
      await git(['push', '-u', 'origin', pr.branch], { cwd: pr.worktree, timeoutMs: 300_000 });
    },

    async head(pr) {
      return (await git(['ls-remote', 'origin', `refs/heads/${pr.branch}`], { cwd: pr.worktree })).split(/\s/)[0] || undefined;
    },

    async openPrs() {
      const target = await repo();
      // Upstream repos cap open pull requests per person, so count all of yours, not only Gridbuild's.
      if (fork) {
        const n = await gh(['api', '-X', 'GET', 'search/issues', '-f', `q=repo:${target} is:pr is:open author:@me`, '--jq', '.total_count']);
        if (!/^\d+$/.test(n)) throw new Error('GitHub did not return a pull request count.');
        return Number(n);
      }
      const filter = `[.[] | select((.head.repo.full_name // "" | ascii_downcase) == ${JSON.stringify(target.toLowerCase())}) | select(.head.ref | startswith(${JSON.stringify(branchFor(''))}))] | length`;
      const counts = (await gh(['api', '--paginate', `repos/${target}/pulls?state=open&per_page=100`, '--jq', filter])).split('\n');
      if (counts.some((n) => !/^\d+$/.test(n))) throw new Error('GitHub did not return pull request counts.');
      return counts.reduce((total, n) => total + Number(n), 0);
    },
  };
}
