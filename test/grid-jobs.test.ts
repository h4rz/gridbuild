// The shared job list, with a fake clock and fake machines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { GridError, jobList, type Claim, type JobListOptions, type Machine, type Work } from '../src/grid/jobs.ts';
import type { Task } from '../src/types.ts';
import { tempDir } from './fakes.ts';

const MIN = 60_000;
const free = { usd: 0, runs: 0, unknown: 0 };
const cost = (usd: number, runs = 1) => ({ usd, runs, unknown: 0 });
const fix = { base: 'a'.repeat(40), commit: 'b'.repeat(40) };
const task = (n: number): Task => ({ id: `github-${n}`, source: 'github', ref: String(n), title: `Bug ${n}`, body: '' });
const machine = (name: string, more: Partial<Machine> = {}): Machine =>
  ({ name, platforms: ['ios', 'android'], agents: ['claude', 'codex'], repos: ['acme/app'], freeMemoryGb: 16, freeDiskGb: 100, ...more });

function setup(o: JobListOptions = {}) {
  const clock = { now: new Date(2026, 5, 10).getTime() };
  const file = join(tempDir(), 'grid.db');
  const open = () => jobList(file, { now: () => clock.now, ...o });
  const jobs = open();
  return {
    jobs, open,
    add: (n: number, more: Partial<Parameters<typeof jobs.add>[0]> = {}) => jobs.add({ repo: 'acme/app', task: task(n), platforms: ['ios'], agent: 'claude', ...more }),
    /** Time passes with the machine in charge on: it looks at its list every minute. */
    pass(minutes: number, each: () => void = () => {}) {
      for (let i = 0; i < minutes; i++) {
        clock.now += MIN;
        jobs.ask(machine('in-charge', { repos: [] }));
        each();
      }
    },
    off(minutes: number) { clock.now += minutes * MIN; },
    clock,
    job: (n: number) => jobs.status().jobs.find((j) => j.task.ref === String(n))!,
  };
}

function got(r: Work | { wait: string }): Work {
  assert.ok('job' in r, `got no job: ${JSON.stringify(r)}`);
  return r;
}
const claim = (name: string, w: Work): Claim => ({ machine: name, job: w.job, attempt: w.attempt });

test('hands each job out once, oldest first, one per machine', () => {
  const g = setup();
  assert.equal(g.add(1), true);
  g.add(2);
  assert.equal(g.add(1), false, 'in the list already');
  const a = got(g.jobs.ask(machine('a')));
  assert.equal(a.job, 'acme/app#1');
  assert.deepEqual(got(g.jobs.ask(machine('a'))), a, 'asking again, as after a lost reply, gives the same job');
  assert.equal(got(g.jobs.ask(machine('b'))).job, 'acme/app#2');
  assert.deepEqual(g.jobs.ask(machine('c')), { wait: 'no job for this machine' });
});

test('picks only a job the machine can run', () => {
  const g = setup();
  g.add(1);
  g.add(2, { platforms: ['android'], agent: 'codex' });
  assert.deepEqual(g.jobs.ask(machine('low', { freeMemoryGb: 1 })), { wait: 'less than 4 GB of memory is free' });
  assert.deepEqual(g.jobs.ask(machine('full', { freeDiskGb: 1 })), { wait: 'less than 10 GB of disk is free' });
  assert.ok('wait' in g.jobs.ask(machine('other', { repos: ['acme/web'] })));
  assert.ok('wait' in g.jobs.ask(machine('linux', { platforms: ['android'], agents: ['claude'] })));
  assert.equal(got(g.jobs.ask(machine('linux', { platforms: ['android'] }))).job, 'acme/app#2');
});

test('a machine that keeps renewing keeps its job; one that stops loses it', () => {
  const g = setup();
  g.add(1);
  const a = got(g.jobs.ask(machine('a')));
  g.pass(60, () => assert.equal(g.jobs.renew(claim('a', a), free), true));
  assert.ok('wait' in g.jobs.ask(machine('b')));
  g.pass(9);
  assert.ok('wait' in g.jobs.ask(machine('b')), 'the claim has not run out');
  g.pass(2);
  const b = got(g.jobs.ask(machine('b')));
  assert.deepEqual([b.job, b.attempt, b.fix], ['acme/app#1', 2, undefined]);
});

