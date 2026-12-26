import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dryRunDemo } from './dry-run.ts';
import { gitIn } from './fakes.ts';

test('dry run: worktree branch, PR body with checks, and the proof folder', async () => {
  const r = await dryRunDemo();
  const wt = r.pr.worktree;

  // The fix is on its own branch in its own worktree; the main checkout is untouched.
  assert.equal(r.pr.branch, 'gridbuild/file-fix-greeting');
  assert.equal(await gitIn(wt, 'branch', '--show-current'), r.pr.branch);
  assert.match(readFileSync(join(r.repo, 'src/greeting.js'), 'utf8'), /Helo/);
  assert.equal(await gitIn(r.repo, 'status', '--porcelain'), '');

  // One commit, the fix, and no videos in the diff.
  assert.deepEqual((await gitIn(wt, 'log', '--format=%s', 'main..HEAD')).split('\n'), ['The home screen says "Helo"']);
  assert.deepEqual((await gitIn(wt, 'diff', '--name-only', 'main...HEAD')).split('\n'), ['greeting.test.js', 'src/greeting.js']);

  // The PR body and proof folder.
  const body = readFileSync(join(r.runDir, 'pr.md'), 'utf8');
  assert.match(body, /^# The home screen says "Helo"\n/);
  for (const h of ['What was wrong', 'What changed', 'How it was tested', 'Checks', 'Videos', 'Not checked']) assert.match(body, new RegExp(`^## ${h}$`, 'm'));
  assert.match(body, /`node --test --test-reporter=tap` passed/);
  assert.match(body, /All 4 checks passed\./);
  assert.match(body, /\| Tests \| PASS \|/);
  assert.match(body, /\| \[ios-before\.mp4\]\(proof\/ios-before-short\.mp4\) \|/);
  assert.match(body, /\| Regression test \| PASS: the named test failed on the base and passed on the fix \|/);
  assert.match(readFileSync(join(r.runDir, 'proof', 'regression-base.txt'), 'utf8'), /not ok 1 - spells the greeting correctly/);
  assert.match(readFileSync(join(r.runDir, 'proof', 'tests.txt'), 'utf8'), /^ok 1 - spells the greeting correctly$/m);
  const proof = readdirSync(join(r.runDir, 'proof'));
  for (const f of ['ios-before-short.mp4', 'ios-after-short.mp4', 'android-before-short.mp4', 'android-after-short.mp4', 'tests.txt']) assert.ok(proof.includes(f), f);
  assert.match(readFileSync(join(r.runDir, 'branch.txt'), 'utf8'), /^branch: gridbuild\/file-fix-greeting\nbase: main\n/);
  assert.match(readFileSync(join(r.runDir, 'diff.patch'), 'utf8'), /-export const greeting = \(name\) => `Helo/);

  // The AI engineer drove each device once per phase, planned, got the repo rules, and the deep link opened.
  const steps = (await r.deps.activity.read()).filter((e) => e.type === 'agent.finished').map((e) => e.step);
  assert.deepEqual(steps, ['drive-ios-before', 'drive-android-before', 'plan', 'fix', 'drive-ios-after', 'drive-android-after', 'write-pr']);
  assert.match(r.agent.jobs.find((j) => j.prompt.includes('Fix the task'))?.prompt ?? '', /Keep changes small/);

  // The task is remembered as done.
  const [item] = await r.deps.queue.list();
  assert.equal(item.state, 'done');
});
