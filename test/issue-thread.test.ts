// What the AI engineer reads from an issue (its comments too), and stopping when someone already has a PR for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { parseConfig } from '../src/config.ts';
import { githubSource, issueToTask } from '../src/github.ts';
import { fileLessons } from '../src/lessons.ts';
import { gifImage } from '../src/proof/gif.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { PrHost } from '../src/pr/host.ts';
import type { Source, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fakeExec, fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

test('issue comments come after the description, oldest first, and newer ones are said to win', () => {
  const task = issueToTask({
    number: 5, title: 'Crash', body: 'Tapping save crashes', url: 'u', labels: [],
    comments: [
      { author: { login: 'ana' }, body: 'Only on iOS', createdAt: '2026-12-01T10:00:00Z' },
      { author: { login: 'bo' }, body: '  ' },
      { author: { login: 'cy' }, body: 'Actually both platforms', createdAt: '2026-12-02T10:00:00Z' },
    ],
  });
  assert.match(task.body, /^Tapping save crashes\n\nComments, oldest first \(a newer comment overrides older ones and the description\):\n\nana \(2026-12-01\): Only on iOS\n\ncy \(2026-12-02\): Actually both platforms$/);
  assert.equal(issueToTask({ number: 6, title: 't', body: 'b', url: 'u' }).body, 'b');
});

test('open pull requests: only other PRs that mention the issue, not our own branch or #50', async () => {
  const exec = fakeExec((cmd, args) => cmd === 'gh' && args[0] === 'pr' ? { stdout: JSON.stringify([
    { url: 'https://x/pull/1', title: 'Fix crash', body: 'Fixes #5', headRefName: 'someone/fix' },
    { url: 'https://x/pull/2', title: 'Ours', body: 'Fixes #5', headRefName: 'gridbuild/github-5' },
    { url: 'https://x/pull/3', title: 'Other', body: 'Fixes #50', headRefName: 'b' },
    { url: 'https://x/pull/4', title: 'Link', body: 'See https://github.com/example/app/issues/5.', headRefName: 'c' },
  ]) } : undefined);
  const source = githubSource({ repoDir: '/repo', repo: 'example/app', exec });
  const task: Task = { id: 'github-5', source: 'github', ref: '5', title: 't', body: 'b' };
  assert.deepEqual(await source.openPullRequests!(task), ['https://x/pull/1', 'https://x/pull/4']);
  const list = exec.calls[0].args;
  assert.deepEqual(list.slice(list.indexOf('--repo'), list.indexOf('--repo') + 2), ['--repo', 'example/app']);
});

test('once stops before any work when another open PR already fixes the issue', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  const state = tempDir();
  const task: Task = { id: 'github-5', source: 'github', ref: '5', title: 'Fix', body: 'b', url: 'https://github.com/example/app/issues/5' };
  const source: Source = { name: 'github', get: async () => task, report: async () => {}, openPullRequests: async () => ['https://github.com/example/app/pull/9'] };
  const agent = fakeAgent(() => ({}));
  const host: PrHost = { async publishProof() { return {}; }, async open() { throw new Error('no PR expected'); }, async push() {} };
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, proof: { android: { run: 'true' } } }, repo), exec: gitAndFakes(),
    queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('android')], host, sources: [source], dryRun: false,
  };
  await assert.rejects(runOnce(deps, '5'), /issues\/5 already has an open pull request: https:\/\/github\.com\/example\/app\/pull\/9\. Gridbuild won't open a second one\./);
  assert.equal(agent.jobs.length, 0);
  assert.equal((await deps.queue.list()).length, 0, 'nothing queued');
});

test('issue note: GIFs on this machine are attached with gh, links are left as they are', async () => {
  const exec = fakeExec((cmd) => (cmd === 'gh' ? { stdout: '' } : undefined));
  const gif = join(tempDir(), 'ios-before.gif');
  writeFileSync(gif, 'gif');
  const source = githubSource({ repoDir: '/repo', repo: 'example/app', exec });
  await source.report!({ id: 'github-5', source: 'github', ref: '5', title: 't', body: 'b' }, `Tried.\n\n${gifImage('ios-before.gif', gif)} ${gifImage('a.gif', 'https://x/a.gif')}`);
  assert.deepEqual(exec.calls[0].args.slice(-2), ['--attach', gif]);
});
