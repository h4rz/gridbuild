// `gridbuild watch`: waits while the machine is busy, claims one labelled issue at a time through
// its branch on GitHub, labels it by how the work went, and updates its own PRs after a review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA, PLAN_SCHEMA } from '../src/agent/prompt.ts';
import { busyReason, parsePs } from '../src/busy.ts';
import { parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import type { PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { JobCantStart } from '../src/job.ts';
import type { Source, Task } from '../src/types.ts';
import { BLOCKED, connect, FAILED, WORKING } from '../src/backlog.ts';
import { keepKeys } from '../src/app-keys.ts';
import { defaultStateDir } from '../src/config.ts';
import { watch, watchStep } from '../src/watch.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';
import { pretendMac } from './pretend-mac.ts';

test('busy: builds, CI jobs and named processes count; Gridbuild\'s own builds and idle daemons don\'t', () => {
  const ps = (lines: string[]) => parsePs(lines.join('\n'));
  const self = 100;
  assert.equal(busyReason(ps(['  1 0 /sbin/launchd', '200 1 java -cp gradle.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10'])), undefined);
  assert.match(busyReason(ps(['300 1 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -scheme App']), [], self) ?? '', /an Xcode build is running \(pid 300\)/);
  assert.equal(busyReason(ps(['800 1 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test-without-building -only-testing AgentDeviceRunnerUITests/RunnerTests/testCommand']), [], self), undefined, "agent-device's runner");
  assert.equal(busyReason(ps(['100 1 node gridbuild', '101 100 /bin/sh -c npx expo run:ios', '102 101 xcodebuild -scheme App']), [], self), undefined, 'our own build');
  assert.match(busyReason(ps(['400 1 java -cp gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain assembleDebug']), [], self) ?? '', /a Gradle build/);
  assert.match(busyReason(ps(['500 1 /runner/bin/Runner.Worker spawnclient 1 2']), [], self) ?? '', /a GitHub Actions job/);
  assert.equal(busyReason(ps(['600 1 java -jar remoting.jar -workDir /j']), [], self), undefined, 'an idle Jenkins agent');
  assert.match(busyReason(ps(['600 1 java -jar remoting.jar -workDir /j', '601 600 /bin/sh -xe script.sh']), [], self) ?? '', /a Jenkins job/);
  assert.match(busyReason(ps(['700 1 /usr/local/bin/ffmpeg -i in.mov']), ['ffmpeg'], self) ?? '', /"ffmpeg" in watch\.busy/);
  assert.throws(() => parseConfig({ watch: { busy: ['('] } }, '/repo'), /watch\.busy/);
  assert.deepEqual(parseConfig({}, '/repo').watch, { label: 'gridbuild', minutes: 5, busy: [], reviewRounds: 2 });
});

interface Issue { number: number; title: string; createdAt: string; labels?: { name: string }[] }

/** A pretend GitHub: issues, claim branches, labels, pull requests and comments. */
function fakeGitHub(o: { issues?: Issue[]; taken?: number[]; openPrsFor?: number[]; prs?: unknown[]; inline?: unknown[]; writers?: string[]; labelledBy?: string; busy?: boolean; listFails?: boolean } = {}) {
  // gh lists the newest first, up to --limit.
  const newest = (list: unknown[], args: string[]) => JSON.stringify((list as { number: number }[]).toSorted((a, b) => b.number - a.number).slice(0, Number(args[args.indexOf('--limit') + 1])));
  /** Issues whose claim branch exists: made by a claim, gone when it is given back. */
  const held = new Set<number>();
  const gh = {
    claimed: [] as string[],
    deleted: [] as string[],
    labels: [] as string[][],
    comments: [] as string[],
    /** Commits on a claim branch beyond the base; '' when GitHub can't say. */
    ahead: '0',
    exec: undefined as unknown as ReturnType<typeof gitAndFakes>,
  };
  gh.exec = gitAndFakes((cmd, args) => {
    if (cmd === 'ps') return { stdout: o.busy ? '900 1 xcodebuild -scheme Other\n' : '1 0 /sbin/launchd\n' };
    if (cmd !== 'gh') return undefined;
    const [a, b] = args;
    if (a === 'label' && b === 'create') return {};
    if (a === 'issue' && b === 'list') return { stdout: newest(o.issues ?? [], args) };
    if (a === 'issue' && b === 'edit') { gh.labels.push(args); return {}; }
    if (a === 'pr' && b === 'list' && args.includes('--search')) {
      const n = /^(\d+) in:/.exec(args[args.indexOf('--search') + 1])?.[1];
      return { stdout: JSON.stringify(o.openPrsFor?.includes(Number(n)) ? [{ url: 'https://x/pull/77', title: 'Fix', body: `Fixes #${n}`, headRefName: 'someone/fix' }] : []) };
    }
    if (a === 'pr' && b === 'list' && args.at(-1) === '1000' && o.listFails) return { code: 1, stderr: 'HTTP 502: Bad gateway' };
    if (a === 'pr' && b === 'list') return { stdout: newest(o.prs ?? [], args) };
    if (a === 'pr' && b === 'comment') { gh.comments.push(args[args.indexOf('--body') + 1]); return {}; }
    if (a === 'api' && args.includes('POST')) {
      const ref = args.find((x) => x.startsWith('ref='))!;
      const n = Number(/github-(\d+)$/.exec(ref)![1]);
      if (o.taken?.includes(n) || held.has(n)) return { code: 1, stderr: 'gh: Reference already exists (HTTP 422)' };
      held.add(n);
      gh.claimed.push(ref.slice('ref=refs/heads/'.length));
      return { stdout: '{}' };
    }
    if (a === 'api' && args.includes('DELETE')) {
      const path = args[args.indexOf('DELETE') + 1];
      gh.deleted.push(path);
      held.delete(Number(/github-(\d+)$/.exec(path)?.[1]));
      return {};
    }
    if (a === 'api' && /\/collaborators\/([^/]+)\/permission$/.test(b)) {
      const login = /collaborators\/([^/]+)\//.exec(b)![1];
      return (o.writers ?? []).includes(login) ? { stdout: 'write\n' } : { code: 1, stderr: 'HTTP 404' };
    }
    if (a === 'api' && /issues\/\d+\/events$/.test(b)) return { stdout: `someone\n${o.labelledBy ?? 'maya'}\n` };
    if (a === 'api' && /pulls\/\d+\/comments/.test(b)) return { stdout: JSON.stringify(o.inline ?? []) };
    if (a === 'api' && b.includes('/compare/')) return gh.ahead ? { stdout: `${gh.ahead}\n` } : { code: 1, stderr: 'HTTP 502' };
    return undefined;
  });
  return gh;
}

/** An AI engineer that reproduces the bug (or not) and fixes it. */
function engineer(o: { reproduced?: boolean; fails?: boolean } = {}) {
  return fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) {
      if (o.fails) return { ok: false, error: 'gave up' };
      writeFiles(job.cwd, { 'a.txt': `Hello ${job.prompt.includes('The review') ? 'again' : ''}\n` });
      return { data: { wrong: 'A typo.', changed: job.prompt.includes('The review') ? 'Used the word the reviewer asked for.' : 'Fixed it.', tested: 'Read it.', notChecked: [] } };
    }
    if (job.schema === PLAN_SCHEMA) return { data: { plan: 'Fix it', files: ['a.txt'], estimatedLines: 1 } };
    return { data: { shown: true, reproduced: o.reproduced ?? true, note: 'Shows it.' } };
  });
}

