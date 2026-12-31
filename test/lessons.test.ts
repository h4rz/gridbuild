// Gridbuild's lessons: one list for every project on this machine, and who can add to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIX_SCHEMA, PLAN_SCHEMA } from '../src/agent/prompt.ts';
import { buildDeps } from '../src/cli.ts';
import { gridbuildHome, loadConfig } from '../src/config.ts';
import { doctor } from '../src/doctor.ts';
import { run } from '../src/exec.ts';
import { githubSource } from '../src/github.ts';
import { adoptProjectLessons, fileLessons, MAX_LESSONS } from '../src/lessons.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { fakeAgent, fakeDevice, fakeExec, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

const LESSON = 'Wait for the launch screen to go before tapping.';
/** How older versions started a project's list. */
const OLD = '# Gridbuild lessons\n\nProblems with how Gridbuild itself worked, so it does better next time. Short and pruned to the newest few.\n\n';
const rules = (text: string) => text.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/ \(\d{4}-\d\d-\d\d\)$/, ''));

/** A project as the `gridbuild` command sets it up, with fakes only for the AI engineer, the device and GitHub. */
async function project(o: { lesson?: string; sources?: RunnerDeps['sources'] } = {}) {
  const repo = await fixtureRepo({ 'a.txt': 'a\n', 'gridbuild.json': JSON.stringify({ proof: { android: { run: 'true' } } }) });
  const agent = fakeAgent((job) => {
    if (job.schema === FIX_SCHEMA || job.schema === PLAN_SCHEMA) throw new Error('must not plan or fix');
    return { data: { shown: false, note: 'It worked.', reproduced: false, ...(o.lesson ? { processLesson: o.lesson } : {}) } };
  });
  const deps: RunnerDeps = { ...buildDeps(await loadConfig(repo), true), exec: gitAndFakes(), agent, devices: [fakeDevice('android')], sources: o.sources ?? [] };
  return { deps, agent };
}

/** GitHub with one issue, where only `writers` have write access. `later` comments arrive after the job has started. */
function github(o: { author?: string; comments?: string[]; later?: string[]; writers: string[]; down?: boolean }) {
  let reads = 0;
  const comment = (login: string) => ({ author: { login }, body: `Me too, says ${login}` });
  return githubSource({ repoDir: '/repo', repo: 'example/app', allowedUsers: ['allowed'], exec: fakeExec((_cmd, args) => {
    if (args[0] === 'issue' && args[1] === 'view') {
      const comments = [...(o.comments ?? []), ...(reads++ ? o.later ?? [] : [])].map(comment);
      return { stdout: JSON.stringify({ number: 7, title: 'Crash', body: 'It crashes.', url: 'u', author: o.author && { login: o.author }, comments }) };
    }
    const who = /collaborators\/([^/]+)\/permission/.exec(args[1])?.[1];
    if (who) return o.down ? { code: 1, stderr: 'HTTP 502' } : { stdout: `${o.writers.includes(who) ? 'write' : 'read'}${args.at(-1)!.includes('role_name') ? ' no write access' : ''}\n` };
    return { stdout: '[]' };
  }) });
}

test('lessons: one learned in one project is shown in a job for another', async () => {
  const task = join(tempDir(), 'task.md');
  writeFileSync(task, '# The list will not scroll\n');
  const one = await project({ lesson: LESSON });
  await runOnce(one.deps, task);
  const two = await project();
  await runOnce(two.deps, task);
  assert.notEqual(one.deps.config.stateDir, two.deps.config.stateDir);
  assert.ok(two.agent.jobs[0].prompt.includes(LESSON));
});

