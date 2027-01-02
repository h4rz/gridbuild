import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA, PLAN_SCHEMA } from '../src/agent/prompt.ts';
import { claudeAgent } from '../src/agent/claude.ts';
import { ConfigError, gridbuildHome, parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import { everyProject, monthCapMessage, monthLine, monthSpend, rememberProject } from '../src/limits.ts';
import type { PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { ActivityEvent, AgentResult, Source, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fakeExec, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-5', source: 'github', ref: '5', title: 'Fix the typo', body: 'Helo should be Hello', url: 'https://github.com/example/app/issues/5' };

test('config: limits are checked', () => {
  const c = parseConfig({ limits: { perTaskUsd: 5, perMonthUsd: 200 } }, '/repo');
  assert.deepEqual(c.limits, { perTaskUsd: 5, perMonthUsd: 200 });
  assert.deepEqual(parseConfig({}, '/repo').limits, { perTaskUsd: undefined, perMonthUsd: undefined });
  assert.throws(() => parseConfig({ limits: { perTaskUsd: 0 } }, '/repo'), ConfigError);
  assert.throws(() => parseConfig({ limits: { perMonthUsd: '100' } }, '/repo'), /limits.perMonthUsd/);
});

test('claude: a run gets the rest of the task budget as --max-budget-usd', async () => {
  const exec = fakeExec(() => ({ stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.2 }) }));
  await claudeAgent({ command: 'claude', args: [] }, exec).run({ prompt: 'x', cwd: '/tmp', timeoutMs: 1000, maxUsd: 0.4567 });
  const args = exec.calls[0].args;
  assert.equal(args[args.indexOf('--max-budget-usd') + 1], '0.45');
  await claudeAgent({ command: 'claude', args: [] }, exec).run({ prompt: 'x', cwd: '/tmp', timeoutMs: 1000 });
  assert.ok(!exec.calls[1].args.includes('--max-budget-usd'));
});

function host(): PrHost & { opened: number; bodies: string[] } {
  const h = {
    opened: 0,
    async publishProof() { return {}; },
    bodies: [] as string[],
    async open(req: { branch: string; worktree: string; body: string }) { h.opened++; h.bodies.push(req.body); return { url: 'https://github.com/example/app/pull/9', number: 9, branch: req.branch, worktree: req.worktree }; },
    async push() {},
  };
  return h;
}

/** Costs per step: the before and after videos, the plan and the fix. */
function costedAgent(cost: { drive?: number; plan?: number; fix?: number }) {
  const value = (n: number | undefined): Partial<AgentResult> => ({ costUsd: n });
  return fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
      return { ...value(cost.fix), data: { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Read it.', notChecked: [] } };
    }
    if (job.schema === PLAN_SCHEMA) return value(cost.plan);
    return { ...value(cost.drive), data: { shown: true, reproduced: true, note: 'Shows it.' } };
  });
}

async function setup(raw: Record<string, unknown>, agent: ReturnType<typeof fakeAgent>, o: { state?: string; repo?: string } = {}) {
  const repo = o.repo ?? (await fixtureRepo({ 'a.txt': 'Helo\n' }));
  const state = o.state ?? tempDir();
  const notes: string[] = [];
  const source: Source = { name: 'github', get: async () => task, report: async (_t, m) => { notes.push(m); } };
  const h = host();
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, proof: { android: { run: 'true' } }, ...raw }, repo),
    exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('android')], host: h, sources: [source], dryRun: false,
  };
  return { deps, notes, host: h, repo, state };
}

