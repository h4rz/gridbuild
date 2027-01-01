import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prBody, prTitle, taskTrailer } from '../src/pr/body.ts';
import { githubHost } from '../src/pr/host.ts';
import { branchFor, commitCode, createWorktree } from '../src/worktree.ts';
import { fakeExec, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task = { id: 'github-14', source: 'github', ref: '14', title: 'Settings crash', body: '', url: 'https://github.com/example/app/issues/14' };

test('body: has every section, the video links, test results and what was not checked', () => {
  const body = prBody({
    task,
    summary: { wrong: 'Photo URL read without a check.', changed: 'Show initials when there is no photo.', tested: 'Added a unit test.', notChecked: ['Slow networks'] },
    tests: { command: 'npm test', passed: true, code: 0, timedOut: false, tail: '42 passing', file: '/x/tests.txt' },
    videos: [
      { platform: 'ios', phase: 'before', file: '/p/ios-before.mp4' },
      { platform: 'ios', phase: 'after', file: '/p/ios-after.mp4' },
    ],
    links: { 'ios-before.mp4': 'https://l/ios-before.mp4', 'ios-after.mp4': 'https://l/ios-after.mp4' },
    notChecked: ['Android Emulator before video: adb is not installed.'],
  });
  const headings = [...body.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, ['What was wrong', 'What changed', 'How it was tested', 'Videos', 'Not checked']);
  assert.match(body, /^Fixes #14/);
  assert.match(body, /`npm test` passed\./);
  assert.match(body, /42 passing/);
  assert.match(body, /\| iOS Simulator \| https:\/\/l\/ios-before\.mp4 \| https:\/\/l\/ios-after\.mp4 \|\n\nWaits are cut and the videos play at 1\.5x speed\.\n/);
  assert.doesNotMatch(body, /\| Android Emulator \|/, 'no row for a platform with no videos');
  assert.match(body, /- Slow networks\n- Android Emulator before video/);
  assert.equal(prTitle({ ...task, title: 'x'.repeat(150) }).length, 100);
});

test('body: a video that does not show the change is labelled an attempt', () => {
  const body = prBody({ task, videos: [{ platform: 'android', phase: 'after', file: '/p/android-after.mp4', attempt: true }], links: {}, notChecked: ['Android Emulator after video: the AI engineer could not show the fix (login wall). The video is only an attempt.'] });
  assert.match(body, /\| Android Emulator \| not recorded \| `android-after\.mp4` \|\n\nAttempt only, see Not checked: Android Emulator after\.\n/, 'no link: the video stays on this machine');
  assert.match(body, /## Not checked\n\n- Android Emulator after video: the AI engineer could not show the fix/);
});

test('body: failing tests are called out first under Not checked', () => {
  const body = prBody({ task, videos: [], links: {}, notChecked: [], tests: { command: 'npm test', passed: false, code: 1, timedOut: false, tail: '1 failing', file: '' } });
  assert.match(body, /## Not checked\n\n- Tests fail on this branch/);
  assert.match(body, /`npm test` failed with exit code 1/);
});

test('worktree: one per task on gridbuild/<task id>, reused after a restart', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  const state = tempDir();
  const exec = gitAndFakes();
  const wt = await createWorktree(exec, { repoDir: repo, stateDir: state, taskId: 'github-14', baseRef: 'main' });
  assert.equal(wt.branch, branchFor('github-14'));
  assert.equal(await gitIn(wt.path, 'branch', '--show-current'), 'gridbuild/github-14');
  assert.deepEqual(await createWorktree(exec, { repoDir: repo, stateDir: state, taskId: 'github-14', baseRef: 'main' }), wt);

  writeFiles(wt.path, { 'a.txt': 'two\n' });
  assert.equal(await commitCode(exec, wt.path, 'Fix'), true);
  assert.equal(await gitIn(wt.path, 'show', '--name-only', '--format=', 'HEAD'), 'a.txt');
  assert.equal(await commitCode(exec, wt.path, 'Nothing'), false);
});

test('worktree: a reused worktree must belong to this repo and be on the task branch', async () => {
  const state = tempDir();
  const exec = gitAndFakes();
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  const other = await fixtureRepo({ 'a.txt': 'one\n' });
  const wt = await createWorktree(exec, { repoDir: repo, stateDir: state, taskId: 'github-1', baseRef: 'main' });
  await assert.rejects(createWorktree(exec, { repoDir: other, stateDir: state, taskId: 'github-1', baseRef: 'main' }), /worktree of a different repo/);
  await gitIn(wt.path, 'checkout', '-q', '-b', 'something-else');
  await assert.rejects(createWorktree(exec, { repoDir: repo, stateDir: state, taskId: 'github-1', baseRef: 'main' }), /is on branch something-else, not gridbuild\/github-1/);
});

test('github host: in your own repo the videos are uploaded, never pushed, then the PR opens', async () => {
  const remote = tempDir('gridbuild-remote-');
  await gitIn(remote, 'init', '-q', '--bare', '-b', 'main');
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  await gitIn(repo, 'remote', 'add', 'origin', remote);
  await gitIn(repo, 'push', '-q', 'origin', 'main');
  const state = tempDir();
  let created = '[]';
  const exec = gitAndFakes((cmd, args) => {
    if (cmd !== 'gh') return undefined;
    if (args[0] === 'api' && args[1] === 'repos/example/app') return { stdout: '42\n' };
    if (args[0] === 'api' && args[2] === 'POST') return { stdout: `https://github.com/user-attachments/assets/${new URL(args[3]).searchParams.get('name')}\n` };
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: created };
    if (args[0] === 'pr' && args[1] === 'create') {
      created = JSON.stringify([{ url: 'https://github.com/example/app/pull/7', number: 7 }]);
      return { stdout: 'https://github.com/example/app/pull/7\n' };
    }
    if (args[0] === 'pr' && args[1] === 'edit') return { stdout: '' };
    return undefined;
  });
  const wt = await createWorktree(exec, { repoDir: repo, stateDir: state, taskId: 'github-14', baseRef: 'main' });
  writeFiles(wt.path, { 'a.txt': 'fixed\n' });
  await commitCode(exec, wt.path, 'Fix');
  const proofDir = join(state, 'runs', 'github-14', 'proof');
  writeFiles(proofDir, { 'ios-before-short.mp4': 'clip-1', 'ios-after-short.mp4': 'clip-2' });
  const before = join(proofDir, 'ios-before-short.mp4');
  const after = join(proofDir, 'ios-after-short.mp4');

  const host = githubHost({ repoDir: repo, baseBranch: 'main', stateDir: state, repo: 'example/app', exec });
  assert.deepEqual(await host.publishProof('github-14', [before, after]), {
    'ios-before-short.mp4': 'https://github.com/user-attachments/assets/ios-before-short.mp4',
    'ios-after-short.mp4': 'https://github.com/user-attachments/assets/ios-after-short.mp4',
  });
  const upload = exec.calls.find((c) => c.args[2] === 'POST')!;
  assert.equal(upload.args[3], 'https://uploads.github.com/user-attachments/assets?name=ios-before-short.mp4&content_type=video%2Fmp4&repository_id=42');
  assert.equal(upload.args[upload.args.indexOf('--input') + 1], before);
  assert.deepEqual((await gitIn(remote, 'branch', '--format=%(refname:short)')).split('\n'), ['main'], 'nothing stored in the repo');

  await host.push({ branch: wt.branch, worktree: wt.path });
  assert.equal(await host.head!({ branch: wt.branch, worktree: wt.path }), await gitIn(wt.path, 'rev-parse', 'HEAD'));
  assert.equal(await host.head!({ branch: 'gone', worktree: wt.path }), undefined);
  const body = 'Body';
  const req = { task, branch: wt.branch, worktree: wt.path, title: 'Settings crash', body, draft: true, runDir: join(state, 'runs', 'github-14') };
  // The fake remote is a local folder, so the GitHub repo must be named.
  await assert.rejects(githubHost({ repoDir: repo, baseBranch: 'main', stateDir: state, exec }).open(req), /Set "github.repo"/);
  const pr = await host.open(req);
  assert.deepEqual([pr.url, pr.number], ['https://github.com/example/app/pull/7', 7]);
  // After a restart, the same branch finds the same PR instead of opening a second one.
  assert.deepEqual(await host.open(req), pr);
  assert.equal(exec.calls.filter((c) => c.args[1] === 'create').length, 1);
  // ...and refreshes its description with the latest proof.
  const edit = exec.calls.find((c) => c.args[1] === 'edit');
  assert.deepEqual(edit?.args.slice(0, 7), ['pr', 'edit', '7', '--repo', 'example/app', '--title', 'Settings crash']);
  const list = exec.calls.find((c) => c.args[1] === 'list');
  assert.deepEqual(list?.args.slice(2, 8), ['--repo', 'example/app', '--head', 'gridbuild/github-14', '--state', 'all']);
  assert.equal(await gitIn(remote, 'ls-tree', '-r', '--name-only', wt.branch), 'a.txt', 'no videos in the fix branch');
  const create = exec.calls.find((c) => c.args[1] === 'create');
  assert.deepEqual(create?.args.slice(0, 8), ['pr', 'create', '--repo', 'example/app', '--base', 'main', '--head', 'gridbuild/github-14']);
  assert.ok(create?.args.includes('--draft'));
  assert.equal(readFileSync(join(state, 'runs', 'github-14', 'pr-body.md'), 'utf8'), body);
});

test('body: names and links Gridbuild by default, and leaves it out when attribution is off', () => {
  const on = prBody({ task, videos: [], links: {}, notChecked: [] });
  assert.match(on, /Opened by \[Gridbuild\]\(https:\/\/gridbuild\.h4rz\.dev\) for task `github-14`: a free, open-source AI engineer that reproduces mobile bugs, fixes them and films the fix on iOS and Android, on your own machine\.$/);
  const off = prBody({ task, videos: [], links: {}, notChecked: [], attribution: false });
  assert.doesNotMatch(off, /Gridbuild\]|Opened by/);
  assert.match(off, /Task `github-14`\.$/);
  assert.doesNotMatch(on, /\.gridbuild/);
  assert.equal(taskTrailer('github-14'), 'Gridbuild task github-14');
  assert.equal(taskTrailer('github-14', false), 'Task github-14');
});

test('pr body: terminal color codes are stripped from the test output', () => {
  const body = prBody({ task, videos: [], links: {}, notChecked: [], tests: { command: 'vp test', passed: true, code: 0, timedOut: false, tail: '\x1b[32m✓\x1b[39m 1 passed\x1b[2K', file: '' } });
  assert.match(body, /```\n✓ 1 passed\n```/);
});

test('github: a rejected push says why, not git\'s "To <remote>" line', async () => {
  const exec = fakeExec((cmd, args) => (cmd === 'git' && args[0] === 'push'
    ? { code: 1, stderr: 'To github.com:me/app.git\n ! [rejected]        gridbuild/x -> gridbuild/x (non-fast-forward)\nerror: failed to push some refs to \'github.com:me/app.git\'\n' }
    : {}));
  const host = githubHost({ repoDir: tempDir(), baseBranch: 'main', stateDir: tempDir(), repo: 'me/app', exec });
  await assert.rejects(host.push({ url: '', number: 1, branch: 'gridbuild/x', worktree: tempDir() }), /^Error: git push -u failed: ! \[rejected\] +gridbuild\/x -> gridbuild\/x \(non-fast-forward\)$/);
});
