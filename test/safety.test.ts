// The runner's safety rules: stopping when a bug can't be reproduced, and a plan a person
// approves before a bigger change is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA, PLAN_SCHEMA } from '../src/agent/prompt.ts';
import { checkApprovals, requestApproval } from '../src/approval.ts';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { fileLessons } from '../src/lessons.ts';
import type { PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { githubSource } from '../src/github.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { Agent, Source, Task } from '../src/types.ts';
import { hasChanges, isPristine } from '../src/worktree.ts';
import { fakeAgent, fakeDevice, fakeExec, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const issue: Task = { id: 'github-7', source: 'github', ref: '7', title: 'The list will not scroll', body: 'Open Settings, then Supported sites.', url: 'https://github.com/example/app/issues/7' };

function host(): PrHost & { opened: unknown[]; published: string[][] } {
  const opened: unknown[] = [];
  const published: string[][] = [];
  return {
    opened,
    published,
    async publishProof(_id, files) {
      published.push(files);
      return Object.fromEntries(files.map((f) => [f.split('/').pop()!, `https://github.com/user-attachments/assets/${f.split('/').pop()}`]));
    },
    async open(req) { opened.push(req); return { url: 'https://github.com/example/app/pull/9', number: 9, branch: req.branch, worktree: req.worktree }; },
    async push() {},
  };
}

async function setup(agent: Agent, o: { sources?: Source[]; config?: object } = {}) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const state = tempDir();
  const config = parseConfig({ stateDir: state, proof: { ios: { run: 'true' }, android: { run: 'true' } }, ...o.config }, repo);
  const h = host();
  const deps: RunnerDeps = {
    config, exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('ios'), fakeDevice('android')], host: h, sources: o.sources ?? [], dryRun: false,
  };
  return { deps, host: h, repo, state };
}

/** A source that keeps every note it would post. */
function noting(name: string, tasks: Task[], approval?: Source['approval']): Source & { reports: string[] } {
  const reports: string[] = [];
  return {
    name, reports,
    get: async (ref) => tasks.find((t) => t.ref === ref),
    report: async (_t, m) => { reports.push(m); },
    approval,
  };
}

