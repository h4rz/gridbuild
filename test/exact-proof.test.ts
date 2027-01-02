// The videos and test results in a pull request belong to the exact commit it publishes, also after a stop and a resume.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type Progress, type RunnerDeps } from '../src/runner.ts';
import type { AgentJob, AgentResult, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo should be Hello' };

/** `fix` and `after` run for each fix and each after video, counted from 1. */
async function setup(o: { fix?: (n: number, job: AgentJob) => Partial<AgentResult> | void; after?: (n: number, job: AgentJob) => Record<string, unknown>; pushFails?: boolean; openFails?: boolean; test?: string } = {}) {
  const repo = await fixtureRepo({ 'app.js': 'Helo\n' });
  const state = tempDir();
  const tested = join(state, 'tested.log');
  const wt = join(state, 'worktrees', task.id);
  /** What the app said in each after video, and in the commit that was pushed. */
  const filmed: string[] = [];
  const pushed: string[] = [];
  const opened: { body: string }[] = [];
  let fixes = 0;
  let afters = 0;
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      const n = ++fixes;
      writeFiles(job.cwd, { 'app.js': `Hello ${n}\n` });
      return o.fix?.(n, job) ?? { data: { wrong: 'A typo.', changed: `Try ${n}.`, tested: 'Read it.', notChecked: [] } };
    }
    if (job.schema !== DRIVE_SCHEMA) return {};
    if (job.prompt.includes('before the fix')) return { data: { shown: true, reproduced: true } };
    filmed.push(readFileSync(join(job.cwd, 'app.js'), 'utf8').trim());
    return { data: o.after?.(++afters, job) ?? { shown: true } };
  });
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, test: o.test ?? `cat app.js >> '${tested}'`, proof: { ios: { run: 'true' } } }, repo),
    exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state), agent,
    devices: [fakeDevice('ios')], sources: [], dryRun: false,
    host: {
      async publishProof() { return {}; },
      async push(pr) {
        if (o.pushFails) { o.pushFails = false; throw new Error('git push failed: network is down'); }
        pushed.push(await gitIn(pr.worktree, 'show', 'HEAD:app.js'));
      },
      async open(req) {
        if (o.openFails) { o.openFails = false; throw new Error('gh pr create failed: network is down'); }
        opened.push(req);
        return { url: 'https://github.com/example/app/pull/1', number: 1, branch: req.branch, worktree: req.worktree };
      },
    },
  };
  await deps.queue.add(task);
  return {
    deps, state, wt, filmed, pushed, opened, agent,
    tested: () => readFileSync(tested, 'utf8').trim().split('\n'),
    once: (more: Partial<RunnerDeps> = {}) => runOnce({ ...deps, ...more }, task.id),
    item: async () => (await deps.queue.list())[0],
    progress: () => JSON.parse(readFileSync(join(state, 'runs', task.id, 'progress.json'), 'utf8')) as Progress,
  };
}

for (const stopped of ['push', 'open'] as const) test(`exact proof: a commit added after the ${stopped} failed is tested and filmed again before it is published`, async () => {
  const t = await setup({ pushFails: stopped === 'push', openFails: stopped === 'open' });
  assert.equal(await t.once(), undefined);
  writeFiles(t.wt, { 'app.js': 'Hello by hand\n' });
  await gitIn(t.wt, 'commit', '-qam', 'Better by hand');

  assert.ok(await t.once(), (await t.item()).error);
  assert.deepEqual(t.filmed, ['Hello 1', 'Hello by hand']);
  assert.deepEqual(t.tested(), ['Hello 1', 'Hello by hand']);
  assert.equal(t.pushed.at(-1), 'Hello by hand');
  assert.equal(t.progress().fix, await gitIn(t.wt, 'rev-parse', 'HEAD'));
  assert.doesNotMatch(t.opened[0].body, /Try 1\./, 'what the AI engineer said about the older commit');
});