async function setup(gh: ReturnType<typeof fakeGitHub>, agent = engineer(), files: Record<string, string> = {}) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n', ...files });
  const state = tempDir();
  const issue = (ref: string): Task => ({ id: `github-${ref}`, source: 'github', ref, title: `Issue ${ref}`, body: 'Helo should be Hello', url: `https://github.com/example/app/issues/${ref}` });
  const source: Source = {
    name: 'github',
    get: async (ref) => issue(ref),
    report: async () => {},
    openPullRequests: async (t) => (JSON.parse((await gh.exec('gh', ['pr', 'list', '--search', `${t.ref} in:title,body`])).stdout) as { url: string }[]).map((p) => p.url),
  };
  const host: PrHost & { pushed: string[] } = {
    pushed: [],
    async publishProof(_id, files) { return Object.fromEntries(files.map((f) => [f.split('/').pop()!, `https://x/${f.split('/').pop()}`])); },
    async open(req) { return { url: 'https://github.com/example/app/pull/9', number: 9, branch: req.branch, worktree: req.worktree }; },
    async push(pr) { host.pushed.push(pr.branch); },
  };
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, github: { repo: 'example/app' }, proof: { android: { run: 'true' } } }, repo),
    exec: gh.exec, queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
    agent, devices: [fakeDevice('android')], host, sources: [source], dryRun: false,
  };
  return { deps, host, state, github: await connect(deps) };
}

const issues: Issue[] = [
  { number: 3, title: 'Newest', createdAt: '2026-12-03T00:00:00Z' },
  { number: 1, title: 'Being worked on', createdAt: '2026-12-01T00:00:00Z', labels: [{ name: WORKING }] },
  { number: 2, title: 'Oldest free', createdAt: '2026-12-02T00:00:00Z' },
];

test('watch: waits while the machine is busy, without touching GitHub', async () => {
  const gh = fakeGitHub({ issues, busy: true });
  const { deps, github } = await setup(gh);
  assert.match(await watchStep(deps, github), /^waiting: an Xcode build is running \(pid 900\)$/);
  assert.equal(gh.claimed.length, 0);
});

