import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/exec.ts';
import { doctor, doctorJson, formatDoctor } from '../src/doctor.ts';
import { isMac } from '../src/platform.ts';
import { fixtureRepo, gitAndFakes, gitIn, tempDir } from './fakes.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const cli = (args: string[], cwd?: string) => run(process.execPath, [CLI, ...args], { cwd, timeoutMs: 30_000 });

test('cli: --help, unknown commands and a missing config', async () => {
  const help = await cli(['--help']);
  assert.equal(help.code, 0);
  for (const c of ['init', 'doctor', 'once <task>', 'approve <id>', 'status', 'lessons', '--dry-run']) assert.ok(help.stdout.includes(c), c);
  for (const gone of ['run', 'serve']) assert.equal((await cli([gone])).code, 2, gone);
  assert.equal((await cli(['launch'])).code, 2);
  const dir = tempDir();
  const once = await cli(['once', '42', '--repo', dir]);
  assert.equal(once.code, 1);
  assert.match(once.stderr, /No gridbuild\.json in .* Run `gridbuild init`/);
});

test('cli: lessons lists the pending ones, approve and drop take numbers, and status points to them', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'a' });
  const state = tempDir();
  writeFileSync(join(repo, 'gridbuild.json'), JSON.stringify({ stateDir: state }));
  const { fileLessons } = await import('../src/lessons.ts');
  const l = fileLessons(state);
  await l.addPending('One.', 'a');
  await l.addPending('Two.', 'b');
  const status = await cli(['status', '--repo', repo]);
  assert.match(status.stdout, /2 lessons from filming waiting for review: run `gridbuild lessons`/);
  const list = await cli(['lessons', '--repo', repo]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /  1\. One\. \(from a, [\d-]+\)\n  2\. Two\./);
  const approved = await cli(['lessons', 'approve', '2', '--repo', repo]);
  assert.match(approved.stdout, /Approved 1 lesson:\n  - Two\./);
  assert.match(readFileSync(join(state, 'lessons.md'), 'utf8'), /- Two\./);
  assert.match((await cli(['lessons', 'drop', '--repo', repo])).stdout, /Dropped 1 lesson:\n  - One\./);
  assert.match((await cli(['lessons', '--repo', repo])).stdout, /No lessons waiting for review/);
  assert.equal((await cli(['lessons', 'approve', '9', '--repo', repo])).code, 1);
});

test('cli: init with flags writes the config for an Expo app, then status reads no tasks', async () => {
  const repo = await fixtureRepo({ 'package.json': JSON.stringify({ scripts: { test: 'jest' }, dependencies: { expo: '^54.0.0' } }) });
  const init = await cli(['init', '--agent', 'claude', '--platforms', isMac() ? 'ios,android' : 'android', '--no-try-build'], repo);
  assert.equal(init.code, 0, init.stderr);
  const config = JSON.parse(readFileSync(join(repo, 'gridbuild.json'), 'utf8'));
  assert.equal(config.baseBranch, 'main');
  assert.equal(config.test, 'npm test');
  assert.equal(config.watchers, undefined);
  assert.match(config.proof.android.run, /expo run:android .*--no-bundler/);
  if (isMac()) assert.match(config.proof.ios.run, /expo run:ios .*--no-bundler/);
  else assert.equal(config.proof.ios, undefined, 'iOS needs a Mac');
  const again = await cli(['init', '--test', 'yarn test'], repo);
  assert.equal(again.code, 1, 'never overwrites');
  assert.match(again.stderr, /gridbuild\.json is already there, and init never changes it/);

  const state = tempDir();
  const withState = { ...config, stateDir: state };
  writeFileSync(join(repo, 'gridbuild.json'), JSON.stringify(withState));
  const status = await cli(['status', '--repo', repo]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /0 queued, 0 working, 0 done, 0 failed/);
  assert.match(status.stdout, /AI spend: \$0\.00 over 0/);
});

