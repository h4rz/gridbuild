// The messages between machines, over a pretend SSH connection that can drop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GridError, jobList, type JobList, type Work } from '../src/grid/jobs.ts';
import { answer, keepClaim, localGrid, sshGrid, Unreachable } from '../src/grid/messages.ts';
import { fakeExec, tempDir } from './fakes.ts';

const free = { usd: 0, runs: 0, unknown: 0 };
const fix = { base: 'a'.repeat(40), commit: 'b'.repeat(40), bundle: 'Zml4' };
const pr = { title: 'Fix it', body: 'Fixed.', draft: false, labels: ['ai-assisted'] };
const able = { platforms: ['ios' as const], agents: ['claude' as const], repos: ['acme/app'], freeMemoryGb: 16, freeDiskGb: 100, month: '2026-06', spent: free };

function setup() {
  const jobs = jobList(join(tempDir(), 'grid.db'));
  jobs.tend('acme/app', {});
  jobs.add({ repo: 'acme/app', task: { id: 'github-42', source: 'github', ref: '42', title: 'Crash', body: 'It’s “broken”\n$(rm -rf /)' }, platforms: ['ios'], agent: 'claude' });
  /** 'lost-reply': the message arrives, but the answer doesn't. */
  const line = { state: 'up' as 'up' | 'down' | 'lost-reply' };
  const connect = (name: string) => {
    const exec = fakeExec((cmd, _args, opts) => {
      assert.equal(cmd, 'ssh');
      if (line.state === 'down') return { code: 255, stderr: 'ssh: connect to host desk port 22: Operation timed out\n' };
      const out = answer(jobs, name, opts.input ?? '');
      return line.state === 'lost-reply' ? { code: 255, stderr: 'Connection reset\n' } : { stdout: `Welcome to desk!\n${out}` };
    });
    return { exec, grid: sshGrid(exec, { host: 'desk', args: ['-T'] }) };
  };
  return { jobs, line, connect };
}

const spentBy = (jobs: JobList) => jobs.status().jobs[0].spent[0]?.usd;

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ok(), 'took too long');
};

test('a job goes from the list to a finished fix over SSH', async () => {
  const { jobs, connect } = setup();
  const { exec, grid } = connect('laptop');
  const work = (await grid('ask', able)) as Work;
  assert.equal(work.task.body, 'It’s “broken”\n$(rm -rf /)');
  const claim = { job: work.job, attempt: work.attempt };
  assert.equal(await grid('renew', { ...claim, spent: free, fix }), true);
  assert.equal(await grid('ready', { ...claim, spent: free, fix, pr }), true);
  assert.equal(jobs.status().jobs[0].state, 'publishing');
  assert.deepEqual(jobs.unpublished('acme/app')[0].pr, pr);
  // What people and the AI wrote goes in on stdin, never on the command line.
  for (const c of exec.calls) assert.deepEqual(c.args.slice(-3), ['--', 'desk', 'grid']);
});

test('any machine can assign, unassign, stop and see the list; a refusal says why', async () => {
  const { jobs, connect } = setup();
  const { grid } = connect('laptop');
  const desk = localGrid(jobs, 'desk');
  await desk('ask', { ...able, look: true });
  assert.equal((await grid('assign', { job: '42', to: 'desk' })).only, 'desk');
  assert.equal((await grid('unassign', { job: '42' })).only, undefined);
  assert.equal((await desk('stop', { job: '42' })).state, 'stopped');
  assert.deepEqual((await grid('status', {})).machines.map((m) => m.name), ['desk']);
  await assert.rejects(grid('stop', { job: '7' }), (e) => e instanceof GridError && /no job 7/.test(e.message));
});

test('a lost reply loses no job', async () => {
  const { line, connect } = setup();
  const { grid } = connect('laptop');
  line.state = 'lost-reply';
  await assert.rejects(grid('ask', able), (e) => e instanceof Unreachable && /Connection reset/.test(e.message));
  line.state = 'up';
  assert.equal(((await grid('ask', able)) as Work).attempt, 1);
});

test('a machine can only speak for itself, and a bad message changes nothing', () => {
  const { jobs } = setup();
  const say = (m: unknown, from = 'laptop') => answer(jobs, from, typeof m === 'string' ? m : JSON.stringify({ v: 2, ...(m as object) }));
  assert.match(say({ type: 'ask', body: { ...able, name: 'desk' } }), /"attempt":1/);
  assert.deepEqual(jobs.status().machines.map((m) => m.name), ['laptop']);
  const claim = { job: 'acme/app#42', attempt: 1, spent: free };
  const before = JSON.stringify(jobs.status().jobs);
  assert.match(say({ type: 'ready', body: { ...claim, pr, fix: { ...fix, commit: '--upload-pack=x' } } }), /"ok":false.*Not a valid message: fix\.commit/);
  assert.match(say({ type: 'renew', body: { ...claim, spent: { usd: -5, runs: 0, unknown: 0 } } }), /spent\.usd/);
  assert.match(say({ type: 'published', body: claim }), /Not a valid message: type/);
  assert.match(say('{'), /not JSON/);
  assert.match(say({ type: 'status', body: {} }, '-oProxyCommand=x'), /machine name/);
  assert.match(say({ v: 1, type: 'status', body: {} }), /different versions/);
  assert.equal(JSON.stringify(jobs.status().jobs), before);
});

test('work goes on while the machine in charge is out of reach, and stops when the job is taken', async () => {
  const { jobs, line, connect } = setup();
  const { exec, grid } = connect('laptop');
  const work = (await grid('ask', able)) as Work;
  let usd = 1;
  const kept = keepClaim(grid, work, () => ({ usd, runs: 1, unknown: 0 }), 5);
  await until(() => spentBy(jobs) === 1);
  line.state = 'down';
  const calls = exec.calls.length;
  await until(() => exec.calls.length > calls + 2);
  assert.equal(kept.lost.aborted, false);
  usd = 2;
  line.state = 'up';
  await until(() => spentBy(jobs) === 2);
  jobs.stop('42');
  await until(() => kept.lost.aborted);
  const after = exec.calls.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(exec.calls.length, after, 'and it stops asking');
});

test('renewing keeps the newest fix, and stops for good when the versions differ', async () => {
  const { jobs, connect } = setup();
  const { grid } = connect('laptop');
  const first = (await grid('ask', able)) as Work;
  await grid('renew', { job: first.job, attempt: first.attempt, spent: free, fix });
  const work = (await grid('ask', able)) as Work;
  assert.deepEqual(work.fix, fix);
  const newer = { ...fix, commit: 'c'.repeat(40) };
  await grid('renew', { job: work.job, attempt: work.attempt, spent: free, fix: newer });
  const kept = keepClaim(grid, work, () => ({ usd: 1, runs: 1, unknown: 0 }), 5);
  await until(() => spentBy(jobs) === 1);
  kept.stop();
  const { bundle, ...saved } = newer;
  assert.deepEqual(jobs.status().jobs[0].fix, saved);

  const updated = sshGrid(fakeExec(() => ({ stdout: 'gridbuild-reply {"v":3,"ok":true,"value":true}\n' })), { host: 'desk', args: [] });
  const old = keepClaim(updated, work, () => free, 5);
  await until(() => old.lost.aborted);
});
