// A whole team with real processes, a real job list and real git: whatever stops in the middle, there is one
// correct pull request at the end. Only GitHub, SSH and the coding agent are pretend (see grid-machine.ts).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Job, JobState } from '../src/grid/jobs.ts';
import { requestSkip } from '../src/needs/jobs.ts';
import { fixtureRepo, gitIn, tempDir } from './fakes.ts';
import { IN_CHARGE, KEY, openList, readLabels, readPrs, VALUE } from './grid-machine.ts';

const running = new Set<ChildProcess>();
after(() => { for (const p of running) p.kill('SIGKILL'); });

async function team(...names: string[]) {
  const world = tempDir('gridbuild-team-');
  const seed = await fixtureRepo({ 'a.txt': 'Helo\n', 'app.ts': `start(process.env.${KEY});\n` });
  await gitIn(world, 'clone', '-q', '--bare', seed, 'origin.git');
  mkdirSync(join(world, 'prs'));
  writeFileSync(join(world, 'labels'), '["gridbuild"]');
  for (const name of names) {
    mkdirSync(join(world, name));
    await gitIn(world, 'clone', '-q', 'origin.git', `${name}/app`);
    for (const [key, value] of [['user.name', 'Gridbuild Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) await gitIn(join(world, name, 'app'), 'config', key, value);
  }
  const jobs = openList(world);
  const read = (file: string) => (existsSync(join(world, file)) ? readFileSync(join(world, file), 'utf8').trim().split('\n') : []);
  const job = (): Job | undefined => jobs.status().jobs[0];
  let output = '';
  const t = {
    world, jobs, job, read,
    start(name: string, ...more: string[]) {
      const p = spawn(process.execPath, [join(import.meta.dirname, 'grid-machine.ts'), 'watch', world, name, ...more], { env: { ...process.env, HOME: join(world, name, 'home') }, stdio: ['ignore', 'pipe', 'pipe'] });
      running.add(p);
      for (const s of [p.stdout, p.stderr]) s.on('data', (x) => { output += `${name}: ${x}`; });
      return {
        /** The power goes: nothing is tidied up, and what it started may live on. */
        kill: () => new Promise<void>((done) => { p.on('exit', () => done()); p.kill('SIGKILL'); }),
        /** The lid closes, and opens again later. */
        sleep: () => p.kill('SIGSTOP'),
        wake: () => p.kill('SIGCONT'),
      };
    },
    /** The app as the fix makes it builds only with a key. */
    needsKey: () => writeFileSync(join(world, 'needs-key'), ''),
    saveKey: (name: string) => execFileSync(process.execPath, [join(import.meta.dirname, 'grid-machine.ts'), 'key', world, name], { env: { ...process.env, HOME: join(world, name, 'home') } }),
    hold: (name: string, step: string) => writeFileSync(join(world, `hold-${name}-${step}`), ''),
    letGo: (name: string, step: string) => rmSync(join(world, `hold-${name}-${step}`)),
    async until(what: string, ok: () => boolean) {
      for (let i = 0; i < 900; i++) {
        if (ok()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      const log = names.map((n) => `${n}:\n${read(`${n}/state/activity.jsonl`).join('\n')}`).join('\n');
      assert.fail(`took too long: ${what}\n${JSON.stringify(job(), null, 1)}\n${output}\n${log}`);
    },
    state: (state: JobState) => t.until(`the job to be ${state}`, () => job()?.state === state),
    /** One pull request, opened once by the machine in charge, for exactly the code `by` wrote, and it stays that way. */
    async onePullRequest(by: string) {
      await t.state('done');
      await t.until('the label to go', () => readLabels(world).join() === 'gridbuild');
      await new Promise((r) => setTimeout(r, 1500));
      const prs = readPrs(world);
      assert.deepEqual(read('opened'), [IN_CHARGE]);
      assert.equal(prs.length, 1);
      assert.equal(job()!.pr, prs[0].url);
      const tip = await gitIn(join(world, 'origin.git'), 'rev-parse', 'gridbuild/github-7');
      assert.deepEqual([tip, tip], [prs[0].commit, job()!.fix!.commit]);
      assert.equal(await gitIn(join(world, 'origin.git'), 'show', `${tip}:a.txt`), `Hello from ${by}`);
      assert.match(prs[0].body, new RegExp(`Fixed on ${by}`));
      assert.equal(await gitIn(join(world, 'origin.git'), 'rev-list', '--count', `main..${tip}`), '1');
    },
  };
  return t;
}

const limit = { timeout: 180_000 };

test('a team of one works: the machine in charge does jobs itself', limit, async () => {
  const t = await team('desk');
  t.start('desk');
  await t.onePullRequest('desk');
  assert.equal(t.job()!.attempts.length, 1);
});

test('a laptop that is closed in the middle of a fix loses the job, and can do nothing when it wakes up', limit, async () => {
  const t = await team('desk', 'laptop', 'studio');
  t.hold('laptop', 'fix');
  t.start('desk', 'no-work');
  const laptop = t.start('laptop');
  await t.until('the laptop to start fixing', () => t.read('fixing').length === 1);
  laptop.sleep();
  t.start('studio');
  await t.state('done');
  // Its AI engineer finishes, and it goes on as if nothing happened.
  t.letGo('laptop', 'fix');
  laptop.wake();
  await t.until('the laptop to notice', () => t.read('laptop/state/activity.jsonl').some((l) => l.includes('job.lost')));
  await t.onePullRequest('studio');
  assert.deepEqual(t.job()!.attempts.map((a) => a.machine), ['laptop', 'studio']);
});

test('a worker killed in the middle of a fix is replaced, and starts nothing of its own when it is back', limit, async () => {
  const t = await team('desk', 'laptop', 'studio');
  t.hold('laptop', 'fix');
  t.start('desk', 'no-work');
  const laptop = t.start('laptop');
  await t.until('the laptop to start fixing', () => t.read('fixing').length === 1);
  await laptop.kill();
  t.start('studio');
  await t.state('done');
  t.letGo('laptop', 'fix');
  t.start('laptop');
  await t.until('the laptop to settle its old task', () => t.read('laptop/state/queue.json').some((l) => /"state": "(failed|done)"/.test(l)));
  await t.onePullRequest('studio');
  assert.deepEqual(t.read('fixing'), ['laptop', 'studio']);
});

test('a worker killed after the fix is committed: the next one tests that same fix again, and nobody fixes it twice', limit, async () => {
  const t = await team('desk', 'laptop', 'studio');
  t.hold('laptop', 'test');
  t.start('desk', 'no-work');
  const laptop = t.start('laptop');
  await t.until('the laptop to test its fix', () => t.read('tested').length === 1 && !!t.job()?.fix);
  await laptop.kill();
  t.start('studio');
  await t.onePullRequest('laptop');
  assert.deepEqual(t.read('fixing'), ['laptop']);
  assert.ok(t.read('tested').includes('studio'));
  // What the first one spent came along.
  assert.equal(t.job()!.spent.find((s) => s.machine === 'laptop')!.usd, 1);
});

test('a worker that is back before its time runs out goes on with the same attempt', limit, async () => {
  const t = await team('desk', 'laptop');
  t.hold('laptop', 'test');
  t.start('desk', 'no-work');
  const laptop = t.start('laptop');
  await t.until('the laptop to test its fix', () => t.read('tested').length === 1);
  await laptop.kill();
  t.letGo('laptop', 'test');
  t.start('laptop');
  await t.onePullRequest('laptop');
  assert.equal(t.job()!.attempts.length, 1);
  assert.deepEqual(t.read('fixing'), ['laptop']);
});

test('the machine in charge restarts while a helper fixes, and the helper never stops', limit, async () => {
  const t = await team('desk', 'laptop');
  t.hold('laptop', 'fix');
  const desk = t.start('desk', 'no-work');
  t.start('laptop');
  await t.until('the laptop to start fixing', () => t.read('fixing').length === 1);
  await desk.kill();
  t.letGo('laptop', 'fix');
  await t.state('publishing');
  t.start('desk', 'no-work');
  await t.onePullRequest('laptop');
  assert.equal(t.job()!.attempts.length, 1);
});

test('the machine in charge dies between pushing and opening the pull request, and opens one when it is back', limit, async () => {
  const t = await team('desk');
  t.hold('desk', 'open-pr');
  const desk = t.start('desk');
  await t.state('publishing');
  await t.until('the branch to be pushed', () => existsSync(join(t.world, 'origin.git/refs/heads/gridbuild/github-7')));
  await desk.kill();
  t.letGo('desk', 'open-pr');
  t.start('desk');
  await t.onePullRequest('desk');
  assert.deepEqual(t.read('fixing'), ['desk']);
});

test('a job a person stops ends on its machine, and comes back when they say so', limit, async () => {
  const t = await team('desk', 'laptop');
  t.hold('laptop', 'fix');
  t.start('desk', 'no-work');
  t.start('laptop');
  await t.until('the laptop to start fixing', () => t.read('fixing').length === 1);
  t.jobs.stop('7');
  await t.until('the laptop to stop', () => t.read('laptop/state/activity.jsonl').some((l) => l.includes('job.lost')));
  t.letGo('laptop', 'fix');
  assert.equal(t.job()!.state, 'stopped');
  t.jobs.assign('7', 'laptop');
  await t.onePullRequest('laptop');
  assert.ok(existsSync(join(t.world, 'laptop/state/worktrees/github-7-old-1/a.txt')), 'the half-done fix is kept');
});

test('a job that stops for a key goes on by itself on the machine that has it, from the same fix', limit, async () => {
  const t = await team('desk', 'laptop', 'studio');
  t.needsKey();
  t.start('desk', 'no-work');
  t.start('laptop');
  await t.state('blocked');
  assert.equal(t.job()!.reason, 'needs a key');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(t.job()!.attempts.length, 1, 'nobody has the key, so nobody tries again');
  t.saveKey('studio');
  t.start('studio');
  await t.onePullRequest('laptop');
  assert.deepEqual(t.job()!.attempts.map((a) => a.machine), ['laptop', 'studio']);
  assert.deepEqual(t.read('fixing'), ['laptop'], 'the fix was made once');
  await t.until('the laptop to stop waiting for the key', () => t.read('laptop/state/queue.json').some((l) => /"state": "failed"/.test(l)));
  const messages = t.read('messages').join('\n');
  assert.ok(messages.includes('needs a key') && messages.includes('keysFor'));
  assert.ok(!messages.includes(KEY) && !messages.includes(VALUE), 'never the name or the value');
});

test('a job that stops for a key goes on by itself where it stopped, once the key is there', limit, async () => {
  const t = await team('desk', 'laptop', 'studio');
  t.needsKey();
  t.start('desk', 'no-work');
  t.start('laptop');
  await t.state('blocked');
  t.start('studio');
  t.saveKey('laptop');
  await t.onePullRequest('laptop');
  assert.deepEqual(t.job()!.attempts.map((a) => a.machine), ['laptop']);
  assert.deepEqual(t.read('fixing'), ['laptop']);
});

test('a job told to go on without its key finishes where it stopped, and says what it didn\'t check', limit, async () => {
  const t = await team('desk', 'laptop');
  t.needsKey();
  t.start('desk', 'no-work');
  t.start('laptop');
  await t.state('blocked');
  await requestSkip(join(t.world, 'laptop/state'), 'github-7');
  await t.onePullRequest('laptop');
  assert.equal(t.job()!.attempts.length, 1);
  const { body } = readPrs(t.world)[0];
  assert.match(body, /NOT CHECKED/);
  assert.ok(!body.includes(KEY));
});
