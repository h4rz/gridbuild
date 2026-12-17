// Where pull requests go. `githubHost` uses `gh` and `git push`; `dryRunHost` (dryrun.ts)
// writes everything to a local folder instead.
import { rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { firstLine, run, type Exec, type RunOptions } from '../exec.ts';
import type { PullRequest, Task } from '../types.ts';
import { AI_LABEL_DESCRIPTION } from '../public-repo.ts';
import { resolveRepo } from '../github.ts';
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
  /** Puts proof files where the PR body can link to them. Returns file name -> link. */
  publishProof(taskId: string, files: string[]): Promise<Record<string, string>>;
  /** Opens the PR for a pushed branch, or returns the one already open for it (in any state). */
  open(req: OpenRequest): Promise<PullRequest>;
  push(pr: Pick<PullRequest, 'branch' | 'worktree'>): Promise<void>;
  /** How many pull requests Gridbuild has open (its own `gridbuild/` branches in this repo, drafts included). */
  openPrs?(): Promise<number>;
}

/** Videos live on this branch, never in the fix diff. */
export const PROOF_BRANCH = 'gridbuild-proof';

export function githubHost(opts: { repoDir: string; baseBranch: string; stateDir: string; repo?: string; publicRepo?: boolean; exec?: Exec }): PrHost {
  const exec = opts.exec ?? run;
  let repoUrl: string | undefined;
  let repoName: string | undefined;

  async function repo(): Promise<string> {
    repoName ??= await resolveRepo(exec, opts.repoDir, opts.repo);
    if (!repoName) throw new Error('Cannot tell which GitHub repo to use: `origin` is not a GitHub remote. Set "github.repo" in gridbuild.json.');
    return repoName;
  }

  async function cmd(command: string, args: string[], o: RunOptions = {}): Promise<string> {
    const r = await exec(command, args, { cwd: opts.repoDir, timeoutMs: 60_000, ...o });
    if (r.code !== 0) {
      throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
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

  return {
    async publishProof(taskId, files) {
      if (!files.length) return {};
      repoUrl ??= await gh(['repo', 'view', await repo(), '--json', 'url', '--jq', '.url']);
      // Commit the files onto the proof branch with a private index, without touching any checkout.
      const localRef = 'refs/gridbuild/proof';
      const fetched = await exec('git', ['fetch', 'origin', `+refs/heads/${PROOF_BRANCH}:${localRef}`], { cwd: opts.repoDir, timeoutMs: 120_000 });
      const parent = fetched.code === 0 ? await git(['rev-parse', localRef]) : undefined;
      const index = join(opts.stateDir, `proof-index-${taskId}`);
      const env = { GIT_INDEX_FILE: index };
      try {
        await git(parent ? ['read-tree', parent] : ['read-tree', '--empty'], { env });
        for (const file of files) {
          const sha = await git(['hash-object', '-w', file]);
          await git(['update-index', '--add', '--cacheinfo', `100644,${sha},${taskId}/${basename(file)}`], { env });
        }
        const tree = await git(['write-tree'], { env });
        const commit = await git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `Proof for ${taskId}`]);
        await git(['push', 'origin', `${commit}:refs/heads/${PROOF_BRANCH}`], { timeoutMs: 300_000 });
      } finally {
        await rm(index, { force: true });
      }
      return Object.fromEntries(files.map((f) => [basename(f), `${repoUrl}/blob/${PROOF_BRANCH}/${taskId}/${basename(f)}`]));
    },

    async open(req) {
      const target = await repo();
      const toPr = (url: string, n?: number) => ({ url, number: n ?? Number(url.split('/').pop()), branch: req.branch, worktree: req.worktree });
      // After a restart the PR may already exist; never open a second one for the branch.
      // Only a pull request from a branch in this repo counts: anyone can open one from a fork with the same branch name.
      const found = JSON.parse(await gh(['pr', 'list', '--repo', target, '--head', req.branch, '--state', 'all', '--json', 'url,number,isCrossRepository', '--limit', '10']) || '[]') as { url: string; number: number; isCrossRepository?: boolean }[];
      const existing = found.filter((p) => !p.isCrossRepository);
      const labels = req.labels ?? [];
      if (labels.length) await ensureLabels(target, labels);
      const bodyFile = join(req.runDir, 'pr-body.md');
      await writeFile(bodyFile, req.body);
      if (existing[0]?.url) {
        // Refresh the description, so proof filmed after a resume shows up on the PR.
        await gh(['pr', 'edit', String(existing[0].number), '--repo', target, '--body-file', bodyFile, ...labels.flatMap((l) => ['--add-label', l])]);
        return toPr(existing[0].url, existing[0].number);
      }
      const out = await gh(['pr', 'create', '--repo', target, '--base', opts.baseBranch, '--head', req.branch, '--title', req.title, '--body-file', bodyFile, ...(req.draft ? ['--draft'] : []), ...labels.flatMap((l) => ['--label', l])]);
      const url = out.split('\n').reverse().find((l) => l.startsWith('https://'));
      if (!url) throw new Error(`gh pr create gave no URL: ${firstLine(out)}`);
      const pr = toPr(url);
      // On a public repo the branch must live in this repo, never in a fork.
      if (opts.publicRepo && (await gh(['pr', 'view', String(pr.number), '--repo', target, '--json', 'isCrossRepository', '--jq', '.isCrossRepository'])) !== 'false') {
        throw new Error(`Pull request ${url} comes from a fork. On a public repo Gridbuild pushes its branches to ${target} itself and never opens a pull request from a fork.`);
      }
      return pr;
    },

    async push(pr) {
      await git(['push', '-u', 'origin', pr.branch], { cwd: pr.worktree, timeoutMs: 300_000 });
    },

    async openPrs() {
      const target = await repo();
      const filter = `[.[] | select((.head.repo.full_name // "" | ascii_downcase) == ${JSON.stringify(target.toLowerCase())}) | select(.head.ref | startswith(${JSON.stringify(branchFor(''))}))] | length`;
      const counts = (await gh(['api', '--paginate', `repos/${target}/pulls?state=open&per_page=100`, '--jq', filter])).split('\n');
      if (counts.some((n) => !/^\d+$/.test(n))) throw new Error('GitHub did not return pull request counts.');
      return counts.reduce((total, n) => total + Number(n), 0);
    },
  };
}
