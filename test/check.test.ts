import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA } from '../src/agent/prompt.ts';
import { keepKeys, keyTimes, tried } from '../src/app-keys.ts';
import { checkChange, checkExitCode, checkJson, findTarget, formatCheck, type CheckOptions } from '../src/check.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { run, type Exec } from '../src/exec.ts';
import { fileLessons } from '../src/lessons.ts';
import { dryRunHost } from '../src/pr/dryrun.ts';
import { failedAssertion } from '../src/proof/regression.ts';
import { fileQueue } from '../src/queue.ts';
import type { AgentJob, AgentResult } from '../src/types.ts';
import { pretendMac } from './pretend-mac.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const OLD = 'export const greeting = (name) => `Helo, ${name}!`;\n';
const NEW = 'export const greeting = (name) => `Hello, ${name}!`;\n';
const spec = (title: string, body: string) => `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport * as app from '../src/greeting.js';\ntest('${title}', () => { ${body} });\n`;
const GOOD_TEST = { 'test/greeting.test.js': spec('says Hello', "assert.equal(app.greeting('Sam'), 'Hello, Sam!')") };

/** An app on "GitHub" (a local origin) with pull request 7, and a clone of it to run the check in. */
async function setup(change: Record<string, string>, o: { npmFails?: string; fork?: boolean; access?: string; config?: object; drive?: (job: AgentJob) => Partial<AgentResult>; run?: string; base?: Record<string, string> } = {}) {
  const origin = await fixtureRepo({ 'package.json': '{ "type": "module" }\n', '.gitignore': 'node_modules/\n', 'src/greeting.js': OLD, ...o.base });
  const before = await gitIn(origin, 'rev-parse', 'HEAD');
  await gitIn(origin, 'checkout', '-q', '-b', 'fix-greeting');
  writeFiles(origin, change);
  await gitIn(origin, 'add', '-A');
  await gitIn(origin, 'commit', '-qm', 'Spell the greeting right');
  const after = await gitIn(origin, 'rev-parse', 'HEAD');
  await gitIn(origin, 'update-ref', 'refs/pull/7/head', after);
  // The base moves on after the change split off from it.
  await gitIn(origin, 'checkout', '-q', 'main');
  writeFiles(origin, { 'other.txt': 'later work\n' });
  await gitIn(origin, 'add', '-A');
  await gitIn(origin, 'commit', '-qm', 'Later work');
  const main = await gitIn(origin, 'rev-parse', 'HEAD');

  const repo = join(tempDir(), 'app');
  await run('git', ['clone', '-q', origin, repo]);
  const state = tempDir('gridbuild-state-');
  const pr = { number: 7, title: 'Spell the greeting right', body: 'It said "Helo".', url: 'https://github.com/o/app/pull/7', headRefName: 'fix-greeting', headRefOid: after, baseRefName: 'main', baseRefOid: main, isCrossRepository: !!o.fork, author: { login: 'sam' } };
  const installed: string[] = [];
  const exec = gitAndFakes((cmd, args, opts) => {
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify(pr) };
    if (cmd === 'gh' && args[1]?.includes('/collaborators/sam/')) return { stdout: o.access ?? 'write' };
    if (cmd === 'npm') {
      installed.push(readFileSync(join(opts.cwd!, 'package-lock.json'), 'utf8').trim());
      if (o.npmFails === installed.at(-1)) return { code: 1 };
      writeFiles(opts.cwd!, { 'node_modules/x/index.js': '' });
      return { code: 0 };
    }
    return undefined;
  });
  const config = parseConfig({
    stateDir: state, github: { repo: 'o/app' }, test: 'node --test --test-reporter=tap test/*.test.js',
    proof: { seconds: 5, ios: { run: o.run ?? 'true' } }, ...o.config,
  }, repo);
  const agent = fakeAgent((job) => (job.schema === DRIVE_SCHEMA ? o.drive?.(job) ?? { data: { shown: true, note: 'ok', reproduced: job.prompt.includes('before the change') } } : {}));
  const activity = fileActivity(state);
  const deps = {
    config, exec, agent, activity, queue: fileQueue(state), lessons: fileLessons(state), devices: [fakeDevice('ios')],
    host: dryRunHost({ stateDir: state, baseBranch: 'main' }), sources: [], dryRun: true,
  };
  return {
    origin, repo, state, before, after, exec, agent, installed, deps,
    check: async (options: CheckOptions = {}, ref = '7') => checkChange(deps, await findTarget(exec, config, ref, options.allowFork), options),
  };
}

