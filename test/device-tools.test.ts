// agent-device and Argent: found at start, each given its job in the filming prompt.
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileActivity } from '../src/activity.ts';
import { drivePrompt, fixPrompt } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { doctor } from '../src/doctor.ts';
import { run } from '../src/exec.ts';
import { describeDeviceTools, devicesEnv, endDeviceDaemons, endDeviceSession, endLeftoverDeviceSessions, endOpenDeviceSessions, findDeviceTools, startDeviceSession } from '../src/devices/tools.ts';
import { recordPhase } from '../src/proof/proof.ts';
import { fakeAgent, fakeDevice, fakeExec, fakeFfmpeg, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

const task = { id: 'github-7', source: 'github', ref: '7', title: 'Settings crash', body: 'Tap Settings.' };
const prompt = (platform: 'ios' | 'android', agentDevice: boolean, argent: boolean) =>
  drivePrompt({ task, deviceName: 'X', platform, deviceId: 'DEV-1', phase: 'before', seconds: 90, tools: { agentDevice, argent }, startFilming: 'film-now' });

test('device tools: found by their --version, and described by what each is for', async () => {
  const exec = fakeExec((cmd) => (cmd === 'agent-device' ? { stdout: '0.22.0' } : { code: 127 }));
  assert.deepEqual(await findDeviceTools(exec), { agentDevice: true, argent: false });
  assert.deepEqual(exec.calls.map((c) => [c.cmd, ...c.args]).sort(), [['agent-device', '--version'], ['argent', '--version']]);
  const version = (stdout: string) => findDeviceTools(fakeExec((cmd) => (cmd === 'agent-device' ? { stdout } : { code: 127 })));
  for (const ok of ['0.22.17', '0.23.0', '1.0.0']) assert.equal((await version(ok)).agentDevice, true, ok);
  const old = await version('0.21.48');
  assert.deepEqual(old, { agentDevice: false, argent: false, oldAgentDevice: '0.21.48' });
  assert.match(describeDeviceTools(old), /0\.21\.48 is too old to use: Gridbuild needs 0\.22\.0 or newer/);
  assert.equal(describeDeviceTools({ agentDevice: false, argent: false }), 'none');
  assert.match(describeDeviceTools({ agentDevice: true, argent: true }), /agent-device taps and types; Argent shows React Native/);
});

test('filming prompt: agent-device drives the app, Argent looks behind the screen, else simctl or adb', () => {
  const ad = prompt('ios', true, false);
  for (const part of ['It already knows this device and your session', 'Once the app is open, start with `agent-device snapshot -i`', 'If the task is about one of these first screens, don\'t go past it', 'unless the task is about how it starts', 'Never use `sleep`', 'agent-device wait text', 'press @e12 --settle', 'agent-device help <command>']) assert.ok(ad.includes(part), part);
  assert.ok(!ad.includes('idb or Maestro') && !ad.includes('argent'));

  // With two devices at once, each command names one.
  const session = (name: string) => ({ name, config: `/s/${name}.json`, stateDir: '/s', since: 0 });
  const device = (platform: 'ios' | 'android') => ({ name: platform, platform, id: platform, run: 'true', env: {}, session: session(platform) });
  const fix = (...on: ('ios' | 'android')[]) => fixPrompt({ task, rules: [], lessons: '', branch: 'b', devices: on.map(device), tools: { agentDevice: true, argent: false } });
  assert.ok(fix('ios', 'android').includes('Add `--config "$GB_IOS"` to every command') && fix('ios', 'android').includes('agent-device open <app id> --config "$GB_ANDROID"'));
  assert.ok(!fix('ios').includes('--config'));

  const both = prompt('android', true, true);
  assert.ok(both.includes('argent run debugger-component-tree') && both.includes('Leave tapping and reading the screen to agent-device'));

  const argent = prompt('ios', false, true);
  for (const part of ['argent run describe --udid DEV-1', 'argent run gesture-tap --udid DEV-1', 'not pixels', 'argent run view-network-logs']) assert.ok(argent.includes(part), part);
  assert.ok(!argent.includes('agent-device'));

  // A repo's skills must not say the recording is already running.
  const skills = drivePrompt({ task, deviceName: 'X', platform: 'ios', deviceId: 'D', phase: 'before', seconds: 90, startFilming: 'film-now', skills: [{ name: 'run', path: 'x', description: '' }] });
  assert.ok(!/being recorded|relaunch/.test(skills.slice(skills.indexOf("The repo's skills"))));

  const none = prompt('ios', false, false);
  assert.ok(none.includes('xcrun simctl io DEV-1 screenshot') && none.includes('idb or Maestro'));
  assert.ok(prompt('android', false, false).includes('adb -s DEV-1 shell input tap'));
});

test('filming: on iOS, agent-device\'s runner is built before the app opens; each recording gets its own session, ended after', async () => {
  const wt = tempDir();
  const exec = fakeExec((cmd, args) => (['agent-device', '/bin/sh', 'git'].includes(cmd) ? {} : fakeFfmpeg(cmd, args)));
  const agent = fakeAgent(() => ({ data: { shown: true, reproduced: true, steps: ['Tapped Settings'] } }));
  const config = parseConfig({ stateDir: join(tempDir(), 'app-1234'), proof: { ios: { run: 'true' }, android: { run: 'true' } } }, wt);
  const ctx = { config, exec, agent, devices: [fakeDevice('ios'), fakeDevice('android')], activity: fileActivity(tempDir()), deviceTools: { agentDevice: true, argent: false } };

  const filmed = await recordPhase(ctx, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.equal(filmed.videos.length, 2);
  const calls = exec.calls.map((c) => [c.cmd, ...c.args].join(' '));
  const prepare = calls.indexOf('agent-device prepare ios-runner');
  assert.ok(prepare >= 0 && prepare < calls.findIndex((c) => c.startsWith('/bin/sh')), 'the runner is ready before the build opens the app');
  assert.equal(calls.filter((c) => c.startsWith('agent-device prepare')).length, 1, 'Android needs no runner');
  // Gridbuild's commands and the AI engineer's all read the config file that holds one session to one device.
  const pin = (env?: Record<string, string | undefined>) => JSON.parse(readFileSync(env!.AGENT_DEVICE_CONFIG!, 'utf8'));
  const stateDir = join(config.stateDir, 'agent-device');
  const ios = { session: 'gridbuild-app-1234-github-7-ios-before', stateDir, devicePin: { platform: 'ios', udid: 'ios-fake-device' } };
  const android = { session: 'gridbuild-app-1234-github-7-android-before', stateDir, devicePin: { platform: 'android', serial: 'android-fake-device' } };
  assert.deepEqual(exec.calls.filter((c) => c.args[0] === 'close').map((c) => pin(c.opts.env)), [ios, android]);
  assert.deepEqual(agent.jobs.map((j) => pin(j.env)), [ios, android]);

  // Without device tools, nothing extra runs.
  const plain = fakeExec((cmd) => (['/bin/sh', 'git'].includes(cmd) ? {} : undefined));
  await recordPhase({ ...ctx, exec: plain, deviceTools: undefined }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.ok(!plain.calls.some((c) => c.cmd === 'agent-device'));
});

test('filming: a recording that fails to stop still ends its agent-device session, so the next step gets the device', async () => {
  const wt = tempDir();
  const exec = fakeExec((cmd, args) => (['agent-device', '/bin/sh', 'git'].includes(cmd) ? {} : fakeFfmpeg(cmd, args)));
  const agent = fakeAgent(() => ({ data: { shown: true, reproduced: true } }));
  const config = parseConfig({ stateDir: join(tempDir(), 'app-1234'), proof: { ios: { run: 'true' } } }, wt);
  const ios = Object.assign(fakeDevice('ios'), { async record() { return { async stop() { throw new Error('iOS recording failed: A recording is already in progress'); } }; } });
  const filmed = await recordPhase({ config, exec, agent, devices: [ios], activity: fileActivity(tempDir()), deviceTools: { agentDevice: true, argent: false } }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.equal(filmed.videos.length, 0);
  assert.deepEqual(exec.calls.filter((c) => c.args[0] === 'close').map((c) => c.opts.env!.AGENT_DEVICE_SESSION), ['gridbuild-app-1234-github-7-ios-before']);
  assert.match(filmed.notChecked[0], /A recording is already in progress/);
});

test('device tools: stopping Gridbuild ends the agent-device sessions still open, so the next run gets the device', async () => {
  const exec = fakeExec(() => ({}));
  const tools = { agentDevice: true, argent: false };
  const start = (name: string) => startDeviceSession(exec, tools, { stateDir: tempDir(), name, platform: 'android', deviceId: 'emulator-5554' });
  const { session } = await start('gridbuild-a-android-before');
  await start('gridbuild-a-fix-android');
  await endDeviceSession(exec, tools, session, { activity: fileActivity(tempDir()), task: 't', step: 's' });
  exec.calls.length = 0;
  await endOpenDeviceSessions(exec);
  assert.deepEqual(exec.calls.map((c) => [c.cmd, ...c.args, c.opts.env!.AGENT_DEVICE_SESSION]), [['agent-device', 'close', 'gridbuild-a-fix-android']]);
  exec.calls.length = 0;
  await endOpenDeviceSessions(exec);
  assert.equal(exec.calls.length, 0, 'each session is ended once');
});

test('device tools: Ctrl-C while a session is ending still closes it', async () => {
  const tools = { agentDevice: true, argent: false };
  const stopped = fakeExec(() => ({}));
  const exec = fakeExec(async (_cmd, args) => { if (args[0] === 'events') await endOpenDeviceSessions(stopped); return {}; });
  const { session } = await startDeviceSession(exec, tools, { stateDir: tempDir(), name: 'a', platform: 'android', deviceId: 'emulator-5554' });
  await endDeviceSession(exec, tools, session, { activity: fileActivity(tempDir()), task: 't', step: 's' });
  assert.deepEqual(stopped.calls.map((c) => c.args), [['close']]);
});

test('device tools: Ctrl-C ends agent-device\'s background process for this repo, and never another program with its old PID', async () => {
  for (const ours of [true, false]) {
    const stateDir = tempDir();
    await startDeviceSession(fakeExec(() => ({})), { agentDevice: true, argent: false }, { stateDir, name: 'a', platform: 'ios', deviceId: 'AAA' });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ours ? 'agent-device' : 'other']);
    const gone = new Promise((r) => child.once('exit', r));
    try {
      writeFiles(stateDir, { 'agent-device/daemon.json': JSON.stringify({ pid: child.pid }) });
      await endDeviceDaemons(run);
      if (ours) await gone;
      assert.equal(child.signalCode, ours ? 'SIGTERM' : null);
    } finally {
      child.kill('SIGKILL');
    }
  }
});

test('device tools: Ctrl-C also ends a test runner that outlives the agent-device process that started it', async () => {
  const stateDir = tempDir();
  await startDeviceSession(fakeExec(() => ({})), { agentDevice: true, argent: false }, { stateDir, name: 'a', platform: 'ios', deviceId: 'AAA' });
  // Like agent-device, it starts the runner in a process group of its own, and doesn't end it.
  const daemon = spawn(process.execPath, ['-e', `const r = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'runner'], { detached: true, stdio: 'ignore' }); console.log(r.pid); setInterval(() => {}, 1000)`, 'agent-device']);
  const runner = Number(await new Promise<Buffer>((r) => daemon.stdout.once('data', r)));
  const alive = () => { try { process.kill(runner, 0); return true; } catch { return false; } };
  try {
    writeFiles(stateDir, { 'agent-device/daemon.json': JSON.stringify({ pid: daemon.pid }) });
    assert.ok(alive());
    await endDeviceDaemons(run);
    assert.ok(!alive());
  } finally {
    daemon.kill('SIGKILL');
    if (alive()) process.kill(runner, 'SIGKILL');
  }
});

test('device tools: with two devices at once, a command that names neither is refused', async () => {
  const start = async (platform: 'ios' | 'android') => ({ platform, ...await startDeviceSession(fakeExec(() => ({})), { agentDevice: true, argent: false }, { stateDir: tempDir(), name: platform, platform, deviceId: 'X' }) });
  const [ios, android] = [await start('ios'), await start('android')];
  const env = devicesEnv([ios, android]);
  assert.ok(!existsSync(env.AGENT_DEVICE_CONFIG), 'agent-device refuses to run with a config file that is missing');
  assert.deepEqual([env.GB_IOS, env.GB_ANDROID, env.AGENT_DEVICE_SESSION], [ios.session.config, android.session.config, undefined]);
});

test('device tools: failed commands are logged in one shape, with nothing that was typed', async (t) => {
  const event = (command: string, status: string, details: object) => ({ kind: 'request.finished', command, status, summary: 'secret words', details });
  const pages: Record<string, object> = {
    0: { events: [{ kind: 'request.started', command: 'fill' }, event('fill', 'error', { durationMs: 74, code: 'COMMAND_FAILED' }), event('press', 'ok', { durationMs: 5 })], nextCursor: '3' },
    3: { events: [event('wait', 'error', { durationMs: 2000, code: 'COMMAND_FAILED' })] },
  };
  const exec = fakeExec((_cmd, args) => (args[0] === 'events' ? { stdout: JSON.stringify({ success: true, data: pages[args[2]] }) } : {}));
  const tools = { agentDevice: true, argent: false };
  const activity = fileActivity(tempDir());
  const { session } = await startDeviceSession(exec, tools, { stateDir: tempDir(), name: 'a', platform: 'android', deviceId: 'emulator-5554' });
  // agent-device keeps commands it can't read in the user's home folder, by session name.
  const home = tempDir();
  const log = (ts: number, phase: string) => JSON.stringify({ ts: new Date(ts).toISOString(), phase, data: { error: 'secret words' } }) + '\n';
  writeFiles(join(home, '.agent-device/logs/a/2026-01-01'), { 'old.ndjson': log(session.since - 1000, 'cli_parse_failed'), 'new.ndjson': log(session.since + 1000, 'cli_parse_failed'), 'other.ndjson': log(session.since + 1000, 'request_start') });
  const realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = realHome; });
  await endDeviceSession(exec, tools, session, { activity, task: 'github-7', step: 'android-before' });
  assert.deepEqual((await activity.read()).map(({ ts, ...e }) => e), [
    { type: 'device.failed', task: 'github-7', step: 'android-before', command: 'fill', kind: 'COMMAND_FAILED', ms: 74 },
    { type: 'device.failed', task: 'github-7', step: 'android-before', command: 'wait', kind: 'COMMAND_FAILED', ms: 2000 },
    { type: 'device.failed', task: 'github-7', step: 'android-before', command: 'unreadable', kind: 'INVALID_ARGS', ms: 0 },
  ]);
  assert.equal(exec.calls.at(-1)!.args[0], 'close', 'read before the session closes, which deletes the record');
});

