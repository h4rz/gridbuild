// `gridbuild check <pull request or branch>`: checks a change Gridbuild didn't write. It runs the app and
// the tests before and after it, and only reads from GitHub: nothing is pushed, posted or labelled.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { endLeftoverDeviceSessions, NO_DEVICE_TOOLS } from './devices/tools.ts';
import { hideSavedKeys, jobKeys, knowAllKeys } from './app-keys.ts';
import { ConfigError, type Config } from './config.ts';
import { missingAppSettings } from './doctor.ts';
import { firstLine, type Exec } from './exec.ts';
import { resolveRepo, steeringCheck } from './github.ts';
import { everyProject, monthCapMessage, taskBudget, taskSpend } from './limits.ts';
import { installPackages } from './packages.ts';
import { fixChecks, slug, type CheckState } from './proof/checks.ts';
import { toClip } from './proof/clip.ts';
import { dropKeyed, hasKeys, keyedCheckout } from './proof/keyed.ts';
import { recordPhase, runTests, type Video } from './proof/proof.ts';
import { regressionCheck, verifyRegression } from './proof/regression.ts';
import { cut, redact } from './redact.ts';
import { readyKeys } from './trial.ts';
import { filmFix, fixNotSeen, type RunnerDeps } from './runner.ts';
import type { Task } from './types.ts';
import { baseCommit, createDetachedWorktree, git, hasChanges, removeDetachedWorktree, stopServers } from './worktree.ts';

/** FILMED: there are before and after videos to watch. A video alone is never a PASS. */
type RowState = CheckState | 'FILMED';

/** What `--json` prints. Programs read it: add fields, but don't rename or remove any without raising `version`. */
export interface CheckReport {
  version: 1;
  /** PASS only when nothing failed, and the named test fails on the old code and passes on the new. */
  result: CheckState;
  reason: string;
  /** Null for a branch. */
  pullRequest: { number: number; url: string; title: string } | null;
  branch: string;
  /** The commit "before" was run on: where the change split off from its base branch. */
  before: string;
  /** The commit "after" was run on. */
  after: string;
  /** `id` is "tests", "named-test", "ios-video" or "android-video". */
  checks: { id: string; name: string; state: RowState; reason: string | null }[];
  /** `short` has the waits cut. `shown` is false when the video is only an attempt. */
  videos: { platform: string; phase: string; file: string; short: string | null; shown: boolean; steps: string[]; note: string | null }[];
  test: { command: string; name: string | null; files: string[]; afterOutput: string; beforeOutput: string | null } | null;
  /** Null when the coding agent reported no cost for a run. */
  costUsd: number | null;
  folder: string;
}

export interface CheckOptions {
  /** The test that should fail before the change and pass after it, as the test command prints it. */
  testName?: string;
  /** The files that test needs, put on the old code to run it there. Default: every test file the change touches. */
  testFiles?: string[];
  /** Run code from a fork. */
  allowFork?: boolean;
}

export interface Target {
  branch: string;
  before: string;
  after: string;
  task: Task;
  pullRequest?: { number: number; url: string; title: string };
  /** Whether its builds may get the app's keys: it is on a branch of the repo itself, and whoever opened the pull request has write access now. */
  mayUseKeys: () => Promise<boolean>;
}

const TEST_FILE = /(^|\/)(tests?|__(tests|mocks|snapshots|fixtures)__|\w*Tests?)\/|(^|\/)test(-[^/]*)?\.\w+$|[._-](test|spec)\.\w+$|(Test|Tests|Spec)\.(swift|kt|java|mm?)$/;

const FORK = "comes from a fork, so anyone could have written it, and checking it runs its code on this machine as you. Read the change first. If you trust it, run the check again with --allow-fork.";

