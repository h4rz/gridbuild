// What one machine in a team does with a job, and what the machine in charge does around it: films, plans,
// labels, limits, `gridbuild once`, and the commands. The cases where a machine dies are in grid-team.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA, PLAN_SCHEMA } from '../src/agent/prompt.ts';
import { dropKeys, keepKeys, keyStamp, keyTimes, tried } from '../src/app-keys.ts';
import { approve } from '../src/approval.ts';
import { BLOCKED, connect, FAILED } from '../src/backlog.ts';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { writeFleet } from '../src/fleet.ts';
import { takeCharge } from '../src/grid/charge.ts';
import { jobList, type GridStatus, type Work } from '../src/grid/jobs.ts';
import { answer, localGrid, sshGrid, Unreachable } from '../src/grid/messages.ts';
import { requestSkip, resumeJobs } from '../src/needs/jobs.ts';
import { hideValues } from '../src/redact.ts';
import { ownTasks, takeJob } from '../src/grid/work.ts';
import { onceInTeam } from '../src/grid/once.ts';
import { formatTeam } from '../src/grid/show.ts';
import type { Team } from '../src/grid/team.ts';
import { fileLessons } from '../src/lessons.ts';
import type { OpenRequest, PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import type { RunnerDeps } from '../src/runner.ts';
import type { AgentJob, AgentResult, Source, Task } from '../src/types.ts';
import { watchStep } from '../src/watch.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';
import { pretendMac } from './pretend-mac.ts';

const free = { usd: 0, runs: 0, unknown: 0 };

/** A team with one labelled issue, #7. Machines share the list, and GitHub is pretend. */
async function team() {
  const world = tempDir('gridbuild-work-');
  await gitIn(world, 'clone', '-q', '--bare', await fixtureRepo({ 'a.txt': 'Helo\n' }), 'origin.git');
  const clock = { now: Date.now() };
  const jobs = jobList(join(world, 'grid.db'), { now: () => clock.now, keyStamp });
  const github = { labels: new Set(['gridbuild']), labelledBy: 'maya', opened: [] as OpenRequest[], openPrs: undefined as number | undefined };
  const task: Task = { id: 'github-7', source: 'github', ref: '7', title: 'Greeting is wrong', body: 'Helo', url: 'https://github.com/acme/app/issues/7' };
  const exec = gitAndFakes((cmd, args) => {
    if (cmd === 'ps') return { stdout: '1 0 /sbin/launchd\n' };
    if (cmd !== 'gh') return undefined;
    if (args[0] === 'issue' && args[1] === 'list') return { stdout: JSON.stringify(!github.labels.has('gridbuild') ? [] : [{ number: 7, title: task.title, createdAt: '1', labels: [...github.labels].map((name) => ({ name })) }]) };
    if (args[0] === 'pr') return { stdout: '[]' };
    if (args[1]?.endsWith('/events')) return { stdout: `${github.labelledBy}\n` };
    if (args[1]?.endsWith('/permission')) return args[1].includes('/maya/') ? { stdout: 'write\n' } : { code: 1, stderr: 'HTTP 404' };
    args.forEach((x, i) => { if (x === '--add-label') github.labels.add(args[i + 1]); if (x === '--remove-label') github.labels.delete(args[i + 1]); });
    return {};
  });
  async function machine(name: string, act: (job: AgentJob) => Partial<AgentResult> = () => ({})) {
    await gitIn(world, 'clone', '-q', 'origin.git', name);
    const repoDir = join(world, name);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await gitIn(repoDir, 'config', key, value);
    const stateDir = join(world, `${name}-state`);
    const agent = fakeAgent((job) => {
      const said = act(job);
      if (job.schema === FIX_SCHEMA && said.ok !== false) writeFiles(job.cwd, { 'a.txt': `Hello from ${name}\n` });
      if (job.schema === FIX_SCHEMA) return { data: { wrong: 'A typo.', changed: `Fixed on ${name}.`, tested: 'Read it.', notChecked: [] }, ...said };
      if (job.schema === DRIVE_SCHEMA) return { data: { shown: true, reproduced: true, note: 'Shows it.' }, ...said };
      return said;
    });
    const host: PrHost = {
      async publishProof(_id, files) { return Object.fromEntries(files.map((f) => [f.split('/').pop()!, `https://x/${name}/${f.split('/').pop()}`])); },
      async push() { throw new Error('only the machine in charge pushes'); },
      async open(req) { assert.equal(name, 'desk'); github.opened.push(req); return { url: 'https://github.com/acme/app/pull/1', number: 1, branch: req.branch, worktree: req.worktree }; },
      async openPrs() { return github.openPrs ?? 0; },
    };
    const source: Source = { name: 'github', get: async () => task, report: async () => {}, openPullRequests: async () => [] };
    const d: RunnerDeps = {
      config: parseConfig({ stateDir, github: { repo: 'acme/app' }, agent: { command: 'pretend' }, proof: { android: { run: 'true' } } }, repoDir),
      exec, queue: fileQueue(stateDir), activity: fileActivity(stateDir), lessons: fileLessons(stateDir),
      agent, devices: [fakeDevice('android')], host, sources: [source], dryRun: false,
    };
    const t: Team = { me: name, inCharge: 'desk', jobs: name === 'desk' ? jobs : undefined, grid: localGrid(jobs, name), pace: { renew: 50, retry: 20, tend: 20 } };
    return { d, t, agent, step: async () => watchStep(d, await connect(d), t) };
  }
  const desk = await machine('desk');
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(ok(), `took too long: ${JSON.stringify(jobs.status().jobs)}`);
  };
  const job = () => jobs.status().jobs[0];
  /** The machine in charge looks after the list while `fn` runs. */
  async function inCharge<T>(fn: () => Promise<T>): Promise<T> {
    const charge = takeCharge(desk.d, { ...desk.t, jobs }, await connect(desk.d));
    await charge.ready;
    try { return await fn(); } finally { await charge.stop(); }
  }
  return { world, clock, jobs, github, issue: task, calls: exec.calls, machine, desk, job, until, inCharge };
}

