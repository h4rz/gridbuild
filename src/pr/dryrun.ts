// --dry-run: instead of calling GitHub, write the branch name, PR body and proof to the
// task's local folder (<stateDir>/runs/<task id>/).
import { writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { run, type Exec } from '../exec.ts';
import { hideKeys } from '../redact.ts';
import type { PullRequest } from '../types.ts';
import { git } from '../worktree.ts';
import { knowAllKeys } from '../app-keys.ts';
import type { PrHost } from './host.ts';

export function dryRunHost(opts: { stateDir: string; baseBranch: string; exec?: Exec }): PrHost {
  const exec = opts.exec ?? run;
  const runDir = (taskId: string) => join(opts.stateDir, 'runs', taskId);
  const taskOf = (pr: PullRequest) => basename(pr.worktree);

  async function writeBranch(pr: Pick<PullRequest, 'branch' | 'worktree'>): Promise<void> {
    const dir = runDir(taskOf(pr));
    const head = await git(exec, pr.worktree, ['rev-parse', 'HEAD']);
    const log = await git(exec, pr.worktree, ['log', '--format=%h %s', `${opts.baseBranch}..HEAD`]);
    const diff = await git(exec, pr.worktree, ['diff', `${opts.baseBranch}...HEAD`]);
    await knowAllKeys(exec);
    await writeFile(
      join(dir, 'branch.txt'),
      `branch: ${pr.branch}\nbase: ${opts.baseBranch}\nhead: ${head}\nworktree: ${pr.worktree}\n\ncommits:\n${hideKeys(log)}\n`,
    );
    await writeFile(join(dir, 'diff.patch'), hideKeys(diff) + '\n');
  }

  return {
    async publishProof(taskId, files) {
      // The videos are already in the run folder; link to them relative to pr.md.
      return Object.fromEntries(files.map((f) => [basename(f), relative(runDir(taskId), f)]));
    },

    async open(req) {
      await writeFile(join(req.runDir, 'pr.md'), `# ${req.title}${req.draft ? ' (draft)' : ''}\n\n${req.body}\n`);
      const pr: PullRequest = { url: pathToFileURL(join(req.runDir, 'pr.md')).href, branch: req.branch, worktree: req.worktree };
      await writeBranch(pr);
      return pr;
    },

    async push(pr) {
      await writeBranch(pr);
    },
  };
}
