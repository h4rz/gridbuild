// What would stop the pull request at the end stops the task at the start, before any filming or AI spend:
// a closed pull request, a branch on GitHub with other commits, or an account that can't write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA, PR_SCHEMA } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import type { RunResult } from '../src/exec.ts';
import type { Fork } from '../src/github.ts';
import { fileLessons } from '../src/lessons.ts';
import { dryRunHost } from '../src/pr/dryrun.ts';
import { githubHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo should be Hello' };
const BRANCH = 'gridbuild/github-3';

/** A repo with a local `origin`, the real GitHub host on a fake `gh`, and an AI engineer that fixes the typo. */
async function setup(o: { prs?: unknown[]; permission?: string; gh?: (args: string[]) => Partial<RunResult> | undefined; fork?: Fork; films?: boolean } = {}) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const origin = tempDir('gridbuild-remote-');
  await gitIn(origin, 'init', '-q', '--bare', '-b', 'main');
  await gitIn(repo, 'remote', 'add', 'origin', origin);
  if (o.fork) await gitIn(repo, 'remote', 'add', 'upstream', origin);
  await gitIn(repo, 'push', '-q', 'origin', 'main');
  const exec = gitAndFakes((cmd, args) => {
    if (cmd !== 'gh') return undefined;
    const answer = o.gh?.(args);
    if (answer) return answer;
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(o.prs ?? []) };
    if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/example/app/pull/7\n' };
    if (args[0] === 'pr' && args[1] === 'edit') return {};
    if (args[0] === 'api' && args[2] === 'POST') return { stdout: 'https://github.com/user-attachments/assets/abc\n' };
    if (args[0] === 'api') return { stdout: '42\n' };
    if (args[0] === 'repo' && args.includes('viewerPermission')) return { stdout: `${o.permission ?? 'WRITE'}\n` };
    if (args[0] === 'repo') return { stdout: 'https://github.com/me/app\n' };
    return undefined;
  });
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
    return { data: job.schema === FIX_SCHEMA ? { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Read it.', notChecked: [] } : { shown: true, reproduced: true, note: 'Shows it.' } };
  });
  const state = tempDir();
  const config = parseConfig({ stateDir: state, github: { repo: 'example/app' }, proof: o.films === false ? {} : { android: { run: 'true' } } }, repo);
  if (o.fork) config.github.fork = o.fork;
  const deps: RunnerDeps = {
    config, exec, queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state), agent, devices: [fakeDevice('android')],
    host: githubHost({ repoDir: repo, baseBranch: 'main', stateDir: state, repo: 'example/app', fork: o.fork, exec }), sources: [], dryRun: false,
  };
  await deps.queue.add(task);
  const error = async () => (await deps.queue.list())[0].error ?? '';
  const unchecked = async () => (await deps.activity.read()).filter((e) => e.type === 'publish.check-failed').map((e) => String(e.error));
  return { deps, exec, agent, repo, origin, state, error, unchecked };
}

/** Someone else's commit on the task's branch on GitHub, which this machine has never seen. */
async function pushElsewhere(origin: string) {
  const other = await fixtureRepo({ 'a.txt': 'Helo\n' });
  await gitIn(other, 'fetch', '-q', origin, 'main');
  await gitIn(other, 'checkout', '-q', '-b', BRANCH, 'FETCH_HEAD');
  writeFiles(other, { 'b.txt': 'someone else\n' });
  await gitIn(other, 'add', '-A');
  await gitIn(other, 'commit', '-qm', 'Other work');
  await gitIn(other, 'push', '-q', origin, BRANCH);
  return gitIn(other, 'rev-parse', 'HEAD');
}