test('limits: a task stops at its cap, says so on the issue, and goes on once the cap is raised', async () => {
  const agent = costedAgent({ drive: 0.3, plan: 0.3, fix: 0.5 });
  const first = await setup({ limits: { perTaskUsd: 1 } }, agent);
  assert.equal(await runOnce(first.deps, '5'), undefined);

  const fixJob = agent.jobs.find((j) => j.schema === FIX_SCHEMA)!;
  assert.ok(Math.abs(fixJob.maxUsd! - 0.4) < 1e-9, 'the fix may spend only what is left');
  assert.equal(agent.jobs.length, 3, 'no after video once the cap is hit');
  const [item] = await first.deps.queue.list();
  assert.equal(item.state, 'needs-attention');
  assert.match(item.error ?? '', /used \$1\.10 of AI, which reaches its limit of \$1\.00 \(limits\.perTaskUsd\)/);
  assert.ok(first.notes.some((n) => /limits\.perTaskUsd/.test(n)), 'said on the issue');
  assert.equal(first.host.opened, 0);
  assert.ok((await first.deps.activity.read()).some((e) => e.type === 'limits.task-cap'));
  // The cap tripped right after the fix commit: its summary is kept for the pull request.
  assert.equal(JSON.parse(readFileSync(join(first.state, 'runs', task.id, 'progress.json'), 'utf8')).summary?.wrong, 'A typo.');

  // Still over the cap: nothing more runs.
  assert.equal(await runOnce(first.deps, '5'), undefined);
  assert.equal(agent.jobs.length, 3);

  const raised = await setup({ limits: { perTaskUsd: 5 } }, agent, { state: first.state, repo: first.repo });
  const pr = await runOnce(raised.deps, '5');
  assert.equal(pr?.url, 'https://github.com/example/app/pull/9');
  assert.equal(agent.jobs.filter((j) => j.schema === FIX_SCHEMA).length, 1, 'the committed fix is kept, not redone');
  assert.match(raised.host.bodies[0], /A typo\./, 'the pull request still says what was wrong');
});

test('limits: a run with no reported cost is counted as unknown, and the limit says it cannot count it', async () => {
  const agent = costedAgent({});
  const { deps } = await setup({ limits: { perTaskUsd: 1 } }, fakeAgent(async (job) => ({ ...(await agent.run(job)), costUsd: undefined })));
  assert.ok(await runOnce(deps, '5'));
  const events = await deps.activity.read();
  assert.ok(events.some((e) => e.type === 'limits.not-enforced' && /reported no cost/.test(String(e.reason))));
  const s = monthSpend(events);
  assert.equal(s.usd, 0);
  assert.equal(s.unknown, s.runs);
  assert.match(monthLine(deps.config, events), /\$0\.00 over \d+ runs \(\+\d+ runs with unknown cost\)\n.*not counted against the limits/);
});

test('limits: no new task starts once the month cap is reached; last month does not count', async () => {
  const { deps } = await setup({ limits: { perMonthUsd: 5 } }, costedAgent({}));
  await deps.activity.log('agent.finished', { task: 'github-1', step: 'fix', ok: true, costUsd: 6 });
  await assert.rejects(runOnce(deps, '5'), /reaches the monthly limit of \$5\.00 \(limits\.perMonthUsd\)/);
  assert.match(monthLine(deps.config, await deps.activity.read()), /\$6\.00 over 1 run, limit \$5\.00 reached/);

  const now = new Date(2026, 10, 15);
  const events: ActivityEvent[] = [
    { ts: new Date(2026, 9, 31, 12).toISOString(), type: 'agent.finished', costUsd: 50 },
    { ts: new Date(2026, 10, 2, 12).toISOString(), type: 'agent.finished', costUsd: 1.5 },
  ];
  assert.equal(monthSpend(events, now).usd, 1.5);
  assert.equal(monthCapMessage(deps.config, events, now), undefined);
});

test('limits: the month counts every project on this machine, and this one once', async () => {
  const { deps } = await setup({ limits: { perMonthUsd: 5 } }, costedAgent({}));
  const cost = (dir: string, costUsd: number) => fileActivity(dir).log('agent.finished', { task: 'github-1', costUsd });
  const other = join(gridbuildHome(), 'other-project');
  try {
    await cost(other, 4);
    await cost(deps.config.stateDir, 2);
    assert.equal(monthSpend(await everyProject(deps.config, await deps.activity.read())).usd, 6);
    const own = { ...deps.config, stateDir: other };
    rememberProject(deps.config);
    rememberProject(deps.config);
    assert.equal(monthSpend(await everyProject(own, await fileActivity(other).read())).usd, 6, 'a folder of its own counts too, once');
    rmSync(join(gridbuildHome(), 'state-folders'));
    const same = { ...deps.config, stateDir: other };
    assert.equal(monthSpend(await everyProject(same, await fileActivity(other).read())).usd, 4);
    await assert.rejects(runOnce(deps, '5'), /has spent \$6\.00 on AI this month/);
  } finally {
    rmSync(other, { recursive: true });
  }
});
