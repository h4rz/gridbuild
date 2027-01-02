import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA, PR_SCHEMA, PLAN_SCHEMA } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import type { PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { fileTask, resolveTask, runOnce, type RunnerDeps } from '../src/runner.ts';
import type { Agent, Source, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo should be Hello' };

function recordingHost(): PrHost & { opened: unknown[] } {
  const opened: unknown[] = [];
  return {
    opened,
    async publishProof() { return {}; },
    async open(req) { opened.push(req); return { url: 'https://github.com/example/app/pull/1', number: 1, branch: req.branch, worktree: req.worktree }; },
    async push() {},
  };
}

async function setup(agent: Agent, sources: Source[] = []) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const state = tempDir();
  const config = parseConfig({ stateDir: state, proof: { ios: { run: 'true' } } }, repo);
  const host = recordingHost();
  const deps: RunnerDeps = {
    config, exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('ios', ['simctl hung']), fakeDevice('android')], host, sources, dryRun: false,
  };
  return { deps, host, repo, state };
}

test('runner: a run with no changes fails the task and opens no pull request', async () => {
  const source: Source = { name: 'github', get: async () => task };
  const { deps, host } = await setup(fakeAgent(() => ({ text: 'I could not find the screen.' })), [source]);
  assert.equal(await runOnce(deps, '3'), undefined);
  const [item] = await deps.queue.list();
  assert.equal(item.state, 'failed');
  assert.match(item.error ?? '', /made no changes. It said: I could not find the screen/);
  assert.equal(host.opened.length, 0);
});

test('runner: an agent error fails the task; a device problem only becomes a Not checked note', async () => {
  const { deps } = await setup(fakeAgent((job) => (job.schema ? { ok: false, error: 'Claude Code stopped: error_max_turns' } : {})));
  await deps.queue.add(task);
  assert.equal(await runOnce(deps, 'github-3'), undefined);
  assert.match((await deps.queue.list())[0].error ?? '', /error_max_turns/);
  const skipped = (await deps.activity.read()).find((e) => e.type === 'proof.skipped');
  assert.match(String(skipped?.reason), /simctl hung/);
});

test('runner: opens the PR, notes missing videos, and never works a done task again', async () => {
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
    return { data: job.schema === FIX_SCHEMA ? { wrong: 'Typo', changed: 'Fixed', tested: 'Read it', notChecked: [] } : undefined };
  });
  const { deps, host } = await setup(agent);
  await deps.queue.add(task);
  const pr = await runOnce(deps, 'github-3');
  assert.equal(pr?.url, 'https://github.com/example/app/pull/1');
  const body = (host.opened[0] as { body: string; draft: boolean }).body;
  assert.match(body, /^Fixes #3/);
  assert.match(body, /iOS Simulator before video: simctl hung/);
  assert.match(body, /Android Emulator: no `proof.android.run` command/);
  await assert.rejects(runOnce(deps, 'github-3'), /already done/);
});

function hostWith(o: { openFails?: number; pushes?: string[]; opened?: { body: string }[] } = {}): PrHost {
  let openFails = o.openFails ?? 0;
  return {
    async publishProof() { return {}; },
    async open(req) {
      if (openFails-- > 0) throw new Error('gh pr create failed: network is down');
      o.opened?.push(req);
      return { url: 'https://github.com/example/app/pull/2', number: 2, branch: req.branch, worktree: req.worktree };
    },
    async push(pr) { o.pushes?.push(pr.branch); },
  };
}