test('doctor: a hung simctl and a missing Android SDK are reported quickly and clearly', async () => {
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ proof: { ios: { run: 'true' } } }) });
  const exec = gitAndFakes((cmd, args) => {
    if (cmd === 'xcrun') return { code: 124, timedOut: true };
    if (cmd === 'gh' && args[0] === 'auth') return { code: 1, stderr: 'not logged in' };
    if (cmd === 'gh' || cmd === 'claude' || cmd === 'ffmpeg') return { stdout: `${cmd} 1.0.0\n` };
    return { code: 127, stderr: `command not found: ${cmd}` };
  });
  const began = Date.now();
  const results = await doctor({ repoDir: repo, exec, platform: 'darwin' });
  assert.ok(Date.now() - began < 5000);
  const by = Object.fromEntries(results.map((r) => [r.name, r]));
  assert.equal(by['iOS Simulator'].status, 'problem');
  assert.match(by['iOS Simulator'].fix ?? '', /did not answer within 15 seconds/);
  assert.equal(by['Android Emulator'].status, 'warn', 'Android is not set up in this config, so it is only a warning');
  assert.match(by['Android Emulator'].fix ?? '', /adb is not installed/);
  assert.match(by['GitHub CLI'].detail, /not signed in/);
  assert.match(by['GitHub CLI'].fix ?? '', /Run `gh auth login`/);
  assert.equal(by['Claude Code'].status, 'ok');
  assert.equal(by.Repo.status, 'ok');
  assert.match(formatDoctor(results), /2 problems to fix\.$/);
  assert.ok(!exec.calls.some((c) => c.cmd === 'gh' && c.args[0] === 'api'), 'doctor reads nothing from GitHub when gh is not signed in');
});

test('cli: init with no one at the terminal says which answers are missing and changes nothing', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'a' });
  const file = join(repo, 'gridbuild.json');
  const none = await cli(['init'], repo);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /--agent claude\|codex:/);
  assert.match(none.stderr, /--platforms ios,android:/);
  const noRun = await cli(['init', '--agent', 'codex', '--platforms', 'android'], repo);
  assert.equal(noRun.code, 2);
  assert.match(noRun.stderr, /--android-run '<command>'/);
  assert.doesNotMatch(noRun.stderr, /--agent|--platforms|--ios-run/);
  for (const [args, why] of [
    [['--agent', 'gemini'], /--agent must be claude or codex/],
    [['--platforms', 'web'], /--platforms takes ios, android/],
    [['--platforms', 'android', '--ios-run', 'x'], /--ios-run needs --platforms to include ios/],
    [['--yes', '--android-run', 'x'], /--android-run needs --platforms to include android/],
    [['--platforms', 'android', '--android-run', 'x', '--android-app', 'y'], /give one of them/],
    [['--retries', 'two'], /--retries must be a whole number/],
    [['--install', 'xcode'], /--install takes gh, claude/],
  ] as [string[], RegExp][]) {
    const r = await cli(['init', ...args], repo);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr, why);
  }
  assert.equal(existsSync(file), false);
  const extra = await cli(['init', '--agent', 'claude', '--platforms', 'android', '--android-run', 'x', '--telemetry', 'false'], repo);
  assert.equal(extra.code, 2, 'must not read "--telemetry false" as yes');
  assert.equal(existsSync(file), false);
  const misplaced = await cli(['status', '--agent', 'codex'], repo);
  assert.equal(misplaced.code, 2);
  assert.match(misplaced.stderr, /--agent only works with `gridbuild init`/);
});

test('cli: doctor --json prints one entry per check, with what to do about it', async () => {
  const repo = await fixtureRepo({ 'a.txt': 'a' });
  const r = await cli(['doctor', '--json', '--repo', repo]);
  assert.equal(r.code, 1);
  const { ready, checks } = JSON.parse(r.stdout);
  assert.equal(ready, false);
  for (const c of checks) {
    assert.deepEqual(Object.keys(c), ['id', 'name', 'status', 'detail', 'fix']);
    if (c.status === 'problem' || c.status === 'warn') assert.ok(c.fix, `${c.id} says what to do`);
  }
  assert.equal(new Set(checks.map((c: { id: string }) => c.id)).size, checks.length, 'ids are unique');
  assert.match(checks.find((c: { id: string }) => c.id === 'config').fix, /gridbuild init/);
});

