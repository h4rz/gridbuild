import { test } from 'node:test';
import assert from 'node:assert/strict';
import { iosSimulator, parseSimctlDevices } from '../src/devices/ios.ts';
import { androidEmulator, parseAdbDevices } from '../src/devices/android.ts';
import type { Proc, RunOptions } from '../src/exec.ts';
import { fakeExec } from './fakes.ts';

const SIMS = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
      { udid: 'AAA', name: 'iPhone 17', state: 'Shutdown', isAvailable: true },
      { udid: 'BBB', name: 'iPad Pro', state: 'Booted', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-12-0': [{ udid: 'CCC', name: 'Watch', state: 'Booted', isAvailable: true }],
  },
});

/** With `running`, the process goes on until it is stopped or `running.end()` is called. */
function fakeStart(output = '', code = 0, running?: { end?: () => void }) {
  const started: { cmd: string; args: string[]; opts?: RunOptions }[] = [];
  const stopped: string[] = [];
  const start = (cmd: string, args: string[], opts?: RunOptions): Proc => {
    started.push({ cmd, args, opts });
    const result = { code, stdout: '', stderr: output, timedOut: false };
    return { output: () => output, done: running ? new Promise((r) => { running.end = () => r(result); }) : Promise.resolve(result), stop: async (signal = 'SIGINT') => { stopped.push(signal); running?.end?.(); return result; } };
  };
  return { start, started, stopped };
}

test('ios: a hung simctl becomes a clear doctor problem, not a hang', async () => {
  const exec = fakeExec(() => ({ code: 124, timedOut: true }));
  const [problem] = await iosSimulator({ platform: 'darwin', exec }).check();
  assert.match(problem, /did not answer within 15 seconds/);
  assert.match(problem, /CoreSimulatorService/);
  assert.equal(exec.calls[0].opts.timeoutMs, 15_000);
});

test('ios: reports missing Xcode and a missing named simulator', async () => {
  assert.match((await iosSimulator({ platform: 'darwin', exec: fakeExec(() => ({ code: 127 })) }).check())[0], /Install Xcode/);
  const exec = fakeExec(() => ({ stdout: SIMS }));
  assert.match((await iosSimulator({ platform: 'darwin', device: 'iPhone 99', exec }).check())[0], /No simulator named "iPhone 99"/);
  assert.deepEqual(await iosSimulator({ platform: 'darwin', device: 'iPhone 17', exec }).check(), []);
});

test('ios: boots the chosen simulator, opens links and records with simctl', async () => {
  assert.deepEqual(parseSimctlDevices(SIMS).map((d) => d.udid), ['AAA', 'BBB']);
  const exec = fakeExec(() => ({ stdout: SIMS }));
  const { start, started, stopped } = fakeStart('Recording started');
  const ios = iosSimulator({ platform: 'darwin', device: 'iPhone 17', exec, start });
  assert.equal(await ios.prepare(), 'AAA');
  assert.deepEqual(exec.calls.slice(1).map((c) => c.args.slice(0, 2)), [['simctl', 'boot'], ['simctl', 'bootstatus']]);
  await ios.openUrl('AAA', 'app://settings');
  assert.deepEqual(exec.calls.at(-1)?.args, ['simctl', 'openurl', 'AAA', 'app://settings']);
  const rec = await ios.record('AAA', '/tmp/ios-before.mp4');
  await rec.stop();
  assert.deepEqual(started[0].args, ['simctl', 'io', 'AAA', 'recordVideo', '--codec=h264', '--force', '/tmp/ios-before.mp4']);
  assert.deepEqual(stopped, ['SIGINT']);
  assert.equal(started[0].opts?.stopSignal, 'SIGINT', 'Ctrl-C ends the recording too, so the simulator is free for the next run');
  // With no device named, an already booted simulator is used without booting.
  const exec2 = fakeExec(() => ({ stdout: SIMS }));
  assert.equal(await iosSimulator({ platform: 'darwin', exec: exec2 }).prepare(), 'BBB');
  assert.equal(exec2.calls.length, 1);
});

