// A job for an app that needs keys, start to finish. Every key is made up, and the Keychain is a pretend one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { closeFile, fenced, fenceProblems, keyedDir } from '../src/agent/fence.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA, PLAN_SCHEMA, PR_SCHEMA } from '../src/agent/prompt.ts';
import { dropAllKeys, dropKeys, hasMarked, hideAllKeys, hideSavedKeys, isReady, jobKeys, keepKeys, keyMark, mayUseKeys, openedAt, readiness, savedKeys, waitsForKey, withoutKeyNames } from '../src/app-keys.ts';
import { parseConfig } from '../src/config.ts';
import { run, type Exec } from '../src/exec.ts';
import { issueToTask } from '../src/github.ts';
import { openJobs } from '../src/grid/team.ts';
import { JobCantStart } from '../src/job.ts';
import { fileLessons } from '../src/lessons.ts';
import { thisMachine } from '../src/machines/here.ts';
import { requestSkip } from '../src/needs/jobs.ts';
import { keyedCheckout, keyedEnv, keyItNames, NeedsKey, refuseKeyInCommits } from '../src/proof/keyed.ts';
import { defaultAsk, setup as initialize } from '../src/setup.ts';
import { writeState } from '../src/state-file.ts';
import { dryRunHost } from '../src/pr/dryrun.ts';
import { cut, hideKeysInState, hideValues } from '../src/redact.ts';
import { recordPhase } from '../src/proof/proof.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { makeReady, openWithKeys, readyKeys } from '../src/trial.ts';
import type { AgentJob, Source, Task } from '../src/types.ts';
import { pretendMac } from './pretend-mac.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

// Only Macs keep keys. What is tested here is Gridbuild's own part, which is the same anywhere.
Object.defineProperty(process, 'platform', { value: 'darwin' });

const KEY = 'EXPO_PUBLIC_SHOP_KEY';
const GOOD = 'made-up-good-key';
/** For a shell: a command with a key in it is refused. */
const IN_PARTS = 'made-up-"good"-key';
const REPO = 'octo/shop';
const issue: Task = { id: 'github-42', source: 'github', ref: '42', title: 'The upgrade screen is blank', body: 'It stays blank.', authors: ['owner'] };

type Act = (job: AgentJob, step: 'fix' | 'film') => Promise<object | void> | object | void;

async function setup(act: Act, o: { writers?: boolean; run?: string; source?: string } = {}) {
  process.env.HOME = tempDir('gridbuild-home-');
  const repo = await fixtureRepo({ 'app.ts': o.source ?? `start(process.env.${KEY});\n`, '.gitignore': 'out/\n' });
  await gitIn(repo, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`);
  await gitIn(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const state = tempDir();
  // A build that leaves the key in what it makes, in what it prints, and in a cache.
  const build = `mkdir -p out && printf '%s' "$${KEY}" > out/app && cp app.ts out/source && echo "bundled ${KEY} is $${KEY}" && printf '%s' "$${KEY}" > "\${TMPDIR:-out}/cache-of-${process.pid}"`;
  const config = parseConfig({ stateDir: state, baseBranch: 'main', proof: { ios: { run: o.run ?? build } }, plan: { check: false } }, repo);
  const mac = pretendMac();
  const builds: { cwd: string; env: Record<string, string | undefined> }[] = [];
  const inner = gitAndFakes((cmd, args, opts) => mac.handle(cmd, args, opts.input));
  const exec = (async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('fetch')) return { code: 0, stdout: '', stderr: '', timedOut: false };
    if (cmd === '/bin/sh') builds.push({ cwd: opts!.cwd!, env: { ...opts!.env } });
    return inner(cmd, args, opts);
  }) as Exec;
  const agent = fakeAgent(async (job) => {
    const step = job.schema === FIX_SCHEMA ? 'fix' : job.schema === DRIVE_SCHEMA ? 'film' : undefined;
    if (!step) return {};
    const data = (await act(job, step)) ?? (step === 'film' ? { shown: true, note: 'It shows.' } : { wrong: 'a', changed: 'b', tested: 'c', notChecked: [] });
    return { data };
  });
  const opened: { body: string }[] = [];
  const pushed: string[] = [];
  const source: Source = { name: 'github', get: async () => issue, onlyWriters: async () => o.writers ?? true };
  const deps: RunnerDeps = {
    config, exec, queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(), agent, devices: [{ ...fakeDevice('ios'), frontApp: async () => 'com.shop' }], sources: [source], dryRun: false,
    host: {
      async publishProof() { return {}; },
      async push(r) { pushed.push(r.branch); },
      async open(r) { opened.push({ body: r.body }); return { url: 'https://github.com/octo/shop/pull/1', branch: r.branch, worktree: r.worktree }; },
    },
  };
  return { deps, repo, state, mac, builds, agent, opened, pushed };
}

/** Everything in a folder, except git's own. */
function allText(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.parentPath.includes('.git')).map((f) => readFileSync(join(f.parentPath, f.name), 'latin1')).join('\n');
}

test('keys: Gridbuild builds in its closed folder, the AI engineer gets only what came of it, and no key is left behind', async () => {
  let printed = '';
  const seen: string[] = [];
  const t = await setup(async (job, step) => {
    seen.push(job.prompt, JSON.stringify(job.env ?? {}));
    assert.equal(job.keyedApp, true);
    assert.ok(!job.cwd.startsWith(keyedDir()), 'it works in its own folder');
    if (step !== 'fix') { writeFiles(job.cwd, { 'stray.txt': 'left while filming' }); return; }
    writeFiles(job.cwd, { 'app.ts': `startWell(process.env.${KEY});\n`, 'new.ts': 'export {};\n' });
    const ask = /run `('[^`]+' ios)`/.exec(job.prompt)![1];
    assert.ok(!job.prompt.includes('mkdir -p out'), 'never the run command itself');
    const r = await run('/bin/sh', ['-c', ask], { cwd: job.cwd, timeoutMs: 60_000 });
    printed = r.stdout;
    assert.equal(r.code, 0);
    assert.ok(!existsSync(join(job.cwd, 'out')), 'no build in its worktree');
    const closed = readdirSync(keyedDir(), { recursive: true }).map(String);
    assert.ok(closed.some((f) => f.endsWith('app/out/app')) && closed.some((f) => f.endsWith('app/new.ts')), 'built from what it has now, uncommitted work included');
  });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  assert.equal(isReady(REPO), false, 'not before the app was seen open with them');
  await t.deps.queue.add(issue);
  assert.ok(await runOnce(t.deps, 'github-42'));

  assert.equal(isReady(REPO), true);
  assert.match(printed, /The app is built and open/);
  const withKey = t.builds.filter((b) => b.env[KEY]);
  assert.ok(withKey.length >= 4, 'the first look, before, asked for, after');
  for (const b of withKey) {
    assert.ok(b.cwd.startsWith(keyedDir()), b.cwd);
    assert.ok(b.env.TMPDIR!.startsWith(keyedDir()) && b.env.PATH!.startsWith(keyedDir()));
    assert.match(b.env.GRADLE_OPTS!, /daemon=false/);
  }
  assert.ok(t.agent.jobs.every((j) => !JSON.stringify(j).includes(GOOD)));
  const everywhere = [allText(t.state), allText(t.repo), printed, ...seen, t.opened[0].body, execFileSync('git', ['log', '-p', '--all'], { cwd: t.repo }).toString()].join('\n');
  for (const form of [GOOD, Buffer.from(GOOD).toString('base64').replace(/=+$/, ''), Buffer.from(GOOD).toString('hex')]) assert.ok(!everywhere.includes(form), form);
  assert.match(allText(t.state), /bundled EXPO_PUBLIC_SHOP_KEY is \[redacted\]/, 'the log is kept, without it');
  assert.deepEqual(readdirSync(keyedDir(), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()), [], 'the builds are gone');
  assert.ok(!allText(t.repo).includes('left while filming') && !execFileSync('git', ['log', '-p', '--all'], { cwd: t.repo }).toString().includes('stray'));
});

test('keys: a team\'s other machines can tell that they have the key a job needs, and never read its name', async () => {
  const t = await setup(() => {});
  const mark = keyMark(KEY);
  assert.equal(hasMarked(REPO, mark), false);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  assert.deepEqual([hasMarked(REPO, mark), hasMarked(REPO, keyMark('EXPO_PUBLIC_OTHER_KEY'))], [true, false]);
  assert.ok(!JSON.stringify(mark).includes(KEY));
  assert.notEqual(keyMark(KEY).hash, mark.hash, 'another one for each stop');
  assert.equal(openedAt(REPO), undefined, 'not before the app opened with it');
  assert.equal(withoutKeyNames(`it doesn't build without the key ${KEY}`), 'it doesn\'t build without the key (a key)');
});

