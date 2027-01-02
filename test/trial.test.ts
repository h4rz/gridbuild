// The trial build of `gridbuild init`: what it proves, and what happens to gridbuild.json when it fails.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, shutdown } from '../src/exec.ts';
import { defaultAsk, setup, type Answers } from '../src/setup.ts';
import { lockMachine } from '../src/job.ts';
import { defaultStateDir, repoIdentity } from '../src/config.ts';
import { fakeDevice, fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

// A job stopped by Ctrl-C leaves this to the process's own exit.
after(() => shutdown());

/** Runs init on an app built with `androidRun`, with a trial build unless `answers` says otherwise. */
async function init(androidRun: string, o: { opens?: string; problems?: string[]; answers?: Answers; existing?: boolean; busy?: boolean; stop?: boolean } = {}) {
  const repoDir = await fixtureRepo({ 'a.txt': 'committed', '.gitignore': 'secrets.properties\n' });
  writeFileSync(join(repoDir, 'a.txt'), 'not committed');
  writeFileSync(join(repoDir, 'secrets.properties'), 'x');
  const home = process.env.HOME;
  process.env.HOME = tempDir(); // the state folder
  try {
    const stateDir = defaultStateDir(await repoIdentity(repoDir));
    const file = join(repoDir, 'gridbuild.json');
    if (o.existing) writeFileSync(file, JSON.stringify({ proof: { android: { run: androidRun } } }));
    const lines: string[] = [];
    let released = 0;
    const stop = new AbortController();
    const device = { ...fakeDevice('android', o.problems), release: async () => { released = 1; if (o.stop) stop.abort(); }, ...(o.opens ? { frontApp: async () => o.opens } : {}) };
    const other = o.busy ? await lockMachine('`gridbuild once 42` in /code/other-app') : undefined;
    const ready = await setup({
      repoDir, exec: gitAndFakes(() => ({ stdout: '1.0.0' })), terminal: async () => 0, ask: defaultAsk, interactive: false, write: (l) => lines.push(l), platform: 'linux', env: {}, devices: [device], signal: stop.signal,
      answers: o.existing ? { tryBuild: true, install: [] } : { provider: 'claude', platforms: ['android'], androidRun, install: [], tryBuild: true, ...o.answers },
    });
    other?.release();
    const held = existsSync(join(process.env.HOME, '.gridbuild/running')) ? readdirSync(join(process.env.HOME, '.gridbuild/running')).length : 0;
    const worktrees = (await run('git', ['worktree', 'list'], { cwd: repoDir })).stdout.trim().split('\n').length;
    return { ready, held, said: lines.join('\n'), config: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined, released, worktrees, locked: existsSync(join(stateDir, 'gridbuild.lock')) };
  } finally {
    process.env.HOME = home;
  }
}

test('trial: an app seen open in a fresh checkout is reported as working, and its command is written', async () => {
  const command = 'grep -q "^committed" a.txt && [ "$GRIDBUILD_DEVICE_ID" = android-fake-device ] && echo changed > a.txt';
  const r = await init(command, { opens: 'com.shop' });
  assert.equal(r.ready, true, r.said);
  assert.match(r.said, /Android Emulator: works\. It built, installed and opened com\.shop/);
  assert.equal(r.config.proof.android.run, command);
  assert.deepEqual([r.released, r.worktrees, r.locked], [1, 1, false], 'nothing is left behind');
});

test('trial: a failed build shows why and what to change, and writes no gridbuild.json', async () => {
  const r = await init("echo noise; echo 'app: error: secrets.properties is missing' >&2; exit 65", { opens: 'com.shop' });
  assert.equal(r.ready, false);
  assert.equal(r.config, undefined);
  assert.match(r.said, /the build does not work yet\. The app did not build and launch \(exit code 65\)/);
  assert.match(r.said, /\napp: error: secrets\.properties is missing\nWhat to change: secrets\.properties: on this machine, but git ignores it.* --android-run/);
  assert.doesNotMatch(r.said, /noise\n/);
  assert.match(r.said, /gridbuild\.json was not written/);
  assert.deepEqual([r.released, r.worktrees, r.locked], [1, 1, false]);
});

test('trial: a command that succeeds is not enough: the app has to be seen open', async () => {
  const r = await init('true');
  assert.equal(r.ready, false);
  assert.equal(r.config, undefined);
  assert.doesNotMatch(r.said, /works/);
});

test('trial: another app open on the device does not pass for the one that was built, also with a gridbuild.json already there', async () => {
  const command = 'echo cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.shop | cat';
  for (const existing of [false, true]) {
    const r = await init(command, { opens: 'com.android.settings', existing });
    assert.equal(r.ready, false);
    assert.match(r.said, /com\.android\.settings is open, not com\.shop/);
  }
  assert.equal((await init(command, { opens: 'com.shop' })).ready, true);
});

test('trial: it does not build while another job has the machine', async () => {
  const r = await init('true', { opens: 'com.shop', busy: true });
  assert.equal(r.ready, false);
  assert.match(r.said, /The build was not tried: This machine is already running a Gridbuild job: `gridbuild once 42` in \/code\/other-app/);
  assert.deepEqual([r.released, r.worktrees, r.locked], [0, 1, false]);
});

test('trial: on Ctrl-C the machine stays taken until this process is gone, and is given back otherwise', async () => {
  assert.equal((await init('true', { opens: 'com.shop', stop: true })).held, 1);
  assert.equal((await init('true', { opens: 'com.shop' })).held, 0);
});

test('trial: with no device the settings are written, but nothing is called working', async () => {
  const r = await init('true', { opens: 'com.shop', problems: ['No Android virtual devices.'] });
  assert.equal(r.ready, false);
  assert.ok(r.config);
  assert.match(r.said, /Android Emulator: not tried\. No Android virtual devices/);
  assert.match(r.said, /The Android build was not tried/);
});

test('trial: not without asking, and an existing gridbuild.json can be tried without being changed', async () => {
  const off = await init('exit 1', { answers: { tryBuild: false } });
  assert.equal(off.ready, true);
  assert.match(off.said, /Nobody has seen the build work yet/);
  const kept = await init('exit 1', { existing: true });
  assert.equal(kept.ready, false);
  assert.deepEqual(kept.config, { proof: { android: { run: 'exit 1' } } });
  assert.match(kept.said, /Kept your gridbuild\.json\. Change its "run" command/);
});
