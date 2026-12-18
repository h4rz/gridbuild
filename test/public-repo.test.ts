import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA } from '../src/agent/prompt.ts';
import { ConfigError, parseConfig } from '../src/config.ts';
import { doctor, publicRepoCheck } from '../src/doctor.ts';
import { fileLessons } from '../src/lessons.ts';
import { AI_DISCLOSURE, prBody } from '../src/pr/body.ts';
import { githubHost, type OpenRequest, type PrHost } from '../src/pr/host.ts';
import { AI_LABEL, openPrCap, openPrLine, taskClock, withPublicRepoDefaults } from '../src/public-repo.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { githubSource } from '../src/github.ts';
import type { Source, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fakeExec, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-5', source: 'github', ref: '5', title: 'Fix the typo', body: 'Helo should be Hello', url: 'https://github.com/example/app/issues/5' };

test('config: publicRepo is off unless set; drafts, 3 open pull requests and 90 minutes per task by default', () => {
  assert.equal(parseConfig({}, '/repo').publicRepo, undefined);
  assert.deepEqual(parseConfig({ publicRepo: false }, '/repo').publicRepo, { draft: false, taskMinutes: 90 });
  assert.deepEqual(parseConfig({ publicRepo: {} }, '/repo').publicRepo, { draft: true, maxOpenPrs: 3, taskMinutes: 90 });
  assert.deepEqual(parseConfig({ publicRepo: { draft: false, maxOpenPrs: 1, taskMinutes: 20 } }, '/repo').publicRepo, { draft: false, maxOpenPrs: 1, taskMinutes: 20 });
  assert.throws(() => parseConfig({ publicRepo: { draft: 'yes' } }, '/repo'), /"publicRepo.draft" must be true or false/);
  assert.throws(() => parseConfig({ publicRepo: { maxOpenPrs: 0 } }, '/repo'), /"publicRepo.maxOpenPrs" must be a whole number, 1 or more/);
  assert.throws(() => parseConfig({ publicRepo: { taskMinutes: 1.5 } }, '/repo'), ConfigError);
  assert.throws(() => parseConfig({ publicRepo: 'on' }, '/repo'), /"publicRepo" must be an object/);
});

test('body: the AI disclosure is only on public repos, and stays when attribution is off', () => {
  const base = { task, videos: [], links: {}, notChecked: [] };
  assert.ok(!prBody(base).includes('written by an AI engineer'));
  const on = prBody({ ...base, aiAssisted: true });
  assert.ok(on.includes(AI_DISCLOSURE));
  assert.match(on, /written by an AI engineer \(Gridbuild\)/);
  const quiet = prBody({ ...base, aiAssisted: true, attribution: false });
  assert.ok(quiet.includes(AI_DISCLOSURE), 'the disclosure is separate from the footer attribution');
  assert.ok(!quiet.includes('Opened by [Gridbuild]'), 'attribution is still off');
});

/** gh for the PR host: the labels the repo has, the pull requests that exist, and who opened them. */
function ghFor(o: { labels?: string[]; existing?: unknown[]; cross?: boolean } = {}) {
  const labels = [...(o.labels ?? [])];
  return gitAndFakes((cmd, args) => {
    if (cmd !== 'gh') return undefined;
    if (args[0] === 'label' && args[1] === 'list') return { stdout: JSON.stringify(labels.map((name) => ({ name }))) };
    if (args[0] === 'label' && args[1] === 'create') { labels.push(args[2]); return {}; }
    if (args[0] === 'pr' && args[1] === 'list' && args.includes('--head')) return { stdout: JSON.stringify(o.existing ?? []) };
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(o.existing ?? []) };
    if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/example/app/pull/7\n' };
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: String(!!o.cross) };
    if (args[0] === 'pr' && args[1] === 'edit') return {};
    return undefined;
  });
}

async function hostSetup(exec: ReturnType<typeof ghFor>, publicRepo = true) {
  const repo = await fixtureRepo({ 'a.txt': 'one\n' });
  const req: OpenRequest = { task, branch: 'gridbuild/github-5', worktree: repo, title: 'Fix', body: 'Body', draft: true, labels: [AI_LABEL], runDir: tempDir() };
  return { host: githubHost({ repoDir: repo, baseBranch: 'main', stateDir: tempDir(), repo: 'example/app', publicRepo, exec }), req };
}