test('keys: saving one takes it out of the jobs a team keeps on this machine', async () => {
  const t = await setup(() => {});
  const jobs = openJobs();
  jobs.add({ repo: REPO, task: { ...issue, title: `Broken with ${GOOD}` }, platforms: ['ios'], agent: 'claude' });
  assert.ok(JSON.stringify(jobs.status()).includes(GOOD));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  assert.ok(!JSON.stringify(jobs.status()).includes(GOOD));
  jobs.close();
});

test('keys: a task keeps every writer it ever had, and one nobody can name stays unknown', async () => {
  const queue = fileQueue(tempDir());
  const authors = async () => (await queue.list())[0].task.authors;
  await queue.add({ ...issue, authors: ['owner'] });
  await queue.add({ ...issue, authors: ['owner', ''] });
  await queue.add({ ...issue, authors: ['owner'] });
  assert.deepEqual(await authors(), ['owner', '']);
  const old = fileQueue(tempDir());
  await old.add({ ...issue, authors: undefined });
  await old.add({ ...issue, authors: ['owner'] });
  assert.deepEqual((await old.list())[0].task.authors, ['', 'owner']);
});

test('keys: a job from a stranger gets none, and what it can\'t show is NOT CHECKED', async () => {
  const t = await setup((_job, step) => (step === 'fix' ? writeFiles(_job.cwd, { 'b.ts': 'b' }) : { shown: false, note: 'blank', reproduced: true, reason: 'blank', missingKey: { name: KEY, seen: 'Invalid API key' } }), { writers: false });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await t.deps.queue.add(issue);
  assert.ok(await runOnce(t.deps, 'github-42'));
  const jobs = t.builds.filter((b) => !b.cwd.includes('/setup/'));
  assert.ok(jobs.length && jobs.every((b) => !b.env[KEY]));
  assert.match(t.opened[0].body, /NOT CHECKED: .*a key for this screen was missing\. Gridbuild gives an app's keys only to jobs written by people with write access/);
  assert.ok(!t.opened[0].body.includes(KEY) && !/\| PASS/.test(t.opened[0].body.split('\n').filter((l) => /video/.test(l)).join()));
});

test('keys: a job stops for a missing key with its work saved, goes on once the app opens with it, and asks again when it is wrong', async () => {
  let fixes = 0;
  const t = await setup((job, step) => {
    if (step === 'fix') { fixes++; writeFiles(job.cwd, { 'b.ts': 'b' }); return; }
    const closed = allText(keyedDir());
    if (job.prompt.includes('before the fix')) return;
    if (!closed.includes('made-up')) return { shown: false, note: 'It is blank', missingKey: { name: KEY, seen: 'The upgrade screen says "No API key".' } };
    if (!closed.includes(GOOD)) return { shown: false, note: 'It is blank', missingKey: { name: KEY, seen: 'The upgrade screen still shows "Invalid API key".' } };
    return undefined;
  });
  mkdirSync(keyedDir(), { recursive: true });
  await t.deps.queue.add(issue);
  const item = async () => (await t.deps.queue.list())[0];
  assert.equal(await runOnce(t.deps, 'github-42'), undefined);
  assert.deepEqual([(await item()).state, (await item()).needsKey?.name, (await item()).needsKey?.wrong, waitsForKey(REPO), isReady(REPO)], ['needs-key', KEY, false, true, true]);
  assert.equal(await t.deps.queue.claim('github-42'), undefined);
  await assert.rejects(runOnce(t.deps, 'github-42'), /Job 42 needs the key EXPO_PUBLIC_SHOP_KEY/);

  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [KEY]: 'made-up-wrong-key' });
  assert.equal(await runOnce(t.deps, 'github-42'), undefined);
  assert.deepEqual([(await item()).state, (await item()).needsKey?.wrong, (await item()).needsKey?.why], ['needs-key', true, 'The upgrade screen still shows "Invalid API key".']);

  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  assert.ok(await runOnce(t.deps, 'github-42'));
  assert.deepEqual([fixes, waitsForKey(REPO), (await item()).state], [1, false, 'done'], 'the fix was made once');
});