test('lessons: nothing is saved when a stranger wrote any of the issue, or when that is not certain', async () => {
  const learns = async (name: string, o: Parameters<typeof github>[0]) => {
    const lesson = `Lesson from ${name}.`;
    const { deps } = await project({ lesson, sources: [github(o)] });
    await runOnce(deps, '7');
    const saved = (await fileLessons().list()).some((l) => l.includes(lesson));
    assert.equal((await deps.activity.read()).some((e) => e.type === (saved ? 'lesson.saved' : 'lesson.skipped')), true, name);
    return saved;
  };
  const writers = ['ana', 'bo'];
  assert.equal(await learns('the team', { author: 'ana', comments: ['bo'], writers }), true);
  assert.equal(await learns('a stranger', { author: 'eve', writers }), false);
  assert.equal(await learns('a comment', { author: 'ana', comments: ['bo', 'eve'], writers }), false);
  // It can open the issue's link while it works.
  assert.equal(await learns('a later comment', { author: 'ana', later: ['eve'], writers }), false);
  assert.equal(await learns('an approver without write access', { author: 'allowed', writers }), false);
  assert.equal(await learns('a deleted account', { writers }), false);
  assert.equal(await learns('GitHub being down', { author: 'ana', writers, down: true }), false);
});

test('lessons: a stranger whose comment was deleted since, or a task saved before authors were kept, is not trusted', async () => {
  const source = github({ author: 'ana', writers: ['ana'] });
  const task = (await source.get('7'))!;
  assert.equal(await source.onlyWriters!(task), true);
  assert.equal(await source.onlyWriters!({ ...task, authors: ['ana', 'eve'] }), false);
  assert.equal(await source.onlyWriters!({ ...task, authors: undefined }), false);
});

test('lessons: one about a recording that could not start is still saved', async () => {
  const task = join(tempDir(), 'task.md');
  writeFileSync(task, '# The list will not scroll\n');
  const { deps } = await project({ lesson: 'Close other recorders first.' });
  deps.devices = [{ ...fakeDevice('android'), record: async () => { throw new Error('the recorder is busy'); } }];
  await runOnce(deps, task);
  assert.ok((await fileLessons().list()).some((l) => l.startsWith('Close other recorders first.')));
});

test('lessons: no repeats, no secrets, nothing long, and only the newest are kept', async () => {
  const home = tempDir();
  const repo = tempDir();
  const l = fileLessons(home);
  assert.equal(await l.read(repo), '');
  assert.equal(await l.addProcess('Tap with\nagent-device.'), true);
  assert.equal(await l.addProcess('tap with agent-device'), false);
  assert.equal(await l.addProcess('x'.repeat(400)), false);
  assert.equal(await l.addProcess(`Use ghp_${'a'.repeat(30)}.`), true);
  assert.deepEqual(rules(await l.read(repo)), ['Tap with agent-device.', 'Use [redacted].']);
  assert.equal((await l.list()).length, 2);
  for (let i = 0; i < MAX_LESSONS; i++) await l.addProcess(`Rule ${i}.`);
  assert.deepEqual([rules(await l.read(repo)).length, rules(await l.read(repo))[0]], [MAX_LESSONS, 'Rule 0.']);
  assert.deepEqual(readdirSync(repo), []);

  // An old .gridbuild/lessons.md in the repo is still shown and never written.
  writeFiles(repo, { '.gridbuild/lessons.md': '# Lessons\n\n- Never use hex colors.\n' });
  assert.match(await l.read(repo), /Never use hex colors\./);
  assert.equal(readFileSync(join(repo, '.gridbuild/lessons.md'), 'utf8'), '# Lessons\n\n- Never use hex colors.\n');
});