const fixes = (job: { schema?: object; cwd: string }) => {
  if (job.schema !== FIX_SCHEMA) return undefined;
  writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
  return { data: { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Read it.', notChecked: [] } };
};

test('config: the approval label and the plan check have defaults', () => {
  const d = parseConfig({}, '/tmp/app');
  assert.deepEqual(d.approval, { label: 'gridbuild-approved', allowedUsers: [] });
  assert.deepEqual(d.plan, { check: true, threshold: 200 });
  const c = parseConfig({ approval: { label: 'go', allowedUsers: ['sam'] }, plan: { check: false, threshold: 50 } }, '/tmp/app');
  assert.deepEqual([c.approval, c.plan], [{ label: 'go', allowedUsers: ['sam'] }, { check: false, threshold: 50 }]);
  assert.throws(() => parseConfig({ plan: { threshold: 0 } }, '/tmp/app'), /plan\.threshold/);
});

test('approval: `gridbuild approve` while another Gridbuild holds the lock leaves a file the next `once` applies', async () => {
  const { deps, state } = await setup(fakeAgent(() => ({})));
  await deps.queue.add(issue);
  await deps.queue.claim(issue.id);
  await deps.queue.awaitPlanApproval(issue.id, 'plan waits');
  assert.equal(await deps.queue.claim(issue.id), undefined, 'a waiting plan is never claimed');
  await requestApproval(state, issue.id, 'sam (gridbuild approve)');
  await checkApprovals(deps);
  const [item] = await deps.queue.list();
  assert.equal(item.state, 'queued');
  assert.equal(item.planApproved?.by, 'sam (gridbuild approve)');
  assert.equal(existsSync(join(state, 'approvals', `${issue.id}.json`)), false);
  const approved = (await deps.activity.read()).find((e) => e.type === 'task.approved');
  assert.deepEqual([approved?.what, approved?.by], ['plan', 'sam (gridbuild approve)']);
  await assert.rejects(deps.queue.approve(issue.id, 'sam'), /not waiting for approval/);
});

test('github: approval counts the label or an "approve" reply from someone with write access, after the wait began', async () => {
  const since = '2026-11-10T00:00:00Z';
  const exec = fakeExec((cmd, args, opts) => {
    if (cmd === 'git') return { stdout: 'git@github.com:example/app.git\n' };
    const path = args[1] ?? '';
    if (args[0] === 'issue' && args[1] === 'comment') return opts.input?.includes('could not reproduce') ? {} : { code: 1, stderr: 'bad' };
    if (path.endsWith('/issues/7/events')) return { stdout: [
      { label: 'gridbuild-approved', login: 'early', at: '2026-11-09T00:00:00Z' },
      { label: 'gridbuild-approved', login: 'outsider', at: '2026-11-11T00:00:00Z' },
    ].map((e) => JSON.stringify(e)).join('\n') };
    if (path.endsWith('/issues/7/comments')) return { stdout: [
      { login: 'gridbuild-bot', body: 'Gridbuild planned this... reply `approve`', at: '2026-11-11T00:00:00Z' },
      { login: 'maintainer', body: 'Approve\n\nLooks good.', at: '2026-11-12T00:00:00Z' },
    ].map((e) => JSON.stringify(e)).join('\n') };
    if (path.endsWith('/issues/8/events') || path.endsWith('/issues/8/comments')) return { stdout: '' };
    if (path.includes('/collaborators/maintainer/')) return { stdout: 'write write\n' };
    if (path.includes('/collaborators/')) return { stdout: 'read read\n' };
    return undefined;
  });
  const w = githubSource({ repoDir: '/tmp/app', exec });
  assert.equal(await w.approval!(issue, since), 'maintainer');
  assert.ok(!exec.calls.some((c) => c.args.join(' ').includes('/collaborators/early/')), 'a label from before the wait does not count');
  assert.equal(await w.approval!({ ...issue, id: 'github-8', ref: '8' }, since), undefined);
  await w.report!(issue, 'Gridbuild could not reproduce this.');
  const comment = exec.calls.find((c) => c.args[0] === 'issue' && c.args[1] === 'comment');
  assert.deepEqual(comment?.args, ['issue', 'comment', '7', '--repo', 'example/app', '--body-file', '-']);
});

test('not reproduced: stops before any fix, posts what it tried with the attempt videos, and saves filming lessons', async () => {
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA || job.schema === PLAN_SCHEMA) throw new Error('must not plan or fix');
    const ios = job.prompt.includes('xcrun simctl');
    return { data: {
      shown: false,
      note: 'The list scrolled fine.',
      reproduced: false,
      reason: ios ? 'the list scrolled to the end' : 'every site was visible',
      steps: ['Opened Settings', 'Tapped Supported sites', 'Scrolled down'],
      ...(ios ? { processLesson: 'On iOS, wait for the launch screen to go before tapping.' } : {}),
    } };
  });
  const source = noting('github', [issue]);
  const { deps, host: h, repo, state } = await setup(agent, { sources: [source] });
  assert.equal(await runOnce(deps, '7'), undefined);

  const [item] = await deps.queue.list();
  assert.equal(item.state, 'not-reproduced');
  assert.equal(h.opened.length, 0);
  assert.equal(agent.jobs.length, 2, 'only the two before videos');
  const [note] = source.reports;
  assert.match(note, /could not reproduce this, so it did not try a fix or open a pull request/);
  assert.match(note, /- iOS Simulator: Opened Settings; Tapped Supported sites; Scrolled down\. What happened: the list scrolled to the end\.\n\n  https:\/\/github\.com\/user-attachments\/assets\/ios-before-short\.mp4\n/);
  assert.match(note, /- Android Emulator: .*every site was visible/);
  assert.match(note, /`gridbuild once github-7`/);
  const event = (await deps.activity.read()).find((e) => e.type === 'task.not-reproduced');
  assert.equal((event?.tried as unknown[]).length, 2);

  // The AI engineer wrote it after reading untrusted issue text: it waits for a person.
  assert.match(readFileSync(join(state, 'lessons-pending.md'), 'utf8'), /- On iOS, wait for the launch screen to go before tapping\. \(from github-7 ios-before, /);
  assert.equal(existsSync(join(state, 'lessons.md')), false, 'not used until approved');
  assert.equal(existsSync(join(repo, 'AGENTS.md')), false, 'filming lessons never go in the repo');
  assert.ok((await deps.activity.read()).some((e) => e.type === 'lesson.pending' && e.kind === 'process'));
  assert.equal(JSON.parse(readFileSync(join(state, 'runs', issue.id, 'progress.json'), 'utf8')).phase, 'started', 'a rerun films again');
});

test('not reproduced: one device reproducing the bug is enough to go on', async () => {
  const agent = fakeAgent((job) => fixes(job) ?? {
    data: job.prompt.includes('xcrun simctl') ? { shown: false, note: 'Fine on iOS.', reproduced: false, reason: 'it scrolled' } : { shown: true, note: 'Stuck.', reproduced: true },
  });
  const { deps } = await setup(agent, { sources: [noting('github', [issue])] });
  const pr = await runOnce(deps, '7');
  assert.equal(pr?.url, 'https://github.com/example/app/pull/9');
});