test('ios: a simulator it booted is shut down at the end, however many steps used it; one already running is left alone', async () => {
  const states: Record<string, string> = { AAA: 'Shutdown', BBB: 'Booted' };
  const exec = fakeExec((_cmd, args) => {
    if (args[1] === 'boot') states[args[2]] = 'Booted';
    return { stdout: JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
      { udid: 'AAA', name: 'iPhone 17', state: states.AAA }, { udid: 'BBB', name: 'iPad Pro', state: states.BBB },
    ] } }) };
  });
  const shutdowns = () => exec.calls.filter((c) => c.args[1] === 'shutdown').map((c) => c.args[2]);
  const booted = iosSimulator({ platform: 'darwin', device: 'iPhone 17', exec });
  for (let step = 0; step < 3; step++) await booted.prepare(); // before video, fix, after video
  await booted.release!();
  assert.deepEqual(shutdowns(), ['AAA']);
  await booted.release!();
  const running = iosSimulator({ platform: 'darwin', device: 'iPad Pro', exec });
  await running.prepare();
  await running.release!();
  // It booted, but waiting for it to be ready failed.
  states.AAA = 'Shutdown';
  const stuck = iosSimulator({ platform: 'darwin', device: 'iPhone 17', exec: async (cmd, args, o) => (args[1] === 'bootstatus' ? { code: 1, stdout: '', stderr: 'timed out', timedOut: true } : exec(cmd, args, o)) });
  await assert.rejects(stuck.prepare(), /bootstatus/);
  await stuck.release!();
  assert.deepEqual(shutdowns().splice(1), ['AAA']);
  // Ctrl-C while it boots.
  states.AAA = 'Shutdown';
  exec.calls.length = 0;
  let boots!: () => void;
  const slow = iosSimulator({ platform: 'darwin', device: 'iPhone 17', exec: async (cmd, args, o) => { if (args[1] === 'boot') await new Promise<void>((r) => { boots = r; }); return exec(cmd, args, o); } });
  const preparing = slow.prepare().catch(() => {});
  while (!boots) await new Promise((r) => setTimeout(r, 1));
  void slow.release!();
  const second = slow.release!().then(() => assert.deepEqual(shutdowns(), ['AAA'], 'the end of the job waits for the shutdown Ctrl-C started'));
  boots();
  await Promise.all([preparing, second]);
  // With no name set, another simulator can take over between two steps: both are still accounted for.
  states.AAA = states.BBB = 'Shutdown';
  exec.calls.length = 0;
  const any = iosSimulator({ platform: 'darwin', exec });
  assert.equal(await any.prepare(), 'AAA');
  states.AAA = 'Shutdown';
  states.BBB = 'Booted';
  assert.equal(await any.prepare(), 'BBB');
  await any.release!();
  assert.deepEqual(shutdowns(), ['AAA']);
  // A shutdown that fails is tried again, then reported.
  states.AAA = 'Shutdown';
  exec.calls.length = 0;
  const hung = iosSimulator({ platform: 'darwin', device: 'iPhone 17', exec: async (cmd, args, o) => { const r = await exec(cmd, args, o); return args[1] === 'shutdown' ? { ...r, code: 124, timedOut: true } : r; } });
  await hung.prepare();
  await assert.rejects(hung.release!(), /shutdown` failed \(timed out\)/);
  assert.deepEqual(shutdowns(), ['AAA', 'AAA']);
  exec.calls.length = 0;
  await running.release!();
  assert.deepEqual(shutdowns(), [], 'shut down once, and never a simulator someone else booted');
});

test('android: missing adb and emulator are reported clearly', async () => {
  const problems = await androidEmulator({ platform: 'darwin', exec: fakeExec(() => ({ code: 127 })) }).check();
  assert.equal(problems.length, 2);
  assert.match(problems[0], /adb is not installed/);
  assert.match(problems[1], /emulator is not installed/);
});

test('android: uses ANDROID_HOME tools, finds a running emulator, and records with screenrecord', async () => {
  assert.deepEqual(parseAdbDevices('List of devices attached\nemulator-5554\tdevice\nemulator-5556\toffline\nR58M\tdevice\n'), ['emulator-5554']);
  const recorder: { end?: () => void } = {};
  const exec = fakeExec((cmd, args) => {
    if (args.includes('kill')) recorder.end?.();
    if (args[0] === 'devices') return { stdout: 'List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n' };
    if (args[0] === '-list-avds') return { stdout: 'Other_Phone\nPixel_9\n' };
    if (args.slice(2).join(' ') === 'emu avd name') return { stdout: `${args[1] === 'emulator-5556' ? 'Pixel_9' : 'Other_Phone'}\r\nOK\r\n` };
    return {};
  });
  const { start, started } = fakeStart('4242\n', 0, recorder);
  const android = androidEmulator({ platform: 'darwin', sdkDir: '/sdk', avd: 'Pixel_9', exec, start });
  assert.deepEqual(await android.check(), []);
  assert.equal(exec.calls[0].cmd, '/sdk/platform-tools/adb');
  assert.equal(exec.calls[1].cmd, '/sdk/emulator/emulator');
  assert.equal(await android.prepare(), 'emulator-5556', 'the configured AVD, not the first emulator running');
  assert.equal(await androidEmulator({ platform: 'darwin', sdkDir: '/sdk', exec, start }).prepare(), 'emulator-5554', 'with no AVD set, any running emulator');
  const rec = await android.record('emulator-5556', '/tmp/android-after.mp4');
  await rec.stop();
  assert.deepEqual(started[0].args.slice(0, 3), ['-s', 'emulator-5556', 'shell']);
  assert.match(started[0].args[3], /^echo \$\$; exec screenrecord /);
  assert.ok(exec.calls.some((c) => c.args.slice(2).join(' ') === 'shell kill -INT 4242'), 'stops its own recorder by PID');
  assert.ok(!exec.calls.some((c) => c.args.includes('pkill')), 'never stops recordings it did not start');
  const pulled = exec.calls.find((c) => c.args[2] === 'pull');
  assert.equal(pulled?.args[4], '/tmp/android-after.mp4');
});

test('ios: a failed recording says why, not the display note simctl prints first', async () => {
  const { start } = fakeStart('Note: No display specified. Defaulting to display: X\nRecording started\nError: the device was shut down', 1);
  const rec = await iosSimulator({ platform: 'darwin', exec: fakeExec(() => ({ stdout: SIMS })), start }).record('AAA', '/tmp/x.mp4');
  await assert.rejects(rec.stop(), /^Error: iOS recording failed: Error: the device was shut down$/);
});

test('ios: a recorder that quits before it starts fails at once, before anyone films', async () => {
  const { start } = fakeStart('Note: No display specified. Defaulting to display: X\nError: A recording is already in progress', 1);
  await assert.rejects(iosSimulator({ platform: 'darwin', exec: fakeExec(() => ({ stdout: SIMS })), start }).record('AAA', '/tmp/x.mp4'), /^Error: iOS recording failed: Error: A recording is already in progress$/);
});

test('android: a recorder that fails at once, or stops before the filming is done, says so', async () => {
  const exec = fakeExec(() => ({}));
  await assert.rejects(androidEmulator({ sdkDir: '/sdk', exec, start: fakeStart('4242\nERROR: unable to create video/avc codec instance\n').start }).record('emulator-5554', '/tmp/x.mp4'),
    /^Error: Android recording failed: ERROR: unable to create video\/avc codec instance$/);
  const recorder: { end?: () => void } = {};
  const rec = await androidEmulator({ sdkDir: '/sdk', exec, start: fakeStart('4242\n', 0, recorder).start }).record('emulator-5554', '/tmp/x.mp4');
  recorder.end!();
  await new Promise((r) => setImmediate(r));
  await assert.rejects(rec.stop(), /stopped recording before the filming was done/);
});

test('android: a recording that can\'t be copied doesn\'t stay on the device, or that is said', async () => {
  let stuck = false;
  const recorder: { end?: () => void } = {};
  const exec = fakeExec((_cmd, args) => {
    if (args.includes('kill')) recorder.end?.();
    return args[2] === 'pull' ? { code: 1, stderr: 'No space left on device' } : args.includes('rm') && stuck ? { code: 1, stderr: 'device offline' } : {};
  });
  const android = androidEmulator({ sdkDir: '/sdk', exec, start: fakeStart('4242\n', 0, recorder).start });
  await assert.rejects((await android.record('emulator-5554', '/tmp/x.mp4')).stop(), /No space left/);
  assert.match(exec.calls.at(-1)!.args.join(' '), /^-s emulator-5554 shell rm -f \/sdcard\/gridbuild-\d+\.mp4$/);
  stuck = true;
  await assert.rejects((await android.record('emulator-5554', '/tmp/x.mp4')).stop(), /No space left.*couldn't be deleted from the device: \/sdcard\/gridbuild-/);
});

test('ios: the open app is the one that started last, never Apple\'s own or a test runner', async () => {
  const list = (...apps: string[]) => ['PID\tStatus\tLabel', '-\t0\tcom.apple.homed', ...apps].join('\n');
  let listed = list('100\t0\tUIKitApplication:com.example.old[1a][rb-legacy]', '90\t0\tUIKitApplication:com.example.app[2b][rb-legacy]', '300\t0\tUIKitApplication:com.apple.Preferences[3c][rb-legacy]', '400\t0\tUIKitApplication:com.example.uitests.xctrunner[4d][rb-legacy]');
  const exec = fakeExec((cmd) => (cmd === 'ps' ? { stdout: '  100 Sun Dec 27 13:02:26 2026\n   90 Sun Dec 27 13:05:01 2026\n' } : { stdout: listed }));
  const ios = iosSimulator({ platform: 'darwin', exec });
  const build = Date.parse('Sun Dec 27 13:05:00 2026');
  assert.equal(await ios.frontApp!('AAA', build), 'com.example.app');
  assert.equal(await ios.frontApp!('AAA', build + 60_000), undefined, 'an app from before the build is not the one it opened');
  assert.deepEqual(exec.calls[1].args, ['-o', 'pid=,lstart=', '-p', '100,90']);
  listed = list('300\t0\tUIKitApplication:com.apple.Preferences[3c][rb-legacy]');
  assert.equal(await ios.frontApp!('AAA', build), undefined);
});

test('android: the open app is the one in front, or the one behind its permission question; the home screen is no app', async () => {
  const home = 'com.example.launcher/.Home\n';
  const front = (activities: string) => androidEmulator({ sdkDir: '/sdk', exec: fakeExec((_cmd, args) => ({ stdout: args.includes('dumpsys') ? activities : home })) }).frontApp!('emulator-5554', 0);
  assert.equal(await front('  topResumedActivity=ActivityRecord{3f2 u0 com.example.app/.Main t12}\n'), 'com.example.app');
  assert.equal(await front([
    '  topResumedActivity=ActivityRecord{9aa u0 com.google.android.permissioncontroller/com.android.permissioncontroller.GrantActivity t12}',
    '  * Hist  #0: ActivityRecord{77b u0 com.example.other/.Main t11}',
    '  * Hist  #1: ActivityRecord{9aa u0 com.google.android.permissioncontroller/com.android.permissioncontroller.GrantActivity t12}',
    '  * Hist  #0: ActivityRecord{3f2 u0 com.example.app/.Main t12}',
    '  mLastPausedActivity: ActivityRecord{9aa u0 com.google.android.permissioncontroller/com.android.permissioncontroller.GrantActivity t12}',
  ].join('\n')), 'com.example.app');
  assert.equal(await front('  topResumedActivity=ActivityRecord{1c u0 com.example.launcher/.Home t2}\n'), undefined);
  for (const old of ['mResumedActivity', 'ResumedActivity']) assert.equal(await front(`  ${old}: ActivityRecord{3f2 u0 com.example.app/.Main t12}\n`), 'com.example.app');
  assert.equal(await front('nothing'), undefined);
});