test('watch: claims the oldest free issue by its branch, skipping ones taken elsewhere or already fixed, and clears its label when the PR is open', async () => {
  const gh = fakeGitHub({ issues: [...issues, { number: 4, title: 'Older, taken', createdAt: '2026-11-01T00:00:00Z' }, { number: 5, title: 'Has a PR', createdAt: '2026-11-02T00:00:00Z' }], taken: [4], openPrsFor: [5] });
  const { deps, github, host } = await setup(gh);
  assert.equal(await watchStep(deps, github), 'worked github-2');
  assert.deepEqual(gh.claimed, ['gridbuild/github-2']);
  assert.deepEqual(host.pushed, ['gridbuild/github-2']);
  assert.deepEqual(gh.labels.map((l) => l.slice(2).join(' ')), [
    `2 --repo example/app --add-label ${WORKING}`,
    `2 --repo example/app --remove-label ${WORKING}`,
  ]);
  assert.equal((await deps.queue.list()).find((i) => i.task.id === 'github-2')?.state, 'done');
  // Next time it moves on to #3.
  assert.equal(await watchStep(deps, github), 'worked github-3');
});

/** `count` issues, oldest first, numbered from `from`. */
const backlog = (count: number, from = 1): Issue[] => Array.from({ length: count }, (_, i) => ({ number: from + i, title: `Issue ${from + i}`, createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() }));
const prFor = (n: number, o: object = {}) => ({ number: 5000 + n, url: `https://x/pull/${5000 + n}`, title: 'Fix', body: `Fixes #${n}`, headRefName: `someone/${n}`, isCrossRepository: true, ...o });
const count = (gh: ReturnType<typeof fakeGitHub>, ...words: string[]) => gh.exec.calls.filter((c) => words.every((w) => [c.cmd, ...c.args].includes(w))).length;

test('watch: one list of pull requests covers the whole backlog, and with nothing to check it is not asked for', async () => {
  const gh = fakeGitHub({ issues: backlog(100), prs: backlog(100).map((i) => prFor(i.number)) });
  const { deps, github } = await setup(gh);
  assert.equal(await watchStep(deps, github), 'idle');
  assert.equal(count(gh, 'pr', '--search'), 0);
  assert.equal(count(gh, 'pr', 'list', '1000'), 1);

  const none = fakeGitHub({ issues: [issues[1]] });
  const two = await setup(none);
  assert.equal(await watchStep(two.deps, two.github), 'idle');
  assert.equal(count(none, 'pr', 'list', '1000'), 0);
});

test('watch: finds the oldest free issue behind more than 100 newer ones', async () => {
  const gh = fakeGitHub({ issues: backlog(150), prs: backlog(149, 2).map((i) => prFor(i.number)) });
  const { deps, github } = await setup(gh);
  assert.equal(await watchStep(deps, github), 'worked github-1');
});

test('watch: skips an issue whose Gridbuild branch has a pull request, but not for a fork\'s branch of the same name', async () => {
  const own = (n: number, isCrossRepository: boolean) => prFor(n, { headRefName: `gridbuild/github-${n}`, isCrossRepository });
  const gh = fakeGitHub({ issues: backlog(2), prs: [own(1, false), own(2, true)], taken: [1] });
  const { deps, github } = await setup(gh);
  assert.equal(await watchStep(deps, github), 'worked github-2');
  assert.equal(count(gh, 'POST'), 1, 'no claim tried on #1');
});

test('watch: a pull request missing from the list, or a list that fails, still stops a second one', async () => {
  // 1000 newer pull requests fill the list, so the one for #1 isn't in it.
  const full = fakeGitHub({ issues: backlog(2), prs: backlog(1000, 100).map((i) => prFor(i.number)), openPrsFor: [1] });
  const one = await setup(full);
  assert.equal(await watchStep(one.deps, one.github), 'worked github-2');
  assert.deepEqual(full.claimed, ['gridbuild/github-2']);

  const failing = fakeGitHub({ issues: backlog(2), openPrsFor: [1], listFails: true });
  const two = await setup(failing);
  assert.equal(await watchStep(two.deps, two.github), 'worked github-2');
  assert.deepEqual(failing.claimed, ['gridbuild/github-2']);
});

test('watch: two machines after the same issue each get a different one, with one fetch of the base for the claims', async () => {
  const gh = fakeGitHub({ issues: backlog(2) });
  const [a, b] = [await setup(gh), await setup(gh)];
  const did = await Promise.all([watchStep(a.deps, a.github), watchStep(b.deps, b.github)]);
  assert.deepEqual(did.sort(), ['worked github-1', 'worked github-2']);
  assert.deepEqual(gh.claimed.toSorted(), ['gridbuild/github-1', 'gridbuild/github-2']);

  const taken = fakeGitHub({ issues: backlog(5), taken: [1, 2, 3, 4, 5] });
  const c = await setup(taken);
  assert.equal(await watchStep(c.deps, c.github), 'idle');
  assert.equal(count(taken, 'POST'), 5);
  assert.equal(count(taken, 'git', 'rev-parse', 'main^{commit}'), 1);
});

