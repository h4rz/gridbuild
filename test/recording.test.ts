// Filming: the app is open before anyone films, the recording starts when the AI engineer is ready, and a
// video that can't be played is caught and filmed again once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { recordPhase } from '../src/proof/proof.ts';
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
  const result = await recordPhase({ config: parseConfig({ proof: { ios: { run: 'true' } } }, wt), exec, agent, devices: [device], activity }, { task, worktree: wt, outDir: tempDir(), phase: 'before' });
  return { ...result, agent, retries: (await activity.read()).filter((e) => e.type === 'proof.retry').map((e) => e.reason) };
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

test('filming: an app that is not open is reported before the AI engineer starts', async () => {
  const front = (...seen: (string | undefined)[]) => ({ ...fakeDevice('ios'), frontApp: async () => (seen.length > 1 ? seen.shift() : seen[0]) });
  assert.equal(await waitForApp(front(undefined, 'com.example.app'), 'X', 1), 'com.example.app');
  await assert.rejects(waitForApp(front(undefined), 'X', 1), /run` command finished, but no app is open/);
  await assert.rejects(waitForApp(front('com.example.app', undefined), 'X', 1), /com\.example\.app\) opened and then closed, so it probably crashed/);
  assert.equal(await waitForApp(fakeDevice('ios'), 'X', 1), undefined);

  const r = await film({ device: { frontApp: async () => { throw new Error('no app is open'); } } });
  assert.equal(r.agent.jobs.length, 0);
  assert.deepEqual(r.notChecked, ['iOS Simulator before video: no app is open']);
});

test('filming: an app stuck on its first screens says so, and is not filmed again', async () => {
  const r = await film({ neverFilms: true, answer: { data: { shown: false, note: 'the app stays on its launch screen' } } });
  assert.deepEqual([r.videos, r.agent.jobs.length], [[], 1]);
  assert.deepEqual(r.notChecked, ['iOS Simulator before video: the app was not ready to film: the app stays on its launch screen']);
});

test('filming: a video that is empty or can\'t be played is filmed again once, then the reason is given', async () => {
  let videos = 0;
  const flaky = await film({ ffmpeg: () => (videos++ ? { stdout: '0, 0, 0\n' } : { code: 183, stderr: 'moov atom not found' }) });
  assert.deepEqual([flaky.videos.length, flaky.agent.jobs.length, flaky.retries], [1, 2, ["the recording can't be played: moov atom not found"]]);

  const broken = await film({ device: { async record(_id, file) { return { async stop() { writeFileSync(file, ''); } }; } } });
  assert.deepEqual([broken.videos.length, broken.agent.jobs.length], [0, 2]);
  assert.deepEqual(broken.notChecked, ['iOS Simulator before video: the recording came out empty']);

  // Saying it showed the problem without a recording proves nothing.
  const none = await film({ neverFilms: true });
  assert.deepEqual([none.agent.jobs.length, none.notChecked], [2, ['iOS Simulator before video: the AI engineer never started the recording']]);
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
  await run('/bin/sh', ['-c', `head -c 2000 '${file}' > '${file}.cut.mp4'`]);
  await assert.rejects(checkVideo(run, `${file}.cut.mp4`), /can't be played: .*moov atom not found/);
});