test('keys: told to go on without one, the job finishes and never says PASS for what it didn\'t see', async () => {
  const t = await setup((job, step) => {
    if (step === 'fix') { writeFiles(job.cwd, { 'b.ts': 'b' }); return; }
    return job.prompt.includes('before the fix') ? undefined : { shown: false, note: 'blank', missingKey: { name: KEY, seen: 'No API key.' } };
  });
  await t.deps.queue.add(issue);
  await runOnce(t.deps, 'github-42');
  await requestSkip(t.state, 'github-42');
  assert.ok(await runOnce(t.deps, 'github-42'));
  const { body } = t.opened[0];
  assert.match(body, /iOS Simulator video \| NOT CHECKED: .*a key for this screen was missing/);
  assert.ok(!body.includes(KEY));
});

test('keys: a job told to go on without one key still takes another one that comes later', async () => {
  const OTHER = 'EXPO_PUBLIC_MAPS_KEY';
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' }); }, { run: `[ -n "$${OTHER}" ] || { echo "${OTHER} is not set"; exit 1; }` });
  writeFiles(t.repo, { 'maps.ts': `start(process.env.${OTHER});\n` });
  await gitIn(t.repo, 'add', '-A');
  await gitIn(t.repo, 'commit', '-qm', 'Add maps');
  await gitIn(t.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const { queue, exec } = t.deps;
  const needs = (name: string) => ({ repo: REPO, repoDir: t.repo, name, why: '', wrong: false });
  await queue.add(issue);
  await queue.claim('github-42');
  await queue.awaitKey('github-42', needs(OTHER));
  await queue.keySettled('github-42', true);
  await queue.claim('github-42');
  await queue.awaitKey('github-42', needs(KEY));
  await assert.rejects(runOnce(t.deps, 'github-42'), /Job 42 needs the key EXPO_PUBLIC_SHOP_KEY/);

  t.builds.length = 0;
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(exec, REPO, { [KEY]: GOOD });
  assert.ok(await runOnce(t.deps, 'github-42'));
  assert.equal(t.builds[0].env[KEY], GOOD, 'the new key was tried');
  assert.equal((await queue.list())[0].state, 'done');
  assert.match(t.opened[0].body, /NOT CHECKED/);
});

test('keys: an app that doesn\'t open with its key takes no jobs, and says why', async () => {
  const t = await setup(() => undefined, { run: `[ -z "$${KEY}" ] || { echo "error: bad key $${KEY}"; exit 1; }` });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await t.deps.queue.add(issue);
  await assert.rejects(runOnce(t.deps, 'github-42'), (e: Error) => /didn't open here with its keys/.test(e.message) && !e.message.includes(GOOD));
  assert.equal(readiness(REPO).state, 'failed');
  assert.equal((await t.deps.queue.list())[0].state, 'queued');
});

test('keys: a commit with a key in it is never pushed', async () => {
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': `const k = '${GOOD}';` }); });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await t.deps.queue.add(issue);
  assert.equal(await runOnce(t.deps, 'github-42'), undefined);
  const [item] = await t.deps.queue.list();
  assert.match(item.error!, /has one of the app's keys in it, so nothing was pushed/);
  assert.deepEqual([t.pushed, item.error!.includes(GOOD)], [[], false]);

  // It is remembered: once the key was changed, nothing here knows the old one any more.
  const at = { worktree: join(t.state, 'worktrees/github-42'), base: 'origin/main', runDir: join(t.state, 'runs/github-42') };
  const noted = join(at.runDir, 'commits-with-keys.json');
  const bad = (await gitIn(at.worktree, 'rev-parse', 'HEAD')).trim();
  assert.deepEqual(JSON.parse(readFileSync(noted, 'utf8')), [bad]);
  await gitIn(at.worktree, 'commit', '-q', '--allow-empty', '-m', 'Later');
  await refuseKeyInCommits(t.deps.exec, { ...at, base: bad });
  await writeState(noted, [(await gitIn(at.worktree, 'rev-parse', 'HEAD')).trim()]);
  await assert.rejects(refuseKeyInCommits(t.deps.exec, { ...at, base: bad }), /nothing was pushed/);

  // Taking one out that was there before is fine. Putting it in first is not, nor is naming it.
  const clean = { ...at, runDir: tempDir(), base: bad };
  const commit = async (message: string) => { await gitIn(at.worktree, 'add', '-A'); await gitIn(at.worktree, 'commit', '-q', '--allow-empty', '-m', message); };
  writeFiles(at.worktree, { 'b.ts': 'const k = process.env.K;' });
  await commit('Read it from the settings\n\n- no longer in the code');
  await refuseKeyInCommits(t.deps.exec, clean);
  await commit(`Done\n\n- it was ${GOOD}`);
  await assert.rejects(refuseKeyInCommits(t.deps.exec, clean), /nothing was pushed/);
});

test('keys: what the AI engineer cost counts, also when it commits a key itself', async () => {
  const t = await setup(async (job, step) => {
    if (step !== 'fix') return;
    writeFiles(job.cwd, { 'b.ts': `const k = '${GOOD}';` });
    await gitIn(job.cwd, 'add', '-A');
    await gitIn(job.cwd, 'commit', '-qm', 'Mine');
  });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await t.deps.queue.add(issue);
  await runOnce(t.deps, 'github-42');
  assert.match((await t.deps.queue.list())[0].error!, /has one of the app's keys in it/);
  assert.ok((await t.deps.activity.read()).some((e) => e.type === 'agent.finished' && e.step === 'fix' && e.costUsd === 0.01));
});

test('keys: they are kept for the repo the code came from, and only where the AI engineer can\'t look', async () => {
  const t = await setup(() => undefined);
  await keepKeys(t.deps.exec, 'Octo/Shop', { [KEY]: GOOD });
  assert.deepEqual(savedKeys(REPO), [KEY]);
  assert.ok(t.mac.lines.every((l) => !l.includes(GOOD)), 'not even in a command it reads');
  const index = readFileSync(join(homedir(), '.gridbuild/keys/apps.json'), 'utf8');
  assert.ok(index.includes(KEY) && !index.includes(GOOD));

  // A stranger's gridbuild.json can't ask for another app's keys.
  const other = await fixtureRepo({ 'app.ts': `start(process.env.${KEY})` });
  await gitIn(other, 'remote', 'add', 'origin', 'https://github.com/stranger/other.git');
  const config = parseConfig({ github: { repo: REPO }, stateDir: tempDir() }, other);
  assert.deepEqual((await jobKeys({ exec: t.deps.exec, config, names: [KEY], allowed: async () => true }))?.values, {});

  const open = pretendMac({ open: true });
  const leaky = gitAndFakes((cmd, args, opts) => open.handle(cmd, args, opts.input));
  await assert.rejects(keepKeys(leaky, 'octo/two', { [KEY]: GOOD }), /Nothing was saved/);
  assert.equal(open.lines.length, 0);
  await assert.rejects(keepKeys(t.deps.exec, 'octo/two', { [KEY]: GOOD }, 'linux'), /only in a Mac's Keychain\. Nothing was saved/);

  assert.equal(fenceProblems({ provider: 'codex', args: ['--sandbox', 'workspace-write'] }).length, 1);
  assert.equal(fenceProblems({ provider: 'codex', args: ['--dangerously-bypass-approvals-and-sandbox'] }).length, 0);
  assert.equal(await mayUseKeys([], { ...issue, source: 'pull request', change: { before: 'a', after: 'b' } }), false);
  assert.equal(await dropAllKeys(t.deps.exec), 1);
  assert.deepEqual([savedKeys(REPO), [...t.mac.items.keys()].filter((k) => k.includes('octo')).length], [[], 0]);
});

test('keys: the xcodebuild of a build with keys never finds itself, whatever comes first in the path', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const app = join(keyedDir(), 'shop', 'github-42', 'app');
  mkdirSync(app, { recursive: true });
  const env = await keyedEnv(app, { repo: REPO, repoDir: app, values: {}, names: [], skipped: [] }, { PATH: process.env.PATH! });
  const script = env.PATH.split(':')[0];
  // npx puts the app's own folder in front.
  const r = await run('/bin/sh', ['-c', 'xcodebuild -version'], { env: { ...env, PATH: `${app}/node_modules/.bin:${env.PATH}` }, timeoutMs: 60_000 });
  assert.equal(r.timedOut, false);
  assert.match(readFileSync(join(script, 'xcodebuild'), 'utf8'), /exec \/usr\/bin\/xcodebuild -derivedDataPath/);
});

test('keys: an app that needs two is asked for each, and can go on without the second', async () => {
  const second = 'EXPO_PUBLIC_MAPS_KEY';
  const need = (n: string) => `if test -z "$${n}"; then echo "Set ${n}"; exit 1; fi`;
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' }); }, { run: `${need(KEY)}; ${need(second)}`, source: `start(process.env.${KEY}, process.env.${second});\n` });
  const waitsFor = async () => (await t.deps.queue.list())[0].needsKey?.name;
  await runOnce(t.deps, '42');
  assert.equal(await waitsFor(), KEY);
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await assert.rejects(runOnce(t.deps, '42'));
  assert.equal(await waitsFor(), second);
  await requestSkip(t.state, 'github-42');
  await runOnce(t.deps, '42');
  assert.deepEqual(savedKeys(REPO), [KEY], 'the one that is fine stays');
  assert.match((await makeReady({ ...t.deps, locked: true }))!, /doesn't build here without the key EXPO_PUBLIC_MAPS_KEY/, 'the app\'s other jobs still wait for it');
  assert.equal(isReady(REPO), false);
  assert.match(t.opened[0].body, /NOT CHECKED/);
  assert.match(t.opened[0].body, /a key for this screen was missing/);
});

test('keys: one changed while the app was opening isn\'t taken for one that works', async () => {
  const t = await setup(() => undefined);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  let changed = false;
  const ios = { ...t.deps.devices[0], frontApp: async () => {
    if (!changed) { changed = true; await new Promise((r) => setTimeout(r, 5)); await keepKeys(t.deps.exec, REPO, { [KEY]: 'made-up-new-key' }); }
    return 'com.shop';
  } };
  assert.match((await makeReady({ ...t.deps, devices: [ios] }))!, /changed while it was opened/);
  assert.equal(isReady(REPO), false);
  assert.equal(await makeReady({ ...t.deps, devices: [ios] }), undefined);

  // Taking one away counts as a change too.
  await keepKeys(t.deps.exec, REPO, { EXPO_PUBLIC_MAPS_KEY: 'made-up-maps-key' });
  let dropped = false;
  const other = { ...ios, frontApp: async () => { if (!dropped) { dropped = true; await dropKeys(t.deps.exec, REPO, [KEY]); } return 'com.shop'; } };
  assert.match((await makeReady({ ...t.deps, devices: [other] }))!, /changed while it was opened/);
});

test('keys: one changed while a job runs isn\'t used before the app opened with it', async () => {
  let opened = 0;
  const t = await setup(async (job, step) => {
    if (step !== 'fix') return;
    writeFiles(job.cwd, { 'b.ts': 'b' });
    await new Promise((r) => setTimeout(r, 5));
    await keepKeys(t.deps.exec, REPO, { [KEY]: 'made-up-new-key' });
    opened = (await t.deps.activity.read()).filter((e) => e.type === 'app.opened').length;
  });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  assert.ok(await runOnce(t.deps, '42'));
  assert.equal((await t.deps.activity.read()).filter((e) => e.type === 'app.opened').length, opened + 1);
  assert.equal(isReady(REPO), true);
});

test('keys: a fix that reads a new setting is asked for its key', async () => {
  const second = 'EXPO_PUBLIC_MAPS_KEY';
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'map.ts': `map(process.env.${second});\n` }); }, { run: `if test -e map.ts && test -z "$${second}"; then echo "Set ${second}"; exit 1; fi` });
  await runOnce(t.deps, '42');
  assert.deepEqual([(await t.deps.queue.list())[0].needsKey?.name, t.opened.length], [second, 0]);
});