const states = (r: { checks: { id: string; state: string }[] }) => Object.fromEntries(r.checks.map((c) => [c.id, c.state]));

test('check: PASS when the named test fails before the change and passes after it; GitHub is only read', async () => {
  const t = await setup({ 'src/greeting.js': NEW, ...GOOD_TEST });
  const refs = await gitIn(t.origin, 'for-each-ref');
  const r = await t.check({ testName: 'says Hello' });
  assert.deepEqual([r.result, r.before, r.after], ['PASS', t.before, t.after], r.reason);
  assert.deepEqual(states(r), { tests: 'PASS', 'named-test': 'PASS', 'ios-video': 'FILMED' });
  assert.deepEqual(r.videos.map((v) => [v.phase, v.shown, basename(v.short!)]), [['before', true, 'ios-before-short.mp4'], ['after', true, 'ios-after-short.mp4']]);
  assert.deepEqual(r.test?.files, ['test/greeting.test.js']);
  assert.match(readFileSync(r.test!.beforeOutput!, 'utf8'), /not ok 1 - says Hello/);
  assert.equal(r.costUsd, 0.02);
  assert.equal(checkExitCode(r), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(r.folder, 'result.json'), 'utf8')), JSON.parse(checkJson(r)));
  assert.match(formatCheck(r), /FILMED +iOS Simulator video\n[\s\S]*Result: PASS/);

  assert.deepEqual(t.exec.calls.filter((c) => c.cmd === 'gh').map((c) => c.args.slice(0, 2).join(' ')), ['pr view']);
  assert.ok(!t.exec.calls.some((c) => c.cmd === 'git' && ['push', 'commit'].includes(c.args[0])));
  assert.equal(await gitIn(t.origin, 'for-each-ref'), refs);
  assert.equal(await gitIn(t.repo, 'status', '--porcelain'), '');
  assert.equal((await gitIn(t.repo, 'worktree', 'list')).split('\n').length, 1, 'no checkout is left behind');
  assert.ok(t.agent.jobs.every((j) => j.prompt.includes(`git diff ${t.before} ${t.after}`)));
});

test('check: videos and passing tests without a named test are NOT CHECKED, never PASS', async () => {
  const r = await (await setup({ 'src/greeting.js': NEW, ...GOOD_TEST })).check();
  assert.equal(r.result, 'NOT CHECKED');
  assert.deepEqual(states(r), { tests: 'PASS', 'named-test': 'NOT CHECKED', 'ios-video': 'FILMED' });
  assert.equal(r.test?.beforeOutput, null);
  assert.equal(checkExitCode(r), 3);
});

test('check: a named test proves nothing when it crashes on the old code, and FAILs when it passes there too', async () => {
  // As in a real pull request: the function takes an index now, so the old one crashes on the new test's call.
  const changed = await setup({
    'src/greeting.js': 'export const remove = (list, i) => list.toSpliced(i, 1);\n',
    'test/remove.test.js': spec('removes one', "assert.deepEqual(app.remove(['a', 'a'], 1), ['a'])"),
  }, { base: { 'src/greeting.js': 'export const remove = (list, item) => list.filter((x) => !item.equals(x));\n' } });
  const crash = await changed.check({ testName: 'removes one' });
  assert.equal(crash.result, 'NOT CHECKED');
  assert.match(crash.reason, /stopped with an error instead of a failed assertion/);

  const both = await (await setup({ 'src/greeting.js': NEW, 'test/greeting.test.js': spec('greets', "assert.match(app.greeting('Sam'), /Sam/)") })).check({ testName: 'greets' });
  assert.deepEqual([both.result, both.reason], ['FAIL', 'Named test: the named test also passed on the base']);
  assert.equal(checkExitCode(both), 1);

  const missing = await (await setup({ 'src/greeting.js': NEW, ...GOOD_TEST })).check({ testName: 'no such test' });
  assert.equal(missing.result, 'NOT CHECKED');
});

