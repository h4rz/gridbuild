// Contributing from your fork to a repo you can't push to: branches go to the fork, the pull
// request goes upstream as a draft, nothing is posted or labelled there, and the videos are uploaded for the fork.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { checkRepo, type Fork } from '../src/github.ts';
import { fileLessons } from '../src/lessons.ts';
import { githubHost, type OpenRequest, type PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { baseCommit } from '../src/worktree.ts';
import type { Source, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-5', source: 'github', ref: '5', title: 'Fix the typo', body: 'Helo should be Hello', url: 'https://github.com/upstream/app/issues/5' };
const fork: Fork = { upstream: 'upstream/app', fork: 'me/app', owner: 'me', remote: 'upstream' };

/** gh answering "me/app is a fork of `parent`". */
const parentIs = (parent: string) => gitAndFakes((cmd, args) => (cmd === 'gh' && args[1] === 'repos/me/app' ? { stdout: `${parent}\n` } : undefined));

test('repo check: origin a fork of github.repo with an upstream remote is a fork; without that remote, or not a fork, is a problem', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  await gitIn(repo, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
  assert.deepEqual(await checkRepo(parentIs('upstream/app'), repo, undefined), {});
  assert.match((await checkRepo(parentIs('upstream/app'), repo, 'upstream/app')).problem ?? '', /no git remote points at upstream\/app.*git remote add upstream https:\/\/github\.com\/upstream\/app\.git/);
  assert.match((await checkRepo(parentIs('someone/else'), repo, 'upstream/app')).problem ?? '', /neither that repo nor your fork of it/);

  await gitIn(repo, 'remote', 'add', 'upstream', 'https://github.com/Upstream/App.git');
  assert.deepEqual(await checkRepo(parentIs('upstream/app'), repo, 'upstream/app'), { fork: { upstream: 'upstream/app', fork: 'me/app', owner: 'me', remote: 'upstream' } });
  // The same repo as origin needs no question to GitHub.
  const same = parentIs('x');
  assert.deepEqual(await checkRepo(same, repo, 'me/app'), {});
  assert.ok(!same.calls.some((c) => c.cmd === 'gh'));
});

test('base commit: from a fork, branches from the upstream remote, not the fork', async () => {
  const upstream = await fixtureRepo({ 'a.txt': 'upstream\n' });
  const repo = await fixtureRepo({ 'a.txt': 'fork\n' });
  await gitIn(repo, 'remote', 'add', 'upstream', upstream);
  assert.equal(await baseCommit(gitAndFakes(), repo, 'main', true, 'upstream'), await gitIn(upstream, 'rev-parse', 'HEAD'));
});

/** gh for the PR host on upstream/app: the pull requests that exist there. */
function ghUpstream(existing: unknown[] = []) {
  return gitAndFakes((cmd, args) => {
    if (cmd !== 'gh') return undefined;
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(existing) };
    if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/upstream/app/pull/7\n' };
    if (args[0] === 'pr' && args[1] === 'edit') return {};
    if (args[0] === 'api' && args.includes('search/issues')) return { stdout: '2\n' };
    if (args[0] === 'repo' && args[1] === 'view') return { stdout: `https://github.com/${args[2]}\n` };
    return undefined;
  });
}

async function forkHost(exec: ReturnType<typeof ghUpstream>) {
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  const req: OpenRequest = { task, branch: 'gridbuild/github-5', worktree: repo, title: 'Fix', body: 'Body', draft: false, labels: ['ai-assisted'], runDir: tempDir() };
  return { host: githubHost({ repoDir: repo, baseBranch: 'main', stateDir: tempDir(), repo: 'upstream/app', publicRepo: true, fork, exec }), req };
}

test('fork host: the videos are uploaded for your fork, never for the upstream repo', async () => {
  const uploads: string[] = [];
  const exec = gitAndFakes((cmd, args) => {
    if (cmd !== 'gh') return undefined;
    if (args[1] === 'repos/me/app') return { stdout: '42\n' };
    if (args[2] === 'POST') { uploads.push(args[3]); return { stdout: 'https://github.com/user-attachments/assets/abc\n' }; }
    return { code: 1, stderr: 'unexpected call' };
  });
  const { host } = await forkHost(exec);
  assert.deepEqual(await host.publishProof('github-5', ['/p/ios-before-short.mp4']), { 'ios-before-short.mp4': 'https://github.com/user-attachments/assets/abc' });
  assert.equal(uploads.length, 1);
  assert.equal(new URL(uploads[0]).searchParams.get('repository_id'), '42');
  assert.ok(!exec.calls.some((c) => c.cmd === 'git' && c.args[0] === 'push'));

  const other = gitAndFakes((cmd, args) => (cmd !== 'gh' ? undefined : args[2] === 'POST' ? { code: 1, stderr: 'gh: Not Found (HTTP 404)' } : { stdout: '42\n' }));
  await assert.rejects((await forkHost(other)).host.publishProof('github-5', ['/p/a.mp4']), /account `gh` uses has no write access to me\/app/);
});

test('fork host: a draft pull request upstream from <owner>:<branch>, no labels', async () => {
  const exec = ghUpstream();
  const { host, req } = await forkHost(exec);

  assert.equal((await host.open(req)).url, 'https://github.com/upstream/app/pull/7');
  const create = exec.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create')!;
  assert.deepEqual(create.args.slice(create.args.indexOf('--repo'), create.args.indexOf('--repo') + 2), ['--repo', 'upstream/app']);
  assert.deepEqual(create.args.slice(create.args.indexOf('--head'), create.args.indexOf('--head') + 2), ['--head', 'me:gridbuild/github-5']);
  assert.ok(create.args.includes('--draft'), 'a draft even when the request was not');
  assert.ok(!create.args.includes('--label'));
  assert.ok(!exec.calls.some((c) => c.args[0] === 'label'), 'no labels made upstream');
  assert.ok(!exec.calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'view'), 'a pull request from the fork is expected');
});