test('runner: films "before" from the base commit, saves each phase, and resumes without redoing work', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const state = tempDir();
  const seen: Record<string, { text: string; cwd: string }> = {};
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
      return { data: { wrong: 'A typo.', changed: `Fixed it. Debug token was ghp_${'x'.repeat(36)}`, tested: 'Read it.', notChecked: [] } };
    }
    if (job.schema === PLAN_SCHEMA) return {};
    const phase = job.prompt.includes('before the fix') ? 'before' : 'after';
    seen[phase] = { text: readFileSync(join(job.cwd, 'a.txt'), 'utf8'), cwd: job.cwd };
    assert.equal(job.schema, DRIVE_SCHEMA);
    return { data: phase === 'after' ? { shown: false, note: 'a sign-in screen got in the way' } : { shown: true, note: 'Shows Helo.' } };
  });
  const pushes: string[] = [];
  const opened: { body: string }[] = [];
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, proof: { android: { run: 'true' } } }, repo), exec: gitAndFakes(), queue: fileQueue(state),
    activity: fileActivity(state), lessons: fileLessons(state), agent, devices: [fakeDevice('android')], host: hostWith({ openFails: 1, pushes, opened }), sources: [], dryRun: false,
  };
  await deps.queue.add(task);
  assert.equal(await runOnce(deps, 'github-3'), undefined, 'opening the PR failed the first time');
  const progressFile = join(state, 'runs', 'github-3', 'progress.json');
  const saved = JSON.parse(readFileSync(progressFile, 'utf8'));
  assert.equal(saved.phase, 'pushed');
  assert.equal(saved.base, await gitIn(repo, 'rev-parse', 'main'));
  assert.equal(saved.fix, await gitIn(join(state, 'worktrees', 'github-3'), 'rev-parse', 'HEAD'));

  assert.equal(seen.before.text, 'Helo\n', 'before is filmed on the base commit');
  assert.equal(seen.after.text, 'Hello\n');
  assert.equal(seen.before.cwd, join(state, 'worktrees', 'github-3'), 'where the fix is built next');

  const jobs = agent.jobs.length;
  const pr = await runOnce(deps, 'github-3');
  assert.equal(pr?.url, 'https://github.com/example/app/pull/2');
  assert.deepEqual(agent.jobs.slice(jobs).map((j) => j.schema), [PR_SCHEMA], 'no new fix and no new filming on resume, only the pull request text');
  assert.deepEqual(pushes, ['gridbuild/github-3', 'gridbuild/github-3'], 'pushed again on resume, so git can refuse when GitHub has newer commits');
  assert.equal(JSON.parse(readFileSync(progressFile, 'utf8')).phase, 'pr-opened');

  const body = opened[0].body;
  assert.ok(!body.includes('ghp_'), 'tokens never reach the PR body');
  assert.match(body, /Debug token was \[redacted\]/);
  assert.match(body, /`android-after\.mp4` \|\n\nAttempt only, see Not checked: Android Emulator after\./, 'no link from the host: the name only');
  assert.match(body, /- Android Emulator after video: the AI engineer could not show the fix \(a sign-in screen got in the way\)/);
  const tests = (await deps.activity.read()).filter((e) => e.type === 'proof.failed');
  assert.equal(tests.length, 1);  assert.equal(agent.jobs.filter((j) => j.schema === FIX_SCHEMA).length, 1, 'no second fix when something kept the AI engineer from looking');
});

test('runner: a fix interrupted with uncommitted changes waits for a person, and its worktree is left alone', async () => {
  const stop = new AbortController();
  const agent = fakeAgent((job) => {
    if (job.schema !== FIX_SCHEMA) return {};
    writeFiles(job.cwd, { 'a.txt': 'Hel\n' });
    stop.abort(); // Ctrl-C while the AI engineer works
    return { ok: false, error: 'Claude Code gave no result: stopped' };
  });
  const { deps, state } = await setup(agent);
  deps.host = hostWith();
  await deps.queue.add(task);
  assert.equal(await runOnce({ ...deps, signal: stop.signal }, 'github-3'), undefined);
  assert.equal((await deps.queue.list())[0].state, 'claimed', 'stopping is not a failure');
  await deps.queue.release('github-3');

  assert.equal(await runOnce(deps, 'github-3'), undefined);
  const [item] = await deps.queue.list();
  assert.equal(item.state, 'needs-attention');
  assert.match(item.error ?? '', /interrupted and left uncommitted changes .*gridbuild once github-3/);
  const wt = join(state, 'worktrees', 'github-3');
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'Hel\n', 'the half-done work is untouched');
  assert.ok((await deps.activity.read()).some((e) => e.type === 'task.needs-attention'));

  // A person finishes the work by hand and commits it; `once` carries on from there.
  writeFiles(wt, { 'a.txt': 'Hello\n' });
  await gitIn(wt, 'commit', '-qam', 'Finish the fix by hand');
  assert.ok(await runOnce(deps, 'github-3'));
  assert.equal(agent.jobs.filter((j) => j.schema === FIX_SCHEMA).length, 1, 'the AI engineer did not start over');
});