test('device tools: a task starts by ending the sessions a stopped run of it left open, and only those', async () => {
  const list = JSON.stringify({ sessions: [
    { name: 'gridbuild-app-1234-github-7-ios-after' },
    { name: 'gridbuild-app-1234-github-77-ios-before' },
    { name: 'gridbuild-other-5678-github-7-ios-before' },
  ] });
  const exec = fakeExec((_cmd, args) => (args[0] === 'session' ? { stdout: list } : {}));
  assert.deepEqual(await endLeftoverDeviceSessions(exec, { agentDevice: true, argent: false }, '/state', 'app-1234', 'github-7'), ['gridbuild-app-1234-github-7-ios-after']);
  assert.deepEqual(exec.calls.slice(1).map((c) => [c.cmd, ...c.args]), [['agent-device', 'close', '--session', 'gridbuild-app-1234-github-7-ios-after']]);
  assert.deepEqual(await endLeftoverDeviceSessions(fakeExec(() => ({ stdout: 'not json' })), { agentDevice: true, argent: false }, '/state', 'app-1234', 'github-7'), []);
});

test('doctor: says when agent-device is too old, and how to update it', async () => {
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ proof: { android: { run: 'true' } } }) });
  const exec = gitAndFakes((cmd) => (cmd === 'agent-device' ? { stdout: '0.21.31\n' } : { code: 127 }));
  const found = (await doctor({ repoDir: repo, exec, devices: [fakeDevice('android')] })).find((r) => r.name === 'Device tools');
  assert.equal(found?.status, 'warn');
  assert.match(found!.detail, /agent-device 0\.21\.31 is too old to use/);
  assert.match(found!.fix!, /npm install -g agent-device@latest/);
});