test('plan: a bigger task posts its plan and writes no code until approved, then follows the plan', async () => {
  let plans = 0;
  const agent = fakeAgent((job) => {
    if (job.schema === PLAN_SCHEMA) {
      plans++;
      writeFiles(job.cwd, { 'scratch.txt': 'planner notes\n' });
      return { data: { plan: '1. Rewrite the list screen.\n2. Add tests.', files: ['src/List.tsx'], estimatedLines: 450 } };
    }
    return fixes(job) ?? { data: { shown: true, note: 'Shown.', reproduced: true } };
  });
  const approvals: string[] = [];
  const source = noting('github', [issue], async () => approvals.shift());
  const { deps, host: h } = await setup(agent, { sources: [source], config: { plan: { threshold: 300 } } });
  assert.equal(await runOnce(deps, '7'), undefined);

  let [item] = await deps.queue.list();
  assert.equal(item.state, 'plan-proposed');
  assert.equal(item.attempts, 0, 'waiting is not a failed attempt');
  assert.ok(!agent.jobs.some((j) => j.schema === FIX_SCHEMA));
  assert.equal(h.opened.length, 0);
  const [note] = source.reports;
  assert.match(note, /about 450 lines changed; the limit is 300/);
  assert.match(note, /1\. Rewrite the list screen\.\n2\. Add tests\./);
  assert.match(note, /Files: src\/List\.tsx/);
  assert.match(note, /adds the `gridbuild-approved` label or replies `approve`, or run `gridbuild approve github-7`/);
  assert.match(readFileSync(join(deps.config.stateDir, 'runs', issue.id, 'plan.md'), 'utf8'), /Rewrite the list screen/);
  assert.match(item.error ?? '', /plan\.md, then `gridbuild approve github-7`/);
  await assert.rejects(runOnce(deps, '7'), /has a plan waiting for approval/);
  assert.equal(source.reports.length, 1);

  approvals.push('maintainer');
  await checkApprovals(deps);
  [item] = await deps.queue.list();
  assert.equal(item.planApproved?.by, 'maintainer');
  const pr = await runOnce(deps, '7');
  assert.equal(pr?.url, 'https://github.com/example/app/pull/9');
  assert.equal(plans, 1, 'the approved plan is not made again');
  assert.match(agent.jobs.find((j) => j.schema === FIX_SCHEMA)!.prompt, /## Your plan[^\n]*\n\n1\. Rewrite the list screen\./);
  const diff = await run('git', ['show', '--stat', '--format=', 'HEAD'], { cwd: pr!.worktree, timeoutMs: 10_000 });
  assert.doesNotMatch(diff.stdout, /scratch\.txt/, 'planning never changes the code');
});

test('plan: a small plan goes straight on, and plan.check false skips planning', async () => {
  const small = await setup(fakeAgent((job) => fixes(job) ?? {}));
  await small.deps.queue.add(issue);
  assert.ok(await runOnce(small.deps, issue.id));
  assert.ok((await small.deps.activity.read()).some((e) => e.type === 'plan.made' && e.needsApproval === false));

  const agent = fakeAgent((job) => fixes(job) ?? {});
  const off = await setup(agent, { config: { plan: { check: false } } });
  await off.deps.queue.add(issue);
  assert.ok(await runOnce(off.deps, issue.id));
  assert.ok(!agent.jobs.some((j) => j.schema === PLAN_SCHEMA));
});

test('cli: approve lets a waiting plan go ahead and status lists what waits', async () => {
  const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const cli = (args: string[]) => run(process.execPath, [CLI, ...args], { timeoutMs: 30_000 });
  const state = tempDir();
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state }) });
  const q = fileQueue(state);
  await q.add(issue);
  await q.claim(issue.id);
  await q.awaitPlanApproval(issue.id, 'plan waits');
  const status = await cli(['status', '--repo', repo]);
  assert.match(status.stdout, /1 waiting for approval/);
  assert.match(status.stdout, /Waiting for approval \(run `gridbuild approve <id>`\):\n {2}plan\s+github-7\s+The list will not scroll/);
  assert.equal((await cli(['approve', 'nope', '--repo', repo])).code, 1);
  const r = await cli(['approve', issue.id, '--repo', repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Approved github-7\. Run `gridbuild once github-7` to go on/);
  assert.equal((await fileQueue(state).list())[0].state, 'queued');
  assert.match((await cli(['approve', issue.id, '--repo', repo])).stderr, /is queued, not waiting for approval/);
});

test('worktree: new files count as unfinished work even when git is set to hide them', async () => {
  const dir = await fixtureRepo({ 'a.txt': 'a\n' });
  await gitIn(dir, 'config', 'status.showUntrackedFiles', 'no');
  writeFiles(dir, { 'new.txt': 'half done\n' });
  assert.equal(await hasChanges(gitAndFakes(), dir), true);
  assert.equal(await isPristine(gitAndFakes(), dir), false);
});
