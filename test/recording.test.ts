// Filming: the app is open before anyone films, the recording starts when the AI engineer is ready, and a
// video that can't be played is caught and filmed again once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { filmOnce, recordPhase } from '../src/proof/proof.ts';
import { checkVideo, waitForApp } from '../src/proof/recording.ts';
import type { AgentResult, DeviceProvider } from '../src/types.ts';
import { fakeAgent, fakeDevice, fakeExec, fakeFfmpeg, startFilming, tempDir } from './fakes.ts';

const task = { id: 'github-7', source: 'github', ref: '7', title: 'Settings crash', body: 'Tap Settings.' };

async function film(o: { device?: Partial<DeviceProvider>; answer?: Partial<AgentResult>; neverFilms?: boolean; ffmpeg?: () => object } = {}) {
  const wt = tempDir();
  const activity = fileActivity(tempDir());
  const agent = fakeAgent(() => o.answer ?? { data: { shown: true, reproduced: true, note: 'x' } }, { neverFilms: o.neverFilms });
  const exec = fakeExec((cmd, args) => (cmd === 'ffmpeg' && o.ffmpeg ? o.ffmpeg() : fakeFfmpeg(cmd, args) ?? {}));
  const device = Object.assign(fakeDevice('ios'), o.device);
  const result = await recordPhase({ config: parseConfig({ proof: { deepLink: 'app://list', ios: { run: 'true' } } }, wt), exec, agent, devices: [device], activity }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  return { ...result, agent, opened: device.opened, retries: (await activity.read()).filter((e) => e.type === 'proof.retry').map((e) => e.reason) };
}

test('filming: nothing is recorded until the AI engineer asks, and its command returns once the device records', async () => {
  const order: string[] = [];
  const wt = tempDir();
  const agent = fakeAgent(async (job) => {
    order.push('past the welcome tour');
    order.push((await startFilming(job.prompt)).trim());
    return { data: { shown: true, note: 'x' } };
  }, { neverFilms: true });
  const plain = fakeDevice('ios');
  const device = { ...plain, async record(id: string, file: string) { order.push('record'); return plain.record(id, file); } };
  const r = await recordPhase({ config: parseConfig({ proof: { ios: { run: 'true' } } }, wt), exec: fakeExec((cmd, args) => fakeFfmpeg(cmd, args) ?? {}), agent, devices: [device], activity: fileActivity(tempDir()) }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  assert.deepEqual(order, ['past the welcome tour', 'record', 'Recording. Show it now.']);
  assert.equal(r.videos.length, 1);
});

test('filming: an app that is not open is only filmed when that is the bug; otherwise the reason is given', async () => {
  const front = (...seen: (string | undefined)[]) => ({ ...fakeDevice('ios'), frontApp: async () => (seen.length > 1 ? seen.shift() : seen[0]) });
  assert.deepEqual(await waitForApp(front(undefined, 'com.example.app'), 'X', 0, 1), { app: 'com.example.app' });
  assert.match((await waitForApp(front(undefined), 'X', 0, 1)).problem!, /run` command finished, but no app stayed open/);
  assert.match((await waitForApp(front('com.example.app', undefined), 'X', 0, 1)).problem!, /com\.example\.app\) opened and then closed, so it probably crashed/);
  assert.deepEqual(await waitForApp(fakeDevice('ios'), 'X', 0, 1), {});

  const film1 = (o: object) => filmOnce({ config: parseConfig({}, '/x'), exec: fakeExec((cmd, args) => fakeFfmpeg(cmd, args) ?? {}), agent: fakeAgent((job) => { assert.match(job.prompt, /No app is open: it crashed\. If that is what the task is about, start the recording/); return { data: { shown: false, note: 'not this task' } }; }, o), devices: [], activity: fileActivity(tempDir()) },
    { task, worktree: tempDir(), phase: 'before', device: fakeDevice('ios'), deviceId: 'X', step: 's', file: join(tempDir(), 'v.mp4'), tools: { agentDevice: false, argent: false }, problem: 'it crashed' });
  await assert.rejects(film1({ neverFilms: true }), /^Error: it crashed$/);
  assert.equal((await film1({})).shown.why, 'not this task', 'filmed when the AI engineer starts the recording');
});

test('filming: an app stuck on its first screens says so, and is not filmed again', async () => {
  const r = await film({ neverFilms: true, answer: { data: { shown: false, note: 'the app stays on its launch screen' } } });
  assert.deepEqual([r.videos, r.agent.jobs.length], [[], 1]);
  assert.deepEqual(r.notChecked, ['iOS Simulator before video: the app was not ready to film: the app stays on its launch screen']);
});

test('filming: a video that is empty or can\'t be played is filmed again once, then the reason is given', async () => {
  let videos = 0;
  const flaky = await film({ ffmpeg: () => (videos++ ? { stdout: '0, 0, 0\n' } : { code: 183, stderr: 'moov atom not found' }) });
  assert.deepEqual(flaky.opened, ['app://list', 'app://list'], 'the second go starts from the same screen');
  assert.deepEqual([flaky.videos.length, flaky.agent.jobs.length, flaky.retries], [1, 2, ["the recording can't be played: moov atom not found"]]);

  const broken = await film({ device: { async record(_id, file) { return { async stop() { writeFileSync(file, ''); } }; } } });
  assert.deepEqual([broken.videos.length, broken.agent.jobs.length], [0, 2]);
  assert.deepEqual(broken.notChecked, ['iOS Simulator before video: the recording came out empty']);

  // Saying it showed the problem without a recording proves nothing.
  const none = await film({ neverFilms: true });
  assert.deepEqual([none.agent.jobs.length, none.notChecked], [2, ['iOS Simulator before video: the AI engineer never started the recording']]);
});

test('filming: a second go restarts the app, and a link never reopens an app that closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = setInterval(() => t.mock.timers.tick(1000), 1);
  t.after(() => clearInterval(clock));
  const wt = tempDir();
  const go = async (app: string | undefined) => {
    const opens: string[] = [];
    let videos = 0;
    const exec = fakeExec((cmd, args) => {
      if (args.includes('open')) opens.push(args.slice(args.indexOf('open')).join(' '));
      return cmd === 'ffmpeg' && !videos++ ? { code: 183, stderr: 'moov atom not found' } : fakeFfmpeg(cmd, args) ?? {};
    });
    const agent = fakeAgent(() => ({ data: { shown: true, reproduced: true, note: 'x' } }));
    const device = { ...fakeDevice('ios'), frontApp: async () => app };
    await recordPhase({ config: parseConfig({ proof: { deepLink: 'app://list', ios: { run: 'true' } } }, wt), exec, agent, devices: [device], activity: fileActivity(tempDir()), deviceTools: { agentDevice: true, argent: false } }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
    return { opens, links: device.opened, prompt: agent.jobs[0].prompt };
  };
  const open = await go('com.example.app');
  assert.deepEqual([open.opens, open.links], [['open com.example.app --no-snapshot', 'open com.example.app --no-snapshot --relaunch'], ['app://list', 'app://list']]);
  const closed = await go(undefined);
  assert.deepEqual([closed.opens, closed.links], [[], []]);
  assert.match(closed.prompt, /then open the app and app:\/\/list to show it/);
});

test('filming: a recorder that won\'t start gets one more try while the app is ready, then says why', async () => {
  let tries = 0;
  const plain = fakeDevice('ios');
  const once = await film({ device: { async record(id, file) { if (!tries++) throw new Error('busy'); return plain.record(id, file); } } });
  assert.deepEqual([once.videos.length, once.agent.jobs.length, tries], [1, 1, 2]);
  const never = await film({ device: { async record() { throw new Error('iOS recording failed: busy'); } } });
  assert.deepEqual([never.agent.jobs.length, never.notChecked], [1, ['iOS Simulator before video: iOS recording failed: busy']]);
});

test('filming: checks a real video by reading it through', { skip: (await run('ffmpeg', ['-version'])).code !== 0 }, async () => {
  const file = join(tempDir(), 'x.mp4');
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=d=1:s=64x64', '-pix_fmt', 'yuv420p', file]);
  await checkVideo(run, file);
  const damaged = readFileSync(file);
  damaged.fill(0x55, 1000, 1500); // inside the pictures: the file itself still opens
  writeFileSync(`${file}.damaged.mp4`, damaged);
  await assert.rejects(checkVideo(run, `${file}.damaged.mp4`), /can't be played/);
  await run('/bin/sh', ['-c', `head -c 2000 '${file}' > '${file}.cut.mp4'`]);
  await assert.rejects(checkVideo(run, `${file}.cut.mp4`), /can't be played: .*moov atom not found/);
});