test('exact proof: a second try stopped right after its commit is tested and filmed on the resume, and keeps its summary', async () => {
  const stop = new AbortController();
  const t = await setup({ after: (_n, job) => (readFileSync(join(job.cwd, 'app.js'), 'utf8') === 'Hello 1\n' ? { shown: false, reproduced: true, reason: 'still wrong' } : { shown: true }) });
  // Ctrl-C while the second try is being tested.
  const real = t.deps.exec;
  let tests = 0;
  const exec: RunnerDeps['exec'] = async (cmd, args, opts) => {
    if (cmd === '/bin/sh' && args[1]?.startsWith('cat app.js') && ++tests === 2) stop.abort();
    return stop.signal.aborted ? { code: 130, stdout: '', stderr: 'Gridbuild is stopping', timedOut: false } : real(cmd, args, opts);
  };
  assert.equal(await t.once({ exec, signal: stop.signal }), undefined);
  assert.equal(await gitIn(t.wt, 'show', 'HEAD:app.js'), 'Hello 2');
  await t.deps.queue.release(task.id);

  assert.ok(await t.once(), (await t.item()).error);
  assert.deepEqual(t.filmed, ['Hello 1', 'Hello 1', 'Hello 2'], 'the first try once more in a clean build');
  assert.deepEqual(t.tested(), ['Hello 1', 'Hello 2']);
  assert.match(t.opened[0].body, /Try 2\./);
  assert.doesNotMatch(t.opened[0].body, /still wrong/);
});

test('exact proof: changes nobody committed are never filmed or tested as the fix, and a copy is kept', async () => {
  const t = await setup({ pushFails: true });
  assert.equal(await t.once(), undefined);
  writeFiles(t.wt, { 'app.js': 'Staged, then changed\n' });
  await gitIn(t.wt, 'add', 'app.js');
  writeFiles(t.wt, { 'app.js': 'Half an idea\n' });
  assert.ok(await t.once(), (await t.item()).error);
  assert.deepEqual(t.filmed, ['Hello 1']);
  assert.deepEqual(t.pushed, ['Hello 1']);
  const run = join(t.state, 'runs', task.id);
  const copy = (end: RegExp) => readFileSync(join(run, readdirSync(run).find((f) => end.test(f))!), 'utf8');
  assert.match(copy(/^interrupted-\d+\.patch$/), /\+Half an idea/);
  assert.match(copy(/^interrupted-\d+-staged\.patch$/), /\+Staged, then changed/);
  assert.equal(readFileSync(join(t.wt, 'app.js'), 'utf8'), 'Hello 1\n');
});

test('exact proof: a commit that appears after the tests and videos is never pushed with them', async () => {
  const t = await setup({ after: () => ({ shown: true }) });
  const film = t.deps.devices[0].record;
  let videos = 0;
  t.deps.devices[0].record = async (id, file) => {
    const recording = await film(id, file);
    return { async stop() {
      await recording.stop();
      if (++videos !== 2) return;
      writeFiles(t.wt, { 'app.js': 'Sneaked in\n' });
      await gitIn(t.wt, 'commit', '-qam', 'Sneaked in');
    } };
  };
  assert.equal(await t.once(), undefined);
  assert.deepEqual(t.pushed, []);
  assert.match((await t.item()).error ?? '', /is not at the commit that was tested and filmed.*gridbuild once github-3/);
  // The next run gives the new commit its own proof.
  assert.ok(await t.once(), (await t.item()).error);
  assert.deepEqual(t.filmed, ['Hello 1', 'Sneaked in']);
  assert.deepEqual(t.pushed, ['Sneaked in']);
});

for (const [what, o] of Object.entries({
  'a fix committed on another branch': { fix: (_n: number, job: AgentJob) => { execFileSync('git', ['checkout', '-q', '-b', 'elsewhere'], { cwd: job.cwd }); } },
  'a fix that was not checked out while it was filmed': { test: 'git checkout -q --detach HEAD~1' },
})) test(`exact proof: ${what} is never published`, async () => {
  const t = await setup(o);
  assert.equal(await t.once(), undefined);
  assert.deepEqual(t.pushed, []);
  assert.match((await t.item()).error ?? '', /is not at the commit that was tested/);
  // Putting the branch right doesn't bring the old proof back.
  assert.equal(t.progress().phase, 'fixed');
  assert.equal(t.progress().after, undefined);
});

test('exact proof: after filming other code and putting the branch right, it films the fix before it publishes', async () => {
  const t = await setup();
  const film = t.deps.devices[0].record;
  let videos = 0;
  t.deps.devices[0].record = async (id, file) => {
    if (++videos === 2) await gitIn(t.wt, 'checkout', '-q', '--detach', 'HEAD~1');
    return film(id, file);
  };
  assert.equal(await t.once(), undefined);
  assert.equal(t.progress().after, undefined, 'never saved as proof');
  await gitIn(t.wt, 'checkout', '-q', 'gridbuild/github-3');
  assert.ok(await t.once(), (await t.item()).error);
  assert.equal(t.filmed.at(-1), 'Hello 1');
  assert.deepEqual(t.pushed, ['Hello 1']);
});