test('check: a failing test, a problem still on screen, or an app that no longer builds is a FAIL', async () => {
  const tests = await (await setup({ 'src/greeting.js': NEW, ...GOOD_TEST, 'test/other.test.js': spec('other', 'assert.fail()') })).check({ testName: 'says Hello' });
  assert.equal(tests.result, 'FAIL');
  assert.deepEqual(states(tests), { tests: 'FAIL', 'named-test': 'PASS', 'ios-video': 'FILMED' });

  const seen = await (await setup({ 'src/greeting.js': NEW, ...GOOD_TEST }, {
    drive: (job) => ({ data: job.prompt.includes('before the change') ? { shown: true, note: '', reproduced: true } : { shown: false, note: '', reproduced: true, reason: 'it still says Helo' } }),
  })).check({ testName: 'says Hello' });
  assert.equal(seen.result, 'FAIL');
  assert.match(seen.reason, /the problem still happens: it still says Helo/);

  const build = await (await setup({ 'src/greeting.js': NEW, ...GOOD_TEST }, { run: 'grep -q Helo src/greeting.js' })).check({ testName: 'says Hello' });
  assert.equal(build.result, 'FAIL');
  assert.match(build.reason, /it built before the change, but not after it/);
  const unseen = await setup({ 'src/greeting.js': NEW, ...GOOD_TEST }, { run: 'grep -q Helo src/greeting.js' });
  unseen.deps.devices[0].record = async () => { throw new Error('no recording'); };
  assert.equal((await unseen.check({ testName: 'says Hello' })).result, 'FAIL', 'also when the before build was not filmed');
  const never = await (await setup({ 'src/greeting.js': NEW, ...GOOD_TEST }, { run: 'false' })).check({ testName: 'says Hello' });
  assert.deepEqual([never.result, states(never)['ios-video']], ['PASS', 'NOT CHECKED'], 'an app that never built says nothing about the change');
});

test('check: the old code is tested with its own packages, and the app is filmed with the new ones', async () => {
  const t = await setup({ 'src/greeting.js': NEW, ...GOOD_TEST, 'package-lock.json': '{"v":2}\n' }, { base: { 'package-lock.json': '{"v":1}\n' } });
  const r = await t.check({ testName: 'says Hello' });
  assert.equal(r.result, 'PASS', r.reason);
  // Before video, tests after the change, the named test on the old code, after video (a clean checkout).
  assert.deepEqual(t.installed, ['{"v":1}', '{"v":2}', '{"v":1}', '{"v":2}']);
});