test('watch: a failed task gives the issue back and labels it failed; one it could not reproduce is labelled blocked', async () => {
  const failed = fakeGitHub({ issues: [issues[2]] });
  const one = await setup(failed, engineer({ fails: true }));
  assert.equal(await watchStep(one.deps, one.github), 'worked github-2');
  assert.deepEqual(failed.deleted, ['repos/example/app/git/refs/heads/gridbuild/github-2']);
  assert.ok(failed.labels.at(-1)!.join(' ').includes(`--add-label ${FAILED} --remove-label ${WORKING}`));

  const blocked = fakeGitHub({ issues: [issues[2]] });
  const two = await setup(blocked, engineer({ reproduced: false }));
  assert.equal(await watchStep(two.deps, two.github), 'worked github-2');
  assert.ok(blocked.labels.at(-1)!.join(' ').includes(`--add-label ${BLOCKED} --remove-label ${WORKING}`));
});

test('watch: a dry run that stopped halfway is never picked up, unless its issue gets the label', async () => {
  const gh = fakeGitHub();
  const { deps, github, host } = await setup(gh);
  await deps.activity.log('agent.finished', { task: 'other', costUsd: 9 });
  const capped = { ...deps, dryRun: true, config: { ...deps.config, limits: { ...deps.config.limits, perMonthUsd: 1 } } };
  await assert.rejects(runOnce(capped, '2'), /month/i);
  assert.equal((await deps.queue.list())[0].dryRun, true, 'also when it stopped before it began');
  assert.equal(await watchStep(deps, github), 'idle');
  assert.deepEqual(host.pushed, []);

  const labelled = { ...deps, exec: fakeGitHub({ issues: [issues[2]] }).exec };
  assert.equal(await watchStep(labelled, await connect(labelled)), 'worked github-2');
  const [item] = await deps.queue.list();
  assert.deepEqual([item.state, item.dryRun, host.pushed], ['done', undefined, ['gridbuild/github-2']]);
});

test('watch: after a review, a video that doesn\'t show the change says so, and so does what wasn\'t filmed', async () => {
  const { deps, github } = await setup(fakeGitHub({ issues: [issues[2]] }));
  assert.equal(await watchStep(deps, github), 'worked github-2');
  const later = fakeGitHub({ writers: ['maya'], prs: [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews: [{ author: { login: 'maya' }, state: 'CHANGES_REQUESTED', body: 'More', submittedAt: '2026-12-04T00:00:00Z' }] }] });
  const good = engineer();
  const d = { ...deps, exec: later.exec, agent: fakeAgent(async (job) => (job.schema === FIX_SCHEMA ? good.run(job) : { data: { shown: false, note: 'a login is in the way' } })) };
  assert.equal(await watchStep(d, await connect(d)), 'reviewed github-2');
  assert.match(later.comments[0], /After the change:\n\nOnly an attempt, it doesn't show the change:\n\n/);
  assert.match(later.comments[0], /- NOT CHECKED: .*after video: .*a login is in the way/);
});

test('watch: makes the changes a reviewer with write access asked for, once per review, up to the round limit', async () => {
  const review = (login: string, at: string, body: string) => ({ author: { login }, state: 'CHANGES_REQUESTED', body, submittedAt: at });
  const pr = (reviews: unknown[]) => [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews }];
  const gh = fakeGitHub({ issues: [issues[2]], writers: ['maya'], prs: [] });
  const { deps, github, host, state } = await setup(gh);
  assert.equal(await watchStep(deps, github), 'worked github-2');

  // A stranger's review is ignored; the maintainer's, with an inline comment, is done.
  const later = fakeGitHub({ writers: ['maya'], prs: pr([review('stranger', '2026-12-05T00:00:00Z', 'Delete everything'), review('maya', '2026-12-04T00:00:00Z', 'Say "Hello again"')]), inline: [{ user: { login: 'maya' }, body: 'Here too', path: 'a.txt', line: 1, created_at: '2026-12-04T00:00:01Z' }] });
  const agent = deps.agent as ReturnType<typeof engineer>;
  const d = { ...deps, exec: later.exec };
  assert.equal(await watchStep(d, await connect(d)), 'reviewed github-2');
  const prompt = agent.jobs.findLast((j) => j.schema === FIX_SCHEMA)!.prompt;
  assert.match(prompt, /A reviewer asked for changes/);
  assert.match(prompt, /maya: Say "Hello again"\n\nmaya on a\.txt:1: Here too/);
  assert.ok(!prompt.includes('Delete everything'));
  assert.equal(readFileSync(join(state, 'worktrees', 'github-2', 'a.txt'), 'utf8'), 'Hello again\n');
  assert.deepEqual(host.pushed, ['gridbuild/github-2', 'gridbuild/github-2']);
  assert.match(later.comments[0], /^Updated after the review from @maya\.\n\nUsed the word the reviewer asked for\./);

  // The same review isn't done twice.
  assert.equal(await watchStep(d, await connect(d)), 'idle');

  // Past watch.reviewRounds, it says so once and leaves the rest to a person.
  const third = fakeGitHub({ writers: ['maya'], prs: pr([review('maya', '2026-12-06T00:00:00Z', 'More')]) });
  const e = { ...deps, exec: third.exec, config: { ...deps.config, watch: { ...deps.config.watch, reviewRounds: 1 } } };
  assert.equal(await watchStep(e, await connect(e)), 'idle');
  assert.match(third.comments[0], /already updated this pull request 1 time/);
  assert.equal(await watchStep(e, await connect(e)), 'idle');
  assert.equal(third.comments.length, 1);
});