test('doctor --json: leaves out secrets, and the part of the API key that Codex prints', async () => {
  const key = `ghp_${'a1B2'.repeat(9)}`;
  assert.ok(!doctorJson([{ id: 'x', name: 'X', status: 'problem', detail: `bad ${key}`, fix: `unset ${key}` }]).includes(key));
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ agent: { provider: 'codex' } }) });
  const exec = gitAndFakes((cmd, args) => (cmd === 'codex' ? { stdout: args[0] === 'login' ? 'Logged in using an API key - sk-proj-***AB12\n' : 'codex 1.0.0\n' } : { code: 127 }));
  const codex = (await doctor({ repoDir: repo, exec, devices: [] })).find((c) => c.id === 'coding-agent');
  assert.equal(codex?.detail, 'codex 1.0.0, Logged in using an API key');
});

test('cli: a second Gridbuild on the same repo stops with a clear message', async () => {
  const state = tempDir();
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state }) });
  writeFileSync(join(state, 'gridbuild.lock'), `${process.pid}\n`); // this test process stands in for the first one
  writeFileSync(join(state, 'task.md'), '# Task\n');
  const r = await cli(['once', join(state, 'task.md'), '--repo', repo]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`Another Gridbuild process \\(PID ${process.pid}\\) is already working on this repo`));
});

test('cli and doctor: refuse a github.repo that is not origin', async () => {
  const state = tempDir();
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state, github: { repo: 'upstream/app' } }) });
  await gitIn(repo, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
  // A stand-in gh: me/app is not a fork of anything.
  const bin = tempDir();
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho ""\n', { mode: 0o755 });
  const once = await run(process.execPath, [CLI, 'once', '42', '--repo', repo], { timeoutMs: 30_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(once.code, 1);
  assert.match(once.stderr, /"github\.repo" is upstream\/app, but origin is github\.com\/me\/app, which is neither that repo nor your fork of it/);
  await gitIn(repo, 'remote', 'set-url', 'origin', 'https://s3cr3t-token@git.example.com/me/app.git');
  const elsewhere = (await doctor({ repoDir: repo, exec: gitAndFakes(() => ({ code: 127 })), devices: [] })).find((r) => r.id === 'github-repo');
  assert.match(elsewhere?.fix ?? '', /origin is not a GitHub repo/);
  await gitIn(repo, 'remote', 'set-url', 'origin', 'git@github.com:me/app.git');
  const notFork = gitAndFakes((cmd, args) => (cmd === 'gh' && args[1] === 'repos/me/app' ? { stdout: '\n' } : { code: 127 }));
  const results = await doctor({ repoDir: repo, exec: notFork, devices: [] });
  const check = results.find((r) => r.name === 'GitHub repo');
  assert.equal(check?.status, 'problem');
  assert.match(check?.fix ?? '', /gh repo fork upstream\/app --clone/);
});

test('doctor: an old .gridbuild/lessons.md is a warning that says where its app lessons go', async () => {
  const repo = await fixtureRepo({ 'gridbuild.json': '{}', '.gridbuild/lessons.md': '# Lessons\n\n- Never use hex colors.\n- Use i18n.\n' });
  const find = async () => (await doctor({ repoDir: repo, exec: gitAndFakes(() => ({ code: 127 })), devices: [] })).find((r) => r.name === 'Old lessons');
  const warn = await find();
  assert.equal(warn?.status, 'warn');
  assert.match(warn?.detail ?? '', /2 lessons\)/);
  assert.match(warn?.fix ?? '', /Move its app lessons into AGENTS\.md or CLAUDE\.md/);
  await rm(join(repo, '.gridbuild'), { recursive: true });
  assert.equal((await find())?.status, 'skip');
});