test('github host: creates the ai-assisted label when missing, and opens a draft pull request with it, in this repo', async () => {
  const exec = ghFor();
  const { host, req } = await hostSetup(exec);
  assert.equal((await host.open(req)).url, 'https://github.com/example/app/pull/7');
  const create = exec.calls.find((c) => c.args[0] === 'label' && c.args[1] === 'create');
  assert.deepEqual(create?.args.slice(0, 5), ['label', 'create', 'ai-assisted', '--repo', 'example/app']);
  const pr = exec.calls.find((c) => c.args[1] === 'create' && c.args[0] === 'pr')!;
  assert.ok(pr.args.includes('--draft'));
  assert.deepEqual(pr.args.slice(pr.args.indexOf('--label'), pr.args.indexOf('--label') + 2), ['--label', 'ai-assisted']);
  assert.ok(exec.calls.indexOf(create!) < exec.calls.indexOf(pr), 'the label exists before the pull request uses it');
  assert.ok(exec.calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'view' && c.args.includes('isCrossRepository')), 'checked that it is not from a fork');
});

test('github host: an existing ai-assisted label is left alone and a resumed pull request gets it added', async () => {
  const exec = ghFor({ labels: ['AI-Assisted'], existing: [{ url: 'https://github.com/example/app/pull/7', number: 7, isCrossRepository: false }] });
  const { host, req } = await hostSetup(exec);
  assert.equal((await host.open(req)).number, 7);
  assert.ok(!exec.calls.some((c) => c.args[0] === 'label' && c.args[1] === 'create'));
  const edit = exec.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'edit')!;
  assert.deepEqual(edit.args.slice(-2), ['--add-label', 'ai-assisted']);
});

test('github host: a pull request from a fork with the same branch name is never adopted, and a fork pull request is refused', async () => {
  const fork = { url: 'https://github.com/example/app/pull/3', number: 3, isCrossRepository: true };
  const exec = ghFor({ existing: [fork] });
  const { host, req } = await hostSetup(exec);
  assert.equal((await host.open(req)).number, 7, 'opens its own instead of editing the stranger\'s');
  assert.ok(!exec.calls.some((c) => c.args[1] === 'edit'));

  const forked = ghFor({ cross: true });
  const again = await hostSetup(forked);
  await assert.rejects(again.host.open(again.req), /comes from a fork/);
  // Off a public repo the extra check is not made.
  const plain = ghFor({ cross: true });
  const off = await hostSetup(plain, false);
  await off.host.open(off.req);
  assert.ok(!plain.calls.some((c) => c.args[1] === 'view'));
});

test('github host: counts open same-repo Gridbuild branches across pages', async () => {
  const exec = gitAndFakes((cmd) => cmd === 'gh' ? { stdout: '2\n1\n0\n' } : undefined);
  const { host } = await hostSetup(exec);
  assert.equal(await host.openPrs!(), 3);
  const call = exec.calls.find((c) => c.cmd === 'gh')!;
  assert.deepEqual(call.args.slice(0, 4), ['api', '--paginate', 'repos/example/app/pulls?state=open&per_page=100', '--jq']);
  assert.match(call.args[4], /head.repo.full_name.*example\/app.*head.ref.*gridbuild\//);
});

function recordingHost(open: () => number | Promise<number>): PrHost & { opened: OpenRequest[] } {
  const h = {
    opened: [] as OpenRequest[],
    async publishProof() { return {}; },
    async open(req: OpenRequest) { h.opened.push(req); return { url: 'https://github.com/example/app/pull/9', number: 9, branch: req.branch, worktree: req.worktree }; },
    async push() {},
    openPrs: async () => open(),
  };
  return h;
}

async function setup(raw: Record<string, unknown>, open: () => number | Promise<number> = () => 0, act: (cwd: string) => void = () => {}) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
  const state = tempDir();
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
      act(job.cwd);
      return { data: { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Read it.', notChecked: [] } };
    }
    return { data: { shown: true, reproduced: true, note: 'Shows it.' } };
  });
  const notes: string[] = [];
  const source: Source = { name: 'github', get: async () => task, report: async (_t, m) => { notes.push(m); } };
  const host = recordingHost(open);
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, proof: { android: { run: 'true' } }, ...raw }, repo),
    exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('android')], host, sources: [source], dryRun: false,
  };
  return { deps, host, agent, notes };
}

test('runner: on a public repo the pull request is a draft with the ai-assisted label and the disclosure, even with attribution off', async () => {
  const { deps, host } = await setup({ publicRepo: {}, pr: { attribution: false } });
  assert.ok(await runOnce(deps, '5'));
  const req = host.opened[0];
  assert.equal(req.draft, true);
  assert.deepEqual(req.labels, ['ai-assisted']);
  assert.ok(req.body.includes(AI_DISCLOSURE));
  assert.ok(!req.body.includes('Opened by [Gridbuild]'));

  const ready = await setup({ publicRepo: { draft: false } });
  await runOnce(ready.deps, '5');
  assert.equal(ready.host.opened[0].draft, false, 'publicRepo.draft can be turned off, the label and note stay');
  assert.deepEqual(ready.host.opened[0].labels, ['ai-assisted']);
});