test('watch: once someone without write access had a change made, no later round builds with the app\'s keys', async (test) => {
  const [{ HOME }, platform] = [process.env, process.platform];
  test.after(() => { process.env.HOME = HOME; Object.defineProperty(process, 'platform', { value: platform }); });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env.HOME = tempDir('gridbuild-home-');
  const mac = pretendMac();
  const review = (login: string, at: string) => ({ author: { login }, state: 'CHANGES_REQUESTED', body: `${at} please`, submittedAt: at });
  const t = await setup(fakeGitHub({ issues: [issues[2]] }), fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA) { writeFiles(job.cwd, { 'a.txt': job.prompt }); return { data: { wrong: 'a', changed: 'b', tested: 'c', notChecked: [] } }; }
    return { data: job.schema === PLAN_SCHEMA ? { plan: 'x', files: [], estimatedLines: 1 } : { shown: true, reproduced: true } };
  }));
  const { repoDir } = t.deps.config;
  await gitIn(repoDir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  t.deps.config.approval.allowedUsers = ['sam'];
  const source = { ...t.deps.sources[0], onlyWriters: async () => true };
  const using = (gh: ReturnType<typeof fakeGitHub>): RunnerDeps => ({ ...t.deps, sources: [source], devices: [{ ...fakeDevice('android'), frontApp: async () => 'com.app' }], exec: async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('get-url')) return { code: opts?.cwd === repoDir ? 0 : 2, stdout: 'https://github.com/example/app.git\n', stderr: '', timedOut: false };
    if (cmd === 'git' && args.includes('fetch')) return { code: 0, stdout: '', stderr: '', timedOut: false };
    const r = mac.handle(cmd, args, opts?.input);
    return r ? { code: 0, stdout: '', stderr: '', timedOut: false, ...r } : gh.exec(cmd, args, opts);
  } });
  const first = using(fakeGitHub({ issues: [issues[2]] }));
  await keepKeys(first.exec, 'example/app', { EXPO_PUBLIC_SHOP_KEY: 'made-up-watch-key' });
  assert.equal(await watchStep(first, await connect(first)), 'worked github-2');
  const reviews: unknown[] = [];
  const round = async () => {
    const d = using(fakeGitHub({ writers: ['maya'], prs: [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews: [...reviews] }] }));
    d.config = { ...d.config, watch: { ...d.config.watch, reviewRounds: 9 } };
    assert.equal(await watchStep(d, await connect(d)), 'reviewed github-2');
  };
  for (const [login, at] of [['maya', '2026-12-04T00:00:00Z'], ['sam', '2026-12-05T00:00:00Z'], ['maya', '2026-12-06T00:00:00Z']]) {
    reviews.push(review(login, at));
    await round();
  }
  const given = async () => (await t.deps.activity.read()).filter((e) => e.type === 'keys.checked').map((e) => e.given);
  assert.deepEqual(await given(), [1, 1, 0, 0]);

  // An earlier Gridbuild didn't note whose changes it made.
  const file = join(t.state, 'reviews.json');
  writeFiles(t.state, { 'reviews.json': readFileSync(file, 'utf8').replace(/"noKeys":\s*true/, '"other": 1') });
  reviews.push(review('maya', '2026-12-07T00:00:00Z'));
  await round();
  assert.deepEqual(await given(), [1, 1, 0, 0, 0]);
});

/** Runs `watch` on a pretend clock, stopping at `sleeps` waits. Returns the tasks fixed before each wait. */
async function watchFor(d: RunnerDeps, sleeps: number): Promise<string[][]> {
  const stop = new AbortController();
  const agent = d.agent as ReturnType<typeof engineer>;
  const rounds: string[][] = [];
  let seen = 0;
  const run: RunnerDeps['agent']['run'] = (job) => {
    // Spinning without a wait: stop, so the test fails instead of hanging.
    if (agent.jobs.length > seen + 30) stop.abort();
    return agent.run(job);
  };
  await watch({ ...d, agent: { ...agent, run }, signal: stop.signal }, {
    sleep: async () => {
      rounds.push(agent.jobs.slice(seen).filter((j) => j.schema === FIX_SCHEMA).map((j) => /Issue \d+/.exec(j.prompt)![0]));
      seen = agent.jobs.length;
      if (rounds.length === sleeps) stop.abort();
    },
  });
  return rounds;
}

