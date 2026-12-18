// agent-device and Argent: found at start, each given its job in the filming prompt.
import { test } from 'node:test';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileActivity } from '../src/activity.ts';
import { drivePrompt } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { describeDeviceTools, endDeviceSession, endLeftoverDeviceSessions, endOpenDeviceSessions, findDeviceTools, warmUpDeviceTools } from '../src/devices/tools.ts';
import { recordPhase } from '../src/proof/proof.ts';
import { fakeAgent, fakeDevice, fakeExec, tempDir } from './fakes.ts';

const task = { id: 'github-7', source: 'github', ref: '7', title: 'Settings crash', body: 'Tap Settings.' };
const prompt = (platform: 'ios' | 'android', agentDevice: boolean, argent: boolean) =>
  drivePrompt({ task, deviceName: 'X', platform, deviceId: 'DEV-1', phase: 'before', seconds: 90, tools: { agentDevice, argent }, session: 'gridbuild-github-7-ios-before' });

test('device tools: found by their --version, and described by what each is for', async () => {
  const exec = fakeExec((cmd) => (cmd === 'agent-device' ? { stdout: '0.21.31' } : { code: 127 }));
  assert.deepEqual(await findDeviceTools(exec), { agentDevice: true, argent: false });
  assert.deepEqual(exec.calls.map((c) => [c.cmd, ...c.args]).sort(), [['agent-device', '--version'], ['argent', '--version']]);
  assert.equal(describeDeviceTools({ agentDevice: false, argent: false }), 'none');
  assert.match(describeDeviceTools({ agentDevice: true, argent: true }), /agent-device taps and types; Argent shows React Native/);
});

test('filming prompt: agent-device drives the app, Argent looks behind the screen, else simctl or adb', () => {
  const ad = prompt('ios', true, false);
  for (const part of ['--session gridbuild-github-7-ios-before --platform ios --udid DEV-1', 'agent-device open <app id> --foreground', 'never add `--relaunch`', 'press @e12 --settle', 'agent-device help <command>']) assert.ok(ad.includes(part), part);
  assert.ok(!ad.includes('idb or Maestro') && !ad.includes('argent'));
  assert.ok(prompt('android', true, false).includes('--platform android --serial DEV-1'));

  const both = prompt('android', true, true);
  assert.ok(both.includes('argent run debugger-component-tree') && both.includes('Leave tapping and reading the screen to agent-device'));

  const argent = prompt('ios', false, true);
  for (const part of ['argent run describe --udid DEV-1', 'argent run gesture-tap --udid DEV-1', 'not pixels', 'argent run view-network-logs']) assert.ok(argent.includes(part), part);
  assert.ok(!argent.includes('agent-device'));

  const none = prompt('ios', false, false);
  assert.ok(none.includes('xcrun simctl io DEV-1 screenshot') && none.includes('idb or Maestro'));
  assert.ok(prompt('android', false, false).includes('adb -s DEV-1 shell input tap'));
});