test('keys: one in the text of a job is hidden before anything is kept, also in a new process', async () => {
  const t = await setup(() => undefined);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  // As after a restart: this process never saw this value.
  const other = 'made-up-key-from-before';
  for (const id of t.mac.items.keys()) if (id.includes(REPO)) t.mac.items.set(id, Buffer.from(other).toString('base64'));
  const task = { ...issue, title: `Fails at /v1?key=${other}`, body: `curl ${other}` };
  await runOnce({ ...t.deps, sources: [{ ...t.deps.sources[0], get: async () => task }] }, '42').catch(() => {});
  assert.match((await t.deps.queue.list())[0].task.title, /^Fails at/);
  assert.ok(!allText(t.state).includes(other));
});

test('keys: a job told to go on without a saved key doesn\'t build with it', async () => {
  const t = await setup(() => undefined);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  const keys = await jobKeys({ exec: t.deps.exec, config: t.deps.config, names: [KEY], allowed: async () => true, skipped: [KEY] });
  assert.deepEqual([keys?.values, keys?.names], [{}, [KEY]]);
});

test('keys: the trial build of init opens the app with the keys it has', async () => {
  const t = await setup(() => undefined);
  writeFiles(t.repo, { 'gridbuild.json': JSON.stringify({ stateDir: t.state, proof: { ios: { run: `test "$${KEY}" = ${IN_PARTS}` } } }) });
  const said: string[] = [];
  const init = () => initialize({ repoDir: t.repo, exec: t.deps.exec, terminal: async () => 0, ask: defaultAsk, interactive: false, write: (l) => said.push(l), platform: 'darwin', env: {}, devices: t.deps.devices, answers: { tryBuild: true, install: [] } });
  await init();
  assert.match(said.join('\n'), /the build does not work yet/);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  said.length = 0;
  await init();
  assert.match(said.join('\n'), /iOS Simulator: works/);
  assert.equal(isReady(REPO), true);
});

