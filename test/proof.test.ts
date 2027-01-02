import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA } from '../src/agent/prompt.ts';
import { ConfigError, parseConfig } from '../src/config.ts';
import { androidEmulator } from '../src/devices/android.ts';
import { deviceChecks } from '../src/devices/checks.ts';
import { iosSimulator } from '../src/devices/ios.ts';
import { iosTapTools, mergeCheck } from '../src/doctor.ts';
import { fileLessons } from '../src/lessons.ts';
import type { PrHost } from '../src/pr/host.ts';
import { checkDevices, checksSection, devicesSection, type Check } from '../src/proof/checks.ts';
import { runTests } from '../src/proof/proof.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { DeviceProvider } from '../src/types.ts';
import { fakeAgent, fakeDevice, fakeExec, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

/** A host that records published files and opened pull requests. */
function proofHost() {
  const published: string[] = [];
  const opened: { body: string }[] = [];
  const host: PrHost = {
    async publishProof(taskId, files) {
      published.push(...files);
      return Object.fromEntries(files.map((f) => [f.split('/').pop()!, `https://github.com/user-attachments/assets/${taskId}/${f.split('/').pop()}`]));
    },
    async open(req) { opened.push(req); return { url: 'https://github.com/example/app/pull/1', number: 1, branch: req.branch, worktree: req.worktree }; },
    async push() {},
  };
  return { host, published, opened };
}

function withRelease(device: DeviceProvider & { opened: string[] }, name: string) {
  const released: string[] = [];
  return Object.assign(device, { name, released, async release() { released.push(name); } });
}

async function deps(raw: object, files: Record<string, string> = {}, host = proofHost().host, extra: Partial<RunnerDeps> = {}) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n', '.gitignore': 'build/\n', ...files });
  const state = tempDir();
  const config = parseConfig({ stateDir: state, ...raw }, repo);
  const d: RunnerDeps = {
    config, exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent: fakeAgent((job) => {
      if (job.schema === FIX_SCHEMA) writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
      return { data: job.schema === FIX_SCHEMA ? { wrong: 'Typo', changed: 'Fixed', tested: 'Read it', notChecked: [] } : undefined };
    }),
    devices: [fakeDevice('ios'), fakeDevice('android')], host, sources: [], dryRun: false, ...extra,
  };
  return { d, repo, state };
}

test('config: proof.devices, with clear errors', () => {
  const c = parseConfig({
    proof: {
      ios: { run: 'true' },
      devices: [{ name: 'iPad', platform: 'ios', device: 'iPad Air', os: '17.5' }, { name: 'Dark Android', platform: 'android', appearance: 'dark', textSize: 'large' }],
    },
  }, '/r');
  assert.deepEqual(c.proof.devices.map((d) => [d.name, d.platform, d.os, d.appearance]), [['iPad', 'ios', '17.5', undefined], ['Dark Android', 'android', undefined, 'dark']]);
  assert.deepEqual(parseConfig({}, '/r').proof.devices, []);
  const bad = (proof: object) => () => parseConfig({ proof }, '/r');
  assert.throws(bad({ devices: [{ name: 'Old', platform: 'android', os: '10' }] }), /works on iOS only/);
  assert.throws(bad({ devices: [{ name: 'X', platform: 'web' }] }), /must be "ios" or "android"/);
  assert.throws(bad({ devices: [{ name: 'X', platform: 'ios' }, { name: 'X', platform: 'ios' }] }), /two checks named "X"/);
  assert.throws(bad({ devices: [{ name: 'X', platform: 'ios', appearance: 'dim' }] }), ConfigError);
});

test('checks: PASS, FAIL or NOT CHECKED with the reason; device checks get their own table with their videos', () => {
  const pass: Check = { name: 'Tests', state: 'PASS' };
  const fail: Check = { name: 'Android Emulator video', state: 'NOT CHECKED', reason: 'the app did not build' };
  const ipad: Check = { name: 'iPad', state: 'NOT CHECKED', reason: 'No simulator named "iPad Air" on iOS 17.5.', device: true };
  const dark: Check = { name: 'Dark | mode', state: 'PASS', video: '/p/ios-after-dark.mp4', device: true };
  assert.match(checksSection([pass]), /^All 1 check passed\./);
  const section = checksSection([pass, fail, ipad]);
  assert.match(section, /^1 of 3 checks passed\./);
  assert.match(section, /\| Check \| Result \|\n\|---\|---\|\n\| Tests \| PASS \|\n\| Android Emulator video \| NOT CHECKED: the app did not build \|/);
  assert.doesNotMatch(section, /\| iPad \|/, 'device checks go in their own table');
  assert.match(checksSection([]), /Nothing was checked/);
  const links = { 'ios-after-dark.mp4': 'https://github.com/user-attachments/assets/t/ios-after-dark.mp4' };
  const devices = devicesSection([pass, ipad, dark], links);
  assert.match(devices, /\| iPad \| NOT CHECKED: No simulator named "iPad Air" on iOS 17\.5\. \| - \|/);
  assert.match(devices, /\| Dark \\\| mode \| PASS \| https:\/\/github\.com\/\S+ \|/);
  assert.equal(devicesSection([pass], links), '');
});