test('publicRepo false skips automatic drafts and the cap, keeping the label and disclosure', async () => {
  const { deps, host } = await setup({ publicRepo: false, pr: { attribution: false } }, () => {
    throw new Error('the cap must not be checked');
  });
  const gh = fakeExec(() => ({ stdout: '{"private":false}' }));
  assert.equal(await withPublicRepoDefaults(deps.config, gh, 'example/app'), deps.config);
  assert.equal(gh.calls.length, 0);
  await runOnce(deps, '5');
  assert.equal(host.opened[0].draft, false);
  assert.deepEqual(host.opened[0].labels, [AI_LABEL]);
  assert.ok(host.opened[0].body.includes(AI_DISCLOSURE));
  assert.match((await publicRepoCheck(gh, 'example/app', deps.config)).detail, /no cap on open pull requests/);
});

test('runner: without publicRepo nothing changes: no label, no disclosure, not a draft', async () => {
  const { deps, host } = await setup({});
  await runOnce(deps, '5');
  assert.equal(host.opened[0].draft, false);
  assert.equal(host.opened[0].labels, undefined);
  assert.ok(!host.opened[0].body.includes('written by an AI engineer'));
});

test('cap: at maxOpenPrs no new work starts, logged once, and it clears when one is merged', async () => {
  let open = 2;
  const { deps, agent } = await setup({ publicRepo: { maxOpenPrs: 2 } }, () => open);
  await assert.rejects(runOnce(deps, '5'), /2 open pull requests, which reaches the limit of 2 \(publicRepo\.maxOpenPrs\)\. No new work starts until one is merged or closed/);
  assert.match((await openPrCap(deps)) ?? '', /reaches the limit of 2/);
  assert.equal(agent.jobs.length, 0);
  assert.equal((await deps.activity.read()).filter((e) => e.type === 'publicrepo.cap-reached').length, 1, 'logged once');
  assert.match((await openPrLine(deps.config, deps.host))!, /^Public repo: 2 of 2 open pull requests\. At the cap/);

  open = 1;
  assert.equal(await openPrCap(deps), undefined);
  assert.ok((await deps.activity.read()).some((e) => e.type === 'publicrepo.cap-cleared'));
  assert.match((await openPrLine(deps.config, deps.host))!, /^Public repo: 1 of 2 open pull requests$/);
  assert.ok(await runOnce(deps, '5'), 'work starts again');
  open = 2;
  await openPrCap(deps);
  assert.equal((await deps.activity.read()).filter((e) => e.type === 'publicrepo.cap-reached').length, 2, 'logged again when the cap is reached again');
});

test('cap: off without publicRepo; if GitHub cannot be asked, nothing starts', async () => {
  const off = await setup({}, () => 99);
  assert.equal(await openPrCap(off.deps), undefined);
  const broken = await setup({ publicRepo: {} }, () => { throw new Error('gh pr list failed'); });
  assert.match((await openPrCap(broken.deps)) ?? '', /could not count its open pull requests, so no new work starts/);
  assert.ok((await broken.deps.activity.read()).some((e) => e.type === 'publicrepo.cap-check-failed'));
});

test('time limit: taskClock counts down from the start and caps a step', () => {
  let now = 1_000;
  const clock = taskClock(parseConfig({ publicRepo: { taskMinutes: 2 } }, '/repo'), () => now)!;
  assert.equal(clock.hit(), undefined);
  assert.equal(clock.remainingMs(), 120_000);
  now += 119_999;
  assert.equal(clock.hit(), undefined);
  now += 1;
  assert.match(clock.hit() ?? '', /time limit of 2 minutes \(publicRepo\.taskMinutes\)/);
  assert.equal(clock.remainingMs(), 0);
  assert.equal(taskClock(parseConfig({}, '/repo')), undefined);
});

test('time limit: a task that runs past taskMinutes is parked with its progress saved, and goes on with a fresh clock', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-15T10:00:00Z') });
  try {
    let slow = true;
    const first = await setup({ publicRepo: { taskMinutes: 1 } }, () => 0, () => { if (slow) mock.timers.tick(61_000); });
    assert.equal(await runOnce(first.deps, '5'), undefined);
    const fixJob = first.agent.jobs.find((j) => j.schema === FIX_SCHEMA)!;
    assert.ok(fixJob.timeoutMs <= 60_000, 'the fix step was cut to the time left');
    const [item] = await first.deps.queue.list();
    assert.equal(item.state, 'needs-attention');
    assert.match(item.error ?? '', /time limit of 1 minutes \(publicRepo\.taskMinutes\)/);
    assert.ok(first.notes.some((n) => /publicRepo\.taskMinutes/.test(n)), 'said on the issue');
    assert.equal(first.host.opened.length, 0);
    assert.ok((await first.deps.activity.read()).some((e) => e.type === 'publicrepo.task-time'));

    slow = false;
    assert.ok(await runOnce(first.deps, '5'));
    assert.equal(first.agent.jobs.filter((j) => j.schema === FIX_SCHEMA).length, 1, 'the committed fix is kept, not redone');
    assert.equal(first.host.opened.length, 1);
  } finally {
    mock.timers.reset();
  }
});