/** Finds the change on GitHub or in this clone, and the exact commits to compare. */
export async function findTarget(exec: Exec, config: Config, ref: string, allowFork = false): Promise<Target> {
  const { repoDir } = config;
  // First of all: the text of the change is shortened below.
  await hideSavedKeys(exec, config);
  const remote = config.github.fork?.remote ?? 'origin';
  const pr = /^(?:#?(\d+)|https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?)$/.exec(ref);
  let found: { branch: string; base: string; after: string; title: string; body: string; id: string; mayUseKeys: Target['mayUseKeys']; pullRequest?: Target['pullRequest'] };
  if (pr) {
    const number = pr[1] ?? pr[3];
    const repo = await resolveRepo(exec, repoDir, config.github.repo);
    if (!repo) throw new ConfigError('Cannot tell which GitHub repo to use: `origin` is not a GitHub remote.');
    if (pr[2] && pr[2].toLowerCase() !== repo.toLowerCase()) throw new ConfigError(`That pull request is in ${pr[2]}, but this repo is ${repo}.`);
    const r = await exec('gh', ['pr', 'view', number, '--repo', repo, '--json', 'number,title,body,url,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository,author'], { cwd: repoDir, timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`Could not read pull request ${number} of ${repo}: ${firstLine(r.stderr || r.stdout)}`);
    const p = JSON.parse(r.stdout) as { number: number; title: string; body?: string; url: string; headRefName: string; headRefOid: string; baseRefName: string; baseRefOid: string; isCrossRepository: boolean; author?: { login?: string } };
    if (p.isCrossRepository !== false && !allowFork) throw new ConfigError(`Pull request ${number} ${FORK}`);
    await git(exec, repoDir, ['fetch', '--no-tags', remote, `refs/pull/${p.number}/head`, `refs/heads/${p.baseRefName}`], 300_000);
    found = {
      // GitHub's own base commit: once a pull request is merged, its commits are in the base branch.
      branch: p.headRefName, base: p.baseRefOid, after: p.headRefOid, title: p.title, body: p.body ?? '', id: `check-${p.number}`,
      mayUseKeys: async () => p.isCrossRepository === false && steeringCheck(exec, async () => repo)(p.author?.login ?? ''),
      pullRequest: { number: p.number, url: p.url, title: p.title },
    };
  } else {
    if ((await exec('git', ['check-ref-format', `refs/heads/${ref}`], { cwd: repoDir, timeoutMs: 15_000 })).code !== 0) throw new ConfigError(`"${ref}" is not a branch name. Use a branch name, a pull request number (42) or its link.`);
    const local = await exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}^{commit}`], { cwd: repoDir, timeoutMs: 30_000 });
    let after = local.stdout.trim();
    if (local.code === 0) {
      // A pull request checked out from a fork, such as with `gh pr checkout`, is a local branch too.
      const setting = async (key: string) => (await exec('git', ['config', '--get', `branch.${ref}.${key}`], { cwd: repoDir, timeoutMs: 15_000 })).stdout.trim();
      const from = await setting('remote');
      if (!allowFork && ((from && !['.', 'origin', remote].includes(from)) || (await setting('merge')).startsWith('refs/pull/'))) throw new ConfigError(`Branch ${ref} ${FORK}`);
    } else {
      const fetched = await exec('git', ['fetch', '--no-tags', 'origin', `refs/heads/${ref}`], { cwd: repoDir, timeoutMs: 300_000 });
      if (fetched.code !== 0) throw new ConfigError(`No branch "${ref}" here or on origin. Use a branch name, a pull request number (42) or its link.`);
      after = await git(exec, repoDir, ['rev-parse', 'FETCH_HEAD']);
    }
    const there = await exec('git', ['ls-remote', 'origin', `refs/heads/${ref}`], { cwd: repoDir, timeoutMs: 60_000 });
    const pushed = there.code === 0 && there.stdout.split(/\s/)[0] === after;
    const base = await baseCommit(exec, repoDir, config.baseBranch, true, config.github.fork?.remote);
    const commits = await git(exec, repoDir, ['log', '--reverse', '--max-count=30', '--format=%B', `${base}..${after}`]);
    found = { branch: ref, base, after, // Working through a fork, `origin` is that fork, not the repo.
      mayUseKeys: async () => pushed && !config.github.fork, title: `Branch ${ref}`, body: commits && `Commit messages:\n\n${commits}`, id: `check-${slug(ref)}-${createHash('sha256').update(ref).digest('hex').slice(0, 8)}` };
  }
  const split = await exec('git', ['merge-base', found.base, found.after], { cwd: repoDir, timeoutMs: 60_000 });
  const before = split.stdout.trim();
  if (split.code !== 0 || !before) throw new Error(`Could not find where ${found.branch} split off from its base branch. If this is a shallow clone, run \`git fetch --unshallow\` first.`);
  if (before === found.after) throw new ConfigError(`${found.branch} has nothing its base branch doesn't have, so there is nothing to check.`);
  return {
    branch: found.branch, before, after: found.after, pullRequest: found.pullRequest, mayUseKeys: found.mayUseKeys,
    task: {
      id: found.id, source: found.pullRequest ? 'pull request' : 'branch', ref, title: found.title, body: cut(found.body, 8000), url: found.pullRequest?.url,
      change: { before, after: found.after },
    },
  };
}

/** The changed files the named test needs on the old code. */
async function testFiles(exec: Exec, dir: string, target: Target, test: string, named?: string[]): Promise<string[]> {
  const list = await git(exec, dir, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', '-z', target.before, target.after, '--']);
  const changed = list.split('\0').filter(Boolean);
  if (named?.length) {
    const wrong = named.find((f) => !changed.includes(f));
    if (wrong) throw new ConfigError(`--test-file ${wrong}: the change doesn't add or edit that file. Give its path from the top of the repo.`);
    return [...new Set(named)];
  }
  const files: string[] = [];
  // The test must be the same on both sides, and app code must not be: when it could be either, a person decides.
  // Without the class in front of a native test, or the number of a parameterized one: neither is in the code next to its name.
  const title = test.split(' > ').at(-1)!.replace(/^-\[\S+ (.+)\]$/, '$1').replace(/^(?:[\w$]+[./])+(?=\S)/, '').replace(/\[\d+\]$/, '').replace(/^(.* .*)\(\)$/, '$1');
  for (const file of changed) {
    const path = join(dir, file);
    if (!(await lstat(path)).isFile()) continue;
    if (TEST_FILE.test(file)) files.push(file);
    else if ((await readFile(path, 'utf8')).includes(title)) throw new ConfigError(`Can't tell whether ${file} is part of the test: it contains "${title}", but isn't named like a test file. Name every file the test needs with --test-file.`);
  }
  return files;
}

/** Checks one change, start to finish. Expects the state folder's lock. */
export async function checkChange(d: RunnerDeps, target: Target, o: CheckOptions = {}): Promise<CheckReport> {
  const { config, exec, activity } = d;
  const { task } = target;
  if (!config.test && !config.proof.ios && !config.proof.android) throw new ConfigError('Nothing to check: set "test", proof.ios or proof.android in gridbuild.json.');
  if (o.testName !== undefined && !config.test) throw new ConfigError('--test-name needs a "test" command in gridbuild.json.');
  const capped = monthCapMessage(config, await everyProject(config, await activity.read()));
  if (capped) throw new ConfigError(capped);
  const started = new Date().toISOString();
  d = { ...d, agent: taskBudget({ config, agent: d.agent, activity, taskId: task.id, spent: { usd: 0, runs: 0, unknown: 0 }, next: 'run the check again' }).agent };
  const goOn = () => { if (d.signal?.aborted) throw new Error('Stopped.'); };

  const folder = join(config.stateDir, 'runs', task.id);
  const outDir = join(folder, 'proof');
  // Nothing from an earlier check of this change may pass for this one's.
  await rm(folder, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await activity.log('check.started', { task: task.id, before: target.before, after: target.after });
  await endLeftoverDeviceSessions(exec, d.deviceTools ?? NO_DEVICE_TOOLS, config.stateDir, basename(config.stateDir), task.id);

  const worktree = join(config.stateDir, 'check');
  const checkout = (commit: string) => createDetachedWorktree(exec, { repoDir: config.repoDir, path: worktree, commit });
  try {
    const keys = await readyKeys(d, async () => jobKeys({
      exec, config, names: await missingAppSettings(exec, config.repoDir, config, target.after), allowed: target.mayUseKeys,
      refusal: 'Gridbuild gives an app\'s keys only to a change on a branch of the repo itself, by someone with write access',
    }));
    // No one is asked for a key here: the check says what it couldn't see.
    d = { ...d, keys: keys && { ...keys, skipped: keys.names }, workdir: hasKeys({ keys }) ? worktree : undefined };
    // Before anything slow, so a wrong --test-file stops the check right away.
    await checkout(target.after);
    const files = o.testName === undefined ? [] : await testFiles(exec, worktree, target, o.testName, o.testFiles);

    await git(exec, worktree, ['checkout', '-q', '--detach', target.before], 120_000);
    const before = await recordPhase(d, { task, worktree: hasKeys(d) ? await keyedCheckout(d, task.id, target.before) : worktree, outDir, phase: 'before' });
    goOn();
    await stopServers(exec, worktree);
    // The after build may go on from this one, unless it went wrong or changed the checkout.
    const usable = !before.buildFailed && !before.lockChanged && !(await hasChanges(exec, worktree));
    if (!usable) await dropKeyed(d, task.id);
    if (!usable || (await exec('git', ['checkout', '-q', '--detach', target.after], { cwd: worktree, timeoutMs: 120_000 })).code !== 0) await checkout(target.after);

    const noPackages = config.test ? await installPackages(d, { task: task.id, dir: worktree }) : undefined;
    const tests = await runTests(d, { worktree, outDir });
    goOn();
    const named = o.testName === undefined
      ? regressionCheck('NOT CHECKED', 'no test was named (--test-name)')
      : await verifyRegression(d, { task: task.id, test: { name: o.testName, files }, base: target.before, fix: target.after, tests, worktree, outDir, timeoutMs: config.testMinutes * 60_000 });
    goOn();
    const after = await filmFix(d, { task, worktree, base: target.before, doubt: fixNotSeen }, (dir) => recordPhase(d, { task, worktree: dir, outDir, phase: 'after' }));
    goOn();

    const checks: CheckReport['checks'] = [];
    const row = (id: string, name: string, state: RowState, reason?: string) => checks.push({ id, name, state, reason: reason ?? null });
    const rows = fixChecks(d, { tests, before, after, outDir });
    const testRow = rows.find((c) => c.name === 'Tests');
    if (!testRow) row('tests', 'Tests', 'NOT CHECKED', 'no test command is set in gridbuild.json');
    // Without its packages, a failing test says nothing about the change.
    else if (testRow.state === 'FAIL' && noPackages) row('tests', 'Tests', 'NOT CHECKED', noPackages);
    else row('tests', 'Tests', testRow.state, testRow.reason);
    row('named-test', 'Named test', named.state, named.reason);
    for (const device of d.devices) {
      const c = rows.find((x) => x.name === `${device.name} video`);
      if (!c) continue;
      const broke = before.built?.includes(device.platform) && after.buildFailed?.includes(device.platform);
      row(`${device.platform}-video`, c.name, broke ? 'FAIL' : c.state === 'PASS' ? 'FILMED' : c.state, broke ? `it built before the change, but not after it: ${c.reason}` : c.reason);
    }

    const failed = checks.filter((c) => c.state === 'FAIL');
    const spent = taskSpend((await activity.read()).filter((e) => e.ts >= started), task.id);
    // The named test can pass while others fail for want of a package.
    const untested = named.state === 'PASS' && !tests?.passed;
    const report: CheckReport = {
      version: 1,
      result: failed.length ? 'FAIL' : untested ? 'NOT CHECKED' : named.state,
      reason: failed.length ? failed.map((c) => `${c.name}: ${c.reason}`).join('; ') : (untested ? noPackages : named.reason) ?? '',
      pullRequest: target.pullRequest ?? null,
      branch: target.branch,
      before: target.before,
      after: target.after,
      checks,
      videos: await Promise.all([...before.videos, ...after.videos].map((v) => videoEntry(d, task.id, v))),
      test: tests ? { command: tests.command, name: o.testName ?? null, files, afterOutput: tests.file, beforeOutput: await kept(join(outDir, 'regression-base.txt')) } : null,
      costUsd: spent.unknown ? null : Math.round(spent.usd * 100) / 100,
      folder,
    };
    await knowAllKeys(exec);
    await writeFile(join(folder, 'result.json'), checkJson(report) + '\n');
    await activity.log('check.finished', { task: task.id, result: report.result, reason: report.reason });
    return report;
  } finally {
    await removeDetachedWorktree(exec, config.repoDir, worktree).catch(() => {});
    await dropKeyed(d, task.id);
  }
}

const kept = (file: string) => lstat(file).then(() => file, () => null);

async function videoEntry(d: RunnerDeps, task: string, v: Video): Promise<CheckReport['videos'][number]> {
  let short: string | null = null;
  try {
    short = await toClip(d.exec, v.file);
  } catch (err) {
    await d.activity.log('proof.clip-failed', { task, file: v.file, error: (err as Error).message });
  }
  return { platform: v.platform, phase: v.phase, file: v.file, short, shown: !v.attempt, steps: v.steps ?? [], note: v.reason ?? null };
}

/** Whoever called may publish this, so secrets are taken out of every text first. */
const toJson = (value: object) => JSON.stringify(value, (_key, v) => (typeof v === 'string' ? redact(v) : v), 2);
export const checkJson = (report: CheckReport) => toJson(report);
/** The same shape when the check itself couldn't run. */
export const checkErrorJson = (error: string) => toJson({ version: 1, result: 'ERROR', reason: error });

export function formatCheck(r: CheckReport): string {
  const width = Math.max(...r.checks.map((c) => c.state.length));
  return redact([
    r.pullRequest ? `#${r.pullRequest.number} ${r.pullRequest.title}\n${r.pullRequest.url}` : `Branch ${r.branch}`,
    `Before: ${r.before}\nAfter:  ${r.after}`,
    r.checks.map((c) => `  ${c.state.padEnd(width)}  ${c.name}${c.reason ? `: ${c.reason}` : ''}`).join('\n'),
    r.videos.length ? `Videos:\n${r.videos.map((v) => `  ${v.platform} ${v.phase}${v.shown ? '' : ' (only an attempt)'}: ${v.short ?? v.file}`).join('\n')}` : '',
    `Everything: ${r.folder}`,
    `Result: ${r.result}${r.reason ? ` (${r.reason})` : ''}`,
  ].filter(Boolean).join('\n\n'));
}

/** 0 PASS, 1 FAIL, 3 NOT CHECKED. The check not running at all is 2. */
export const checkExitCode = (r: CheckReport) => (r.result === 'PASS' ? 0 : r.result === 'FAIL' ? 1 : 3);