test('runner: the PR lists every check and the device checks, and publishes only the videos', async () => {
  const p = proofHost();
  const ipad = withRelease(fakeDevice('ios'), 'iPad');
  const old = withRelease(fakeDevice('ios', ['No simulator named "iPhone SE" on iOS 16.4. Add the iOS 16.4 runtime in Xcode > Settings > Components.']), 'iOS 16');
  const tablet = withRelease(fakeDevice('android'), 'Android tablet');
  const { d } = await deps(
    { test: 'grep -q Hello a.txt', proof: { ios: { run: 'true' }, android: { run: 'true' } } },
    {},
    p.host,
    { deviceChecks: [ipad, old, tablet] },
  );
  await d.queue.add({ id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo' });
  const pr = await runOnce(d, 'github-3');
  assert.ok(pr);
  const body = p.opened[0].body;
  assert.match(body, /## Checks\n\n5 of 7 checks passed\./);
  assert.match(body, /\| Tests \| PASS \|/);
  assert.match(body, /\| iOS Simulator video \| PASS \|/);
  assert.match(body, /## Devices\n\n\| Device \| Result \| Video \|\n\|---\|---\|---\|\n\| iPad \| PASS \| https:\/\/\S+\/ios-after-ipad-short\.mp4 /);
  assert.match(body, /\| iOS 16 \| NOT CHECKED: No simulator named "iPhone SE" on iOS 16\.4\. Add the iOS 16\.4 runtime/);
  assert.match(body, /\| Android tablet \| PASS \| https:\/\/\S+\/android-after-android-tablet-short\.mp4 /);
  assert.doesNotMatch(body, /Gridbuild proof|install/);
  // Published: a short version of each video only, never the full videos, logs or test output.
  const names = p.published.map((f) => f.split('/').pop()!);
  for (const f of ['ios-before-short.mp4', 'ios-after-short.mp4', 'ios-after-ipad-short.mp4', 'android-after-android-tablet-short.mp4']) assert.ok(names.includes(f), f);
  assert.ok(names.every((f) => f.endsWith('-short.mp4')), names.join(', '));
  // Each device check put its settings back, and the missing one was never prepared.
  assert.deepEqual([...ipad.released, ...old.released, ...tablet.released], ['iPad', 'Android tablet']);
});

test('device checks: a device without a proof command or with a problem is NOT CHECKED with the reason', async () => {
  const { d } = await deps({ proof: { ios: { run: 'true' } } });
  const task = { id: 't', source: 'file', ref: 't', title: 'T', body: '' };
  const checks = await checkDevices(d, {
    task, worktree: d.config.repoDir, outDir: join(d.config.stateDir, 'proof'),
    devices: [withRelease(fakeDevice('android'), 'Pixel Tablet'), withRelease(fakeDevice('ios', ['No iPhone simulator on iOS 15.']), 'Old iOS'), withRelease(fakeDevice('ios'), 'Dark mode')],
  });
  assert.deepEqual(checks.map((c) => [c.name, c.state, c.reason]), [
    ['Pixel Tablet', 'NOT CHECKED', 'no `proof.android.run` command in gridbuild.json'],
    ['Old iOS', 'NOT CHECKED', 'No iPhone simulator on iOS 15.'],
    ['Dark mode', 'PASS', undefined],
  ]);
  assert.ok(checks.every((c) => c.device));
  // proof.devices fall back to the platform's proof device.
  const config = parseConfig({ proof: { ios: { run: 'true', device: 'iPhone 17' }, devices: [{ name: 'Dark', platform: 'ios', appearance: 'dark' }, { name: 'Tablet', platform: 'android', device: 'Tablet_API_35' }] } }, '/r');
  assert.deepEqual(deviceChecks(config, undefined, 'darwin').map((x) => [x.name, x.platform]), [['Dark', 'ios'], ['Tablet', 'android']]);
});

test('device checks: on Ctrl-C the device is left for the clean-up, which shuts it down once nothing can start it again', async () => {
  const { d } = await deps({ proof: { ios: { run: 'true' } } });
  const stop = new AbortController();
  const ipad = withRelease(fakeDevice('ios'), 'iPad');
  const prepare = ipad.prepare;
  ipad.prepare = async () => { stop.abort(); return prepare(); };
  await checkDevices({ ...d, signal: stop.signal }, { task: { id: 't', source: 'file', ref: 't', title: 'T', body: '' }, worktree: d.config.repoDir, outDir: join(d.config.stateDir, 'proof'), devices: [ipad] }).catch(() => {});
  assert.deepEqual(ipad.released, []);
});

const SIMS = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid: 'NEW', name: 'iPhone SE', state: 'Booted', isAvailable: true }],
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [{ udid: 'OLD', name: 'iPhone SE', state: 'Shutdown', isAvailable: true }],
  },
});