test('keys: a copy that can\'t be told to be the app\'s own is never said to open with its keys', async () => {
  const t = await setup(() => undefined);
  writeFiles(t.repo, { 'gridbuild.json': JSON.stringify({ stateDir: t.state, proof: { ios: { run: 'true' } } }) });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  const build = () => thisMachine({ exec: t.deps.exec, devices: t.deps.devices, env: {} })('build', { repo: REPO, config: {}, dir: t.repo });
  await gitIn(t.repo, 'remote', 'set-url', 'origin', `git@work:${REPO}.git`);
  await assert.rejects(build(), /has another address as its origin, so it can't be built with the app's keys/);
  assert.equal(t.builds.length, 0);
  await gitIn(t.repo, 'remote', 'set-url', 'origin', `https://github.com/${REPO}.git`);
  assert.deepEqual([(await build()).map((x) => x.result), isReady(REPO)], [['opened'], true]);
});

test('keys: a video of a key that didn\'t work is never kept', async () => {
  const answer: Record<string, unknown> = { shown: false, note: 'refused', missingKey: { name: KEY, seen: 'Invalid API key' } };
  const t = await setup((_job, step) => (step === 'film' ? answer : undefined));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  const keys = (await jobKeys({ exec: t.deps.exec, config: t.deps.config, names: [KEY], allowed: async () => true }))!;
  const film = async (skipped: string[]) => {
    const worktree = await keyedCheckout(t.deps, 'x', await gitIn(t.repo, 'rev-parse', 'HEAD'));
    return recordPhase({ ...t.deps, keys: { ...keys, skipped }, workdir: t.repo }, { task: issue, worktree, outDir: join(t.state, 'proof'), phase: 'after' });
  };
  // As after a review, where no one is asked.
  const filmed = await film([KEY]);
  assert.deepEqual([filmed.videos, filmed.notChecked], [[], ['iOS Simulator after video: a key for this screen didn\'t work']]);
  await assert.rejects(film([]), NeedsKey);
  const videos = () => readdirSync(join(t.state, 'proof')).filter((f) => f.endsWith('.mp4'));
  assert.deepEqual(videos(), []);

  // Whatever else it answers, a key it names was on screen.
  const given = { ...answer };
  for (const other of [{ missingKey: { name: 'the shop key', seen: 'Invalid API key' } }, { shown: true }, { shown: true, missingKey: { name: '', seen: 'Invalid API key' } }, { shown: true, reproduced: true }]) {
    Object.assign(answer, other);
    assert.deepEqual([(await film([])).videos, videos()], [[], []], JSON.stringify(other));
  }
  // Also once no key is known here any more: the installed app may still have one.
  const without = await recordPhase({ ...t.deps, workdir: undefined }, { task: issue, worktree: t.repo, outDir: join(t.state, 'proof'), phase: 'after' });
  assert.deepEqual([without.videos, videos()], [[], []]);
  // An empty name is no report.
  Object.assign(answer, given, { shown: true, missingKey: { name: 'none', seen: '' } });
  assert.equal((await film([])).videos.length, 1);
  Object.assign(answer, given);

  // Nobody could look through its answer.
  const { agent } = t.deps;
  t.deps.agent = { ...agent, run: async (job) => { await agent.run(job); return { ok: false, text: '', error: 'The saved keys can\'t be read', unread: true }; } };
  assert.deepEqual([(await film([])).videos, videos()], [[], []]);
  t.deps.agent = agent;

  // The log can't be written.
  const { activity } = t.deps;
  t.deps.activity = { ...activity, log: async (type, data) => { if (type === 'agent.finished') throw new Error('No space left'); await activity.log(type, data); } };
  assert.deepEqual([(await film([])).videos, videos()], [[], []]);
  t.deps.activity = activity;

  // A recorder that leaves a video, and then fails.
  const [ios] = t.deps.devices;
  t.deps.devices[0] = { ...ios, record: async (id, file) => {
    const r = await ios.record(id, file);
    return { stop: async () => { await r.stop(); writeFiles(join(t.state, 'proof'), { 'ios-after.mp4': 'x' }); throw new Error('ended early'); } };
  } };
  await assert.rejects(film([]), NeedsKey);
  assert.deepEqual(videos(), []);

  // Cleaning up fails.
  t.deps.devices[0] = ios;
  const { exec } = t.deps;
  t.deps.exec = async (cmd, args, o) => (args.includes('clean') ? { code: 128, stdout: '', stderr: 'index.lock exists', timedOut: false } : exec(cmd, args, o));
  await assert.rejects(film([]), NeedsKey);
  assert.deepEqual(videos(), []);
  t.deps.exec = exec;

  // A build without the key, where the app may still show one from before.
  keys.values = {};
  assert.deepEqual([(await film([KEY])).videos, videos()], [[], []]);
});

test('keys: a fix with a key in it is remembered, also when a limit stops the job right after', async () => {
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': `const k = '${GOOD}';` }); });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  t.deps.config.limits = { perTaskUsd: 0.015 };
  assert.equal(await runOnce(t.deps, '42'), undefined);
  assert.equal(JSON.parse(readFileSync(join(t.state, 'runs/github-42/commits-with-keys.json'), 'utf8')).length, 1);

  await t.deps.queue.fail('github-42', `a hook said ${GOOD}`);
  assert.match(readFileSync(join(t.state, 'queue.json'), 'utf8'), /a hook said \[redacted\]/);
});

