// What a Linux box (Android only) does, simulated with fakes: `platform: 'linux'` and fake commands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { parseConfig, starterConfig } from '../src/config.ts';
import { androidEmulator, androidSdkDir, buildToolsProblem } from '../src/devices/android.ts';
import { deviceChecks } from '../src/devices/checks.ts';
import { iosSimulator } from '../src/devices/ios.ts';
import { doctor, formatDoctor } from '../src/doctor.ts';
import { IOS_NEEDS_MAC } from '../src/platform.ts';
import { checkDevices } from '../src/proof/checks.ts';
import { recordPhase } from '../src/proof/proof.ts';
import type { Proc } from '../src/exec.ts';
import { fakeAgent, fakeExec, fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

/** An Android SDK folder with build tools, and a stand-in for /dev/kvm. */
function sdk(withBuildTools = true) {
  const dir = tempDir('gridbuild-sdk-');
  if (withBuildTools) mkdirSync(join(dir, 'build-tools', '35.0.0'), { recursive: true });
  const kvm = join(tempDir(), 'kvm');
  writeFileSync(kvm, '');
  return { dir, kvm };
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

test('linux: the iOS provider is unsupported, says "iOS needs a Mac", and never runs xcrun', async () => {
  const exec = fakeExec(() => ({}));
  const ios = iosSimulator({ platform: 'linux', exec });
  assert.equal(ios.unsupported, IOS_NEEDS_MAC);
  assert.deepEqual(await ios.check(), [IOS_NEEDS_MAC]);
  await assert.rejects(ios.prepare(), /iOS needs a Mac/);
  assert.equal(iosSimulator({ platform: 'darwin', exec }).unsupported, undefined);
  assert.equal(exec.calls.length, 0);
  // The same for each iOS entry in `proof.devices`.
  const config = parseConfig({ proof: { ios: { run: 'true' }, android: { run: 'true' }, devices: [{ name: 'iPad', platform: 'ios' }, { name: 'Tablet', platform: 'android' }] } }, tempDir());
  assert.deepEqual(deviceChecks(config, exec, 'linux').map((d) => [d.name, d.unsupported]), [['iPad', IOS_NEEDS_MAC], ['Tablet', undefined]]);
});

test('linux: filming and device checks mark iOS NOT CHECKED, never film it, and never call xcrun', async () => {
  const wt = tempDir();
  const out = tempDir();
  const exec = fakeExec((cmd) => (cmd === 'git' ? { stdout: '' } : undefined));
  const config = parseConfig({ proof: { ios: { run: 'true' }, android: { run: 'true' }, devices: [{ name: 'iPad', platform: 'ios' }] } }, wt);
  const ios = iosSimulator({ platform: 'linux', exec });
  const ctx = { config, exec, agent: fakeAgent(() => ({})), devices: [ios], activity: fileActivity(tempDir()) };
  const task = { id: 't', source: 'file', ref: 't', title: 'T', body: '' };

  const filmed = await recordPhase(ctx, { task, worktree: wt, outDir: out, phase: 'before' });
  assert.deepEqual(filmed, { videos: [], notChecked: ['iOS Simulator before video: iOS needs a Mac'] });

  const checks = await checkDevices(ctx, { task, worktree: wt, outDir: out, devices: deviceChecks(config, exec, 'linux') });
  assert.deepEqual(checks.map((c) => [c.name, c.state, c.reason]), [['iPad', 'NOT CHECKED', IOS_NEEDS_MAC]]);
  assert.deepEqual(exec.calls.filter((c) => ['xcrun', 'open'].includes(c.cmd)), []);
});

test('linux: the emulator needs /dev/kvm, and starts with no window when there is no display', async () => {
  const exec = fakeExec((_cmd, args) => {
    if (args[0] === 'devices') return { stdout: 'List of devices attached\nemulator-5554\tdevice\n' };
    if (args[0] === '-list-avds') return { stdout: 'INFO | something\nPixel_9\n' };
    if (args.slice(2).join(' ') === 'emu avd name') return { stdout: 'Pixel_9\r\nOK\r\n' };
    if (args.includes('getprop')) return { stdout: '1\n' };
    return {};
  });
  const missing = await androidEmulator({ platform: 'linux', sdkDir: '/sdk', kvmPath: join(tempDir(), 'no-kvm'), exec }).check();
  assert.equal(missing.length, 1);
  assert.match(missing[0], /no-kvm is missing or not usable.*usermod -aG kvm/);
  const { kvm } = sdk();
  assert.deepEqual(await androidEmulator({ platform: 'linux', sdkDir: '/sdk', kvmPath: kvm, exec }).check(), []);
  assert.deepEqual(await androidEmulator({ platform: 'darwin', sdkDir: '/sdk', kvmPath: join(tempDir(), 'no-kvm'), exec }).check(), [], 'a Mac has no /dev/kvm to check');

  // Booting: nothing running yet, then the fake emulator appears.
  const started: { cmd: string; args: string[] }[] = [];
  let up = false;
  const bootExec = fakeExec((cmd, args) => {
    if (args[0] === 'devices') return { stdout: up ? 'List of devices attached\nemulator-5554\tdevice\n' : 'List of devices attached\n' };
    if (args.slice(2).join(' ') === 'emu avd name') return { stdout: 'Pixel_9\r\nOK\r\n' };
    if (args.includes('getprop')) return { stdout: '1\n' };
    return {};
  });
  const start = (cmd: string, args: string[]): Proc => {
    started.push({ cmd, args });
    up = true;
    const result = { code: 0, stdout: '', stderr: '', timedOut: false };
    return { output: () => '', done: Promise.resolve(result), stop: async () => result };
  };
  const headless = androidEmulator({ platform: 'linux', sdkDir: '/sdk', avd: 'Pixel_9', headless: true, bootPollMs: 5, exec: bootExec, start });
  assert.equal(await headless.prepare(), 'emulator-5554');
  assert.deepEqual(started[0], { cmd: '/sdk/emulator/emulator', args: ['-avd', 'Pixel_9', '-no-snapshot-save', '-no-boot-anim', '-no-window', '-no-audio', '-gpu', 'swiftshader_indirect'] });
  // With a display (or on a Mac) the emulator keeps its window.
  up = false;
  await androidEmulator({ platform: 'linux', sdkDir: '/sdk', avd: 'Pixel_9', headless: false, bootPollMs: 5, exec: bootExec, start }).prepare();
  assert.deepEqual(started[1].args, ['-avd', 'Pixel_9', '-no-snapshot-save', '-no-boot-anim']);
});

test('android: an emulator that hangs while booting is stopped and started once more, and never left hanging', async () => {
  const boot = async (bootsOnGo: number) => {
    const started: string[][] = [];
    let stopped = 0;
    let asked = 0;
    const exec = fakeExec((_cmd, args) => {
      // adb is too slow to answer the first time.
      if (args[0] === 'devices' && started.length && !asked++) return { code: 124, timedOut: true };
      if (args[0] === 'devices') return { stdout: `List of devices attached\n${started.length === bootsOnGo ? 'emulator-5554\tdevice\n' : ''}` };
      if (args.slice(2).join(' ') === 'emu avd name') return { stdout: 'Pixel_9\r\nOK\r\n' };
      if (args.includes('getprop')) return { stdout: '1\n' };
      return {};
    });
    const result = { code: 0, stdout: '', stderr: '', timedOut: false };
    const start = (_cmd: string, args: string[]): Proc => {
      assert.equal(stopped, started.length, 'the one before was stopped first');
      started.push(args);
      return { output: () => '', done: Promise.resolve(result), stop: async () => { stopped++; return result; } };
    };
    const device = androidEmulator({ platform: 'darwin', sdkDir: '/sdk', avd: 'Pixel_9', bootPollMs: 5, bootWaitMs: 20, exec, start });
    const serial = await device.prepare().catch((err: Error) => err.message);
    return { serial, stopped, fresh: started.map((args) => args.includes('-no-snapshot-load')) };
  };
  assert.deepEqual(await boot(2), { serial: 'emulator-5554', stopped: 1, fresh: [false, true] });
  const never = await boot(3);
  assert.match(never.serial, /did not finish booting .* even after a restart/);
  assert.deepEqual([never.stopped, never.fresh], [2, [false, true]]);
});

test('linux: finds the SDK in ~/Android/Sdk only on Linux, and reports missing build tools', async () => {
  await withEnv({ ANDROID_HOME: '/custom/sdk', ANDROID_SDK_ROOT: undefined }, async () => {
    assert.equal(androidSdkDir('linux'), '/custom/sdk');
  });
  await withEnv({ ANDROID_HOME: undefined, ANDROID_SDK_ROOT: undefined }, async () => {
    assert.equal(androidSdkDir('darwin'), undefined);
  });
  assert.match(buildToolsProblem(undefined)!, /Set ANDROID_HOME/);
  assert.match(buildToolsProblem(sdk(false).dir)!, /No Android build tools.*sdkmanager/);
  assert.equal(buildToolsProblem(sdk().dir), undefined);
});

test('linux: doctor checks adb, the emulator, an AVD, /dev/kvm, Java and build tools, and nothing from Xcode', async () => {
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ proof: { ios: { run: 'true' }, android: { run: 'true' } } }) });
  const { dir, kvm } = sdk();
  const exec = gitAndFakes((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'auth') return { code: 1, stderr: 'not logged in' };
    if (cmd === 'java') return { stderr: 'Picked up JAVA_TOOL_OPTIONS: -Dhttps.proxyPassword=hunter2\nopenjdk version "17.0.12" 2024-07-16\n' };
    if (cmd.endsWith('/adb')) return { stdout: 'Android Debug Bridge version 1.0.41\n' };
    if (cmd.endsWith('/emulator')) return { stdout: 'Pixel_9\n' };
    if (cmd === 'gh' || cmd === 'claude') return { stdout: `${cmd} 1.0.0\n` };
    return { code: 127, stderr: `command not found: ${cmd}` };
  });
  const results = await withEnv({ ANDROID_HOME: dir }, () => doctor({
    repoDir: repo,
    exec,
    platform: 'linux',
    devices: [iosSimulator({ platform: 'linux', exec }), androidEmulator({ platform: 'linux', sdkDir: dir, kvmPath: kvm, exec })],
  }));
  const by = Object.fromEntries(results.map((r) => [r.name, r]));
  assert.equal(by['iOS Simulator'].status, 'warn', 'proof.ios is set, so it is flagged, but it does not fail');
  assert.match(by['iOS Simulator'].detail, /NOT CHECKED: iOS needs a Mac, so proof\.ios is not filmed on this machine/);
  assert.equal(by['Device tools'].status, 'warn', 'Android is filmed here, and no device tool is installed');
  assert.match(by['Device tools'].detail, /on Android the AI engineer taps at screen positions with adb/);
  assert.match(by['Device tools'].fix ?? '', /Install agent-device/);
  assert.equal(by['Android Emulator'].status, 'ok');
  assert.match(by.Java.detail, /^openjdk version "17/);
  assert.equal(by['Android build tools'].status, 'ok');
  assert.ok(!formatDoctor(results).includes('✗ iOS'), 'iOS never counts as a problem on Linux');
  assert.deepEqual(exec.calls.filter((c) => ['xcrun', 'idb', 'maestro', 'xcode-select'].includes(c.cmd)), []);

  // Everything missing: each gets a plain fix, and git says apt, not Xcode.
  const bare = gitAndFakes(() => ({ code: 127, stderr: 'command not found' }));
  const empty = sdk(false);
  const broken = await withEnv({ ANDROID_HOME: empty.dir }, () => doctor({
    repoDir: repo,
    exec: bare,
    platform: 'linux',
    devices: [androidEmulator({ platform: 'linux', sdkDir: empty.dir, kvmPath: join(tempDir(), 'no-kvm'), exec: bare })],
  }));
  const bad = Object.fromEntries(broken.map((r) => [r.name, r]));
  assert.equal(bad.Java.status, 'problem');
  assert.match(bad.Java.fix ?? '', /openjdk-17-jdk/);
  assert.equal(bad['Android build tools'].status, 'problem');
  assert.equal(bad['Android Emulator'].status, 'problem');
  assert.match(bad['Android Emulator'].fix ?? '', /adb is not installed/);
  assert.match(bad['Android Emulator'].fix ?? '', /no-kvm is missing or not usable/);
});

test('linux: `init` leaves iOS out of the starter config', () => {
  const mac = starterConfig({ baseBranch: 'main', hasTestScript: true, iosRun: 'make ios', androidRun: 'make android' }) as { proof: Record<string, unknown> };
  assert.deepEqual(Object.keys(mac.proof).filter((k) => k === 'ios' || k === 'android'), ['ios', 'android']);
  const linux = starterConfig({ baseBranch: 'main', hasTestScript: true, iosRun: 'make ios', androidRun: 'make android', ios: false }) as { proof: Record<string, unknown> };
  assert.deepEqual(Object.keys(linux.proof).filter((k) => k === 'ios' || k === 'android'), ['android']);
});