for (const state of ['CLOSED', 'MERGED']) {
  test(`refusal: a ${state.toLowerCase()} pull request for the branch stops the task before filming`, async () => {
    const t = await setup({ prs: [{ url: 'https://github.com/example/app/pull/2', number: 2, state }] });
    assert.equal(await runOnce(t.deps, 'github-3'), undefined);
    assert.equal(await t.error(), `The pull request for ${BRANCH} is ${state.toLowerCase()}: https://github.com/example/app/pull/2. Reopen it on GitHub to update it, then run Gridbuild again.`);
    assert.equal(t.agent.jobs.length, 0, 'nothing spent on AI');
  });
}

test('refusal: other commits on the branch on GitHub stop the task before filming, and stay there', async () => {
  const t = await setup();
  const theirs = await pushElsewhere(t.origin);
  assert.equal(await runOnce(t.deps, 'github-3'), undefined);
  assert.match(await t.error(), /^gridbuild\/github-3 on GitHub has commits that this machine's copy \(.*worktrees\/github-3\) doesn't have/);
  assert.equal(t.agent.jobs.length, 0);
  assert.equal(await gitIn(t.origin, 'rev-parse', BRANCH), theirs);
});

test('refusal: an account that can only read the repo stops the task before filming; with nothing to film it goes on', async () => {
  const t = await setup({ permission: 'READ' });
  assert.equal(await runOnce(t.deps, 'github-3'), undefined);
  assert.match(await t.error(), /can't write to example\/app, so it can't attach the videos/);
  assert.equal(t.agent.jobs.length, 0);

  const unfilmed = await setup({ permission: 'READ', films: false });
  assert.ok(await runOnce(unfilmed.deps, 'github-3'));
});