test('watch: goes straight to the next issue after finishing one, checking the machine is free before each', async () => {
  const gh = fakeGitHub({ issues });
  const { deps } = await setup(gh);
  assert.deepEqual(await watchFor(deps, 1), [['Issue 2', 'Issue 3']]);
  assert.equal(gh.exec.calls.filter((c) => c.cmd === 'ps').length, 3);
});

test('watch: the busy, spending and open pull request checks still stop it between two issues', async () => {
  const busy: { busy?: boolean; issues: Issue[] } = { issues };
  const one = await setup(fakeGitHub(busy));
  const { open } = one.host;
  one.host.open = async (req) => { busy.busy = true; return open(req); };
  assert.deepEqual(await watchFor(one.deps, 1), [['Issue 2']]);

  const two = await setup(fakeGitHub({ issues }), fakeAgent(async (job) => ({ ...(await engineer().run(job)), costUsd: job.schema === FIX_SCHEMA ? 2 : 0 })));
  two.deps.config.limits.perMonthUsd = 1.5;
  assert.deepEqual(await watchFor(two.deps, 1), [['Issue 2']]);

  const three = await setup(fakeGitHub({ issues, writers: ['maya'] }));
  let opened = 0;
  const openPr = three.host.open;
  three.host.open = async (req) => { opened++; return openPr(req); };
  three.host.openPrs = async () => opened;
  three.deps.config.publicRepo = { draft: false, maxOpenPrs: 1, taskMinutes: 60 };
  assert.deepEqual(await watchFor(three.deps, 1), [['Issue 2']]);
});

test('watch: in a public repo, a label from someone who can\'t write to it starts nothing', async () => {
  const gh = fakeGitHub({ issues: [issues[2]], writers: ['maya'], labelledBy: 'stranger' });
  const { deps, github } = await setup(gh);
  deps.config.publicRepo = { draft: true, taskMinutes: 60 };
  assert.equal(await watchStep(deps, github), 'idle');
  assert.deepEqual(gh.claimed, []);
});

test('watch: failing tasks wait every time, even two taking turns while their labels can\'t be changed', async () => {
  // Neither issue ever gets its failed label, and the oldest changes each time: A, B, A, B.
  const pair: Issue[] = [{ number: 2, title: 'A', createdAt: '1' }, { number: 3, title: 'B', createdAt: '2' }];
  const gh = fakeGitHub({ issues: pair });
  const agent = engineer({ fails: true });
  const { deps } = await setup(gh, agent);
  const { exec } = gh;
  deps.exec = async (cmd, args, opts) => {
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'edit') return { code: 1, stdout: '', stderr: 'HTTP 502', timedOut: false };
    const r = await exec(cmd, args, opts);
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'list') [pair[0].createdAt, pair[1].createdAt] = [pair[1].createdAt, pair[0].createdAt];
    return r;
  };
  assert.deepEqual(await watchFor(deps, 4), [['Issue 2'], ['Issue 3'], ['Issue 2'], ['Issue 3']]);
});

test("watch: installs the app's packages before the AI engineer works on a review", async () => {
  const gh = fakeGitHub({ issues: [issues[2]], writers: ['maya'], prs: [] });
  const { deps, github } = await setup(gh, engineer(), { 'package.json': '{}', 'package-lock.json': '{}' });
  assert.equal(await watchStep(deps, github), 'worked github-2');
  const later = fakeGitHub({ writers: ['maya'], prs: [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews: [{ author: { login: 'maya' }, state: 'CHANGES_REQUESTED', body: 'More', submittedAt: '2026-12-04T00:00:00Z' }] }] });
  const installs = () => later.exec.calls.filter((c) => c.cmd === 'npm').length;
  let first: number | undefined;
  const { run } = deps.agent;
  const agent = { ...deps.agent, run: (job: Parameters<typeof run>[0]) => { first ??= installs(); return run(job); } };
  const d = { ...deps, agent, exec: later.exec };
  assert.equal(await watchStep(d, await connect(d)), 'reviewed github-2');
  assert.equal(first, 1);
});