test('runner: once understands issue numbers and task files', async () => {
  const seen: string[] = [];
  const github: Source = { name: 'github', get: async (ref) => { seen.push(ref); return { ...task, id: `github-${ref}` }; } };
  const { deps, state } = await setup(fakeAgent(() => ({})), [github]);
  for (const ref of ['42', '#43', 'github:44']) await resolveTask(deps, ref);
  assert.deepEqual(seen, ['42', '43', '44']);
  await assert.rejects(resolveTask(deps, 'APP-7'), /Can't tell what "APP-7" is. Use a GitHub issue number \(42\) or a path to a \.md file/);
  writeFiles(state, { 'My Task.md': '\n# Fix the login button\n\nIt does nothing.\n' });
  assert.deepEqual(fileTask(join(state, 'My Task.md')), { id: 'file-my-task', source: 'file', ref: join(state, 'My Task.md'), title: 'Fix the login button', body: 'It does nothing.' });
});

test('runner: when the app itself does not build before the fix, the task stops before any AI spend and films again next time', async () => {
  const { deps } = await setup(fakeAgent(() => ({})));
  deps.config = parseConfig({ stateDir: deps.config.stateDir, proof: { ios: { run: 'exit 65' } } }, deps.config.repoDir);
  deps.devices = [fakeDevice('ios')];
  await deps.queue.add(task);
  assert.equal(await runOnce(deps, 'github-3'), undefined);
  const [item] = await deps.queue.list();
  assert.equal(item.state, 'needs-attention');
  assert.match(item.error ?? '', /The app did not build before the fix \(iOS Simulator before video: the app did not build and launch \(exit code 65\).*Fix the `run` command/);
  assert.equal((deps.agent as ReturnType<typeof fakeAgent>).jobs.length, 0, 'no plan, no fix');
});

test('runner: when the after video shows the fix not working, the AI engineer gets what the device showed and tries again', async () => {
  let afters = 0;
  let fixes = 0;
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      fixes++;
      writeFiles(job.cwd, { 'a.txt': `Hello ${fixes}\n` });
      return { data: { wrong: 'A typo.', changed: fixes === 1 ? 'First try.' : 'Fixed it for real.', tested: 'Read it.', notChecked: [] } };
    }
    if (job.schema === DRIVE_SCHEMA && job.prompt.includes('after the fix')) {
      afters++;
      return { data: afters === 1 ? { shown: false, reproduced: true, note: 'The typo is still on screen' } : { shown: true, note: 'Shows Hello' } };
    }
    if (job.schema === DRIVE_SCHEMA) return { data: { shown: true, reproduced: true, note: 'Shows Helo' } };
    return { data: { plan: 'Fix it', files: ['a.txt'], estimatedLines: 1 } };
  });
  const { deps, host } = await setup(agent);
  deps.devices = [fakeDevice('ios')];
  await deps.queue.add(task);
  assert.ok(await runOnce(deps, 'github-3'));
  const [first, again] = agent.jobs.filter((j) => j.schema === FIX_SCHEMA);
  assert.match(again.prompt, /## Your fix didn't work on the device[\s\S]*The typo is still on screen/);
  // Both tries can build the app and look, with the build time on top of the step's time.
  const id = await deps.devices[0].prepare();
  for (const job of [first, again]) {
    assert.match(job.prompt, new RegExp(`## Check your fix on the device[\\s\\S]*GRIDBUILD_DEVICE_ID=${id}[\\s\\S]*${deps.config.proof.ios!.run.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(job.timeoutMs, (deps.config.agent.minutes + deps.config.proof.buildMinutes) * 60_000);
  }
  assert.equal(afters, 2);
  assert.match(host.opened[0].body, /Fixed it for real\./);
  assert.doesNotMatch(host.opened[0].body, /could not show the fix/);
});

test('runner: a fix that works on video is not a PASS where the problem was never filmed', async () => {
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
      return { data: { wrong: 'A typo.', changed: 'Changed it.', tested: 'Read it.', notChecked: [] } };
    }
    if (job.schema === DRIVE_SCHEMA) return { data: job.prompt.includes('after the fix') ? { shown: true } : { shown: true, reproduced: true } };
    return { data: { plan: 'Fix it', files: ['a.txt'], estimatedLines: 1 } };
  });
  const { deps, host } = await setup(agent);
  const android = fakeDevice('android');
  let starts = 0;
  const slow = { ...android, prepare: async () => { if (++starts === 1) throw new Error('the emulator did not boot'); return android.prepare(); } };
  deps.devices = [fakeDevice('ios'), slow];
  deps.config.proof.android = { run: 'true' };
  await deps.queue.add(task);
  assert.ok(await runOnce(deps, 'github-3'));
  const { body } = host.opened[0];
  assert.ok(body.includes('| iOS Simulator video | PASS |'), body);
  assert.ok(body.includes('| Android Emulator video | NOT CHECKED: it works in the after video, but the problem was not filmed before the fix |'), body);
  assert.ok(body.includes('android-after'), 'the after video is still shown');
});

test('runner: an after video that still shows the bug is a FAIL and makes a draft; one that shows nothing is NOT CHECKED', async () => {
  const broken = { shown: false, reproduced: true, reason: 'it still says Helo' };
  const blocked = { shown: false, note: 'a sign-in screen was in the way' };
  const good = { shown: true, note: 'Shows Hello' };
  const cases = [
    { name: 'still broken', main: broken, extra: broken, draft: true, video: 'FAIL: the problem still happens: it still says Helo', device: 'FAIL: the problem still happens: it still says Helo' },
    { name: 'still broken on an extra device only', main: good, extra: broken, draft: true, video: 'PASS', device: 'FAIL: the problem still happens: it still says Helo' },
    { name: 'could not look', main: blocked, extra: blocked, draft: false, video: 'NOT CHECKED: the AI engineer could not show the fix (a sign-in screen was in the way)', device: 'NOT CHECKED: the AI engineer could not show the fix (a sign-in screen was in the way)' },
  ];
  for (const c of cases) {
    let fixes = 0;
    const agent = fakeAgent((job) => {
      if (job.schema === FIX_SCHEMA) {
        writeFiles(job.cwd, { 'a.txt': `Hello ${++fixes}\n` });
        return { data: { wrong: 'A typo.', changed: 'Changed it.', tested: 'Read it.', notChecked: [] } };
      }
      if (job.schema === DRIVE_SCHEMA) {
        if (!job.prompt.includes('after the fix')) return { data: { shown: true, reproduced: true, note: 'Shows Helo' } };
        return { data: job.prompt.includes('Small iPhone') ? c.extra : c.main };
      }
      return { data: { plan: 'Fix it', files: ['a.txt'], estimatedLines: 1 } };
    });
    const { deps, host } = await setup(agent);
    deps.devices = [fakeDevice('ios')];
    deps.deviceChecks = [{ ...fakeDevice('ios'), name: 'Small iPhone' }];
    await deps.queue.add(task);
    assert.ok(await runOnce(deps, 'github-3'), c.name);
    const { body, draft } = host.opened[0] as { body: string; draft: boolean };
    assert.equal(fixes, c.main === broken ? 1 + deps.config.proof.retries : 1, `${c.name}: every retry is used first`);
    assert.ok(body.includes(`| iOS Simulator video | ${c.video}`), `${c.name}\n${body}`);
    assert.ok(body.includes(`| Small iPhone | ${c.device}`), `${c.name}\n${body}`);
    assert.equal(draft, c.draft, c.name);
    // A FAIL was checked, so it isn't listed as unchecked too.
    assert.equal(/could not show the fix|Attempt only/.test(body), c.main === blocked, c.name);
    assert.equal(body.includes('Still broken, see Checks: iOS Simulator after.'), c.main === broken, c.name);
  }
});