test('exact proof: footage from a clean checkout that moved to another commit is never published', async () => {
  // The first after video doesn't show the fix, so it is filmed again in a clean checkout.
  const t = await setup({ after: (n, job) => {
    if (n === 1) return { shown: false };
    if (n === 2) execFileSync('git', ['checkout', '-q', '--detach', 'HEAD~1'], { cwd: job.cwd });
    return { shown: true };
  } });
  assert.equal(await t.once(), undefined);
  assert.deepEqual(t.pushed, []);
  assert.equal(t.progress().after, undefined);
  assert.match((await t.item()).error ?? '', /moved to another commit/);
  assert.ok(await t.once(), (await t.item()).error);
  assert.equal(t.filmed.at(-1), 'Hello 1');
});

test('exact proof: a commit someone pushes while the videos upload does not get a pull request with the older proof', async () => {
  const t = await setup();
  let theirs = true;
  const host = { ...t.deps.host, head: async () => (theirs ? 'someone-elses-commit' : await gitIn(t.wt, 'rev-parse', 'HEAD')) };
  assert.equal(await t.once({ host }), undefined);
  assert.deepEqual(t.opened, []);
  assert.match((await t.item()).error ?? '', /on GitHub is no longer at the commit that was tested and filmed/);
  theirs = false;
  assert.ok(await t.once({ host }), (await t.item()).error);
  assert.equal(t.opened.length, 1);
});

test('exact proof: a file hidden by a .gitignore change nobody committed is never thrown away', async () => {
  const t = await setup({ pushFails: true });
  assert.equal(await t.once(), undefined);
  writeFiles(t.wt, { '.gitignore': '.env\n', '.env': 'KEY=1\n' });
  assert.equal(await t.once(), undefined);
  assert.match((await t.item()).error ?? '', /changes a \.gitignore is left alone/);
  assert.equal(readFileSync(join(t.wt, '.env'), 'utf8'), 'KEY=1\n');
  assert.equal(readFileSync(join(t.wt, '.gitignore'), 'utf8'), '.env\n');
  // The same inside a new folder.
  rmSync(join(t.wt, '.gitignore'));
  rmSync(join(t.wt, '.env'));
  writeFiles(t.wt, { 'local/.gitignore': '.env\n', 'local/.env': 'KEY=2\n' });
  assert.equal(await t.once(), undefined);
  assert.equal(readFileSync(join(t.wt, 'local/.env'), 'utf8'), 'KEY=2\n');
  rmSync(join(t.wt, 'local'), { recursive: true });
  // And inside a native project that is committed.
  writeFiles(t.wt, { 'ios/App.swift': '// app\n' });
  await gitIn(t.wt, 'add', 'ios');
  await gitIn(t.wt, 'commit', '-qm', 'Native project');
  writeFiles(t.wt, { 'ios/keys/.gitignore': '*.p8\n', 'ios/keys/key.p8': 'KEY=3\n' });
  assert.equal(await t.once(), undefined);
  assert.equal(readFileSync(join(t.wt, 'ios/keys/key.p8'), 'utf8'), 'KEY=3\n');
  rmSync(join(t.wt, 'ios/keys'), { recursive: true });
  writeFiles(t.wt, { 'ios/fastlane/ios/.gitignore': '*.p8\n', 'ios/fastlane/ios/key.p8': 'KEY=4\n' });
  assert.equal(await t.once(), undefined);
  assert.equal(readFileSync(join(t.wt, 'ios/fastlane/ios/key.p8'), 'utf8'), 'KEY=4\n');
  rmSync(join(t.wt, 'ios/fastlane'), { recursive: true });
  // Once it is committed, the task goes on.
  writeFiles(t.wt, { '.gitignore': '.env\n', '.env': 'KEY=1\n' });
  await gitIn(t.wt, 'add', '.gitignore');
  await gitIn(t.wt, 'commit', '-qm', 'Ignore .env');
  // A native project that a build cut short left behind doesn't stop it.
  writeFiles(t.wt, { 'apps/shop/android/.gitignore': 'build/\n', 'apps/shop/android/build/out.txt': 'x' });
  assert.ok(await t.once(), (await t.item()).error);
  assert.equal(readFileSync(join(t.wt, '.env'), 'utf8'), 'KEY=1\n');
});

test('exact proof: a resume with no new commits redoes nothing', async () => {
  const t = await setup({ openFails: true });
  assert.equal(await t.once(), undefined);
  assert.ok(await t.once());
  assert.deepEqual([t.filmed, t.tested(), t.pushed], [['Hello 1'], ['Hello 1'], ['Hello 1', 'Hello 1']]);
});