test('check: a change that only corrects a test is never a PASS, whatever its file is called', async () => {
  for (const file of ['test/test-hello.js', 'src/checks.js']) {
    const t = await setup({ [file]: spec('greets', "assert.match(app.greeting('Sam'), /Helo/)").replace('../src/', file.startsWith('src') ? './' : '../src/') }, {
      base: { [file]: spec('greets', "assert.match(app.greeting('Sam'), /Hullo/)").replace('../src/', file.startsWith('src') ? './' : '../src/') },
      config: { test: `node --test --test-reporter=tap ${file}` },
    });
    if (file.startsWith('src')) await assert.rejects(t.check({ testName: 'greets' }), /Can't tell whether src\/checks\.js is part of the test/);
    assert.equal((await t.check({ testName: 'greets', testFiles: [file] })).result, 'NOT CHECKED', file);
  }
});

test('check: never PASS when tests fail and the packages would not install', async () => {
  const t = await setup({ 'src/greeting.js': NEW, ...GOOD_TEST, 'test/other.test.js': spec('other', 'assert.fail()'), 'package-lock.json': '2' }, { base: { 'package-lock.json': '1' }, npmFails: '2' });
  const r = await t.check({ testName: 'says Hello' });
  assert.deepEqual([r.result, states(r)['named-test']], ['NOT CHECKED', 'PASS']);
  assert.match(r.reason, /installing the app's packages failed/);
});

test('check: code from a fork needs --allow-fork, before any of it is fetched', async () => {
  const t = await setup({ 'src/greeting.js': NEW, ...GOOD_TEST }, { fork: true });
  await assert.rejects(t.check(), /comes from a fork.*--allow-fork/);
  assert.ok(!t.exec.calls.some((c) => c.args[0] === 'fetch'));
  assert.equal((await t.check({ allowFork: true })).result, 'NOT CHECKED');
  // What `gh pr checkout` leaves behind.
  await gitIn(t.repo, 'branch', 'theirs', t.after);
  await gitIn(t.repo, 'config', 'branch.theirs.remote', 'origin');
  await gitIn(t.repo, 'config', 'branch.theirs.merge', 'refs/pull/7/head');
  await assert.rejects(t.check({}, 'theirs'), /comes from a fork/);
});

test('check: keys are only for a pull request by someone who can still write to the repo', async () => {
  for (const [access, may] of [['write', true], ['read', false]] as const) {
    const t = await setup({ 'src/greeting.js': NEW }, { access });
    assert.equal(await (await findTarget(t.exec, t.deps.config, '7')).mayUseKeys(), may, access);
  }
});

test('check: a branch gets keys only when it is on the repo itself, not on a fork of it', async () => {
  const t = await setup({ 'src/greeting.js': NEW });
  const may = async (fork?: object) => (await findTarget(t.exec, { ...t.deps.config, github: { ...t.deps.config.github, fork } } as Config, 'fix-greeting')).mayUseKeys();
  assert.equal(await may(), true);
  assert.equal(await may({ upstream: 'up/app', fork: 'o/app', owner: 'o', remote: 'origin' }), false);
});

test('check: a branch, here or on origin, and what can not be checked', async () => {
  const t = await setup({ 'src/greeting.js': NEW, ...GOOD_TEST });
  const r = await t.check({ testName: 'says Hello' }, 'fix-greeting');
  assert.deepEqual([r.result, r.pullRequest, r.branch, r.before, r.after], ['PASS', null, 'fix-greeting', t.before, t.after]);
  await gitIn(t.repo, 'branch', 'mine', t.after);
  assert.equal((await t.check({}, 'mine')).after, t.after);
  await assert.rejects(t.check({}, 'nope'), /No branch "nope"/);
  await assert.rejects(t.check({}, 'main'), /nothing to check/);
  await assert.rejects(t.check({}, 'fix-greeting:refs/heads/made'), /is not a branch name/);
  assert.notEqual((await findTarget(t.exec, t.deps.config, 'fix-greeting')).task.id, (await findTarget(t.exec, t.deps.config, 'mine')).task.id);
  await assert.rejects(t.check({}, 'https://github.com/other/app/pull/7'), /That pull request is in other\/app/);
  await assert.rejects(t.check({ testName: 'x', testFiles: ['src/nope.js'] }), /the change doesn't add or edit that file/);
  // Merged: its commits are in the base branch now, but GitHub still knows where it started.
  await gitIn(t.origin, 'merge', '-q', '--no-edit', 'fix-greeting');
  assert.equal((await t.check()).before, t.before);
});

test('check: only a failed assertion under the named test counts', () => {
  const jest = "  ✕ adds one (3 ms)\n  ✕ adds one more (1 ms)\n\n  ● list › adds one\n\n    RangeError: too many\n\n    > 4 |   expect(add(1)).toBe(2)\n\n  ● list › adds one more\n\n    expect(received).toBe(expected)\n";
  assert.equal(failedAssertion(jest, 'adds one'), false);
  assert.equal(failedAssertion(jest, 'adds one more'), true);
  assert.equal(failedAssertion('  ● list › adds one\n\n    expect(received).toBeCloseTo(expected)\n\n    Matcher error: expected value must be a number\n', 'adds one'), false);
  const vitest = (why: string) => ` × a.test.ts > list > adds one 6ms\n   → ${why}\n FAIL  a.test.ts > list > adds one\n${why}\n`;
  assert.equal(failedAssertion(vitest('AssertionError: expected 1 to be 2'), 'adds one'), true);
  assert.equal(failedAssertion(vitest('AssertionError: expected 1 to be 2'), 'list > adds one'), true);
  assert.equal(failedAssertion(vitest('TypeError: (0 , add) is not a function'), 'adds one'), false);
  const tap = "not ok 1 - saves\n  error: 'too many'\n  name: 'RangeError'\nnot ok 2 - offline - saves\n  code: 'ERR_ASSERTION'\n";
  assert.equal(failedAssertion(tap, 'saves'), false);
  assert.equal(failedAssertion(tap, 'offline - saves'), true);
  assert.equal(failedAssertion("not ok 1 - saves 100ms\n  code: 'ERR_ASSERTION'\n", 'saves'), false);
  assert.equal(failedAssertion('● list › saves 100ms\n\n    expect(received).toBe(expected)\n', 'saves'), false);
  const swift = '✘ Test "adds one" recorded an issue at A.swift:12:5: Expectation failed: a == b\n✘ Test other() recorded an issue at A.swift:20:5: Caught error: nope\n';
  assert.equal(failedAssertion(swift, 'adds one'), true);
  assert.equal(failedAssertion(swift, 'other()'), false);
});

test('cli: check reports a check that could not run as exit code 2, also as JSON', async () => {
  const cli = (...args: string[]) => run(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args], { timeoutMs: 30_000 });
  const repo = await fixtureRepo({ 'a.txt': 'a' });
  assert.equal((await cli('check', '--repo', repo)).code, 2);
  assert.equal((await cli('check', 'x', '--test-file', 'a', '--repo', repo)).code, 2);
  for (const args of [[], ['x', '--nope'], ['x', '--agent', 'claude']]) assert.equal(JSON.parse((await cli('check', ...args, '--json', '--repo', repo)).stdout).result, 'ERROR');
  assert.match((await cli('once', '4', '--allow-fork', '--repo', repo)).stderr, /--allow-fork only works with `gridbuild check`/);
  const state = tempDir();
  writeFileSync(join(repo, 'gridbuild.json'), JSON.stringify({ stateDir: state, test: 'true' }));
  const r = await cli('check', 'nope', '--json', '--repo', repo);
  assert.equal(r.code, 2);
  const answer = JSON.parse(r.stdout);
  assert.deepEqual([answer.version, answer.result], [1, 'ERROR']);
  assert.match(answer.reason, /No branch "nope"/);
  assert.ok(!existsSync(join(state, 'check')));
});

test('check: an app that doesn\'t open with its keys is not built with them', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env.HOME = tempDir('gridbuild-home-');
  const t = await setup({ 'src/greeting.js': NEW }, { run: 'echo "error: it is broken"; exit 1' });
  const mac = pretendMac();
  const builds: string[] = [];
  const exec = (async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('get-url')) return { code: 0, stdout: 'https://github.com/o/app.git\n', stderr: '', timedOut: false };
    if (cmd === '/bin/sh') builds.push(opts!.cwd!);
    const r = mac.handle(cmd, args, opts?.input);
    return r ? { code: 0, stdout: '', stderr: '', timedOut: false, ...r } : t.exec(cmd, args, opts);
  }) as Exec;
  await keepKeys(exec, 'o/app', { EXPO_PUBLIC_SHOP_KEY: 'made-up-check-key' });
  const d = { ...t.deps, exec };
  await assert.rejects(checkChange(d, await findTarget(exec, d.config, '7'), {}), /didn't open here with its keys/);
  assert.equal(builds.length, 1, 'only the try, and nothing of the change');
});

