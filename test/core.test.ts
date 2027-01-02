import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, start } from '../src/exec.ts';
import { agentEnv, ConfigError, loadConfig, normalizeRemote, parseConfig } from '../src/config.ts';
import { fileQueue, LockError, lockStateDir } from '../src/queue.ts';
import { fileActivity } from '../src/activity.ts';
import { isMac } from '../src/platform.ts';
import { redact, writePrivate } from '../src/redact.ts';
import { createWorktree, setAside, stopLeftovers } from '../src/worktree.ts';
import { fixtureRepo, gitIn, tempDir, writeFiles } from './fakes.ts';

const task = (id: string) => ({ id, source: 'github', ref: id, title: `Task ${id}`, body: '' });

test('exec: kills a hung command and its children at the timeout', async () => {
  const began = Date.now();
  const r = await run('/bin/sh', ['-c', '(sleep 30) & sleep 30'], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
  assert.ok(Date.now() - began < 8000, 'returned soon after the timeout');
});

test('exec: stopping Gridbuild asks each command to stop once, with the signal it needs', async () => {
  const log = join(tempDir(), 'signals.txt');
  // `shutdown` ends a whole process, so it runs in its own.
  const script = `
    import { existsSync } from 'node:fs';
    import { shutdown, start } from ${JSON.stringify(new URL('../src/exec.ts', import.meta.url).href)};
    const command = (name) => 'trap "echo ' + name + ' INT >> ${log}; stop=1" INT; trap "echo ' + name + ' TERM >> ${log}; stop=1" TERM; touch ${log}.' + name + '; while [ -z "$stop" ]; do sleep 0.1; done; sleep 0.3';
    const recording = start('/bin/sh', ['-c', command('recording')], { stopSignal: 'SIGINT' });
    start('/bin/sh', ['-c', command('build')]);
    while (!existsSync('${log}.recording') || !existsSync('${log}.build')) await new Promise((r) => setTimeout(r, 20));
    const down = shutdown();
    await recording.stop('SIGINT');
    await down;`;
  const r = await run(process.execPath, ['--input-type=module', '-e', script], { timeoutMs: 30_000 });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ['build TERM', 'recording INT']);
});