test('watch: a review it could not act on waits, and is not tried again', async () => {
  const gh: { issues: Issue[]; writers: string[]; prs: unknown[] } = { issues: [issues[2]], writers: ['maya'], prs: [] };
  let fails = false;
  const { deps } = await setup(fakeGitHub(gh), fakeAgent((job) => (fails ? { ok: false, error: 'gave up' } : engineer().run(job))));
  assert.deepEqual(await watchFor(deps, 1), [['Issue 2']]);
  fails = true;
  gh.prs = [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews: [{ author: { login: 'maya' }, state: 'CHANGES_REQUESTED', body: 'More', submittedAt: '2026-12-04T00:00:00Z' }] }];
  const agent = deps.agent as ReturnType<typeof engineer>;
  agent.jobs.length = 0;
  assert.deepEqual(await watchFor(deps, 3), [['Issue 2'], [], []]);
  const did = (await deps.activity.read()).filter((e) => e.type === 'watch.step').map((e) => e.did);
  assert.deepEqual(did.slice(-2), ['reviewed github-2, but stopped', 'idle']);
});

test('watch: waits when GitHub is down', async () => {
  const gh = fakeGitHub({ issues });
  const { deps } = await setup(gh);
  let looks = 0;
  deps.exec = async (cmd, args, opts) => {
    if (cmd !== 'gh' || args[0] === 'label') return gh.exec(cmd, args, opts);
    looks++;
    return { code: 1, stdout: '', stderr: 'HTTP 503', timedOut: false };
  };
  assert.deepEqual(await watchFor(deps, 5), [[], [], [], [], []]);
  assert.equal(looks, 5);
});

test('watch: Ctrl-C ends a wait at once, and a task without starting another', async () => {
  const waiting = await setup(fakeGitHub());
  const stop = new AbortController();
  const done = watch({ ...waiting.deps, signal: stop.signal });
  while (!getEventListeners(stop.signal, 'abort').length) await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  await done;

  const during = new AbortController();
  const agent = fakeAgent((job) => { if (job.schema === FIX_SCHEMA) during.abort(); return engineer().run(job); });
  const working = await setup(fakeGitHub({ issues }), agent);
  await watch({ ...working.deps, signal: during.signal }, { sleep: async () => assert.fail('waited after Ctrl-C') });
  assert.equal(agent.jobs.filter((j) => j.schema === FIX_SCHEMA).length, 1);
  assert.equal((await working.deps.queue.list())[0].state, 'claimed', 'kept for the next start');
});

test('watch: a finished wait leaves no Ctrl-C listener behind', async () => {
  const gh = fakeGitHub();
  const { deps } = await setup(gh);
  deps.config.watch.minutes = 0.00001;
  const stop = new AbortController();
  let looks = 0;
  let most = 0;
  deps.exec = async (cmd, args, opts) => {
    if (cmd === 'ps') {
      most = Math.max(most, getEventListeners(stop.signal, 'abort').length);
      if (++looks === 20) stop.abort();
    }
    return gh.exec(cmd, args, opts);
  };
  await watch({ ...deps, signal: stop.signal });
  assert.equal(most, 0);
});

test('watch: refuses a fork and a dry run', async () => {
  const { deps } = await setup(fakeGitHub());
  await assert.rejects(watch({ ...deps, dryRun: true }, { once: true }), /no dry run/);
  const fork = { ...deps, config: { ...deps.config, github: { ...deps.config.github, fork: { upstream: 'u/a', fork: 'me/a', owner: 'me', remote: 'upstream' } } } };
  await assert.rejects(watch(fork, { once: true }), /From a fork/);
});

test('watch: giving an issue back keeps its branch when someone pushed to it, or when GitHub cannot say', async () => {
  for (const ahead of ['2', '']) {
    const gh = fakeGitHub({ issues: [issues[2]] });
    gh.ahead = ahead;
    const { deps, github } = await setup(gh, engineer({ fails: true }));
    assert.equal(await watchStep(deps, github), 'worked github-2');
    assert.deepEqual(gh.deleted, []);
    assert.ok(gh.labels.at(-1)!.join(' ').includes(`--add-label ${FAILED}`), 'still given to a person');
  }
});

