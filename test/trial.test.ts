// The trial build of `gridbuild init`: what it proves, and what happens to gridbuild.json when it fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../src/exec.ts';
import { appFinder } from '../src/find-app.ts';
import { defaultAsk, setup, type Answers } from '../src/setup.ts';
import { defaultStateDir, repoIdentity } from '../src/config.ts';
import { fakeDevice, fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

/** Runs init on an app built with `androidRun`, with a trial build unless `answers` says otherwise. */
async function init(androidRun: string, o: { opens?: string; problems?: string[]; answers?: Answers; existing?: boolean } = {}) {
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
    const device = { ...fakeDevice('android', o.problems), release: async () => { released++; }, ...(o.opens ? { frontApp: async () => o.opens } : {}) };
    const ready = await setup({
      repoDir, exec: gitAndFakes(() => ({ stdout: '1.0.0' })), terminal: async () => 0, ask: defaultAsk, interactive: false, write: (l) => lines.push(l), platform: 'linux', env: {}, devices: [device],
      answers: o.existing ? { tryBuild: true, install: [] } : { provider: 'claude', platforms: ['android'], androidRun, install: [], tryBuild: true, ...o.answers },
    });
    const worktrees = (await run('git', ['worktree', 'list'], { cwd: repoDir })).stdout.trim().split('\n').length;
    return { ready, said: lines.join('\n'), config: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined, released, worktrees, locked: existsSync(join(stateDir, 'gridbuild.lock')) };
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

test('trial: another app open on the device does not pass for the one that was built', async () => {
  const repoDir = await fixtureRepo({ gradlew: '', 'app/AndroidManifest.xml': '' });
  const home = process.env.HOME;
  process.env.HOME = tempDir();
  try {
    const lines: string[] = [];
    const exec = gitAndFakes((cmd) => ({ stdout: cmd === './gradlew' ? 'GRIDBUILD-APP :app debug true com.shop\n' : '1.0.0' }));
    const finder = await appFinder({ exec, repoDir });
    const [app] = (await finder.find('android', true)).apps;
    app.run = 'true';
    const ready = await setup({
      repoDir, exec, finder, terminal: async () => 0, ask: defaultAsk, interactive: false, write: (l) => lines.push(l), platform: 'linux', env: {},
      devices: [{ ...fakeDevice('android'), frontApp: async () => 'com.android.settings' }], answers: { provider: 'claude', platforms: ['android'], install: [], tryBuild: true },
    });
    assert.equal(ready, false);
    assert.match(lines.join('\n'), /com\.android\.settings is open, not com\.shop/);
  } finally {
    process.env.HOME = home;
  }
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