const steps = (agent: { jobs: AgentJob[] }, schema: object) => agent.jobs.filter((j) => j.schema === schema).length;

test('a helper films its work and writes the pull request, and the machine in charge opens it', async () => {
  const w = await team();
  const laptop = await w.machine('laptop');
  assert.equal(await w.inCharge(laptop.step), 'worked github-7');
  assert.equal(w.github.opened.length, 1);
  assert.match(w.github.opened[0].body, /https:\/\/x\/laptop\/android-after/);
  assert.equal(await gitIn(join(w.world, 'origin.git'), 'show', 'gridbuild/github-7:a.txt'), 'Hello from laptop');
  assert.equal((await laptop.d.queue.list())[0].pr?.url, 'https://github.com/acme/app/pull/1');
  assert.deepEqual([...w.github.labels], ['gridbuild']);
  assert.equal(await w.inCharge(laptop.step), 'idle');
});

test('a rescued fix is filmed again from the start, before and after, on the machine that took over', async () => {
  const w = await team();
  let dead = false;
  const laptop = await w.machine('laptop', (job) => {
    // Its lid closes while it films the fix.
    if (job.schema === DRIVE_SCHEMA && w.job()?.fix) dead = true;
    return {};
  });
  const { grid } = laptop.t;
  laptop.t.grid = (async (...a: Parameters<typeof grid>) => { if (dead) return new Promise(() => {}); return grid(...a); }) as typeof grid;
  await w.inCharge(async () => {
    void laptop.step();
    await w.until(() => dead);
    w.clock.now += 11 * 60_000;
    // The jump looks like the machine in charge was off, which gives a claim one more lease.
    await w.until(() => !!w.job().graced);
    w.clock.now += 4 * 60_000;
    await new Promise((r) => setTimeout(r, 60));
    w.clock.now += 4 * 60_000;
    await new Promise((r) => setTimeout(r, 60));
    w.clock.now += 4 * 60_000;
    await new Promise((r) => setTimeout(r, 60));
    const studio = await w.machine('studio');
    assert.equal(await studio.step(), 'worked github-7');
    assert.equal(steps(studio.agent, FIX_SCHEMA), 0, 'the fix is not made twice');
    assert.equal(steps(studio.agent, DRIVE_SCHEMA), 2);
  });
  assert.equal(w.github.opened.length, 1);
  assert.match(w.github.opened[0].body, /x\/studio\/android-before[\s\S]*x\/studio\/android-after/);
  assert.doesNotMatch(w.github.opened[0].body, /x\/laptop\//);
  assert.match(w.github.opened[0].body, /Fixed on laptop/);
  assert.equal(await gitIn(join(w.world, 'origin.git'), 'show', 'gridbuild/github-7:a.txt'), 'Hello from laptop');
});

test('a big plan blocks the job until a person says yes, then the same attempt goes on', async () => {
  const w = await team();
  const laptop = await w.machine('laptop', (job) => (job.schema === PLAN_SCHEMA ? { data: { plan: 'Rewrite it', files: [], estimatedLines: 5000 } } : {}));
  await w.inCharge(async () => {
    await laptop.step();
    assert.equal(w.job().state, 'blocked');
    await w.until(() => w.github.labels.has(BLOCKED));
    assert.equal(await laptop.step(), 'idle');
    await approve(laptop.d.queue, laptop.d.activity, (await laptop.d.queue.list())[0], 'maya');
    assert.equal(await laptop.step(), 'worked github-7');
    assert.deepEqual([w.job().state, w.job().attempts.length], ['done', 1]);
    await w.until(() => !w.github.labels.has(BLOCKED));
  });
  assert.equal(steps(laptop.agent, PLAN_SCHEMA), 1);
});

test('a plan is no longer there to approve once a person stopped its job or gave it to another machine', async () => {
  const w = await team();
  const laptop = await w.machine('laptop', (job) => (job.schema === PLAN_SCHEMA ? { data: { plan: 'Rewrite it', files: [], estimatedLines: 5000 } } : {}));
  await w.inCharge(async () => {
    await laptop.step();
    const state = async () => (await laptop.d.queue.list())[0].state;
    await laptop.step();
    assert.equal(await state(), 'plan-proposed');
    w.jobs.stop('7');
    // Also on a machine that takes no work now.
    laptop.d.config.watch.busy = ['launchd'];
    assert.match(await laptop.step(), /^waiting: /);
    assert.equal(await state(), 'failed');
  });
});

test('a job that went elsewhere is settled also while the saved keys keep this machine from working', async () => {
  const w = await team();
  const laptop = await w.machine('laptop', (job) => (job.schema === PLAN_SCHEMA ? { data: { plan: 'Rewrite it', files: [], estimatedLines: 5000 } } : {}));
  await w.inCharge(async () => {
    await laptop.step();
    w.jobs.stop('7');
    hideValues(['made-up-key-in-a-command'], 'acme/app');
    laptop.d.config.test = 'true made-up-key-in-a-command';
    await assert.rejects(laptop.step(), /has one of the saved keys in it/);
    assert.equal((await laptop.d.queue.list())[0].state, 'failed');
  });
});

const KEY = 'EXPO_PUBLIC_MAPS_KEY';
type Helper = Awaited<ReturnType<Awaited<ReturnType<typeof team>>['machine']>>;

/** The app reads a key, and once it is fixed it doesn't build without. Returns whose words were checked each time. */
async function keyedApp(m: Helper, authors: () => string[]): Promise<string[][]> {
  const { repoDir } = m.d.config;
  writeFiles(repoDir, { 'app.ts': `start(process.env.${KEY});\n` });
  await gitIn(repoDir, 'add', '-A');
  await gitIn(repoDir, 'commit', '-qm', 'Read a key');
  await gitIn(repoDir, 'push', '-q', 'origin', 'main');
  const { exec } = m.d;
  m.d.exec = (async (cmd, args, o) => (cmd === 'git' && args.join(' ').endsWith('remote get-url origin') ? { code: 0, stdout: 'https://github.com/acme/app.git\n', stderr: '', timedOut: false } : exec(cmd, args, o))) as typeof exec;
  m.d.config.proof.android!.run = `if grep -q Hello a.txt; then echo '${KEY} is missing'; exit 1; fi`;
  const asked: string[][] = [];
  const [source] = m.d.sources;
  const { get } = source;
  source.get = async (ref) => ({ ...(await get(ref))!, authors: authors() });
  source.onlyWriters = async (task) => { asked.push(task.authors ?? []); return !!task.authors && !task.authors.includes('stranger'); };
  return asked;
}

test('whoever wrote on the issue when the work began still counts after their comment is gone', async () => {
  const w = await team();
  let authors = ['maya', 'stranger', ''];
  const laptop = await w.machine('laptop', (job) => (job.schema === PLAN_SCHEMA ? { data: { plan: 'Rewrite it', files: [], estimatedLines: 5000 } } : {}));
  const asked = await keyedApp(laptop, () => authors);
  await w.inCharge(async () => {
    await laptop.step();
    assert.equal(w.job().state, 'blocked');
    authors = ['maya'];
    await approve(laptop.d.queue, laptop.d.activity, (await laptop.d.queue.list())[0], 'maya');
    const before = asked.length;
    await laptop.step();
    assert.ok(asked.length > before);
  });
  assert.ok(asked.every((a) => a.includes('stranger')), JSON.stringify(asked));
});

for (const platform of ['darwin', 'linux']) {
  test(`a fix that couldn't be saved is saved when the job stops for a key (${platform})`, async (c) => {
    const real = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    c.after(() => Object.defineProperty(process, 'platform', { value: real }));
    const w = await team();
    const laptop = await w.machine('laptop', (job) => (job.schema === FIX_SCHEMA ? { data: { wrong: `${KEY} was unset`, changed: 'Fixed.', tested: '', notChecked: [] } } : {}));
    // One of them deleted their GitHub account.
    await keyedApp(laptop, () => ['maya', '']);
    laptop.d.sources[0].onlyWriters = async () => true;
    const { grid } = laptop.t;
    let lost = 0;
    laptop.t.grid = (async (type: 'renew', body: { fix?: object }) => {
      if (type === 'renew' && body.fix && !lost++) throw new Unreachable('no network');
      return grid(type, body as never);
    }) as typeof grid;
    await w.inCharge(async () => {
      await laptop.step();
      assert.deepEqual([w.job().state, w.job().reason, !!w.job().needsKey, !!w.job().fix], ['blocked', 'needs a key', true, true]);
      assert.ok(!JSON.stringify(w.jobs.status()).includes(KEY));

      // A person's own work in its folder waits for them, also once they skip the key.
      const draft = join(laptop.d.config.stateDir, 'worktrees/github-7/draft.txt');
      writeFiles(join(draft, '..'), { 'draft.txt': 'mine' });
      await requestSkip(laptop.d.config.stateDir, 'github-7');
      await laptop.step();
      assert.ok(existsSync(draft));
      assert.match(w.job().reason!, /uncommitted changes/);
      assert.equal(w.github.opened.length, 0);
    });
  });
}

test('a saved key in an issue\'s title reaches no command, commit or other machine', async () => {
  const w = await team();
  const value = 'made-up-key-in-a-title';
  w.issue.title = `Broken with ${value}`;
  const laptop = await w.machine('laptop');
  w.jobs.add({ repo: 'acme/app', task: { ...w.issue, body: '' }, platforms: ['android'], agent: 'claude' });
  assert.ok(JSON.stringify(w.jobs.status()).includes(value), 'in the list from before it was saved');
  hideValues([value]);
  await keyedApp(laptop, () => ['maya']);
  laptop.d.config.proof.android!.run = 'true';
  await w.inCharge(async () => {
    assert.ok(!JSON.stringify(w.jobs.status()).includes(value));
    assert.equal(await laptop.step(), 'worked github-7');
  });
  assert.equal(w.github.opened.length, 1);
  assert.ok(!JSON.stringify([w.calls, w.github.opened]).includes(value));
});

test('a saved fix goes to another machine only once it was searched for a key saved after it, and never with one', async (c) => {
  const [{ HOME }, platform] = [process.env, process.platform];
  c.after(() => { process.env.HOME = HOME; Object.defineProperty(process, 'platform', { value: platform }); });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  for (const [text, kept] of [['made-up-key-in-a-fix', false], ['nothing special', true]] as const) {
    process.env.HOME = tempDir('gridbuild-home-');
    const w = await team();
    const mac = pretendMac();
    const { exec } = w.desk.d;
    w.desk.d.exec = (async (cmd, args, o) => {
      const r = mac.handle(cmd, args, o?.input);
      return r ? { code: 0, stdout: '', stderr: '', timedOut: false, ...r } : exec(cmd, args, o);
    }) as typeof exec;
    const { repoDir } = (await w.machine('laptop')).d.config;
    const base = await gitIn(repoDir, 'rev-parse', 'HEAD');
    await gitIn(repoDir, 'checkout', '-qb', 'gridbuild/github-7');
    writeFiles(repoDir, { 'b.txt': `${text}\n` });
    await gitIn(repoDir, 'add', '-A');
    await gitIn(repoDir, 'commit', '-qm', 'Fix it');
    await gitIn(repoDir, 'bundle', 'create', '-q', 'fix.bundle', `${base}..gridbuild/github-7`);
    const fix = { base, commit: await gitIn(repoDir, 'rev-parse', 'HEAD'), bundle: readFileSync(join(repoDir, 'fix.bundle')).toString('base64') };
    const ask = (name: string) => w.jobs.ask({ name, platforms: ['android'], agents: ['claude'], repos: ['acme/app'], month: '2026-01', spent: free });
    w.jobs.add({ repo: 'acme/app', task: w.issue, platforms: ['android'], agent: 'claude' });
    w.jobs.tend('acme/app', {});
    const a = ask('laptop') as Work;
    const claim = { machine: 'laptop', job: a.job, attempt: a.attempt };
    w.jobs.renew(claim, free, fix);
    w.jobs.end(claim, free, { state: 'waiting' });

    await keepKeys(w.desk.d.exec, 'acme/app', { [KEY]: 'made-up-key-in-a-fix' });
    assert.match((ask('studio') as { wait: string }).wait, /first searches its saved fix/);
    const b = await w.inCharge(async () => ask('studio')) as Work;
    assert.deepEqual([b.attempt, b.fix?.bundle], [2, kept ? fix.bundle : undefined]);
    assert.equal(await gitIn(w.desk.d.config.repoDir, 'for-each-ref', 'refs/gridbuild/github-7'), '');
  }
});

for (const moment of ['the AI engineer works', 'the fix is packed', 'the fix is searched']) test(`a key that another Gridbuild saves while ${moment} is found before its fix is sent`, async (c) => {
  const [{ HOME }, platform] = [process.env, process.platform];
  c.after(() => { process.env.HOME = HOME; Object.defineProperty(process, 'platform', { value: platform }); });
  process.env.HOME = tempDir('gridbuild-home-');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const late = `made-up-key-saved-while-${moment.replaceAll(' ', '-')}`;
  const mac = pretendMac();
  const w = await team();
  const laptop = await w.machine('laptop', (job) => {
    if (job.schema !== FIX_SCHEMA) return {};
    writeFiles(job.cwd, { 'b.txt': late });
    if (moment === 'the AI engineer works') mac.elsewhere('acme/app', KEY, late);
    return {};
  });
  await keyedApp(laptop, () => ['maya']);
  laptop.d.config.proof.android!.run = 'true';
  const { exec } = laptop.d;
  let packed = false;
  laptop.d.exec = (async (cmd, args, o) => {
    // The last search before it is sent.
    if (moment === 'the fix is packed' ? args[0] === 'bundle' : packed && args[0] === 'log') mac.elsewhere('acme/app', KEY, late);
    packed ||= args[0] === 'bundle';
    const r = mac.handle(cmd, args, o?.input);
    return r ? { code: 0, stdout: '', stderr: '', timedOut: false, ...r } : exec(cmd, args, o);
  }) as typeof exec;
  // The machine in charge runs in this process too, and would read the key for both: its Keychain doesn't answer here.
  w.jobs.add({ repo: 'acme/app', task: w.issue, platforms: ['android'], agent: 'claude' });
  await keepKeys(laptop.d.exec, 'acme/app', { [KEY]: 'made-up-key-from-before' });
  mac.elsewhere('acme/app', KEY, 'made-up-key-from-before');
  const sent: string[] = [];
  const { grid } = laptop.t;
  laptop.t.grid = (async (type: 'renew', body: { fix?: object }) => { if (body.fix) sent.push(type); return grid(type, body as never); }) as typeof grid;
  await w.inCharge(laptop.step);
  assert.deepEqual(sent, []);
  assert.match((await laptop.d.queue.list())[0].error!, /has one of the app's keys in it/);
});

test('a key that is taken away before the job it came for goes on is asked for again', async (c) => {
  const [{ HOME }, platform] = [process.env, process.platform];
  c.after(() => { process.env.HOME = HOME; Object.defineProperty(process, 'platform', { value: platform }); });
  process.env.HOME = tempDir('gridbuild-home-');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const mac = pretendMac();
  const w = await team();
  const laptop = await w.machine('laptop');
  await keyedApp(laptop, () => ['maya']);
  const { exec } = laptop.d;
  laptop.d.exec = (async (cmd, args, o) => {
    const r = mac.handle(cmd, args, o?.input);
    return r ? { code: 0, stdout: '', stderr: '', timedOut: false, ...r } : exec(cmd, args, o);
  }) as typeof exec;
  await w.inCharge(async () => {
    await laptop.step();
    assert.ok(w.job().needsKey);
    const take = async () => takeJob(laptop.d, laptop.t, { repo: 'acme/app', look: { wait: 'nothing' }, own: await ownTasks(laptop.d, laptop.t, 'acme/app'), start: async () => {} });
    // With it, the app shows that it needs a second one. Then the first goes, and a person skips the second.
    await keepKeys(laptop.d.exec, 'acme/app', { [KEY]: 'made-up-key-for-a-while' });
    const other = 'EXPO_PUBLIC_SECOND_KEY';
    await tried('acme/app', keyTimes('acme/app'), 'It did not build', { name: other, wrong: false });
    await resumeJobs(laptop.d);
    const asked = async () => (await laptop.d.queue.list())[0].needsKey?.name;
    assert.equal(await asked(), other);
    await dropKeys(laptop.d.exec, 'acme/app');
    await requestSkip(laptop.d.config.stateDir, 'github-7');
    await resumeJobs(laptop.d);
    assert.deepEqual([await take(), await asked()], [{ wait: 'nothing' }, KEY]);

    await keepKeys(laptop.d.exec, 'acme/app', { [KEY]: 'made-up-key-for-a-while' });
    mac.elsewhere('acme/app', KEY, 'made-up-key-for-a-while');
    await resumeJobs(laptop.d);
    const state = async () => (await laptop.d.queue.list())[0].state;
    assert.equal(await state(), 'queued');
    await dropKeys(laptop.d.exec, 'acme/app');
    assert.deepEqual(await take(), { wait: 'nothing' });
    assert.deepEqual([w.job().state, !!w.job().needsKey, w.job().attempts.length, await state()], ['blocked', true, 1, 'needs-key']);

    await requestSkip(laptop.d.config.stateDir, 'github-7');
    await resumeJobs(laptop.d);
    assert.deepEqual(await take(), { task: 'github-7' });
  });
});

test('a failed job waits for a person to remove its label, then starts over', async () => {
  const w = await team();
  let fails = true;
  const laptop = await w.machine('laptop', (job) => (job.schema === FIX_SCHEMA && fails ? { ok: false, error: 'gave up' } : {}));
  await w.inCharge(async () => {
    await laptop.step();
    assert.deepEqual([w.job().state, w.job().reason], ['failed', 'gave up']);
    await w.until(() => w.github.labels.has(FAILED));
    assert.equal(await laptop.step(), 'idle');
  });
  w.github.labels.delete(FAILED);
  fails = false;
  await w.inCharge(async () => { assert.equal(await laptop.step(), 'worked github-7'); });
  assert.deepEqual([w.job().state, w.job().attempts.length], ['done', 2]);
});

test('killed just as it takes a job again, a machine does not report how the last attempt ended', async () => {
  const w = await team();
  let fails = true;
  const laptop = await w.machine('laptop', (job) => (job.schema === FIX_SCHEMA && fails ? { ok: false, error: 'gave up' } : {}));
  await w.inCharge(async () => {
    await laptop.step();
    assert.equal(w.job().state, 'failed');
    w.jobs.unassign('7');
    fails = false;
    const { queue } = laptop.d;
    let killed = false;
    let end = () => {};
    laptop.d.queue = { ...queue, claim: () => { killed = true; return new Promise((done) => { end = () => done(undefined); }); } };
    const old = laptop.step();
    await w.until(() => killed);
    laptop.d.queue = queue;
    await laptop.step();
    assert.deepEqual([w.job().state, w.job().attempts.length], ['done', 2]);
    end();
    await old;
  });
});

test('a machine that is signed out, or where GitHub is out of reach, fails no job', async () => {
  const w = await team();
  const laptop = await w.machine('laptop');
  const { command } = laptop.d.config.agent;
  laptop.d.config.agent.command = 'claude';
  await w.inCharge(async () => {
    assert.equal(await laptop.step(), 'idle');
    assert.equal(w.job().state, 'waiting');
    laptop.d.config.agent.command = command;
    const { get } = laptop.d.sources[0];
    laptop.d.sources[0].get = async () => { throw new Error('HTTP 502'); };
    await laptop.step();
    assert.equal(w.job().state, 'waiting');
    laptop.d.sources[0].get = get;
    await laptop.step();
    assert.equal(w.job().state, 'done');
  });
});

test('in a public repo, a label that comes back counts only from someone who can write', async () => {
  const w = await team();
  w.desk.d.config.publicRepo = { draft: true, taskMinutes: 60 };
  const laptop = await w.machine('laptop', (job) => (job.schema === FIX_SCHEMA ? { ok: false, error: 'x' } : {}));
  await w.inCharge(laptop.step);
  w.jobs.unassign('7');
  w.github.labels.clear();
  await w.inCharge(async () => {});
  assert.equal(w.job().state, 'stopped');
  w.github.labels.add('gridbuild');
  w.github.labelledBy = 'stranger';
  await w.inCharge(async () => {});
  assert.equal(w.job().state, 'stopped');
  w.github.labelledBy = 'maya';
  await w.inCharge(async () => {});
  assert.equal(w.job().state, 'waiting');
});

test('a machine at the limit still tells the others what it spent', async () => {
  const w = await team();
  const laptop = await w.machine('laptop');
  for (const m of [w.desk, laptop]) m.d.config.limits.perMonthUsd = 5;
  await laptop.d.activity.log('agent.finished', { task: 'github-1', costUsd: 6 });
  await w.inCharge(async () => {
    await laptop.step();
    assert.match(await w.desk.step(), /^waiting: Gridbuild has spent \$6\.00/);
    await assert.rejects(onceInTeam(laptop.d, laptop.t, (await laptop.d.sources[0].get('7'))!), /monthly limit/);
  });
});

test('the limits of the team hold jobs back: money on every machine, and open pull requests', async () => {
  const w = await team();
  const laptop = await w.machine('laptop');
  w.desk.d.config.limits.perMonthUsd = 5;
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  w.jobs.ask({ name: 'studio', platforms: [], agents: [], repos: [], month, spent: { usd: 6, runs: 1, unknown: 0 } });
  await w.inCharge(async () => { assert.match(await laptop.step(), /^waiting: Gridbuild has spent \$6\.00/); });
  delete w.desk.d.config.limits.perMonthUsd;
  w.desk.d.config.publicRepo = { draft: true, maxOpenPrs: 1, taskMinutes: 60 };
  w.github.openPrs = 1;
  await w.inCharge(async () => { assert.match(await laptop.step(), /^waiting: .*maxOpenPrs/); });
  assert.equal(w.github.opened.length, 0);
  // The helper doesn't know the repo is public, and still can't get around what that asks for.
  w.github.openPrs = 0;
  await w.inCharge(laptop.step);
  const [pr] = w.github.opened;
  assert.deepEqual([pr.draft, pr.labels], [true, ['ai-assisted']]);
  assert.match(pr.body, /written by an AI engineer/);
});

test('`once` works an issue through the list, and a helper says so when the machine in charge is not watching', async () => {
  const w = await team();
  w.github.labels.clear();
  const laptop = await w.machine('laptop');
  const task = (await laptop.d.sources[0].get('7'))!;
  await assert.rejects(onceInTeam(laptop.d, laptop.t, task), /`gridbuild watch` isn't running for acme\/app on the machine in charge/);
  assert.deepEqual(w.jobs.status().jobs, [], 'and nothing is left waiting for another machine');
  const pr = await onceInTeam(w.desk.d, w.desk.t, task);
  assert.equal(pr?.url, 'https://github.com/acme/app/pull/1');
  await assert.rejects(onceInTeam(w.desk.d, w.desk.t, task), /already done/);
});

test('work from before there was a team is finished the old way', async () => {
  const w = await team();
  const laptop = await w.machine('laptop', (job) => (job.schema === FIX_SCHEMA ? { ok: false, error: 'x' } : {}));
  await watchStep(laptop.d, await connect(laptop.d));
  const pushed: string[] = [];
  laptop.d.host.push = async (pr) => { pushed.push(pr.branch); };
  laptop.d.host.open = async (req) => ({ url: 'https://github.com/acme/app/pull/3', number: 3, branch: req.branch, worktree: req.worktree });
  laptop.agent.run = (await w.machine('same')).agent.run;
  await laptop.d.queue.claim('github-7');
  await laptop.d.queue.release('github-7');
  assert.equal(await laptop.step(), 'worked github-7');
  assert.deepEqual(pushed, ['gridbuild/github-7']);
  assert.deepEqual(w.jobs.status().jobs, []);
});

test('the real command answers a helper, big fixes included, and moves jobs', async () => {
  const home = tempDir('gridbuild-answer-');
  const fleet = { machines: [{ name: 'desk' }, { name: 'laptop' }], thisMachine: 'desk', inCharge: 'desk', repos: ['acme/app'], models: {}, limits: {} };
  await writeFleet(fleet, join(home, '.gridbuild', 'config.json'));
  const jobs = jobList(join(home, '.gridbuild', 'grid.db'));
  jobs.tend('acme/app', {});
  jobs.add({ repo: 'acme/app', task: { id: 'github-7', source: 'github', ref: '7', title: 'Bug', body: '' }, platforms: [], agent: 'claude' });
  const cli = (args: string[], input = '') => run(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args], { input, cwd: home, env: { HOME: home, GRIDBUILD_TELEMETRY: '0' }, timeoutMs: 60_000 });
  const grid = sshGrid((_cmd, _args, o) => cli(['machines', 'answer', 'laptop'], o?.input), { host: 'desk', args: [] });
  const me = { platforms: [], agents: ['claude' as const], repos: ['acme/app'], month: '2026-01', spent: free };
  const work = (await grid('ask', me)) as Work;
  const bundle = randomBytes(10 * 1024 * 1024).toString('base64');
  await grid('renew', { job: work.job, attempt: 1, spent: free, fix: { base: 'a'.repeat(40), commit: 'b'.repeat(40), bundle } });
  assert.equal(((await grid('ask', me)) as Work).fix?.bundle === bundle, true);

  assert.equal((await cli(['machines', 'answer', 'laptop'])).stdout, 'gridbuild-hello laptop\n');
  assert.match((await cli(['machines', 'answer', 'stranger'], '{}')).stderr, /doesn't know a helper called stranger/);
  assert.match((await cli(['stop', '7'])).stdout, /^Stopped acme\/app#7\./);
  assert.equal(jobs.status().jobs[0].state, 'stopped');
  assert.match((await cli(['assign', '7', 'laptop'])).stdout, /^acme\/app#7 goes to laptop/);
  assert.match((await cli(['unassign', '#7'])).stdout, /back in the list/);
  assert.equal((await cli(['assign', '7'])).code, 2);
  assert.match((await cli(['assign', '8', 'laptop'])).stderr, /no job 8/);
});

test('status shows what each machine is doing and where each job is', () => {
  const now = Date.now();
  const m = (name: string, seenAt: number) => ({ name, platforms: [], agents: [], repos: [], month: '2026-01', spent: free, seenAt, freeMemoryGb: 8, freeDiskGb: 90 });
  const j = (ref: string, more: object) => ({ id: `acme/app#${ref}`, repo: 'acme/app', task: { id: `github-${ref}`, source: 'github', ref, title: `Bug ${ref}`, body: '' }, platforms: [], agent: 'claude' as const, state: 'waiting' as const, attempts: [], spent: [], lost: 0, ...more });
  const s: GridStatus = {
    machines: [m('desk', now), m('laptop', now - 20 * 60_000)],
    jobs: [j('1', { state: 'done', attempts: [{ machine: 'desk', startedAt: 1 }], pr: 'https://x/pull/1' }), j('2', { state: 'working', leaseUntil: now - 1, attempts: [{ machine: 'desk', startedAt: 1 }, { machine: 'laptop', startedAt: 1 }] }), j('3', { only: 'desk' })],
  };
  const text = formatTeam(s, { machines: ['desk', 'laptop', 'studio'], inCharge: 'desk' }, now);
  assert.match(text, /desk {4}free, 8 GB of memory and 90 GB of disk free \(last heard just now\) \[in charge\]/);
  assert.match(text, /laptop {2}working on acme\/app#2, but it stopped answering: another machine can take the job \(last heard 20 minutes ago\)/);
  assert.match(text, /studio {2}has not asked for work yet/);
  assert.match(text, /working {5}acme\/app#2 {2}Bug 2 {2}on laptop {2}attempt 2\n {2}waiting {5}acme\/app#3 {2}Bug 3 {2}for desk\n {2}done {8}acme\/app#1 {2}Bug 1 {2}on desk {2}https:\/\/x\/pull\/1/);
});
