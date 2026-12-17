import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA } from '../src/agent/prompt.ts';
import { checkApprovals } from '../src/approval.ts';
import { parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import type { PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { readState, StateFileError, writeState } from '../src/state-file.ts';
import type { Task } from '../src/types.ts';
import { fakeAgent, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo should be Hello' };

function host(): PrHost {
  return {
    async publishProof() { return {}; },
    async open(req) { return { url: 'https://github.com/example/app/pull/2', number: 2, branch: req.branch, worktree: req.worktree }; },
    async push() {},
  };
}

async function setup(raw: object = {}, extra: Partial<RunnerDeps> = {}) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const state = tempDir();
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
    return { data: { wrong: 'w', changed: 'c', tested: 't', notChecked: [] } };
  });
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, ...raw }, repo), exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state),
    lessons: fileLessons(state), agent, devices: [], host: host(), sources: [], dryRun: true, ...extra,
  };
  return { deps, state, agent };
}

test('state files: written whole through a rename, missing reads as nothing, damaged says which file', async () => {
  const dir = tempDir();
  const file = join(dir, 'sub', 'x.json');
  assert.equal(await readState(file), undefined);
  await writeState(file, { a: 1 });
  assert.deepEqual(await readState(file), { a: 1 });
  assert.deepEqual(readdirSync(join(dir, 'sub')), ['x.json'], 'no temporary file left');
  writeFileSync(file, '{"a": 1');
  await assert.rejects(readState(file), (err: Error) => err instanceof StateFileError && err.message.includes(file));
});

test('state files: a damaged progress.json fails the task plainly, without guessing where it stopped', async () => {
  const { deps, state, agent } = await setup();
  await deps.queue.add(task);
  mkdirSync(join(state, 'runs', task.id), { recursive: true });
  writeFileSync(join(state, 'runs', task.id, 'progress.json'), '{"phase": "fix');
  assert.equal(await runOnce(deps, task.id), undefined);
  const [item] = await deps.queue.list();
  assert.equal(item.state, 'failed');
  assert.match(item.error ?? '', /Can't tell where this task stopped: .*progress\.json is not valid JSON/);
  assert.equal(agent.jobs.length, 0);
});

test('state files: a damaged approval file still approves the task', async () => {
  const { deps, state } = await setup();
  await deps.queue.add(task);
  await deps.queue.claim(task.id);
  await deps.queue.awaitPlanApproval(task.id, 'plan waits');
  mkdirSync(join(state, 'approvals'), { recursive: true });
  writeFileSync(join(state, 'approvals', `${task.id}.json`), '{"by": ');
  await checkApprovals(deps);
  const [item] = await deps.queue.list();
  assert.equal(item.state, 'queued');
  assert.equal(item.planApproved?.by, 'gridbuild approve');
});