test('ios: picks the simulator on the asked iOS version, sets dark mode and large text, and puts them back', async () => {
  const ui: Record<string, string> = { appearance: 'light', content_size: 'large' };
  const exec = fakeExec((_cmd, args) => {
    if (args[1] === 'list') return { stdout: SIMS };
    if (args[1] === 'ui') {
      if (args[4]) ui[args[3]] = args[4];
      return { stdout: `${ui[args[3]]}\n` };
    }
    return {};
  });
  const sim = iosSimulator({ platform: 'darwin', name: 'Old iOS dark', device: 'iPhone SE', os: '17.5', appearance: 'dark', textSize: 'large', exec });
  assert.equal(sim.name, 'Old iOS dark');
  assert.equal(await sim.prepare(), 'OLD');
  assert.deepEqual(ui, { appearance: 'dark', content_size: 'extra-extra-extra-large' });
  await sim.release!();
  assert.deepEqual(ui, { appearance: 'light', content_size: 'large' });
  assert.deepEqual(exec.calls.at(-1)?.args, ['simctl', 'shutdown', 'OLD'], 'a simulator booted for the check is shut down again');
  assert.match((await iosSimulator({ platform: 'darwin', device: 'iPhone SE', os: '16.4', exec }).check())[0], /No simulator named "iPhone SE" on iOS 16\.4\. Add the iOS 16\.4 runtime in Xcode > Settings > Components/);
  assert.equal(await iosSimulator({ platform: 'darwin', device: 'iPhone SE', os: '26', exec }).prepare(), 'NEW');
});

test('android: dark mode and large text on the emulator, put back after', async () => {
  const set: string[][] = [];
  let night = 'no';
  let scale = 'null';
  const exec = fakeExec((_cmd, args) => {
    if (args[0] === 'devices') return { stdout: 'List of devices attached\nemulator-5554\tdevice\n' };
    const shell = args.slice(3);
    if (shell[0] === 'cmd' && shell.length === 3) return { stdout: `Night mode: ${night}\n` };
    if (shell[0] === 'cmd') { night = shell[3]; set.push(shell); return { stdout: '' }; }
    if (shell[1] === 'get') return { stdout: `${scale}\n` };
    if (shell[1] === 'put') { scale = shell[4]; set.push(shell); return {}; }
    return {};
  });
  const emu = androidEmulator({ platform: 'darwin', name: 'Dark big', appearance: 'dark', textSize: 'large', sdkDir: '/sdk', exec });
  assert.equal(await emu.prepare(), 'emulator-5554');
  assert.deepEqual([night, scale], ['yes', '1.3']);
  await emu.release!();
  assert.deepEqual([night, scale], ['no', '1.0']);
  assert.ok(!exec.calls.some((c) => c.args.includes('kill')), 'an emulator that was already running keeps running');
});

test('builds and tests: gh and gcloud see empty config folders, git has no credential helper', async () => {
  const { d, state, repo } = await deps({ test: 'true' });
  await runTests(d, { worktree: repo, outDir: join(state, 'out') });
  const call = (d.exec as ReturnType<typeof gitAndFakes>).calls.find((c) => c.cmd === '/bin/sh');
  assert.equal(call?.opts.env?.GH_CONFIG_DIR, join(state, 'isolated', 'gh'));
  assert.equal(call?.opts.env?.CLOUDSDK_CONFIG, join(state, 'isolated', 'gcloud'));
  assert.equal(call?.opts.env?.GIT_CONFIG_VALUE_0, '');
  assert.equal(call?.opts.cleanEnv, true);
});