test('an old machine that wakes up can change nothing, but its spending counts', () => {
  const g = setup();
  g.add(1);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.renew(a, cost(2));
  g.pass(11);
  const b = got(g.jobs.ask(machine('b')));
  assert.equal(b.spent.usd, 2, 'what the job has spent travels with it');
  assert.equal(g.jobs.renew(a, cost(3, 2), { ...fix, commit: 'c'.repeat(40) }), false);
  assert.equal(g.jobs.ready(a, cost(3, 2), 'c'.repeat(40)), false);
  assert.equal(g.jobs.end(a, cost(3, 2), { state: 'failed' }), false);
  assert.equal(g.job(1).fix, undefined);
  assert.equal(g.job(1).state, 'working');
  assert.equal(g.jobs.status().month.usd, 3);
  // Nor can another machine use the current number.
  assert.equal(g.jobs.renew({ ...claim('b', b), machine: 'a' }, free), false);
});

test('a claim that ran out is still good if nobody took the job', () => {
  const g = setup();
  g.add(1);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.pass(30);
  assert.equal(g.jobs.renew(a, free), true);
  assert.ok('wait' in g.jobs.ask(machine('b')));
});

test('a saved fix moves to the next machine, and only its exact commit can be published', () => {
  const g = setup();
  g.add(1);
  g.add(2);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  const other = claim('b', got(g.jobs.ask(machine('b'))));
  assert.throws(() => g.jobs.ready(a, free, fix.commit), GridError, 'no fix saved yet');
  g.jobs.renew(other, free, fix);
  g.jobs.end(a, free, { state: 'waiting' });
  g.pass(11);
  const c = got(g.jobs.ask(machine('c')));
  assert.deepEqual([c.job, c.fix], ['acme/app#2', fix], 'a job with a fix goes before an older one without');
  assert.throws(() => g.jobs.ready(claim('c', c), free, 'c'.repeat(40)), /proof is for commit/);
  assert.equal(g.jobs.ready(claim('c', c), free, fix.commit), true);
  assert.equal(g.jobs.ready(claim('c', c), free, fix.commit), true, 'sent again after a lost reply');
  assert.equal(g.jobs.ready(other, free, fix.commit), false);
  assert.equal(got(g.jobs.ask(machine('c'))).job, 'acme/app#1', 'the machine is free for the next job');
  g.jobs.published(c.job, { pr: 'https://example.com/pull/1' });
  assert.throws(() => g.jobs.published(c.job, { pr: 'https://example.com/pull/2' }), GridError);
  assert.equal(g.job(2).pr, 'https://example.com/pull/1');
});

test('the list survives a restart, and a restart takes no work away', () => {
  const g = setup();
  g.add(1);
  g.add(2);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.close();
  g.off(120);
  const again = g.open();
  // Another machine asks before the first one had a chance to renew.
  assert.equal(got(again.ask(machine('b'))).job, 'acme/app#2');
  assert.equal(again.renew(a, free), true);
  // That extra time comes once, so a machine that is really gone still loses its job.
  g.off(120);
  assert.ok('wait' in again.ask(machine('c')));
  g.off(120);
  assert.equal(got(again.ask(machine('c'))).attempt, 2);
});

test('a job that keeps taking machines down stops being handed out', () => {
  const g = setup();
  g.add(1);
  for (const name of ['a', 'b', 'c']) {
    const w = got(g.jobs.ask(machine(name)));
    g.pass(1);
    g.jobs.renew(claim(name, w), free);
    g.pass(11);
  }
  assert.ok('wait' in g.jobs.ask(machine('d')));
  assert.equal(g.job(1).state, 'failed');
  g.jobs.unassign('1');
  assert.equal(got(g.jobs.ask(machine('d'))).attempt, 4);
});