test('exec: on Ctrl-C a simulator whose turn comes after the clean-up is not booted any more, and what runs is still asked to stop', async () => {
  const dir = tempDir();
  const log = join(dir, 'log.txt');
  // The list of simulators takes a while: Ctrl-C comes first.
  writeFileSync(join(dir, 'xcrun'), `#!/bin/sh\necho "$2" >> ${log}\n[ "$2" = list ] && sleep 1\necho '${JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid: 'AAA', name: 'iPhone 17', state: 'Shutdown' }] } })}'\n`, { mode: 0o755 });
  const at = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const script = `
    import { existsSync } from 'node:fs';
    import { run, shutdown, start, startNothingNew } from ${at('exec.ts')};
    import { iosSimulator } from ${at('devices/ios.ts')};
    const ios = iosSimulator({ platform: 'darwin' });
    const emulator = start('/bin/sh', ['-c', 'sleep 30']);
    const preparing = ios.prepare().catch(() => {});
    while (!existsSync('${log}')) await new Promise((r) => setTimeout(r, 20));
    startNothingNew();
    await ios.release();
    const asked = Date.now();
    await emulator.stop();
    await preparing;
    const back = await run('/bin/sh', ['-c', 'echo put back'], { whileStopping: true });
    await shutdown();
    console.log(JSON.stringify({ quick: Date.now() - asked < 10000, back: back.stdout.trim() }));`;
  const r = await run(process.execPath, ['--input-type=module', '-e', script], { timeoutMs: 40_000, env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.deepEqual(JSON.parse(r.stdout), { quick: true, back: 'put back' }, r.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['list']);
});

test('exec: on Ctrl-C a simulator that is booting is not cut short, so it is shut down again', async () => {
  const dir = tempDir();
  const log = join(dir, 'log.txt');
  writeFileSync(join(dir, 'xcrun'), `#!/bin/sh\n[ "$2" = boot ] && { echo "boot asked" >> ${log}; sleep 1; }\necho "$2" >> ${log}\necho '${JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid: 'AAA', name: 'iPhone 17', state: 'Shutdown' }] } })}'\n`, { mode: 0o755 });
  const at = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const script = `
    import { readFileSync } from 'node:fs';
    import { shutdown, startNothingNew } from ${at('exec.ts')};
    import { iosSimulator } from ${at('devices/ios.ts')};
    const ios = iosSimulator({ platform: 'darwin' });
    const preparing = ios.prepare().catch(() => {});
    while (true) { try { if (readFileSync('${log}', 'utf8').includes('boot asked')) break; } catch {} await new Promise((r) => setTimeout(r, 20)); }
    startNothingNew();
    await shutdown();
    await ios.release();
    await preparing;`;
  const r = await run(process.execPath, ['--input-type=module', '-e', script], { timeoutMs: 40_000, env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['list', 'boot asked', 'boot', 'shutdown']);
});

const gone = async (pid: number) => {
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

test('exec: at the timeout, both the command and the child it started are gone', async () => {
  const r = await run('/bin/sh', ['-c', 'echo $$; sleep 30 & echo $!; wait'], { timeoutMs: 500 });
  assert.equal(r.timedOut, true);
  const [child, grandchild] = r.stdout.trim().split('\n').map(Number);
  assert.ok(child > 0 && grandchild > 0 && child !== grandchild, r.stdout);
  assert.ok(await gone(child), `child ${child} still running`);
  assert.ok(await gone(grandchild), `grandchild ${grandchild} still running`);
});

test('exec: a missing command returns 127 instead of throwing', async () => {
  const r = await run('gridbuild-no-such-command', [], { timeoutMs: 5000 });
  assert.equal(r.code, 127);
  assert.match(r.stderr, /command not found/);
});

test('exec: passes input on stdin and captures output', async () => {
  const r = await run('/bin/cat', [], { input: 'hello', timeoutMs: 5000 });
  assert.deepEqual([r.code, r.stdout], [0, 'hello']);
});

/** Prints `first`, `mb` megabytes of 100-byte lines, then `last`, on stdout or stderr. */
const longOutput = (mb: number, first: string, last: string, stream = 'stdout') => run(process.execPath, ['-e', `
  const line = 'not ok 1 - a line'.padEnd(99, '.') + '\\n';
  const out = process.${stream};
  out.write(${JSON.stringify(first)});
  for (let i = 0; i < ${mb}; i++) out.write(line.repeat(10_000));
  out.write(${JSON.stringify(last)});
`], { timeoutMs: 60_000 });

test('exec: very long output keeps its start and its end, in whole lines, and says the middle is missing', async () => {
  for (const stream of ['stdout', 'stderr'] as const) {
    const r = await longOutput(60, 'first error\n', 'the result\n', stream);
    const text = r[stream];
    assert.equal(r.code, 0);
    assert.ok(text.startsWith('first error\n'));
    assert.ok(text.endsWith('\nthe result\n'), `the end is ${JSON.stringify(text.slice(-40))}`);
    assert.ok(text.length < 32 * 1024 * 1024, `${text.length} characters kept`);
    const [, after, ...more] = text.split(/^\[Gridbuild left out the middle.*\]\n/m);
    assert.equal(more.length, 0);
    assert.ok(after.startsWith('not ok 1 - a line'), 'a half line could read `ok 1 - a line`');
  }
});

test('exec: output a little over 20 MB is kept whole', async () => {
  const r = await longOutput(24, 'a\n', 'b\n');
  assert.equal(r.stdout.length, 24_000_004);
});

test('exec: JSON that was cut never parses', async () => {
  const cut = await longOutput(60, '["', '"]');
  assert.ok(cut.stdout.endsWith('"]'));
  assert.throws(() => JSON.parse(cut.stdout));
  // Cut between two items, where only the marker line keeps it from parsing.
  const spaces = await run(process.execPath, ['-e', "process.stdout.write('[1,' + ' '.repeat(60e6) + '\\n2]')"], { timeoutMs: 60_000 });
  assert.ok(spaces.stdout.endsWith('2]'));
  assert.throws(() => JSON.parse(spaces.stdout));
});

test('exec: a character split between two chunks stays whole', async () => {
  const r = await run(process.execPath, ['-e', `
    const bytes = Buffer.from('設定 ü 🎉');
    let i = 0;
    const next = () => { if (i < bytes.length) { const b = bytes.subarray(i, ++i); process.stdout.write(b); process.stderr.write(b); setTimeout(next, 10); } };
    next();
  `], { timeoutMs: 10_000 });
  assert.deepEqual([r.stdout, r.stderr], ['設定 ü 🎉', '設定 ü 🎉']);
});

test('exec: start/stop sends a signal to a long-running process', async () => {
  const p = start('/bin/sh', ['-c', 'trap "echo stopped; exit 0" INT; echo started; while true; do sleep 0.1; done']);
  await new Promise((r) => setTimeout(r, 300));
  const r = await p.stop('SIGINT', 3000);
  assert.match(r.stdout, /started/);
});

test('config: defaults', () => {
  const c = parseConfig({}, '/repo');
  assert.deepEqual(c.github, { repo: undefined });
  assert.equal(c.baseBranch, 'main');
  assert.equal(c.agent.command, 'claude');
  assert.equal(c.proof.ios, undefined);
  assert.match(c.stateDir, /\.gridbuild\/repo-[0-9a-f]{8}$/);
  assert.deepEqual([c.agent.env, c.approval.allowedUsers], [[], []]);
});

test('config: the state folder follows the repo identity, not the folder name', async () => {
  for (const url of ['git@github.com:Me/App.git', 'https://github.com/me/app', 'ssh://git@github.com/me/app.git/']) assert.equal(normalizeRemote(url), 'github.com/me/app');
  const mine = await fixtureRepo({ 'gridbuild.json': '{}' });
  const theirs = await fixtureRepo({ 'gridbuild.json': '{}' });
  const clone = await fixtureRepo({ 'gridbuild.json': '{}' });
  await gitIn(mine, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
  await gitIn(theirs, 'remote', 'add', 'origin', 'git@github.com:someone-else/app.git');
  await gitIn(clone, 'remote', 'add', 'origin', 'https://github.com/me/app');
  const [a, b, c] = await Promise.all([mine, theirs, clone].map((dir) => loadConfig(dir)));
  assert.match(a.stateDir, /\.gridbuild\/app-[0-9a-f]{8}$/);
  assert.notEqual(a.stateDir, b.stateDir, 'two repos named "app" never share state');
  assert.equal(a.stateDir, c.stateDir, 'a second clone of the same repo finds the same state');
  const local = await loadConfig(await fixtureRepo({ 'gridbuild.json': '{}' }));
  assert.match(local.stateDir, /\.gridbuild\/gridbuild-repo-\w+-[0-9a-f]{8}$/, 'no origin: keyed by the real path');
});

test('config: the AI engineer gets an allowlisted environment, never Gridbuild credentials', () => {
  const env = { PATH: '/bin', HOME: '/h', LC_ALL: 'C', GH_TOKEN: 'g', GITHUB_TOKEN: 'g', GOOGLE_OAUTH_ACCESS_TOKEN: 'o', AWS_SECRET_ACCESS_KEY: 'a', OPENAI_API_KEY: 'x', EXTRA: 'e' };
  assert.deepEqual(Object.keys(agentEnv([], env)).sort(), ['HOME', 'LC_ALL', 'PATH']);
  assert.deepEqual(Object.keys(agentEnv(['EXTRA', 'GH_TOKEN', 'AWS_SECRET_ACCESS_KEY'], env)).sort(), ['EXTRA', 'HOME', 'LC_ALL', 'PATH']);
  assert.throws(() => parseConfig({ agent: { env: ['GH_TOKEN', 'AWS_SECRET_ACCESS_KEY'] } }, '/repo'), /must not list GH_TOKEN, AWS_SECRET_ACCESS_KEY/);
  assert.deepEqual(parseConfig({ agent: { env: ['ANTHROPIC_API_KEY'] }, approval: { allowedUsers: ['sam'] } }, '/repo').approval.allowedUsers, ['sam']);
});

test('config: the AI engineer\'s gh, gcloud and git point away from this Mac\'s logins, and it gets no SSH agent', async () => {
  const state = tempDir();
  const env = agentEnv(['SSH_AUTH_SOCK'], { PATH: process.env.PATH, HOME: '/h', SSH_AUTH_SOCK: '/tmp/agent.sock' }, state);
  assert.equal(env.SSH_AUTH_SOCK, undefined);
  assert.equal(env.GH_CONFIG_DIR, join(state, 'isolated', 'gh'));
  assert.equal(env.CLOUDSDK_CONFIG, join(state, 'isolated', 'gcloud'));
  assert.ok(statSync(env.GH_CONFIG_DIR).isDirectory() && readdirSync(env.GH_CONFIG_DIR).length === 0, 'an empty folder');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.throws(() => parseConfig({ agent: { env: ['SSH_AUTH_SOCK'] } }, '/repo'), /must not list SSH_AUTH_SOCK/);
  // A credential helper set in the repo's own config is cleared.
  const repo = await fixtureRepo({ 'a.txt': 'a' });
  await gitIn(repo, 'config', 'credential.helper', 'store');
  const r = await run('git', ['config', '--get-all', 'credential.helper'], { cwd: repo, timeoutMs: 15_000, env, cleanEnv: true });
  assert.deepEqual(r.stdout.split('\n').filter(Boolean), ['store'], 'the earlier helper is still listed...');
  assert.match(r.stdout, /store\n\n$/, '...followed by the empty value that resets the list');
});

test('config: refuses secrets in the file', () => {
  assert.throws(() => parseConfig({ agent: { apiToken: 'abc' } }, '/repo'), ConfigError);
  assert.throws(() => parseConfig({ password: 'x' }, '/repo'), /environment variables/);
});

test('config: checks the proof settings and the state folder', () => {
  assert.throws(() => parseConfig({ proof: { ios: {} } }, '/repo'), /proof\.ios\.run/);
  const c = parseConfig({ stateDir: 'state', github: { repo: 'me/app' } }, '/repo');
  assert.equal(c.stateDir, '/repo/state');
  assert.equal(c.github.repo, 'me/app');
});

test('queue: never adds the same task twice, and survives a restart', async () => {
  const dir = tempDir();
  const q = fileQueue(dir);
  assert.equal(await q.add(task('a')), true);
  assert.equal(await q.add(task('b')), true);
  assert.equal(await q.add(task('a')), false);
  assert.equal((await q.claim('a'))?.task.id, 'a');
  assert.equal(await q.claim('a'), undefined, 'a task this process holds is not claimed twice');
  await q.done('a', { url: 'u', branch: 'gridbuild/a', worktree: '/w' });

  const restarted = fileQueue(dir);
  assert.equal(await restarted.add(task('a')), false, 'done tasks are remembered');
  assert.equal((await restarted.claim('b'))?.task.id, 'b');
  await restarted.fail('b', 'broke');
  const items = await restarted.list();
  assert.deepEqual(items.map((i) => [i.task.id, i.state]), [['a', 'done'], ['b', 'failed']]);
  assert.equal(items[1].error, 'broke');
});

test('queue: a claim left by a process that died can be taken again', async () => {
  const dir = tempDir();
  const q = fileQueue(dir);
  await q.add(task('a'));
  await q.claim('a');
  const file = join(dir, 'queue.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.items[0].pid = 999_999; // not running
  writeFileSync(file, JSON.stringify(data));
  const again = await q.claim('a');
  assert.equal(again?.task.id, 'a');
  assert.equal(again?.attempts, 2);
});

test('queue: a stopped task goes back without using an attempt; one can wait for a person', async () => {
  const q = fileQueue(tempDir());
  await q.add(task('a'));
  await q.add(task('b'));
  await q.claim('a');
  await q.release('a');
  const [a] = await q.list();
  assert.deepEqual([a.state, a.attempts, a.pid], ['queued', 0, undefined]);
  await q.claim('b');
  await q.needsAttention('b', 'look at the worktree');
  assert.equal((await q.list())[1].state, 'needs-attention');
  assert.equal((await q.claim('b'))?.task.id, 'b', '`once` can run it again');
});

test('lock: one Gridbuild per state folder; a lock left by a dead process is taken over', () => {
  const dir = tempDir();
  const lock = lockStateDir(dir);
  assert.throws(() => lockStateDir(dir), (e: Error) => e instanceof LockError && e.message.includes(`PID ${process.pid}`) && e.message.includes('already working'));
  lock.release();
  assert.ok(!existsSync(join(dir, 'gridbuild.lock')));
  writeFileSync(join(dir, 'gridbuild.lock'), '999999\n');
  const again = lockStateDir(dir);
  assert.equal(readFileSync(join(dir, 'gridbuild.lock'), 'utf8').trim(), String(process.pid));
  again.release();
});

test('redact: hides secret env values and known token formats', async () => {
  const env = { MY_API_KEY: 'k3y-value-123', SHORT_TOKEN: 'abc', DB_PASSWORD: 'hunter2hunter2', PATH: '/usr/bin:/bin' };
  const text = [
    'key k3y-value-123 and hunter2hunter2, short abc, path /usr/bin:/bin',
    `gh ghp_${'a'.repeat(36)} pat github_pat_${'B'.repeat(40)} slack xoxb-1234567890-abc aws AKIAABCDEFGHIJKLMNOP`,
    'Authorization: Bearer abc.def-ghi_jkl',
    'clone https://sam:s3cret@github.com/me/app.git',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const out = redact(text, env);
  for (const secret of ['k3y-value-123', 'hunter2hunter2', 'ghp_', 'github_pat_', 'xoxb-', 'AKIA', 'abc.def', 's3cret', 'MIIEow']) assert.ok(!out.includes(secret), secret);
  assert.match(out, /short abc, path \/usr\/bin:\/bin/, 'short values and other variables stay');
  assert.match(out, /Bearer \[redacted\]/);
  assert.match(out, /https:\/\/\[redacted\]@github\.com\/me\/app\.git/);

  const dir = tempDir();
  const saved = process.env.GRIDBUILD_TEST_TOKEN;
  process.env.GRIDBUILD_TEST_TOKEN = 'tok-0123456789';
  try {
    await fileActivity(dir).log('task.failed', { task: 'a', error: 'push failed for https://x:tok-0123456789@github.com', nested: ['tok-0123456789'] });
  } finally {
    if (saved === undefined) delete process.env.GRIDBUILD_TEST_TOKEN; else process.env.GRIDBUILD_TEST_TOKEN = saved;
  }
  const log = readFileSync(join(dir, 'activity.jsonl'), 'utf8');
  assert.ok(!log.includes('tok-0123456789'), 'the activity log never holds the secret');
  assert.equal(statSync(join(dir, 'activity.jsonl')).mode & 0o777, 0o600);
  await writePrivate(join(dir, 'tests.txt'), 'full output');
  assert.equal(statSync(join(dir, 'tests.txt')).mode & 0o777, 0o600);
});

test('redact: hides user:password@ in URLs and leaves other URLs alone', () => {
  const cases: [string, string][] = [
    ['https://sam:s3cret@github.com/a.git', 'https://[redacted]@github.com/a.git'],
    ['git+ssh://a:b@h and "postgres://u:p:q@db:5432/x"', 'git+ssh://[redacted]@h and "postgres://[redacted]@db:5432/x"'],
    ['http://a:b@c,HTTP://d:e@f', 'http://[redacted]@c,HTTP://[redacted]@f'],
    ['url_https://sam:s3cret@h', 'url_https://[redacted]@h'],
    ['http://localhost:8081/a@b', 'http://localhost:8081/a@b'],
    ['https://sam@github.com/a.git', 'https://sam@github.com/a.git'],
    ['git@github.com:me/app.git', 'git@github.com:me/app.git'],
  ];
  for (const [text, expected] of cases) assert.equal(redact(text, {}), expected);
});

test('redact: long text without spaces takes no noticeable time', () => {
  for (const part of ['ab-cd-', 'com.example.app.', '://', '://a:', ':']) {
    const text = part.repeat(Math.ceil(200_000 / part.length));
    const began = process.cpuUsage();
    assert.equal(redact(text, {}), text);
    const { user, system } = process.cpuUsage(began);
    assert.ok(user + system < 2_000_000, `${part} took ${(user + system) / 1000} ms of CPU`);
  }
});

test('activity: appends JSON lines and reads them back', async () => {
  const dir = tempDir();
  const lines: string[] = [];
  const a = fileActivity(dir, (l) => lines.push(l));
  await a.log('task.claimed', { task: 'github-1' });
  await a.log('agent.finished', { task: 'github-1', costUsd: 0.5 });
  const events = await a.read();
  assert.deepEqual(events.map((e) => e.type), ['task.claimed', 'agent.finished']);
  assert.equal(events[1].costUsd, 0.5);
  assert.match(lines[1], /agent\.finished\s+github-1\s+costUsd=0\.5/);
  assert.equal(readFileSync(join(dir, 'activity.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('cli: SIGTERM stops the AI engineer and its children, gives back the claim and the lock, then exits', async () => {
  const state = tempDir();
  const pids = join(state, 'pids.txt');
  // Stands in for `claude`: starts a grandchild, writes both PIDs, then hangs.
  const fakeClaude = join(state, 'fake-claude.mjs');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn('sleep', ['60'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state, agent: { command: fakeClaude, args: [] } }) });
  writeFiles(state, { 'task.md': '# Fix the greeting\n' });

  const cli = start(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'once', join(state, 'task.md'), '--repo', repo], { timeoutMs: 60_000 });
  for (let i = 0; i < 200 && !existsSync(pids); i++) await new Promise((r) => setTimeout(r, 100));
  const [agentPid, grandchildPid] = readFileSync(pids, 'utf8').split(' ').map(Number);
  assert.ok(existsSync(join(state, 'gridbuild.lock')), 'the lock is held while working');

  const r = await cli.stop('SIGTERM', 15_000);
  assert.equal(r.code, 130, r.stderr);
  assert.match(r.stderr, /Stopping/);
  assert.ok(await gone(agentPid), 'the AI engineer is gone');
  assert.ok(await gone(grandchildPid), 'its child is gone');
  const [item] = await fileQueue(state).list();
  assert.deepEqual([item.state, item.attempts], ['queued', 0], 'the claim is given back');
  assert.ok(!existsSync(join(state, 'gridbuild.lock')), 'the lock is given back');
  const events = (await fileActivity(state).read()).map((e) => e.type);
  assert.ok(!events.includes('task.failed'), 'stopping is not a failure');
});

for (const ctrlC of [false, true]) test(`cli: once shuts down the simulator it booted, even when ${ctrlC ? 'it is stopped with Ctrl-C' : 'the task stops early'}`, { skip: !isMac() }, async () => {
  const state = tempDir();
  const bin = tempDir();
  const log = join(state, 'xcrun.txt');
  const sims = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid: 'AAA', name: 'iPhone 17', state: 'Shutdown' }] } });
  writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\necho "$2 $3" >> '${log}'\n[ "$2" = list ] && echo '${sims}'\nexit 0\n`, { mode: 0o755 });
  // Installed device tools must not be pointed at the pretend simulator.
  for (const tool of ['agent-device', 'argent']) writeFileSync(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state, proof: { ios: { device: 'iPhone 17', run: ctrlC ? `touch '${state}/building'; sleep 60` : 'exit 65' } } }) });
  writeFiles(state, { 'task.md': '# Fix the greeting\n' });
  const cli = start(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'once', join(state, 'task.md'), '--repo', repo], { timeoutMs: 60_000, env: { PATH: `${bin}:${process.env.PATH}` } });
  if (ctrlC) {
    for (let i = 0; i < 200 && !existsSync(join(state, 'building')); i++) await new Promise((r) => setTimeout(r, 100));
    await cli.stop('SIGINT', 30_000);
  }
  const r = await cli.done;
  assert.equal(r.code, ctrlC ? 130 : 1, r.stderr);
  if (!ctrlC) assert.match(r.stderr, /did not build before the fix/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['list devices', 'boot AAA', 'bootstatus AAA', 'shutdown AAA']);
});

test('config: pr.attribution is on unless set to false, and must be true or false', () => {
  assert.equal(parseConfig({}, '/repo').pr.attribution, true);
  assert.equal(parseConfig({ pr: { attribution: false } }, '/repo').pr.attribution, false);
  assert.throws(() => parseConfig({ pr: { attribution: 'no' } }, '/repo'), /"pr.attribution" must be true or false/);
});

test('run: a signal stops one command, and keeps the next from starting', async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  const began = Date.now();
  const r = await run('/bin/sh', ['-c', 'sleep 20'], { signal: stop.signal });
  assert.ok(r.code !== 0 && !r.timedOut && Date.now() - began < 10_000);
  const late = await run('/bin/sh', ['-c', 'echo ran'], { signal: stop.signal });
  assert.deepEqual([late.code, late.stdout], [130, '']);
  assert.equal((await run('/bin/sh', ['-c', 'echo ran'], { signal: stop.signal, whileStopping: true })).stdout, 'ran\n', 'what puts things back still runs');
});

test('worktree: an earlier attempt is set aside with its work, and what still runs there is stopped', async () => {
  const repoDir = await fixtureRepo({ 'a.txt': 'one\n' });
  const stateDir = tempDir();
  const o = { repoDir, stateDir, taskId: 'github-1' };
  assert.equal(await setAside(run, o), undefined);
  for (const n of [1, 2]) {
    const wt = await createWorktree(run, { ...o, baseRef: 'main' });
    writeFiles(wt.path, { 'half.txt': `try ${n}` });
    const left = spawn('/bin/sh', ['-c', 'sleep 60 & wait'], { cwd: wt.path, stdio: 'ignore', detached: true });
    const ended = new Promise((done) => left.on('exit', done));
    const mine = spawn('/bin/sh', ['-c', 'sleep 60'], { cwd: wt.path, stdio: 'ignore', detached: true });
    await stopLeftovers(run, wt.path, new Set([String(left.pid)]));
    await ended;
    assert.equal(mine.exitCode ?? mine.signalCode, null, 'what a person runs there goes on');
    mine.kill('SIGKILL');
    assert.equal(await setAside(run, o), `github-1-old-${n}`);
    const old = join(stateDir, 'worktrees', `github-1-old-${n}`);
    assert.equal(readFileSync(join(old, 'half.txt'), 'utf8'), `try ${n}`);
    assert.equal(await gitIn(old, 'branch', '--show-current'), `gridbuild/github-1-old-${n}`);
  }
});