test('keys: the AI engineer stays closed off for as long as a build with keys is there', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const calls = gitAndFakes(() => ({}));
  const starts = async () => { await fenced(calls)('claude', [], { timeoutMs: 1000 }); return calls.calls.at(-1)!.cmd; };
  assert.equal(await starts(), 'claude');
  mkdirSync(join(keyedDir(), 'shop', 'github-42'), { recursive: true });
  assert.equal(await starts(), '/usr/bin/sandbox-exec');
});

test('keys: a build that says a key it got is wrong asks for it again', async () => {
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'map.ts': `map(process.env.${KEY});\n` }); }, { source: 'start();\n', run: `if test -e map.ts && test "$${KEY}" != ${IN_PARTS}; then echo "${KEY} is invalid"; exit 1; fi` });
  await keepKeys(t.deps.exec, REPO, { [KEY]: 'made-up-wrong-key' });
  await runOnce(t.deps, '42');
  const [item] = await t.deps.queue.list();
  assert.deepEqual([item.state, item.needsKey?.name, item.needsKey?.wrong, t.opened.length], ['needs-key', KEY, true, 0]);
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  assert.ok(await runOnce(t.deps, '42'));
});

test('keys: of two keys, the one the build refuses is the one asked for', async () => {
  const second = 'EXPO_PUBLIC_MAPS_KEY';
  const t = await setup(() => undefined, { source: `start(process.env.${KEY}, process.env.${second});\n`, run: `if test "$${KEY}" != ${IN_PARTS}; then echo "${KEY} is invalid"; exit 1; fi` });
  await keepKeys(t.deps.exec, REPO, { [KEY]: 'made-up-wrong-key' });
  await t.deps.queue.add(issue);
  await t.deps.queue.claim('github-42');
  await t.deps.queue.awaitKey('github-42', { repo: REPO, repoDir: t.repo, name: second, why: 'x', wrong: false });
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [second]: 'made-up-maps-key' });
  await assert.rejects(runOnce(t.deps, '42'), /it says the key EXPO_PUBLIC_SHOP_KEY isn't right/);
  const [item] = await t.deps.queue.list();
  assert.deepEqual([item.needsKey?.name, item.needsKey?.wrong], [KEY, true]);
});

test('keys: a changed key never builds on top of what the old one left', async () => {
  const t = await setup(() => undefined);
  const commit = (await gitIn(t.repo, 'rev-parse', 'HEAD')).trim();
  const checkout = (value: string) => keyedCheckout({ ...t.deps, keys: { repo: REPO, repoDir: t.repo, values: { [KEY]: value }, names: [KEY], skipped: [] } }, 'x', commit);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  const path = await checkout('made-up-old-key');
  writeFiles(path, { 'out/made': 'made-up-old-key' });
  await checkout('made-up-old-key');
  assert.ok(existsSync(join(path, 'out/made')));
  await checkout(GOOD);
  assert.ok(!existsSync(join(path, 'out/made')));

  // Removed while the job runs: the next build doesn't get it, nor what was built with it.
  const keys = { repo: REPO, repoDir: t.repo, values: { [KEY]: GOOD }, names: [KEY], skipped: [] };
  writeFiles(path, { 'out/made': GOOD });
  assert.equal((await keyedEnv(path, keys, {}))[KEY], GOOD);
  await dropKeys(t.deps.exec, REPO);
  await checkout(GOOD);
  assert.ok(!existsSync(join(path, 'out/made')));
  assert.equal((await keyedEnv(path, keys, {}))[KEY], undefined);
  const { key } = keyItNames(keys, `${KEY} is not set`);
  assert.deepEqual([key?.name, key?.wrong], [KEY, false], 'a build that stops for it asks for it again');
});

test('keys: no step of a job can reach the server that has the app with its keys', async () => {
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' }); });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  t.deps.config.plan.check = true;
  assert.ok(await runOnce(t.deps, '42'));
  const schemas = t.agent.jobs.map((j) => j.schema);
  for (const schema of [PLAN_SCHEMA, FIX_SCHEMA, DRIVE_SCHEMA, PR_SCHEMA]) assert.ok(schemas.includes(schema));
  assert.ok(t.agent.jobs.every((j) => j.keyedApp === true));
});