test('fork host: after a restart it adopts only its own pull request from the fork', async () => {
  const stranger = { url: 'https://github.com/upstream/app/pull/3', number: 3, isCrossRepository: true, headRepositoryOwner: { login: 'someone' } };
  const own = { url: 'https://github.com/upstream/app/pull/4', number: 4, isCrossRepository: true, headRepositoryOwner: { login: 'Me' } };
  const exec = ghUpstream([stranger, own]);
  const { host, req } = await forkHost(exec);
  assert.equal((await host.open(req)).number, 4);
  const edit = exec.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'edit')!;
  assert.ok(!edit.args.includes('--add-label'));
  assert.ok(!exec.calls.some((c) => c.args[1] === 'create'));
});

test('fork host: the cap counts every pull request you have open upstream', async () => {
  const exec = ghUpstream();
  const { host } = await forkHost(exec);
  assert.equal(await host.openPrs!(), 2);
  const call = exec.calls.find((c) => c.cmd === 'gh')!;
  assert.ok(call.args.includes('q=repo:upstream/app is:pr is:open author:@me'));
});

test('runner: from a fork, notes stay on this machine and the videos are shown in the pull request', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const state = tempDir();
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
      return { data: { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Read it.', notChecked: [] } };
    }
    return { data: { shown: true, reproduced: true, note: 'Shows it.' } };
  });
  const posted: string[] = [];
  const source: Source = { name: 'github', get: async () => task, report: async (_t, m) => { posted.push(m); } };
  const opened: OpenRequest[] = [];
  const published: string[] = [];
  const host: PrHost = {
    async publishProof(_id, files) {
      published.push(...files);
      return Object.fromEntries(files.map((f) => [basename(f), `https://github.com/user-attachments/assets/${basename(f)}`]));
    },
    async open(req) { opened.push(req); return { url: 'https://github.com/upstream/app/pull/7', number: 7, branch: req.branch, worktree: req.worktree }; },
    async push() {},
  };
  const config = parseConfig({ stateDir: state, proof: { android: { run: 'true' } }, limits: { perTaskUsd: 1 } }, repo);
  config.github.fork = fork;
  const deps: RunnerDeps = {
    config, exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('android')], host, sources: [source], dryRun: false,
  };
  assert.ok(await runOnce(deps, '5'));
  assert.ok(published.length && published.every((f) => f.endsWith('-short.mp4')), 'only the short versions are published');
  assert.match(opened[0].body, /\| https:\/\/github\.com\/user-attachments\/assets\/android-before-short\.mp4 \|/);
  assert.equal(posted.length, 0, 'nothing posted on the upstream issue');

  // A note a person must read (here a spending cap) is saved in the run folder instead.
  const capped = { ...deps, agent: fakeAgent(() => ({ costUsd: 5, data: { shown: true, reproduced: true, note: 'x' } })) };
  await deps.queue.add({ ...task, id: 'github-6', ref: '6' });
  await runOnce({ ...capped, sources: [{ ...source, get: async () => ({ ...task, id: 'github-6', ref: '6' }) }] }, '6');
  assert.equal(posted.length, 0);
  const note = join(state, 'runs', 'github-6', 'issue-note.md');
  assert.ok(existsSync(note), 'the note is kept locally');
  assert.ok(readFileSync(note, 'utf8').length > 0);
});