test("lessons: what the user wrote in the file by hand stays", async () => {
  const home = tempDir();
  writeFileSync(join(home, 'lessons.md'), '# My notes\n\nKeep this.\n\n- Mine.\n');
  await fileLessons(home).addProcess('Yours.');
  assert.match(readFileSync(join(home, 'lessons.md'), 'utf8'), /^# My notes\n\nKeep this\.\n\n- Mine\.\n- Yours\. \([\d-]+\)\n$/);
});

test('lessons: several processes adding at once lose nothing, and a lock left by a killed one is taken over', async () => {
  const home = tempDir();
  const lock = join(home, 'lessons.md.lock');
  writeFileSync(lock, '');
  utimesSync(lock, new Date(0), new Date(0));
  const module = fileURLToPath(new URL('../src/lessons.ts', import.meta.url));
  const add = (who: number) => run(process.execPath, ['--input-type=module', '-e', `
    const { fileLessons } = await import(${JSON.stringify(module)});
    for (let i = 0; i < 7; i++) await fileLessons(${JSON.stringify(home)}).addProcess('Process ${who} rule ' + i);
  `], { timeoutMs: 30_000 });
  for (const r of await Promise.all([1, 2, 3, 4].map(add))) assert.equal(r.code, 0, r.stderr);
  assert.equal((await fileLessons(home).list()).length, 28);
  assert.deepEqual(readdirSync(home), ['lessons.md']);
});

test("lessons: each project's approved ones move to the shared list once, and pending ones stay where they are", async () => {
  const home = tempDir();
  const elsewhere = tempDir();
  writeFiles(home, {
    'app-1/lessons.md': OLD + '- Newer. (2026-12-20)\n- Same. (2026-12-21)\n',
    'app-2/lessons.md': OLD + '- Older. (2026-12-01)\n- same (2026-12-22)\n',
    'app-2/lessons-pending.md': '- Never read. (from github-1 ios-before, 2026-12-01)\n',
  });
  writeFiles(elsewhere, { 'lessons.md': OLD + '- Own folder. (2026-12-30)\n' });
  assert.equal(await adoptProjectLessons(elsewhere, home), 4);
  const text = readFileSync(join(home, 'lessons.md'), 'utf8');
  assert.deepEqual(rules(text), ['Older.', 'Newer.', 'Same.', 'Own folder.']);
  assert.ok(existsSync(join(home, 'app-2/lessons-pending.md')));
  // Taken out by hand: it doesn't come back.
  writeFileSync(join(home, 'lessons.md'), text.replace(/- Older.*\n/, ''));
  assert.equal(await adoptProjectLessons(elsewhere, home), 0);
  assert.ok(!(await fileLessons(home).list()).some((l) => l.includes('Older')));
  // Older ones never push out what is already there, and a file Gridbuild didn't write is not touched.
  const late = tempDir();
  writeFiles(late, { 'lessons.md': OLD + Array.from({ length: MAX_LESSONS }, (_, i) => `- Late ${i}. (2026-11-01)\n`).join('') });
  await adoptProjectLessons(late, home);
  assert.deepEqual(rules((await fileLessons(home).list()).map((l) => `- ${l}`).join('\n')).slice(-3), ['Newer.', 'Same.', 'Own folder.']);
  const theirs = tempDir();
  writeFiles(theirs, { 'lessons.md': '# Lessons\n\n- Never use hex colors.\n' });
  assert.equal(await adoptProjectLessons(theirs, home), 0);
  assert.deepEqual(readdirSync(theirs), ['lessons.md']);
  // A state folder that is Gridbuild's own folder holds the shared list itself.
  assert.equal(await adoptProjectLessons(home, home), 0);
  assert.ok(existsSync(join(home, 'lessons.md')));
});

test('doctor: pending lessons from an earlier version are a warning, and none is used', async () => {
  const state = tempDir();
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state }) });
  const find = async () => (await doctor({ repoDir: repo, exec: gitAndFakes(() => ({ code: 127 })), devices: [] })).find((r) => r.id === 'pending-lessons');
  assert.equal((await find())?.status, 'ok');
  writeFiles(state, { 'lessons-pending.md': '# Waiting\n\n- One.\n- Two.\n' });
  const found = await find();
  assert.equal(found?.status, 'warn');
  assert.match(found?.detail ?? '', /2 lessons/);
  assert.ok(found?.fix?.includes(join(gridbuildHome(), 'lessons.md')));
});