test('doctor: finds an iOS tap tool from idb, Maestro or an MCP server, and warns when the account can merge to the base branch', async () => {
  const none = fakeExec((cmd, args) => (cmd === 'claude' && args[0] === 'mcp' ? { stdout: 'Checking MCP server health...\n\ncontext7: npx context7 - ✓ Connected\n' } : { code: 127 }));
  assert.deepEqual(await iosTapTools(none, 'claude'), []);
  const some = fakeExec((cmd, args) => {
    if (cmd === 'maestro') return { stdout: '1.39.0' };
    if (cmd === 'codex' && args[0] === 'mcp') return { stdout: 'Name         Command  Args\nmobile-mcp   npx      @mobilenext/mobile-mcp\n' };
    return { code: 127 };
  });
  assert.deepEqual(await iosTapTools(some, 'codex'), ['Maestro', 'MCP server "mobile-mcp"']);

  const api = (answers: Record<string, unknown>) => fakeExec((_cmd, args) => (args[1] in answers ? { stdout: JSON.stringify(answers[args[1]]) } : { code: 1, stderr: 'HTTP 404' }));
  const writer = { 'repos/example/app': { permissions: { push: true, admin: false } } };
  assert.equal((await mergeCheck(api({ 'repos/example/app': { permissions: { push: true, admin: true } } }), 'example/app', 'main')).status, 'warn');
  const open = await mergeCheck(api({ ...writer, 'repos/example/app/branches/main': { protected: false }, 'repos/example/app/rules/branches/main': [] }), 'example/app', 'main');
  assert.deepEqual([open.status, /can merge into main without a review/.test(open.detail)], ['warn', true]);
  const ruled = await mergeCheck(api({ ...writer, 'repos/example/app/branches/main': { protected: false }, 'repos/example/app/rules/branches/main': [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] }), 'example/app', 'main');
  assert.equal(ruled.status, 'ok');
  const hidden = await mergeCheck(api({ ...writer, 'repos/example/app/branches/main': { protected: true }, 'repos/example/app/rules/branches/main': [] }), 'example/app', 'main');
  assert.match(hidden.detail, /protected \(this account can't see whether it needs a review\)/);
});

test('proof: every Android build, and the one the AI engineer is told to run, gets the same variables; iOS gets none and the user\'s own win', async () => {
  const NAME = 'ORG_GRADLE_PROJECT_reactNativeArchitectures';
  const builds = async (raw: object) => {
    const seen = join(tempDir(), 'seen.txt');
    const run = `echo "$GRIDBUILD_DEVICE_ID $${NAME}" >> '${seen}'`;
    const android = () => Object.assign(fakeDevice('android'), { buildEnv: async () => ({ [NAME]: 'arm64-v8a' }) });
    const { d } = await deps({ proof: { ios: { run }, android: { run } }, ...raw }, {}, proofHost().host, { devices: [fakeDevice('ios'), android()], deviceChecks: [Object.assign(android(), { name: 'Dark' })] });
    await d.queue.add({ id: 't-1', source: 'file', ref: 't', title: 'Typo', body: 'Helo' });
    assert.ok(await runOnce(d, 't-1'));
    const fix = (d.agent as ReturnType<typeof fakeAgent>).jobs.find((j) => j.schema === FIX_SCHEMA)!.prompt;
    return { lines: readFileSync(seen, 'utf8').trimEnd().split('\n').map((l) => l.trim()), fix };
  };
  const { lines, fix } = await builds({});
  const [ios, android] = ['ios-fake-device', 'android-fake-device arm64-v8a'];
  assert.deepEqual(lines, [ios, android, ios, android, android], 'before, after, then the device check');
  assert.ok(fix.includes(`with \`GRIDBUILD_DEVICE_ID=android-fake-device ${NAME}=arm64-v8a\` set`));
  assert.ok(fix.includes('with `GRIDBUILD_DEVICE_ID=ios-fake-device` set'));

  process.env[NAME] = 'x86_64';
  try {
    const own = await builds({ agent: { env: [NAME] } });
    assert.deepEqual(own.lines.filter((l) => l.startsWith('android')), Array(3).fill('android-fake-device x86_64'));
    assert.ok(own.fix.includes('with `GRIDBUILD_DEVICE_ID=android-fake-device` set'), 'the AI engineer already has it');
  } finally {
    delete process.env[NAME];
  }
});