test('assign moves a job, and it waits for that machine until it stops', () => {
  const g = setup();
  g.add(41);
  g.add(42);
  g.jobs.ask(machine('b', { freeDiskGb: 0 }));
  g.jobs.assign('#42', 'B');
  const a = got(g.jobs.ask(machine('a')));
  assert.equal(a.job, 'acme/app#41');
  assert.ok('wait' in g.jobs.ask(machine('c')), '42 waits for b');
  assert.equal(got(g.jobs.ask(machine('b'))).job, 'acme/app#42', 'before the older one');
  g.jobs.assign('42', 'b');
  assert.equal(g.job(42).attempts.length, 1, 'already there');
  g.jobs.assign('acme/app#41', 'c');
  assert.equal(g.jobs.renew(claim('a', a), free), false, 'a has to stop');
  assert.equal(got(g.jobs.ask(machine('c'))).attempt, 2);
  g.pass(11);
  assert.equal(got(g.jobs.ask(machine('a'))).job, 'acme/app#41', 'c stopped, so anyone may take it');

  assert.throws(() => g.jobs.assign('42', 'nope'), /No machine called nope/);
  assert.throws(() => g.jobs.assign('7', 'a'), /no job 7/);
  g.jobs.ask(machine('linux', { platforms: ['android'] }));
  assert.throws(() => g.jobs.assign('42', 'linux'), /can't run iOS/);
});

test('unassign gives a job to any free machine; stop ends it', () => {
  const g = setup();
  g.add(1);
  g.jobs.ask(machine('b', { freeDiskGb: 0 }));
  g.jobs.assign('1', 'b');
  g.jobs.unassign('1');
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.stop('1');
  assert.equal(g.jobs.renew(a, free), false);
  g.pass(30);
  assert.ok('wait' in g.jobs.ask(machine('b')));
  assert.equal(g.add(1), false, 'a new look at GitHub does not bring it back');

  g.add(1, { repo: 'acme/web' });
  assert.throws(() => g.jobs.stop('1'), /Say which: acme\/app#1, acme\/web#1/);
  g.jobs.unassign('acme/app#1');
  const b = claim('b', got(g.jobs.ask(machine('b'))));
  g.jobs.renew(b, free, fix);
  g.jobs.ready(b, free, fix.commit);
  assert.throws(() => g.jobs.stop('acme/app#1'), /pull request is being opened/);
});

test('the monthly limit counts every repo, and a resent total counts once', () => {
  const g = setup({ perMonthUsd: 5 });
  g.add(1);
  g.add(2, { repo: 'acme/web' });
  g.add(3);
  const both = { repos: ['acme/app', 'acme/web'] };
  const a = claim('a', got(g.jobs.ask(machine('a', both))));
  const b = claim('b', got(g.jobs.ask(machine('b', both))));
  g.jobs.renew(a, cost(3));
  g.jobs.renew(a, cost(3));
  g.jobs.renew(a, cost(1));
  assert.equal(g.jobs.status().month.usd, 3);
  g.jobs.end(b, cost(2), { state: 'blocked', reason: 'needs a person' });
  assert.deepEqual(g.jobs.ask(machine('b', both)), { wait: 'the monthly limit of $5.00 is reached' });
  g.clock.now = new Date(2026, 6, 2).getTime();
  assert.equal(got(g.jobs.ask(machine('b', both))).job, 'acme/app#3');
});

test('many processes asking at once never get the same job', async () => {
  const file = join(tempDir(), 'grid.db');
  const shared = jobList(file);
  for (let n = 1; n <= 8; n++) shared.add({ repo: 'acme/app', task: task(n), platforms: ['ios'], agent: 'claude' });
  const script = `import { jobList } from ${JSON.stringify(join(import.meta.dirname, '../src/grid/jobs.ts'))};
    process.stdout.write(jobList(process.argv[1]).ask(JSON.parse(process.argv[2])).job);`;
  const jobs = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<string>((done, fail) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', script, file, JSON.stringify(machine(`m${i}`))], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', fail);
    p.on('close', () => done(out));
  })));
  assert.equal(new Set(jobs).size, 8, jobs.join(' '));
  assert.ok(jobs.every((j) => j.startsWith('acme/app#')));
});