test('keys: a dry run that started from commits GitHub doesn\'t have never goes on for real with them', async () => {
  const t = await setup((job, step) => {
    if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' });
    return step === 'film' && !allText(keyedDir()).includes(GOOD) ? { shown: false, note: 'blank', missingKey: { name: KEY, seen: 'No API key' } } : undefined;
  });
  mkdirSync(keyedDir(), { recursive: true });
  await gitIn(t.repo, 'checkout', '-q', '-B', 'main');
  writeFiles(t.repo, { 'notes.ts': 'mine\n' });
  await gitIn(t.repo, 'add', '-A');
  await gitIn(t.repo, 'commit', '-qm', 'Not pushed yet');
  await runOnce({ ...t.deps, dryRun: true }, '42');
  assert.equal((await t.deps.queue.list())[0].state, 'needs-key');

  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await runOnce(t.deps, '42');
  const [item] = await t.deps.queue.list();
  assert.deepEqual([t.pushed, item.state], [[], 'failed']);
  assert.match(item.error!, /starts from commits that main on GitHub doesn't have/);

  // Once they are on GitHub, it goes on where it was.
  await gitIn(t.repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  assert.ok(await runOnce(t.deps, '42'));
  assert.equal(t.pushed.length, 1);
});

test('keys: work done while a job waits for its key is tested and filmed again, and loose edits wait for a person', async () => {
  let asked = false;
  const t = await setup((job, step) => {
    if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' });
    if (step === 'fix' || job.prompt.includes('before the fix') || asked) return undefined;
    asked = true;
    return { shown: false, note: 'blank', missingKey: { name: KEY, seen: 'No API key' } };
  });
  t.deps.config.test = 'test ! -e broken.ts';
  await runOnce(t.deps, '42');
  assert.equal((await t.deps.queue.list())[0].state, 'needs-key');
  const worktree = join(t.state, 'worktrees/github-42');
  writeFiles(worktree, { 'broken.ts': 'x' });
  await gitIn(worktree, 'add', '-A');
  await gitIn(worktree, 'commit', '-qm', 'Mine');
  writeFiles(worktree, { 'draft.ts': 'my draft' });

  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await runOnce(t.deps, '42');
  assert.match((await t.deps.queue.list())[0].error!, /uncommitted changes in .*left them as they are/);
  assert.equal(readFileSync(join(worktree, 'draft.ts'), 'utf8'), 'my draft');
  renameSync(join(worktree, 'draft.ts'), join(t.state, 'draft.ts'));
  assert.ok(await runOnce(t.deps, '42'));
  assert.match(t.opened[0].body, /tests.*FAIL/i);
});

for (const key of ['this app\'s', 'one sent only to another machine']) test(`keys: a file left in a paused job's folder is never copied or thrown away, staged or not (${key})`, async () => {
  let asked = false;
  const t = await setup((job, step) => {
    if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' });
    if (step === 'fix' || job.prompt.includes('before the fix') || asked) return undefined;
    asked = true;
    return { shown: false, note: 'blank', missingKey: { name: KEY, seen: 'No API key' } };
  });
  await runOnce(t.deps, '42');
  const worktree = join(t.state, 'worktrees/github-42');
  const [staged, loose] = ['made-up-staged-value', 'made-up-loose-value'];
  writeFiles(worktree, { 'my.env': `${KEY}=${staged}\n` });
  await gitIn(worktree, 'add', 'my.env');
  renameSync(join(worktree, 'my.env'), join(t.state, 'moved.env'));
  writeFiles(worktree, { 'other.env': `${KEY}=${loose}\n` });
  await new Promise((r) => setTimeout(r, 5));
  if (key === 'this app\'s') await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  else { closeFile(join(worktree, 'other.env')); await requestSkip(t.state, 'github-42'); }
  await runOnce(t.deps, '42');
  const [item] = await t.deps.queue.list();
  assert.match(item.error!, /left them as they are/);
  assert.deepEqual([t.pushed, readFileSync(join(worktree, 'other.env'), 'utf8'), await gitIn(worktree, 'show', ':my.env')], [[], `${KEY}=${loose}\n`, `${KEY}=${staged}`]);
  assert.doesNotMatch(allText(join(t.state, 'runs')), /made-up-(staged|loose)/);
});

test('keys: after Ctrl-C in a build with keys, the next start makes its closed checkout again', async () => {
  const stop = new AbortController();
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' }); else if (isReady(REPO)) stop.abort(); });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  const inner = t.deps.exec;
  const exec = (async (cmd, args, opts) => (stop.signal.aborted && !opts?.whileStopping ? { code: 130, stdout: '', stderr: 'Gridbuild is stopping', timedOut: false } : inner(cmd, args, opts))) as Exec;
  assert.equal(await runOnce({ ...t.deps, exec, signal: stop.signal }, '42'), undefined);
  assert.doesNotMatch(await gitIn(t.repo, 'worktree', 'list', '--porcelain'), /keyed/);
  await t.deps.queue.release('github-42');

  // One an older stop left: its folder is gone, and git still has it locked.
  const left = await keyedCheckout(t.deps, 'github-42', 'HEAD');
  renameSync(left, join(t.state, 'gone'));
  assert.ok(await runOnce(t.deps, '42'), (await t.deps.queue.list())[0].error);
  assert.doesNotMatch(await gitIn(t.repo, 'worktree', 'list', '--porcelain'), /keyed/);
});

test('keys: one in a command of gridbuild.json stops every job and trial build, and an older one leaves the saved progress', async () => {
  const t = await setup(() => undefined, { writers: false, run: `KEY=${GOOD} true` });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await assert.rejects(runOnce(t.deps, '42'), /A command or link in gridbuild\.json has one of the saved keys in it/);
  assert.match((await openWithKeys({ ...t.deps, repo: REPO, locked: true })).why!, /A command or link in gridbuild\.json has one of the saved keys/);
  const args = { ...t.deps.config, proof: { ...t.deps.config.proof, ios: undefined }, agent: { ...t.deps.config.agent, args: ['--header', GOOD] } };
  await assert.rejects(hideSavedKeys(t.deps.exec, args), /has one of the saved keys/);
  await assert.rejects(hideSavedKeys(t.deps.exec, { ...args, agent: t.deps.config.agent, test: `npm test ${GOOD}` }), /has one of the saved keys/);
  await assert.rejects(hideSavedKeys(t.deps.exec, { ...args, agent: t.deps.config.agent, proof: { ...args.proof, deepLink: `shop://open?token=${GOOD}` } }), /has one of the saved keys/);
  assert.deepEqual([t.builds.length, t.agent.jobs.length], [0, 0]);
  assert.equal(hideKeysInState({ tests: { command: `npm test ${GOOD}` } }).tests.command, 'npm test [redacted]');
});

test('keys: Ctrl-C waits until the closed checkout is gone', async () => {
  const t = await setup(() => undefined);
  const src = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const r = await run(process.execPath, ['--input-type=module', '-e', `import { existsSync, writeFileSync } from 'node:fs';
import { run, shutdown } from ${src('exec.ts')};
import { keyedCheckout } from ${src('proof/keyed.ts')};
const slow = async (cmd, args, o) => { if (args.includes('unlock')) await new Promise((r) => setTimeout(r, 300)); return run(cmd, args, o); };
const path = await keyedCheckout({ exec: slow, config: ${JSON.stringify({ repoDir: t.repo, stateDir: t.state })} }, 'x', 'HEAD');
writeFileSync(path + '/built', 'x');
const before = existsSync(path);
await shutdown();
console.log(before, existsSync(path));
process.exit();`], { env: { HOME: homedir() } });
  assert.equal(r.stdout, 'true false\n', r.stderr);
  assert.doesNotMatch(await gitIn(t.repo, 'worktree', 'list', '--porcelain'), /keyed/);
});

test('keys: no job or trial build starts while another app\'s key can\'t be read, also when it could be before', async () => {
  const t = await setup(() => undefined);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await keepKeys(t.deps.exec, 'octo/other', { [KEY]: 'made-up-other-key' });
  assert.equal(await hideAllKeys(t.deps.exec), true);
  t.mac.broken.on = /find-generic.*octo\/other/;
  const { why } = await openWithKeys({ ...t.deps, repo: REPO, locked: true });
  assert.match(why!, /Not every key saved on this Mac can be read/);
  assert.deepEqual([t.builds.length, isReady(REPO)], [0, false]);
  await assert.rejects(runOnce(t.deps, '42'), /Not every key saved on this Mac can be read/);
  assert.deepEqual([await t.deps.queue.list(), t.agent.jobs.length], [[], 0]);
});

test('keys: text from before a key was added has none of it in a job: the task, and the lessons of other apps', async () => {
  const t = await setup(() => undefined);
  const [mine, theirs] = ['pk-mine-older-than-this-process', 'pk-theirs-older-than-this-process'];
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await keepKeys(t.deps.exec, 'octo/other', { [KEY]: 'made-up-other-key' });
  // As in a new process: this one has never seen these values.
  for (const id of t.mac.items.keys()) if (id.includes('octo/')) t.mac.items.set(id, Buffer.from(id.includes(REPO) ? mine : theirs).toString('base64'));
  await t.deps.queue.add({ ...issue, title: `Blank with ${mine}` });
  writeFiles(join(homedir(), '.gridbuild'), { 'lessons.md': `# Gridbuild lessons\n\n- Wait for ${theirs} first. (2026-12-01)\n` });
  writeFiles(t.repo, { '.gridbuild/lessons.md': `- Once ${theirs} worked.` });
  const lessons = fileLessons(undefined, () => hideAllKeys(t.deps.exec));

  // One app's key is gone: the next app's is still taken out.
  await keepKeys(t.deps.exec, 'a/first', { [KEY]: 'made-up-first-key' });
  const first = [...t.mac.items.keys()].find((k) => k.includes('a/first'))!;
  t.mac.items.delete(first);
  t.mac.broken.on = /find-generic.*octo\/other/;
  await hideAllKeys(t.deps.exec);
  assert.equal(cut(`x ${mine}`, 99), 'x [redacted]');
  await dropKeys(t.deps.exec, 'a/first');

  t.mac.broken.on = /find-generic.*octo\/other/;
  assert.equal(await lessons.read(t.repo), '', 'not while that key can\'t be read');
  t.mac.broken.on = undefined;
  t.deps.lessons = lessons;
  await hideAllKeys(t.deps.exec);
  assert.equal((await t.deps.queue.claim('github-42'))!.task.title, 'Blank with [redacted]');
  await t.deps.queue.release('github-42');
  await runOnce(t.deps, 'github-42');
  assert.ok(t.agent.jobs.some((j) => j.prompt.includes('Wait for [redacted] first')));
  assert.ok(t.agent.jobs.every((j) => !j.prompt.includes('older-than-this-process')));
});

test('keys: one in a long comment is taken out before the comment is shortened', () => {
  hideValues([GOOD]);
  const log = 'x'.repeat(2_000 - GOOD.length + 1);
  const task = issueToTask({ number: 1, title: 'Crash', comments: [{ body: `${log}${GOOD} and more` }] });
  assert.ok(!task.body.includes(GOOD.slice(0, 8)), task.body.slice(-60));
  assert.equal(cut(`12345${GOOD}`, 12), '12345[redact');
  assert.equal(cut('12345', 3, '...'), '123...');
});

test('keys: an app isn\'t tried while another job has this machine, and nothing is noted against its keys', async () => {
  const t = await setup(() => undefined);
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  await assert.rejects(makeReady({ ...t.deps, locked: true, start: async () => { throw new JobCantStart('taken'); } }), JobCantStart);
  assert.deepEqual([readiness(REPO), t.builds.length], [{ state: 'not tried', why: undefined }, 0]);
  const stop = AbortSignal.abort();
  await assert.rejects(makeReady({ ...t.deps, locked: true, signal: stop }), /stopped/);
  assert.equal(readiness(REPO).state, 'not tried', 'a build cut short is no failure');
});

test('keys: the patch a dry run leaves has none, also not in the lines around the change', async () => {
  const t = await setup(() => undefined);
  hideValues([GOOD]);
  writeFiles(t.repo, { 'notes.ts': `const k = '${GOOD}';\nold\n` });
  await gitIn(t.repo, 'add', '-A');
  await gitIn(t.repo, 'commit', '-qm', 'Before');
  const base = (await gitIn(t.repo, 'rev-parse', 'HEAD')).trim();
  writeFiles(t.repo, { 'notes.ts': `const k = '${GOOD}';\nnew\n` });
  await gitIn(t.repo, 'commit', '-qam', 'Change');
  const run = join(t.state, 'runs', basename(t.repo));
  mkdirSync(run, { recursive: true });
  await dryRunHost({ stateDir: t.state, baseBranch: base }).push({ branch: 'x', worktree: t.repo });
  assert.match(readFileSync(join(run, 'diff.patch'), 'utf8'), /\[redacted\]';\n-old\n\+new/);
});

test('keys: only output that says a key is missing counts, not an error that quotes the code it is in', () => {
  const keys = { repo: REPO, repoDir: '/', values: {}, names: [KEY], skipped: [] };
  for (const says of [`Set ${KEY}`, `Missing environment variable: ${KEY}`, `${KEY} is not set.`, `\x1b[31m${KEY}\x1b[0m: Required`, `Missing:\n  - ${KEY}`]) assert.equal(keyItNames(keys, `building\n${says}\n`).key?.name, KEY, says);
  for (const quotes of [`> 12 | if (!process.env.${KEY}) throw new Error('missing')`, `12 │ start(process.env.${KEY})`, `app.ts:1 start(process.env.${KEY})`, `  const required = process.env.${KEY};`, `${KEY}_OLD is not set`]) assert.deepEqual(keyItNames(keys, `SyntaxError: Unexpected token\n${quotes}\n`), {}, quotes);
});

test('keys: where the app can\'t be tried, that is said, and a job may go on without its key', async () => {
  const t = await setup((job, step) => { if (step === 'fix') writeFiles(job.cwd, { 'b.ts': 'b' }); });
  await keepKeys(t.deps.exec, REPO, { [KEY]: GOOD });
  const devices = [{ ...t.deps.devices[0], prepare: async () => { throw new Error('No simulator here'); } }];
  const d = { ...t.deps, devices, locked: true };
  assert.match((await makeReady(d))!, /couldn't be tried here with its keys: No simulator here/);
  assert.deepEqual(readiness(REPO), { state: 'not tried', why: 'No simulator here' });
  await assert.rejects(readyKeys(d, () => jobKeys({ exec: d.exec, config: d.config, names: [KEY], allowed: async () => true })), /No simulator here/);
  assert.equal(await makeReady({ ...d, skipped: [KEY] }), undefined);
  assert.equal(await makeReady({ ...t.deps, locked: true }), undefined);
  assert.equal(readiness(REPO).state, 'ready');
});