test('check: after a build with keys that failed, the next one starts from nothing it left', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env.HOME = tempDir('gridbuild-home-');
  const notes = tempDir();
  const t = await setup({ 'src/greeting.js': NEW }, { base: { 'build.sh': `[ ! -e node_modules ] || touch ${notes}/reused; touch ${notes}/built; mkdir -p node_modules; ! grep -q Helo src/greeting.js` }, run: 'sh build.sh' });
  const mac = pretendMac();
  const exec = (async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('get-url')) return { code: 0, stdout: 'https://github.com/o/app.git\n', stderr: '', timedOut: false };
    const r = mac.handle(cmd, args, opts?.input);
    return r ? { code: 0, stdout: '', stderr: '', timedOut: false, ...r } : t.exec(cmd, args, opts);
  }) as Exec;
  await keepKeys(exec, 'o/app', { EXPO_PUBLIC_SHOP_KEY: 'made-up-check-key' });
  await tried('o/app', keyTimes('o/app'));
  const d = { ...t.deps, exec, devices: [{ ...fakeDevice('ios'), frontApp: async () => 'com.app' }] };
  const r = await checkChange(d, await findTarget(exec, d.config, '7'), {});
  assert.match(r.checks.find((c) => c.id === 'ios-video')!.reason!, /it works in the after video/);
  assert.deepEqual(readdirSync(notes), ['built']);
});