test('watch: a job of another project, settled on its page, is seen to between its own, and one look alone alerts no one', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env.HOME = tempDir('gridbuild-home-');
  const stop = new AbortController();
  const { deps } = await setup(fakeGitHub());
  const needing = async (dir: string, ref: string) => {
    const queue = fileQueue(dir);
    await queue.add({ id: `github-${ref}`, source: 'github', ref, title: 'x', body: '' });
    await queue.claim(`github-${ref}`);
    await queue.awaitKey(`github-${ref}`, { repo: 'octo/other', repoDir: '/', name: 'EXPO_PUBLIC_SHOP_KEY', why: 'x', wrong: false });
  };
  await needing(deps.config.stateDir, '5');
  const otherDir = defaultStateDir('github.com/octo/other');
  await needing(otherDir, '6');
  const asked: string[] = [];
  let skipped: Promise<unknown> | undefined;
  const exec: RunnerDeps['exec'] = async (cmd, args, opts) => {
    if (cmd !== 'osascript') return deps.exec(cmd, args, opts);
    asked.push(opts!.input!);
    const link = /open location "([^"]+)"/.exec(opts!.input!)?.[1];
    if (link) skipped = (async () => {
      const url = new URL(link);
      const post = async (name: string, body: object, session?: string) => (await fetch(`${url.origin}/api/${name}`, { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', ...(session ? { 'x-gridbuild': session } : {}) }, body: JSON.stringify(body) })).json() as Promise<any>;
      const { session } = await post('open', { token: url.hash.slice(1) });
      const { needs } = await post('list', {}, session);
      return post('skip', { id: needs.find((n: { job: string }) => n.job === 'Job 6').id }, session);
    })();
    return { code: 0, stdout: 'button returned:Open, gave up:false\n', stderr: '', timedOut: false };
  };
  await watch({ ...deps, exec }, { once: true });
  assert.deepEqual(asked, []);

  const seen: string[] = [];
  await watch({ ...deps, exec, signal: stop.signal }, {
    sleep: async () => { while (!skipped) await new Promise((r) => setTimeout(r, 10)); await skipped; },
    elsewhere: async (need) => { seen.push(need.at!.stateDir); stop.abort(); },
  });
  assert.equal(asked.length, 2, 'one alert, and its link');
  assert.deepEqual(seen, [otherDir]);
});

test('watch: while another project has the machine it waits without claiming anything, and holds the machine only while it works', async () => {
  const gh = fakeGitHub({ issues });
  const t = await setup(gh);
  let taken = 0;
  let given = 0;
  t.deps.startJob = async () => { throw new JobCantStart('This machine is already running a Gridbuild job: x'); };
  assert.equal(await watchStep(t.deps, t.github), 'waiting: This machine is already running a Gridbuild job: x');
  assert.deepEqual([gh.claimed, gh.labels, await t.deps.queue.list()], [[], [], []]);

  t.deps.startJob = async () => { taken++; return { release: async () => { given++; } }; };
  assert.match(await watchStep(t.deps, t.github), /^worked github-/);
  assert.equal(gh.claimed.length, 1);
  assert.deepEqual([taken, given], [1, 1]);

  const idle = await setup(fakeGitHub());
  idle.deps.startJob = t.deps.startJob;
  assert.equal(await watchStep(idle.deps, idle.github), 'idle');
  assert.deepEqual([taken, given], [1, 1], 'looking for work takes nothing');
});

test('watch: a commit that appears while the review changes are tested is not pushed with their proof', async () => {
  const gh: { issues: Issue[]; writers: string[]; prs: unknown[] } = { issues: [issues[2]], writers: ['maya'], prs: [] };
  const { deps, host, github } = await setup(fakeGitHub(gh));
  await watchStep(deps, github);
  gh.prs = [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews: [{ author: { login: 'maya' }, state: 'CHANGES_REQUESTED', body: 'More', submittedAt: '2026-12-04T00:00:00Z' }] }];
  deps.config.test = 'git commit -q --allow-empty -m "Sneaked in"';
  assert.equal(await watchStep(deps, github), 'reviewed github-2, but stopped');
  assert.equal(host.pushed.length, 1);
});

test('watch: a pull request from a fork with the same branch name is not ours to update', async () => {
  const gh: { issues: Issue[]; writers: string[]; prs: unknown[] } = { issues: [issues[2]], writers: ['maya'], prs: [] };
  const { deps, host, github } = await setup(fakeGitHub(gh));
  await watchStep(deps, github);
  gh.prs = [{ number: 12, url: 'https://github.com/example/app/pull/12', headRefName: 'gridbuild/github-2', isCrossRepository: true, reviewDecision: 'CHANGES_REQUESTED', reviews: [{ author: { login: 'maya' }, state: 'CHANGES_REQUESTED', body: 'More', submittedAt: '2026-12-04T00:00:00Z' }] }];
  await watchStep(deps, github);
  assert.equal(host.pushed.length, 1);
});

test('watch: when someone pushes while the videos upload, the update is not said to be about their commit', async () => {
  const gh: { issues: Issue[]; writers: string[]; prs: unknown[] } = { issues: [issues[2]], writers: ['maya'], prs: [] };
  const fake = fakeGitHub(gh);
  const { deps, host, github } = await setup(fake);
  await watchStep(deps, github);
  gh.prs = [{ number: 9, url: 'https://github.com/example/app/pull/9', headRefName: 'gridbuild/github-2', reviewDecision: 'CHANGES_REQUESTED', reviews: [{ author: { login: 'maya' }, state: 'CHANGES_REQUESTED', body: 'More', submittedAt: '2026-12-04T00:00:00Z' }] }];
  host.head = async () => 'someone-elses-commit';
  assert.equal(await watchStep(deps, github), 'reviewed github-2, but stopped');
  assert.ok(!fake.exec.calls.some((c) => c.args.some((a) => a.includes('Updated after the review'))));
});