test('doctor: names the EXPO_PUBLIC_ settings the build here will not have, never their values', async () => {
  const repo = await fixtureRepo({
    '.gitignore': '.env.local\n',
    '.env': 'EXPO_PUBLIC_API_URL="https://secret.example"\nEXPO_PUBLIC_EMPTY="" # add yours\n',
    'README.md': 'process.env.EXPO_PUBLIC_ONLY_IN_DOCS\n',
    'src/a.ts': 'use(process.env.EXPO_PUBLIC_API_URL, process.env.EXPO_PUBLIC_STORE_KEY!, process.env.EXPO_PUBLIC_EMPTY);\n',
    'src/a.test.ts': 'process.env.EXPO_PUBLIC_ONLY_IN_TESTS;\n',
  });
  // Neither is in a fresh checkout: a file git ignores, and an edit that isn't committed.
  writeFileSync(join(repo, '.env.local'), 'EXPO_PUBLIC_STORE_KEY=appl_local\n');
  writeFileSync(join(repo, '.env'), 'EXPO_PUBLIC_API_URL=https://secret.example\nEXPO_PUBLIC_EMPTY=appl_local\n');
  const check = async (ios: string, android: string, env: string[] = []) => {
    writeFileSync(join(repo, 'gridbuild.json'), JSON.stringify({ agent: { env }, proof: { ios: { run: ios }, android: { run: android } } }));
    return (await doctor({ repoDir: repo, exec: gitAndFakes(() => ({ code: 127 })), devices: [] })).find((r) => r.id === 'app-settings');
  };
  const warned = await check('build', 'build');
  assert.equal(warned?.status, 'warn');
  assert.match(warned?.detail ?? '', /reads EXPO_PUBLIC_EMPTY, EXPO_PUBLIC_STORE_KEY,/);
  assert.doesNotMatch(JSON.stringify(warned), /secret\.example|appl_local/);
  const set = 'EXPO_PUBLIC_EMPTY=x build';
  assert.match((await check(set, 'build', ['EXPO_PUBLIC_STORE_KEY']))?.detail ?? '', /reads EXPO_PUBLIC_EMPTY, EXPO_PUBLIC_STORE_KEY,/, 'one only for iOS, one listed but not set');
  process.env.EXPO_PUBLIC_STORE_KEY = 'made-up';
  try { assert.equal((await check(set, set, ['EXPO_PUBLIC_STORE_KEY']))?.status, 'ok'); } finally { delete process.env.EXPO_PUBLIC_STORE_KEY; }
});

test('cli: once --dry-run runs the whole task through the Claude adapter, with a stand-in claude command', async () => {
  const state = tempDir();
  // Stands in for `claude -p --output-format json`: reads the prompt, fixes the file, prints a result.
  const fakeClaude = join(state, 'fake-claude.mjs');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const prompt = readFileSync(0, 'utf8');
if (!process.argv.includes('-p')) process.exit(3);
if (prompt.includes('plan the fix')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Planned.', structured_output: { plan: '1. Fix the spelling.', files: ['src/greeting.js'], estimatedLines: 2 } }));
  process.exit(0);
}
if (!prompt.includes('Fix the task')) process.exit(3);
writeFileSync('src/greeting.js', readFileSync('src/greeting.js', 'utf8').replace('Helo', 'Hello'));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed the typo.', total_cost_usd: 0.12, duration_ms: 900, num_turns: 3,
  structured_output: { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Ran the check.', notChecked: [] } }));
`, { mode: 0o755 });
  const repo = await fixtureRepo({
    'src/greeting.js': 'export const greeting = (name) => `Helo, ${name}!`;\n',
    'gridbuild.json': JSON.stringify({ stateDir: state, test: 'grep -q Hello src/greeting.js', agent: { command: fakeClaude, args: [] } }),
  });
  writeFileSync(join(state, 'typo.md'), '# Greeting typo\n\nIt says Helo.\n');
  const r = await cli(['once', join(state, 'typo.md'), '--dry-run', '--repo', repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Dry run done/);
  assert.match(r.stderr, /agent\.finished\s+file-typo\s+step=fix ok=true costUsd=0\.12 durationMs=900 turns=3/);
  const body = readFileSync(join(state, 'runs', 'file-typo', 'pr.md'), 'utf8');
  assert.match(body, /## What was wrong\n\nA typo\./);
  assert.match(body, /`grep -q Hello src\/greeting\.js` passed/);
  assert.match(body, /iOS Simulator: no `proof\.ios\.run` command/);
  const status = await cli(['status', '--repo', repo]);
  assert.match(status.stdout, /1 done/);
  assert.match(status.stdout, /AI spend: \$0\.12 over 3 AI engineer runs/);
});
