// The shared job list, with a fake clock and fake machines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { GridError, jobList, teamSpend, type Claim, type JobList, type Machine, type Work } from '../src/grid/jobs.ts';
import { keyMark } from '../src/app-keys.ts';
import type { Task } from '../src/types.ts';
import { tempDir } from './fakes.ts';

const MIN = 60_000;
const free = { usd: 0, runs: 0, unknown: 0 };
const cost = (usd: number, runs = 1) => ({ usd, runs, unknown: 0 });
const fix = { base: 'a'.repeat(40), commit: 'b'.repeat(40), bundle: 'Zml4' };
const pr = { title: 'Fix it', body: 'Fixed.', draft: false, labels: [] };
const task = (n: number): Task => ({ id: `github-${n}`, source: 'github', ref: String(n), title: `Bug ${n}`, body: '' });
const machine = (name: string, more: Partial<Machine> = {}): Machine =>
  ({ name, platforms: ['ios', 'android'], agents: ['claude', 'codex'], repos: ['acme/app'], freeMemoryGb: 16, freeDiskGb: 100, month: '2026-06', spent: free, ...more });

function setup() {
  const clock = { now: new Date(2026, 5, 10).getTime() };
  const file = join(tempDir(), 'grid.db');
  const open = () => jobList(file, { now: () => clock.now });
  const jobs = open();
  const tend = (list: JobList = jobs) => { for (const repo of ['acme/app', 'acme/web']) list.tend(repo, {}); };
  tend();
  return {
    jobs, open, tend,
    add: (n: number, more: Partial<Parameters<typeof jobs.add>[0]> = {}) => jobs.add({ repo: 'acme/app', task: task(n), platforms: ['ios'], agent: 'claude', ...more }),
    /** Time passes with the machine in charge on: it looks at its list every minute. */
    pass(minutes: number, each: () => void = () => {}) {
      for (let i = 0; i < minutes; i++) {
        clock.now += MIN;
        tend();
        each();
      }
    },
    off(minutes: number) { clock.now += minutes * MIN; },
    clock,
    job: (n: number) => jobs.status().jobs.find((j) => j.task.ref === String(n))!,
  };
}

const want = (n: number) => ({ repo: 'acme/app', task: task(n), platforms: ['ios' as const], agent: 'claude' as const });