test('refusal: git being denied by GitHub stops the task before filming', async () => {
  const t = await setup();
  const real = t.deps.exec;
  const exec: typeof real = async (cmd, args, opts) => (cmd === 'git' && args[0] === 'push'
    ? { code: 128, stdout: '', stderr: 'ERROR: Permission to example/app.git denied to someone.\nfatal: Could not read from remote repository.\n', timedOut: false }
    : real(cmd, args, opts));
  t.deps.host = githubHost({ repoDir: t.repo, baseBranch: 'main', stateDir: t.state, repo: 'example/app', exec });
  assert.equal(await runOnce(t.deps, 'github-3'), undefined);
  assert.match(await t.error(), /^git can't push to origin: ERROR: Permission to example\/app\.git denied to someone\./);
  assert.equal(t.agent.jobs.length, 0);
});

test('refusal: a task resumed before its last expensive step is checked again', async () => {
  const prs: unknown[] = [];
  const t = await setup({ prs });
  const run = t.agent.run.bind(t.agent);
  let fail = true;
  t.agent.run = async (job) => (fail && job.schema === FIX_SCHEMA ? { ok: false, text: '', error: 'stopped', durationMs: 1 } : run(job));
  assert.equal(await runOnce(t.deps, 'github-3'), undefined);
  assert.equal(await t.error(), 'stopped');
  const jobs = t.agent.jobs.length;
  fail = false;
  prs.push({ url: 'https://github.com/example/app/pull/2', number: 2, state: 'CLOSED' });
  assert.equal(await runOnce(t.deps, 'github-3'), undefined);
  assert.match(await t.error(), /is closed/);
  assert.equal(t.agent.jobs.length, jobs, 'no fix paid for');
  // Reopened, it carries on.
  prs[0] = { url: 'https://github.com/example/app/pull/2', number: 2, state: 'OPEN' };
  assert.equal((await runOnce(t.deps, 'github-3'))?.number, 2);
});

test('refusal: a healthy task goes on, with its branch already claimed on GitHub and main moved since', async () => {
  const t = await setup();
  await gitIn(t.repo, 'push', '-q', 'origin', `main:refs/heads/${BRANCH}`);
  writeFiles(t.repo, { 'c.txt': 'newer\n' });
  await gitIn(t.repo, 'add', '-A');
  await gitIn(t.repo, 'commit', '-qm', 'Newer main');
  await gitIn(t.repo, 'push', '-q', 'origin', 'main');
  // The dry-run push must not run the repo's own push hook.
  assert.equal((await runOnce(t.deps, 'github-3'))?.number, 7);
  assert.deepEqual(await t.unchecked(), []);
  const pushes = t.exec.calls.filter((c) => c.cmd === 'git' && c.args[0] === 'push').map((c) => c.args);
  assert.deepEqual(pushes, [['push', '--dry-run', '--porcelain', '--no-verify', 'origin', BRANCH], ['push', '-u', 'origin', BRANCH]]);
});

test('refusal: checks that fail or time out are logged and stop nothing', async () => {
  let filmed = false;
  const down = { code: 1, stderr: 'error connecting to api.github.com' };
  const t = await setup({ gh: (args) => (filmed ? undefined : args[1] === 'list' ? down : { code: 124, timedOut: true, stderr: '' }) });
  const run = t.agent.run.bind(t.agent);
  t.agent.run = (job) => { filmed ||= job.schema === DRIVE_SCHEMA; return run(job); };
  const real = t.deps.exec;
  const exec: typeof real = async (cmd, args, opts) => (args.includes('--dry-run') ? { code: 128, stdout: '', stderr: 'fatal: Could not resolve host: github.com', timedOut: false } : real(cmd, args, opts));
  t.deps.host = githubHost({ repoDir: t.repo, baseBranch: 'main', stateDir: t.state, repo: 'example/app', exec });
  assert.equal((await runOnce(t.deps, 'github-3'))?.number, 7);
  assert.deepEqual(await t.unchecked(), [
    'gh pr list failed: error connecting to api.github.com',
    'git push --dry-run failed: fatal: Could not resolve host: github.com',
    'gh repo view failed (timed out): ',
  ]);
});

test('refusal: resuming a pushed task asks nothing first, and keeps its pull request', async () => {
  let down = true;
  const t = await setup({ gh: (args) => (down && args[1] === 'create' ? { code: 1, stderr: 'network is down' } : undefined) });
  assert.equal(await runOnce(t.deps, 'github-3'), undefined);
  down = false;
  const before = t.exec.calls.length;
  const jobs = t.agent.jobs.length;
  assert.equal((await runOnce(t.deps, 'github-3'))?.number, 7);
  assert.deepEqual(t.agent.jobs.slice(jobs).map((j) => j.schema), [PR_SCHEMA]);
  const calls = t.exec.calls.slice(before);
  assert.ok(!calls.some((c) => c.args.includes('--dry-run') || c.args.includes('viewerPermission')));
});

test('refusal: from a fork, read access upstream is enough, and a stranger\'s closed pull request is not ours', async () => {
  const fork: Fork = { upstream: 'example/app', fork: 'me/app', owner: 'me', remote: 'upstream' };
  const stranger = { url: 'https://github.com/example/app/pull/3', number: 3, state: 'CLOSED', isCrossRepository: true, headRepositoryOwner: { login: 'someone' } };
  const t = await setup({ fork, permission: 'READ', prs: [stranger] });
  assert.equal((await runOnce(t.deps, 'github-3'))?.number, 7);

  const own = await setup({ fork, prs: [{ ...stranger, headRepositoryOwner: { login: 'Me' } }] });
  assert.equal(await runOnce(own.deps, 'github-3'), undefined);
  assert.match(await own.error(), /is closed/);
  assert.equal(own.agent.jobs.length, 0);
});

test('refusal: a dry run asks GitHub nothing', async () => {
  const t = await setup({ prs: [{ url: 'https://github.com/example/app/pull/2', number: 2, state: 'CLOSED' }] });
  const deps = { ...t.deps, dryRun: true, host: dryRunHost({ stateDir: t.state, baseBranch: 'main', exec: t.exec }) };
  assert.ok(await runOnce(deps, 'github-3'));
  assert.ok(!t.exec.calls.some((c) => c.cmd === 'gh' || (c.cmd === 'git' && ['push', 'fetch', 'ls-remote'].includes(c.args[0]))));
});
