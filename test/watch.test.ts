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
import type { RunnerDeps } from '../src/runner.ts';
import type { Source, Task } from '../src/types.ts';
import { BLOCKED, connect, FAILED, watch, watchStep, WORKING } from '../src/watch.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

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
function fakeGitHub(o: { issues?: Issue[]; taken?: number[]; openPrsFor?: number[]; prs?: unknown[]; inline?: unknown[]; writers?: string[]; busy?: boolean } = {}) {
  const gh = {
    claimed: [] as string[],
    deleted: [] as string[],
    labels: [] as string[][],
    comments: [] as string[],
    exec: undefined as unknown as ReturnType<typeof gitAndFakes>,
  };
  gh.exec = gitAndFakes((cmd, args) => {
    if (cmd === 'ps') return { stdout: o.busy ? '900 1 xcodebuild -scheme Other\n' : '1 0 /sbin/launchd\n' };
    if (cmd !== 'gh') return undefined;
    const [a, b] = args;
    if (a === 'label' && b === 'create') return {};
    if (a === 'issue' && b === 'list') return { stdout: JSON.stringify(o.issues ?? []) };
    if (a === 'issue' && b === 'edit') { gh.labels.push(args); return {}; }
    if (a === 'pr' && b === 'list' && args.includes('--search')) {
      const n = /^(\d+) in:/.exec(args[args.indexOf('--search') + 1])?.[1];
      return { stdout: JSON.stringify(o.openPrsFor?.includes(Number(n)) ? [{ url: 'https://x/pull/77', title: 'Fix', body: `Fixes #${n}`, headRefName: 'someone/fix' }] : []) };
    }
    if (a === 'pr' && b === 'list') return { stdout: JSON.stringify(o.prs ?? []) };
    if (a === 'pr' && b === 'comment') { gh.comments.push(args[args.indexOf('--body') + 1]); return {}; }
    if (a === 'api' && args.includes('POST')) {
      const ref = args.find((x) => x.startsWith('ref='))!;
      const n = Number(/github-(\d+)$/.exec(ref)![1]);
      if (o.taken?.includes(n)) return { code: 1, stderr: 'gh: Reference already exists (HTTP 422)' };
      gh.claimed.push(ref.slice('ref=refs/heads/'.length));
      return { stdout: '{}' };
    }
    if (a === 'api' && args.includes('DELETE')) { gh.deleted.push(args[args.indexOf('DELETE') + 1]); return {}; }
    if (a === 'api' && /\/collaborators\/([^/]+)\/permission$/.test(b)) {
      const login = /collaborators\/([^/]+)\//.exec(b)![1];
      return (o.writers ?? []).includes(login) ? { stdout: 'write\n' } : { code: 1, stderr: 'HTTP 404' };
    }
    if (a === 'api' && /pulls\/\d+\/comments/.test(b)) return { stdout: JSON.stringify(o.inline ?? []) };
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

async function setup(gh: ReturnType<typeof fakeGitHub>, agent = engineer()) {
  const repo = await fixtureRepo({ 'a.txt': 'Helo\n' });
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

  const three = await setup(fakeGitHub({ issues }));
  let opened = 0;
  const openPr = three.host.open;
  three.host.open = async (req) => { opened++; return openPr(req); };
  three.host.openPrs = async () => opened;
  three.deps.config.publicRepo = { maxOpenPrs: 1, taskMinutes: 60 };
  assert.deepEqual(await watchFor(three.deps, 1), [['Issue 2']]);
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