function got(r: ReturnType<JobList['ask']>): Work {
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
  assert.equal(b.spentElsewhere.usd, 2, 'what the job has spent travels with it');
  assert.equal(g.jobs.renew(a, cost(3, 2), { ...fix, commit: 'c'.repeat(40) }), false);
  assert.equal(g.jobs.ready(a, cost(3, 2), fix, pr), false);
  assert.equal(g.jobs.end(a, cost(3, 2), { state: 'failed' }), false);
  assert.equal(g.job(1).fix, undefined);
  assert.equal(g.job(1).state, 'working');
  assert.equal(g.job(1).spent.find((x) => x.machine === 'a')!.usd, 3);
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

test('a saved fix moves to the next machine, and exactly the commit that was proved is published', () => {
  const g = setup();
  g.add(1);
  g.add(2);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  const other = claim('b', got(g.jobs.ask(machine('b'))));
  g.jobs.renew(other, free, fix);
  g.jobs.end(a, free, { state: 'waiting' });
  g.pass(11);
  const c = got(g.jobs.ask(machine('c')));
  assert.deepEqual([c.job, c.fix], ['acme/app#2', fix], 'a job with a fix goes before an older one without');
  const proved = { ...fix, commit: 'd'.repeat(40) };
  assert.equal(g.jobs.ready(claim('c', c), free, proved, pr), true);
  assert.equal(g.jobs.ready(claim('c', c), free, proved, pr), true, 'sent again after a lost reply');
  assert.equal(g.jobs.ready(other, free, fix, pr), false);
  assert.deepEqual(g.jobs.unpublished('acme/app').map((x) => [x.attempt, x.fix, x.pr]), [[2, proved, pr]]);
  assert.equal(got(g.jobs.ask(machine('c'))).job, 'acme/app#1', 'the machine is free for the next job');
  assert.throws(() => g.jobs.published(c.job, 1, { error: 'late' }), GridError, 'an older attempt');
  g.jobs.published(c.job, 2, { pr: 'https://example.com/pull/1' });
  assert.throws(() => g.jobs.published(c.job, 2, { pr: 'https://example.com/pull/2' }), GridError);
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
  assert.match((again.ask(machine('b')) as { wait: string }).wait, /isn't running for acme\/app on the machine in charge/);
  g.tend(again);
  // Another machine asks before the first one had a chance to renew.
  assert.equal(got(again.ask(machine('b'))).job, 'acme/app#2');
  assert.equal(again.renew(a, free), true);
  // That extra time comes once, so a machine that is really gone still loses its job.
  g.off(120);
  g.tend(again);
  assert.ok('wait' in again.ask(machine('c')));
  g.off(120);
  g.tend(again);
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
  g.jobs.ask(machine('b'), { look: true });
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
  g.jobs.ask(machine('b'), { look: true });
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
  g.jobs.ready(b, free, fix, pr);
  assert.throws(() => g.jobs.stop('acme/app#1'), /pull request is being opened/);
});

test('what a machine spent is counted once: in the job, and in its month until it says itself', () => {
  const g = setup();
  g.add(1);
  const a = claim('a', got(g.jobs.ask(machine('a', { spent: cost(10) }))));
  for (const usd of [3, 3, 1]) g.jobs.renew(a, cost(usd));
  assert.equal(g.job(1).spent[0].usd, 3);
  g.jobs.ask(machine('b', { spent: cost(4) }));
  assert.equal(teamSpend(g.jobs.status().machines, '2026-06').usd, 17);
  g.jobs.ask(machine('a', { spent: cost(13) }));
  assert.equal(teamSpend(g.jobs.status().machines, '2026-06').usd, 17);
  assert.equal(teamSpend(g.jobs.status().machines, '2026-07').usd, 0);
});

test('no job starts while the repo is on hold, has enough pull requests coming, or nobody looks after it', () => {
  const g = setup();
  g.add(1);
  g.add(2);
  g.jobs.tend('acme/app', { perMonthUsd: 5 });
  assert.match((g.jobs.ask(machine('a', { spent: cost(6) })) as { wait: string }).wait, /has spent \$6\.00/, 'with what it says right now');
  g.jobs.tend('acme/app', { room: 1 });
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  assert.match((g.jobs.ask(machine('b')) as { wait: string }).wait, /maxOpenPrs/);
  g.jobs.tend('acme/app', { only: 'acme/app#9' });
  assert.match((g.jobs.ask(machine('b')) as { wait: string }).wait, /isn't running/);
  assert.equal(g.jobs.renew(a, free), true, 'work that started goes on');
  g.jobs.tend('acme/app', {});
  g.off(4);
  assert.throws(() => g.jobs.ask(machine('b'), { job: want(2) }), /isn't running for acme\/app/);
});

test('a look takes nothing, and asking for one job gets that one or the reason', () => {
  const g = setup();
  g.add(1);
  g.add(2);
  assert.deepEqual(g.jobs.ask(machine('a'), { look: true }), { ready: true });
  assert.equal(g.job(1).state, 'waiting');
  assert.equal(got(g.jobs.ask(machine('a'), { job: want(2) })).job, 'acme/app#2');
  assert.throws(() => g.jobs.ask(machine('b'), { job: want(2) }), /a is working on it/);
  assert.throws(() => g.jobs.ask(machine('linux', { platforms: [] }), { job: want(1) }), /can't run iOS/);
  assert.throws(() => g.jobs.ask(machine('b', { platforms: [] }), { job: want(3) }), GridError);
  assert.equal(g.jobs.status().jobs.length, 2, 'refused, so it is not left in the list');
  g.jobs.stop('1');
  assert.throws(() => g.jobs.ask(machine('b'), { job: want(1) }), /a person stopped it/);
  g.jobs.assign('1', 'a');
  assert.throws(() => g.jobs.ask(machine('b'), { job: want(1) }), /given to a/);
});

test('a job that waits for a person goes on as the same attempt, unless it moved meanwhile', () => {
  const g = setup();
  g.add(1);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.end(a, free, { state: 'blocked', reason: 'plan' });
  assert.equal(got(g.jobs.resume(a, free)).attempt, 1);
  g.jobs.end(a, free, { state: 'blocked', reason: 'plan' });
  g.jobs.tend('acme/app', { hold: 'the limit' });
  assert.deepEqual(g.jobs.resume(a, free), { wait: 'the limit' });
  g.tend();
  g.add(2);
  g.jobs.ask(machine('a'));
  assert.deepEqual(g.jobs.resume(a, free), { wait: 'a has acme/app#2' });
  g.jobs.unassign('1');
  assert.ok('wait' in g.jobs.resume(a, free));
});

test('a label that goes takes its job out of the list, but never its attempts, fix and spending', () => {
  const g = setup();
  for (const n of [1, 2]) g.add(n, { labelled: true });
  g.add(3);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.renew(a, cost(2), fix);
  g.jobs.unassign('1');
  for (const n of [1, 2, 3]) g.jobs.seen(g.job(n), undefined);
  assert.deepEqual(g.jobs.status().jobs.map((j) => [j.id, j.state]), [['acme/app#1', 'stopped'], ['acme/app#3', 'waiting']]);
  assert.equal(g.jobs.seen(g.job(1), ['gridbuild']), true, 'the label is back');
  assert.equal(g.jobs.ready(a, free, fix, pr), false);
  const b = got(g.jobs.ask(machine('b')));
  assert.deepEqual([b.attempt, b.fix, b.spentElsewhere.usd], [2, fix, 2]);
});

test('what GitHub said before a job changed does nothing', () => {
  const g = setup();
  g.add(1, { labelled: true });
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.end(a, free, { state: 'failed' });
  g.jobs.setLabel('acme/app#1', 'gridbuild-failed');
  const before = g.job(1);
  g.jobs.stop('1');
  assert.equal(g.jobs.seen(before, ['gridbuild']), false);
  assert.equal(g.jobs.seen(g.job(1), ['gridbuild']), false, 'and a job a person stopped stays stopped');
  assert.equal(g.job(1).state, 'stopped');
});

test('many processes asking at once never get the same job', async () => {
  const file = join(tempDir(), 'grid.db');
  const shared = jobList(file);
  shared.tend('acme/app', {});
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

test('a job that stopped for a key goes to a machine that has it, and the others stay as they are', () => {
  const g = setup();
  for (const n of [1, 2, 3, 4]) g.add(n);
  const mark = keyMark('EXPO_PUBLIC_MAPS_KEY');
  const needsKey = (w: Work) => g.jobs.end(claim('a', w), free, { state: 'blocked', reason: 'needs a key', needsKey: mark });
  const withKey = (name: string, opened = 'monday') => machine(name, { keysFor: { stops: [mark.salt], opened } });
  const nothing = { wait: 'no job for this machine' };
  needsKey(got(g.jobs.ask(machine('a'))));
  const second = got(g.jobs.ask(machine('a')));
  assert.equal(second.job, 'acme/app#2', 'the app\'s other jobs go on meanwhile');
  needsKey(second);
  g.jobs.stop('2');
  g.jobs.assign('3', 'a');
  needsKey(got(g.jobs.ask(machine('a'))));
  g.jobs.end(claim('a', got(g.jobs.ask(machine('a')))), free, { state: 'blocked', reason: 'a plan to approve' });
  assert.deepEqual([1, 2, 3, 4].map((n) => [g.job(n).state, !!g.job(n).needsKey]), [['blocked', true], ['stopped', false], ['blocked', true], ['blocked', false]]);

  assert.deepEqual(g.jobs.ask(machine('b')), nothing, 'it has no key');
  assert.deepEqual(g.jobs.ask(withKey('b'), { look: true }), { ready: true });
  assert.equal(g.job(1).state, 'blocked', 'looking changes nothing');
  const w = got(g.jobs.ask(withKey('b')));
  assert.deepEqual([w.job, w.attempt], ['acme/app#1', 2]);
  assert.deepEqual(g.jobs.ask(withKey('c')), nothing, 'being worked on, stopped by a person, given to another machine, or blocked for something else');

  // GitHub was out of reach before it began: it still needs the key, so a machine without it can't take it.
  g.jobs.end(claim('b', w), free, { state: 'waiting' });
  assert.deepEqual([g.job(1).state, g.jobs.ask(machine('c'))], ['blocked', nothing]);
  Object.assign(w, got(g.jobs.ask(withKey('b'))));

  // Its key was wrong: not again until the app opened there with another one.
  g.jobs.end(claim('b', w), free, { state: 'blocked', reason: 'needs a key', needsKey: { ...mark, opened: 'monday' } });
  assert.deepEqual(g.jobs.ask(withKey('b')), nothing);
  assert.equal(got(g.jobs.ask(withKey('b', 'tuesday'))).job, 'acme/app#1');
});

test('a machine that took a job for its key and stopped answering is replaced only by one that has that key too', () => {
  const g = setup();
  g.add(1);
  g.jobs.end(claim('a', got(g.jobs.ask(machine('a')))), free, { state: 'blocked', reason: 'needs a key', needsKey: keyMark('EXPO_PUBLIC_MAPS_KEY') });
  const keysFor = { stops: [g.job(1).needsKey!.salt], opened: 'monday' };
  got(g.jobs.ask(machine('b', { keysFor })));
  g.pass(25);
  assert.deepEqual(g.jobs.ask(machine('c')), { wait: 'no job for this machine' });
  assert.equal(got(g.jobs.ask(machine('d', { keysFor }))).attempt, 3);
  g.pass(25);
  assert.deepEqual(g.jobs.ask(machine('c')), { wait: 'no job for this machine' });
});

test('what the AI engineer wrote goes only to the machine that works on the job, and a key saved later is taken out of it', () => {
  const g = setup();
  g.add(1);
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  const told = { changed: 'Sends made-up-late-key', regression: { file: 'a.test.ts', name: 'works with made-up-late-key' } };
  g.jobs.renew(a, free, { ...fix, summary: told });
  g.jobs.end(a, free, { state: 'failed', reason: 'made-up-late-key was refused' });
  g.jobs.hide((t) => t.replaceAll('made-up-late-key', '[redacted]'), '');
  for (const reply of [g.jobs.status(), g.jobs.assign('1', 'a'), g.jobs.stop('1'), g.jobs.unassign('1')]) assert.ok(!/made-up|Sends|a\.test\.ts/.test(JSON.stringify(reply)));
  assert.deepEqual(got(g.jobs.ask(machine('a'))).fix?.summary, { changed: 'Sends [redacted]', regression: { file: 'a.test.ts', name: 'works with [redacted]' } });
});

test('what a machine says late is shown to nobody until it was searched for the keys saved since', () => {
  const list = jobList(join(tempDir(), 'grid.db'), { keyStamp: () => 'today' });
  list.add({ ...want(1), task: { ...task(1), title: 'Broken with made-up-late-key' } });
  list.tend('acme/app', {});
  const clean = () => list.hide((t) => t.replaceAll('made-up-late-key', '[redacted]'), 'today');
  const job = () => list.status().jobs[0];
  assert.equal(job().task.title, 'Issue 1');
  clean();
  assert.equal(job().task.title, 'Broken with [redacted]');
  const a = claim('a', got(list.ask(machine('a'))));
  list.end(a, free, { state: 'failed', reason: 'made-up-late-key was refused' });
  assert.match(job().reason!, /machine in charge says why/);
  assert.ok(!JSON.stringify([list.status(), list.stop('1')]).includes('made-up'));
  clean();
  assert.ok(!JSON.stringify(list.status()).includes('made-up'));
  list.close();
});

test('a machine that leaves a job it has the key for, to do another one, leaves it for one that has the key', () => {
  const g = setup();
  for (const n of [7, 8, 9]) g.add(n);
  const needsKey = keyMark('EXPO_PUBLIC_MAPS_KEY');
  g.jobs.end(claim('a', got(g.jobs.ask(machine('a')))), free, { state: 'blocked', reason: 'needs a key', needsKey });
  g.jobs.assign('8', 'a');
  const withKey = machine('b', { keysFor: { stops: [needsKey.salt], opened: 'monday' } });
  assert.equal(got(g.jobs.ask(withKey)).job, 'acme/app#7');
  assert.equal(got(g.jobs.ask(withKey, { job: want(9) })).job, 'acme/app#9');
  assert.deepEqual([g.job(7).state, g.job(7).reason, g.job(7).needsKey], ['blocked', 'needs a key', needsKey]);
});

test('a machine that comes back gets its saved fix only once it was searched for the keys saved since, and keeps its claim', () => {
  let stamp = '';
  const list = jobList(join(tempDir(), 'grid.db'), { keyStamp: () => stamp });
  list.add(want(1));
  list.tend('acme/app', {});
  const a = claim('a', got(list.ask(machine('a'))));
  list.renew(a, free, fix);
  stamp = 'a key was saved';
  for (const o of [{}, { job: want(1) }]) assert.match((list.ask(machine('a'), o) as { wait: string }).wait, /first searches/);
  assert.equal(list.status().jobs[0].state, 'working');
  list.hide((t) => t, stamp);
  list.searchedFix(a.job, fix.commit, stamp, false);
  const w = got(list.ask(machine('a')));
  assert.deepEqual([w.attempt, w.fix?.bundle], [1, fix.bundle]);

  // Why its pull request couldn't be opened is searched too.
  list.ready(a, free, fix, pr);
  list.hide((t) => t, stamp);
  list.published(a.job, 1, { error: 'made-up-late-key was refused' });
  assert.ok(!JSON.stringify(list.status()).includes('made-up'));
  list.close();
});

test('asked for by number, a job that needs a key goes only to a machine that has the key of its last stop, or that a person chose', () => {
  const g = setup();
  g.add(7);
  const needs = (w: Work, name: string) => {
    const needsKey = keyMark(name);
    g.jobs.end(claim(w === first ? 'a' : 'b', w), free, { state: 'blocked', reason: 'needs a key', needsKey });
    return machine('b', { keysFor: { stops: [needsKey.salt], opened: 'monday' } });
  };
  const first = got(g.jobs.ask(machine('a')));
  const withKey = needs(first, 'EXPO_PUBLIC_MAPS_KEY');
  assert.throws(() => g.jobs.ask(machine('c'), { job: want(7) }), /needs a key, .*gridbuild assign 7 c/);
  assert.ok(g.job(7).needsKey, 'a refusal changes nothing');
  const second = got(g.jobs.ask(withKey, { job: want(7) }));
  assert.ok(g.job(7).neededKey, 'it still needs the key');
  needs(second, 'EXPO_PUBLIC_SHOP_KEY');
  assert.deepEqual(g.jobs.ask({ ...withKey, name: 'd' }), { wait: 'no job for this machine' }, 'a late answer about the key before');
  g.jobs.ask(machine('c'));
  g.jobs.assign('7', 'c');
  assert.equal(got(g.jobs.ask(machine('c'), { job: want(7) })).attempt, 3);
});

test('a job given to a machine and started there by number is still only for that machine when it stops for a key', () => {
  const g = setup();
  g.add(7);
  for (const n of ['a', 'b']) assert.ok(g.jobs.ask(machine(n), { look: true }));
  g.jobs.assign('7', 'a');
  const needsKey = keyMark('EXPO_PUBLIC_MAPS_KEY');
  g.jobs.end(claim('a', got(g.jobs.ask(machine('a'), { job: want(7) }))), free, { state: 'blocked', reason: 'needs a key', needsKey });
  const keysFor = { stops: [needsKey.salt], opened: 'monday' };
  assert.deepEqual(g.jobs.ask(machine('b', { keysFor })), { wait: 'no job for this machine' });
  assert.equal(got(g.jobs.ask(machine('a', { keysFor }))).attempt, 2);
});

test('a machine that lost the key while it was off gives its job back, and one that goes on without it keeps it', () => {
  const g = setup();
  g.add(7);
  const needsKey = { ...keyMark('EXPO_PUBLIC_MAPS_KEY'), opened: 'monday' };
  const a = claim('a', got(g.jobs.ask(machine('a'))));
  g.jobs.end(a, free, { state: 'blocked', reason: 'needs a key', needsKey });
  got(g.jobs.resume(a, free));
  const keysFor = { stops: [needsKey.salt], opened: 'monday' };
  assert.equal(got(g.jobs.ask(machine('a', { keysFor }))).attempt, 1, 'it may go on, also with what it had opened when it stopped');
  assert.deepEqual(g.jobs.ask(machine('a')), { wait: 'no job for this machine' });
  assert.deepEqual([g.job(7).state, !!g.job(7).needsKey], ['blocked', true]);

  // Also when a person asks for a job by number there: another machine can take it at once.
  for (const n of [7, 8]) {
    got(g.jobs.ask(machine('b', { keysFor }), { job: want(7) }));
    assert.match((g.jobs.ask(machine('b', { platforms: ['ios'] }), { job: { ...want(n), platforms: n === 8 ? ['android'] : ['ios'] } }) as { wait: string }).wait, n === 7 ? /needs a key/ : /can't run Android/);
    assert.deepEqual([g.jobs.status().jobs.length, g.job(7).state], [1, 'blocked']);
  }
});

test('a job that stopped for a key doesn\'t go on once its issue lost the label', () => {
  const g = setup();
  g.add(1, { labelled: true });
  g.jobs.end(claim('a', got(g.jobs.ask(machine('a')))), free, { state: 'blocked', reason: 'needs a key', needsKey: keyMark('EXPO_PUBLIC_MAPS_KEY') });
  const { salt } = g.job(1).needsKey!;
  g.jobs.seen(g.job(1), undefined);
  assert.equal(g.job(1).state, 'stopped');
  assert.deepEqual(g.jobs.ask(machine('b', { keysFor: { stops: [salt], opened: 'monday' } })), { wait: 'no job for this machine' });
  assert.equal(g.jobs.seen(g.job(1), ['gridbuild']), true);
  assert.equal(g.job(1).state, 'waiting');
});