test('filming: on iOS, agent-device\'s runner is built before the app opens; each recording gets its own session, ended after', async () => {
  const wt = tempDir();
  const exec = fakeExec((cmd) => (['agent-device', '/bin/sh', 'git'].includes(cmd) ? {} : undefined));
  const agent = fakeAgent(() => ({ data: { shown: true, reproduced: true, steps: ['Tapped Settings'] } }));
  const config = parseConfig({ stateDir: join(tempDir(), 'app-1234'), proof: { ios: { run: 'true' }, android: { run: 'true' } } }, wt);
  const ctx = { config, exec, agent, devices: [fakeDevice('ios'), fakeDevice('android')], activity: fileActivity(tempDir()), deviceTools: { agentDevice: true, argent: false } };

  const filmed = await recordPhase(ctx, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.equal(filmed.videos.length, 2);
  const calls = exec.calls.map((c) => [c.cmd, ...c.args].join(' '));
  const prepare = calls.indexOf('agent-device prepare ios-runner --platform ios --udid ios-fake-device --session gridbuild-app-1234-github-7-ios-before');
  assert.ok(prepare >= 0 && prepare < calls.findIndex((c) => c.startsWith('/bin/sh')), 'the runner is ready before the build opens the app');
  assert.ok(!calls.some((c) => c.startsWith('agent-device prepare') && c.includes('android')), 'Android needs no runner');
  assert.deepEqual(calls.filter((c) => c.startsWith('agent-device close')), ['agent-device close --session gridbuild-app-1234-github-7-ios-before', 'agent-device close --session gridbuild-app-1234-github-7-android-before']);
  assert.ok(agent.jobs[0].prompt.includes('--session gridbuild-app-1234-github-7-ios-before --platform ios --udid ios-fake-device'));
  assert.ok(agent.jobs[1].prompt.includes('--session gridbuild-app-1234-github-7-android-before --platform android --serial android-fake-device'));

  // Without device tools, nothing extra runs.
  const plain = fakeExec((cmd) => (['/bin/sh', 'git'].includes(cmd) ? {} : undefined));
  await recordPhase({ ...ctx, exec: plain, deviceTools: undefined }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.ok(!plain.calls.some((c) => c.cmd === 'agent-device'));
});

test('filming: a recording that fails to stop still ends its agent-device session, so the next step gets the device', async () => {
  const wt = tempDir();
  const exec = fakeExec((cmd) => (['agent-device', '/bin/sh', 'git'].includes(cmd) ? {} : undefined));
  const agent = fakeAgent(() => ({ data: { shown: true, reproduced: true } }));
  const config = parseConfig({ stateDir: join(tempDir(), 'app-1234'), proof: { ios: { run: 'true' } } }, wt);
  const ios = Object.assign(fakeDevice('ios'), { async record() { return { async stop() { throw new Error('iOS recording failed: A recording is already in progress'); } }; } });
  const filmed = await recordPhase({ config, exec, agent, devices: [ios], activity: fileActivity(tempDir()), deviceTools: { agentDevice: true, argent: false } }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.equal(filmed.videos.length, 0);
  assert.ok(exec.calls.some((c) => [c.cmd, ...c.args].join(' ') === 'agent-device close --session gridbuild-app-1234-github-7-ios-before'));
});

test('device tools: stopping Gridbuild ends the agent-device sessions still open, so the next run gets the device', async () => {
  const exec = fakeExec(() => ({}));
  const tools = { agentDevice: true, argent: false };
  await warmUpDeviceTools(exec, tools, 'android', 'emulator-5554', 'gridbuild-a-android-before');
  await warmUpDeviceTools(exec, tools, 'android', 'emulator-5554', 'gridbuild-a-fix-android');
  await endDeviceSession(exec, tools, 'gridbuild-a-android-before');
  exec.calls.length = 0;
  await endOpenDeviceSessions(exec);
  assert.deepEqual(exec.calls.map((c) => [c.cmd, ...c.args]), [['agent-device', 'close', '--session', 'gridbuild-a-fix-android']]);
  exec.calls.length = 0;
  await endOpenDeviceSessions(exec);
  assert.equal(exec.calls.length, 0, 'each session is ended once');
});

test('device tools: a task starts by ending the sessions a stopped run of it left open, and only those', async () => {
  const list = JSON.stringify({ sessions: [
    { name: 'gridbuild-app-1234-github-7-ios-after' },
    { name: 'gridbuild-app-1234-github-77-ios-before' },
    { name: 'gridbuild-other-5678-github-7-ios-before' },
  ] });
  const exec = fakeExec((_cmd, args) => (args[0] === 'session' ? { stdout: list } : {}));
  assert.deepEqual(await endLeftoverDeviceSessions(exec, { agentDevice: true, argent: false }, 'app-1234', 'github-7'), ['gridbuild-app-1234-github-7-ios-after']);
  assert.deepEqual(exec.calls.slice(1).map((c) => [c.cmd, ...c.args]), [['agent-device', 'close', '--session', 'gridbuild-app-1234-github-7-ios-after']]);
  assert.deepEqual(await endLeftoverDeviceSessions(fakeExec(() => ({ stdout: 'not json' })), { agentDevice: true, argent: false }, 'app-1234', 'github-7'), []);
});
