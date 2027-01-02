// One git worktree per task, on branch gridbuild/<task id>, kept outside the repo so the
// app's own tools (Metro, Jest, Xcode) never see it. Once a fix has started, Gridbuild never resets
// or cleans the task worktree before the fix is committed, so an interrupted fix is never thrown away.
import { existsSync, realpathSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { firstLine, type Exec } from './exec.ts';

export interface Worktree {
  path: string;
  branch: string;
}

/** For setup: git never runs the project's own hooks, which would see this machine's logins. */
export function withoutHooks(exec: Exec): Exec {
  return (cmd, args, opts) => exec(cmd, cmd === 'git' ? ['-c', 'core.hooksPath=/dev/null', ...args] : args, opts);
}

export function branchFor(taskId: string): string {
  return `gridbuild/${taskId}`;
}

export async function git(exec: Exec, cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  const r = await exec('git', args, { cwd, timeoutMs });
  if (r.code !== 0) {
    throw new Error(`git ${args[0]} failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
  }
  return r.stdout.trim();
}

async function succeeds(exec: Exec, cwd: string, args: string[]): Promise<boolean> {
  return (await exec('git', args, { cwd, timeoutMs: 30_000 })).code === 0;
}

async function commonDir(exec: Exec, dir: string): Promise<string> {
  // Relative to `dir` when git prints a relative path. (`--path-format` needs git 2.31, newer than some Linux distros ship.)
  return realpathSync(resolve(dir, await git(exec, dir, ['rev-parse', '--git-common-dir'])));
}

/** Creates the task's worktree, or reuses it after a restart if it belongs to this repo and branch. */
export async function createWorktree(exec: Exec, opts: { repoDir: string; stateDir: string; taskId: string; baseRef: string }): Promise<Worktree> {
  const branch = branchFor(opts.taskId);
  const path = join(opts.stateDir, 'worktrees', opts.taskId);
  if (existsSync(join(path, '.git'))) {
    if ((await commonDir(exec, path)) !== (await commonDir(exec, opts.repoDir))) {
      throw new Error(`${path} is a worktree of a different repo. Move it away, or set "stateDir" in gridbuild.json.`);
    }
    const current = await git(exec, path, ['branch', '--show-current']);
    if (current !== branch) throw new Error(`${path} is on ${current ? `branch ${current}` : 'a detached HEAD'}, not ${branch}. Check it out there, or move the folder away.`);
    return { path, branch };
  }
  await git(exec, opts.repoDir, ['worktree', 'prune']);
  const branchExists = await succeeds(exec, opts.repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  const args = branchExists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, opts.baseRef];
  await git(exec, opts.repoDir, args, 120_000);
  return { path, branch };
}

/**
 * The commit to branch from: <remote>/<base> after a fetch when there is that remote, else the local
 * branch. The remote is origin, or the upstream remote when origin is your fork.
 */
export async function baseCommit(exec: Exec, repoDir: string, baseBranch: string, useRemote: boolean, remote = 'origin'): Promise<string> {
  let ref = baseBranch;
  if (useRemote && (await succeeds(exec, repoDir, ['remote', 'get-url', remote]))) {
    await git(exec, repoDir, ['fetch', remote, baseBranch], 120_000);
    ref = `${remote}/${baseBranch}`;
  }
  return git(exec, repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

/**
 * Moves what an earlier attempt at a task left on this machine out of the way, to start over. Nothing is
 * deleted: its folder, branch and run folder stay, under the name this returns. Undefined when there was nothing.
 */
export async function setAside(exec: Exec, opts: { repoDir: string; stateDir: string; taskId: string }): Promise<string | undefined> {
  const { repoDir, stateDir, taskId } = opts;
  const branches = () => exec('git', ['for-each-ref', '--format=%(refname:short)', `refs/heads/${branchFor('')}`], { cwd: repoDir, timeoutMs: 30_000 });
  const taken = (await branches()).stdout.split('\n');
  const at = (kind: string, name: string) => join(stateDir, kind, name);
  const has = (name: string) => taken.includes(branchFor(name)) || ['worktrees', 'runs'].some((kind) => existsSync(at(kind, name)));
  if (!has(taskId)) return undefined;
  let n = 1;
  while (has(`${taskId}-old-${n}`)) n++;
  const name = `${taskId}-old-${n}`;
  if (existsSync(at('worktrees', taskId))) {
    await rename(at('worktrees', taskId), at('worktrees', name));
    // Not `git worktree move`, which refuses one with submodules.
    await git(exec, repoDir, ['worktree', 'repair', at('worktrees', name)]);
  }
  await git(exec, repoDir, ['worktree', 'prune']);
  if (taken.includes(branchFor(taskId))) await git(exec, repoDir, ['branch', '-m', branchFor(taskId), branchFor(name)]);
  if (existsSync(at('runs', taskId))) await rename(at('runs', taskId), at('runs', name));
  return name;
}

/** A throwaway worktree at `commit` with no branch, for building the app from nothing. */
export async function createDetachedWorktree(exec: Exec, opts: { repoDir: string; path: string; commit: string }): Promise<void> {
  await removeDetachedWorktree(exec, opts.repoDir, opts.path);
  await git(exec, opts.repoDir, ['worktree', 'add', '--detach', opts.path, opts.commit], 120_000);
}

export async function removeDetachedWorktree(exec: Exec, repoDir: string, path: string): Promise<void> {
  if (existsSync(path)) {
    // A server started here would outlive the folder, and the next build could connect to it.
    await stopServers(exec, path);
    await exec('git', ['worktree', 'remove', '--force', path], { cwd: repoDir, timeoutMs: 60_000 });
    await rm(path, { recursive: true, force: true });
  }
  await git(exec, repoDir, ['worktree', 'prune']);
}

/**
 * Clears a build that was cut short: all changes, and the folders git ignores. A loose ignored file stays,
 * such as a .env. Files in a generated folder go with it, even those only its own .gitignore hid.
 */
export async function dropBuild(exec: Exec, dir: string): Promise<void> {
  const status = await git(exec, dir, ['status', '--porcelain', '-z', '--ignored']);
  for (const entry of status.split('\0')) {
    if (entry.startsWith('!! ') && entry.endsWith('/')) await rm(join(dir, entry.slice(3)), { recursive: true, force: true });
  }
  await dropChanges(exec, dir);
}

/**
 * `discardChanges` for a checkout that had no changes before the work that just ended there. Goes on until nothing is left:
 * a generated folder can hide files with its own .gitignore, or hold a downloaded git repo.
 */
export async function dropChanges(exec: Exec, dir: string): Promise<void> {
  await discardChanges(exec, dir);
  for (let i = 0; i < 5 && (await hasChanges(exec, dir)); i++) await git(exec, dir, ['clean', '-ffdq']);
}

export async function hasChanges(exec: Exec, dir: string): Promise<boolean> {
  // Someone's git may be set to hide new files, which `discardChanges` would then delete.
  return (await git(exec, dir, ['status', '--porcelain', '--untracked-files=normal'])) !== '';
}

/** Nothing here but the checkout: no changes, and no files git ignores either, such as an earlier build or someone's .env. */
export async function isPristine(exec: Exec, dir: string): Promise<boolean> {
  return (await git(exec, dir, ['status', '--porcelain', '--untracked-files=normal', '--ignored'])) === '';
}

const SCRIPT = /\.(jsx?|tsx?|[cm]js|dart|snap)$/;
const NATIVE = /\.(swift|kt|java|mm?|h|c|cc|cpp|hpp)$/;
/** Test code, which no app build contains. */
const TEST = /(^|\/)(tests?|__tests__|androidTest|\w*Tests)\//;
/** Code that decides how the app is set up or generated, not what it does. */
const SETUP = /(^|\/)(\.|plugins?\/|scripts?\/|with[A-Z]|Native|Package\.swift$)|NativeComponent\.|\.config\./;

/** Documents about the code, at the top of the repo. */
const DOCUMENT = /^(README|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|AGENTS|CLAUDE)\.md$/;

/** No build can contain this document: nothing in the repo but other documents and GitHub's own files names it. */
async function onlyForReaders(exec: Exec, dir: string, file: string): Promise<boolean> {
  if (!DOCUMENT.test(file)) return false;
  const name = file.slice(0, -'.md'.length);
  // An import can leave out the ".md".
  const r = await exec('git', ['grep', '-qE', `${name}(\\.md|['"\`])`, 'HEAD', '--', ':!*.md', ':!.github'], { cwd: dir, timeoutMs: 30_000 });
  return r.code === 1;
}

/**
 * Whether a build on top of the base's build output is sure to show everything that changed since `base`.
 * Build tools follow edited code. They can miss the rest: React Native's Android bundle ignores a changed
 * JSON file or image, and `expo run` doesn't apply new app config to an android/ or ios/ folder that exists.
 */
export async function onlyCodeChanged(exec: Exec, dir: string, base: string): Promise<boolean> {
  const r = await exec('git', ['diff', '--name-status', '--no-renames', '-z', base, 'HEAD', '--'], { cwd: dir, timeoutMs: 60_000 });
  if (r.code !== 0) return false;
  const fields = r.stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    if (SETUP.test(file)) return false;
    if (await onlyForReaders(exec, dir, file)) continue;
    if (TEST.test(file) && (SCRIPT.test(file) || NATIVE.test(file))) continue;
    if (status === 'M' ? !SCRIPT.test(file) && !NATIVE.test(file) : status !== 'A' || !SCRIPT.test(file)) return false;
  }
  return true;
}

/**
 * Stops servers a build left running in a worktree. Metro without file watching (`CI=1`) keeps serving the
 * old app, and `expo run` reuses one it finds for the same folder. Needs `lsof`; without it, nothing is stopped.
 * The build may also have started adb, an emulator or a Gradle daemon from here: those serve no app code and are left alone.
 */
export async function stopServers(exec: Exec, dir: string): Promise<void> {
  const listening = (await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-t'], { timeoutMs: 30_000 })).stdout.split('\n').filter((l) => /^\d+$/.test(l));
  if (listening.length) await stopIn(exec, dir, ['-a', '-p', listening.join(',')]);
}

/**
 * Stops what a killed Gridbuild left running in a folder, such as a coding agent that would go on editing there. Each
 * command it ran leads a process group of its own in that folder, without a terminal. So a person's shell there has
 * a terminal, and their editor's helpers belong to an app that runs somewhere else.
 */
export async function stopLeftovers(exec: Exec, dir: string): Promise<void> {
  const root = realpathSync(dir);
  const inDir = (await exec('lsof', ['-a', '-u', String(process.getuid!()), '-d', 'cwd', '-Fpn'], { timeoutMs: 30_000 })).stdout;
  const here = new Set<string>();
  let pid = '';
  for (const line of inDir.split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1);
    else if (line === `n${root}` || line.startsWith(`n${root}/`)) here.add(pid);
  }
  if (!here.size) return;
  const ps = (await exec('ps', ['-o', 'pid=,pgid=,tty=', '-p', [...here].join(',')], { timeoutMs: 15_000 })).stdout;
  const ours = ps.split('\n').map((l) => l.trim().split(/\s+/)).filter(([, group, tty]) => /^\?+$/.test(tty ?? '') && here.has(group)).map(([id]) => id);
  if (ours.length) await stopIn(exec, dir, ['-a', '-p', ours.join(',')]);
}

async function stopIn(exec: Exec, dir: string, which: string[]): Promise<void> {
  const folders = await exec('lsof', [...which, '-d', 'cwd', '-Fpcn'], { timeoutMs: 30_000 });
  const root = realpathSync(dir);
  const stopped: number[] = [];
  const signal = (id: number, s: NodeJS.Signals | 0) => { try { return process.kill(id, s); } catch { return false; } };
  let pid = 0;
  let tool = false;
  for (const line of folders.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('c')) tool = /^c(adb|emulator|qemu|java)/.test(line);
    else if (pid > 1 && pid !== process.pid && !tool && (line === `n${root}` || line.startsWith(`n${root}/`))) {
      if (signal(pid, 'SIGTERM')) stopped.push(pid);
    }
  }
  // Gone before the next build looks for it or its folder is removed: Metro can hang on when its folder goes.
  for (let waited = 0; waited < 5000 && stopped.some((id) => signal(id, 0)); waited += 100) await new Promise((r) => setTimeout(r, 100));
  for (const id of stopped) signal(id, 'SIGKILL');
}

export async function head(exec: Exec, dir: string): Promise<string> {
  return git(exec, dir, ['rev-parse', 'HEAD']);
}

/** Whether `commit` is both what is checked out in `dir`, so what was tested and filmed there, and what a push of `branch` publishes. */
export async function isAt(exec: Exec, dir: string, branch: string, commit: string | undefined): Promise<boolean> {
  return (await head(exec, dir)) === commit && (await git(exec, dir, ['rev-parse', '--verify', `refs/heads/${branch}`])) === commit;
}

/** Commits the code changes. */
export async function commitCode(exec: Exec, dir: string, message: string): Promise<boolean> {
  await git(exec, dir, ['add', '-A']);
  if (await succeeds(exec, dir, ['diff', '--cached', '--quiet'])) return false;
  await git(exec, dir, ['commit', '-q', '-m', message]);
  return true;
}

/**
 * Throws away anything not committed, such as files touched while building, filming or testing.
 * Only call it on a throwaway worktree, or on a task worktree before its fix starts or right after its work was committed.
 */
export async function discardChanges(exec: Exec, dir: string): Promise<void> {
  await git(exec, dir, ['reset', '--hard', '-q']);
  await git(exec, dir, ['clean', '-fdq']);
}