/** gh answers on a public repo: who added the approval label, the replies, and each person's role. */
function publicGithub(approvedBy: string, roles: Record<string, string>, comments: object[] = []) {
  return fakeExec((cmd, args) => {
    if (cmd !== 'gh') return undefined;
    if (/\/events$/.test(args[1] ?? '')) return { stdout: JSON.stringify({ label: 'gridbuild-approved', login: approvedBy, at: '2026-11-15T10:00:00Z' }) };
    if (/\/comments$/.test(args[1] ?? '')) return { stdout: comments.map((c) => JSON.stringify(c)).join('\n') };
    const perm = /^repos\/example\/app\/collaborators\/(.+)\/permission$/.exec(args[1] ?? '');
    if (perm) return roles[perm[1]] ? { stdout: `${roles[perm[1]]}\n` } : { code: 1, stderr: 'gh: Not Found (HTTP 404)' };
    return undefined;
  });
}

test('public repo: only maintainers approve a waiting plan, by label or by reply', async () => {
  const waiting: Task = { id: 'github-9', source: 'github', ref: '9', title: 'x', body: '' };
  const since = '2026-11-15T09:00:00Z';
  const roles = { maintainer: 'write write', stranger: 'read read' };
  const approve = (login: string, comments: object[] = []) => githubSource({ repoDir: '/repo', repo: 'example/app', exec: publicGithub(login, roles, comments) }).approval!(waiting, since);
  assert.equal(await approve('stranger'), undefined, 'the approval label from a stranger');
  assert.equal(await approve('maintainer'), 'maintainer');
  const reply = (login: string) => ({ login, body: 'approve', at: '2026-11-15T10:00:00Z' });
  const noLabel = (comments: object[]) => approve('stranger', comments);
  assert.equal(await noLabel([reply('stranger')]), undefined, 'an "approve" reply from a stranger');
  assert.equal(await noLabel([reply('stranger'), reply('maintainer')]), 'maintainer');
});

test('doctor and live runs share the automatic public repo defaults', async () => {
  const gh = (priv: unknown) => fakeExec((cmd, args) => (cmd === 'gh' && args[0] === 'api' ? { stdout: JSON.stringify({ private: priv }) } : { code: 1 }));
  const off = parseConfig({}, '/repo');
  const on = parseConfig({ publicRepo: { maxOpenPrs: 5 } }, '/repo');
  assert.equal((await publicRepoCheck(gh(false), 'example/app', off)).status, 'ok');
  assert.equal((await publicRepoCheck(gh(true), 'example/app', off)).status, 'skip');
  assert.equal((await publicRepoCheck(gh(false), 'example/app', on)).status, 'ok');
  assert.equal((await publicRepoCheck(fakeExec(() => ({ code: 1 })), 'example/app', off)).status, 'warn');
  assert.deepEqual((await withPublicRepoDefaults(off, gh(false), 'example/app')).publicRepo, { draft: true, maxOpenPrs: 3, taskMinutes: 90 });
  assert.equal(await withPublicRepoDefaults(off, gh(true), 'example/app'), off);
  assert.equal(await withPublicRepoDefaults(on, gh(undefined), 'example/app'), on);
  await assert.rejects(withPublicRepoDefaults(off, gh(undefined), 'example/app'), /Could not read GitHub visibility/);

  const repo = await fixtureRepo({ 'gridbuild.json': '{}' });
  await gitIn(repo, 'remote', 'add', 'origin', 'git@github.com:example/app.git');
  const exec = gitAndFakes((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'api' && args[1] === 'repos/example/app') return { stdout: JSON.stringify({ private: false, permissions: { push: true } }) };
    if (cmd === 'gh') return { stdout: 'gh 2.0.0\n' };
    return { code: 127 };
  });
  const found = (await doctor({ repoDir: repo, exec, devices: [] })).find((r) => r.name === 'Public repo');
  assert.equal(found?.status, 'ok');
});

test('host: a closed pull request for the branch is not edited or opened again', async () => {
  const exec = ghFor({ labels: ['AI-Assisted'], existing: [{ url: 'https://github.com/example/app/pull/7', number: 7, state: 'CLOSED', isCrossRepository: false }] });
  const { host, req } = await hostSetup(exec);
  await assert.rejects(host.open(req), /The pull request for gridbuild\/github-5 is closed: https:\/\/github.com\/example\/app\/pull\/7\. Reopen it/);
  assert.ok(!exec.calls.some((c) => c.args[0] === 'pr' && (c.args[1] === 'edit' || c.args[1] === 'create')));
});
