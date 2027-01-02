// The before video is filmed in the task's own worktree, so later builds reuse that build. These tests
// use real git and a pretend build that leaves files behind, and check that nobody's work is lost, that
// nothing the build made reaches the fix, and that the after video never comes from an old build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { fileLessons } from '../src/lessons.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { AgentJob, Task } from '../src/types.ts';
import { createWorktree, onlyCodeChanged, stopServers } from '../src/worktree.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo should be Hello' };
const FILES = { '.gitignore': 'out/\n.env\n', 'app.js': 'Helo\n', 'app.json': '{}\n', 'old.js': 'old\n', 'pnpm-lock.yaml': 'a: 1\n', 'Main.swift': 'x\n' };

interface Build { cwd: string; reused: string; app: string }

/** `build` runs after the pretend build of each platform; `fix` is what the AI engineer changes. */
async function setup(o: { build?: string; android?: string; fix?: Record<string, string>; drive?: (job: AgentJob) => Record<string, unknown> | undefined; onFix?: (job: AgentJob) => void; plan?: boolean; deviceCheck?: boolean } = {}) {
  const repo = await fixtureRepo(FILES);
  const state = tempDir();
  const log = join(state, 'builds.log');
  // Notes where it ran and what an earlier build left, then "builds" the code into out/.
  const build = `printf '%s|%s|%s\\n' "$PWD" "$(cat out/built 2>/dev/null)" "$(cat app.js)" >> '${log}'; mkdir -p out; cp app.js out/built; `;
  const agent = fakeAgent((job) => {
    if (job.schema === DRIVE_SCHEMA) return { data: { shown: true, ...o.drive?.(job) } };
    if (job.schema !== FIX_SCHEMA) return {};
    if (o.onFix) o.onFix(job);
    else writeFiles(job.cwd, o.fix ?? { 'app.js': 'Hello\n' });
    return { data: { wrong: 'A typo.', changed: 'Fixed.', tested: 'Read it.', notChecked: [] } };
  });
  const deps: RunnerDeps = {
    config: parseConfig({ stateDir: state, plan: { check: o.plan ?? true }, proof: { ios: { run: build + (o.build ?? '') }, ...(o.android ? { android: { run: build + o.android } } : {}) } }, repo),
    exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state), agent,
    devices: [fakeDevice('ios'), fakeDevice('android')], sources: [], dryRun: false,
    deviceChecks: o.deviceCheck ? [{ ...fakeDevice('ios'), name: 'Small iPhone' }] : undefined,
    host: {
      async publishProof() { return {}; }, async push() {},
      async open(req) { return { url: 'https://github.com/example/app/pull/1', number: 1, branch: req.branch, worktree: req.worktree }; },
    },
  };
  await deps.queue.add(task);
  const wt = join(state, 'worktrees', task.id);
  return {
    repo, state, deps, agent, wt,
    once: (more: Partial<RunnerDeps> = {}) => runOnce({ ...deps, ...more }, task.id),
    builds: (): Build[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => { const [cwd, reused, app] = l.split('|'); return { cwd, reused, app }; }) : []),
    fixFiles: async () => (await gitIn(wt, 'diff', '--name-only', 'main', 'HEAD')).split('\n').filter(Boolean),
    item: async () => (await deps.queue.list())[0],
    left: () => ['before', 'after'].filter((f) => existsSync(join(state, f, task.id))),
  };
}

/** Real git until Ctrl-C, then nothing starts any more, like `shutdown` in exec.ts. */
function untilStopped(stop: AbortController): RunnerDeps['exec'] {
  const exec = gitAndFakes();
  return async (cmd, args, opts) => (stop.signal.aborted && !opts?.whileStopping ? { code: 130, stdout: '', stderr: 'Gridbuild is stopping', timedOut: false } : exec(cmd, args, opts));
}

test('in place: before is filmed in the task\'s worktree, and the after build reuses it', async () => {
  const t = await setup();
  assert.ok(await t.once());
  const [before, after] = t.builds();
  assert.ok(before.cwd.endsWith(`worktrees/${task.id}`));
  assert.equal(after.cwd, before.cwd);
  assert.deepEqual([before.app, before.reused, after.app, after.reused], ['Helo', '', 'Hello', 'Helo']);
  assert.deepEqual(t.left(), []);
});

test('in place: the after video is built from nothing when a build could miss the change', async () => {
  for (const [what, change] of Object.entries<(cwd: string) => void>({
    'app config': (cwd) => writeFiles(cwd, { 'app.js': 'Hello\n', 'app.json': '{"plugins":[]}\n' }),
    lockfile: (cwd) => writeFiles(cwd, { 'app.js': 'Hello\n', 'pnpm-lock.yaml': 'a: 2\n' }),
    'deleted source file': (cwd) => { writeFiles(cwd, { 'app.js': 'Hello\n' }); rmSync(join(cwd, 'old.js')); },
    'new native file': (cwd) => writeFiles(cwd, { 'app.js': 'Hello\n', 'New.swift': 'y\n' }),
  })) {
    const t = await setup({ deviceCheck: true, onFix: (job) => { change(job.cwd); writeFiles(job.cwd, { '.env': 'KEEP=1\n' }); } });
    assert.ok(await t.once(), what);
    const [, ...after] = t.builds();
    assert.equal(after.length, 2, `${what}: the after video and the device check`);
    assert.ok(after.every((b) => b.cwd.endsWith(`after/${task.id}`)), what);
    assert.deepEqual(after.map((b) => `${b.app}:${b.reused}`), ['Hello:', 'Hello:Hello'], `${what}: one clean checkout serves both`);
    assert.deepEqual(t.left(), [], `${what}: the extra copy is gone`);
    assert.equal(readFileSync(join(t.wt, '.env'), 'utf8'), 'KEEP=1\n', `${what}: the task's worktree keeps its files`);
  }
});

test('in place: Ctrl-C during the device checks keeps the clean checkout for the resume', async () => {
  const stop = new AbortController();
  const t = await setup({ deviceCheck: true, fix: { 'app.js': 'Hello\n', 'app.json': '{"a":1}\n' } });
  const [device] = t.deps.deviceChecks!;
  assert.equal(await t.once({ deviceChecks: [{ ...device, async prepare() { stop.abort(); return 'x'; } }], signal: stop.signal, exec: untilStopped(stop) }), undefined);
  assert.deepEqual(t.left(), ['after']);
  await t.deps.queue.release(task.id);
  assert.ok(await t.once(), (await t.item()).error);
  assert.deepEqual(t.builds().map((b) => `${b.app}:${b.reused}`), ['Helo:', 'Hello:', 'Hello:Hello'], 'one clean build in all');
  assert.deepEqual(t.left(), []);
});

test('in place: when the fix is not seen on top of the old build, a clean build has the last word', async () => {
  // A build script that skips what is already there, so it installs the old app again.
  const seen = (job: AgentJob) => readFileSync(join(job.cwd, 'out/installed'), 'utf8').trim();
  for (const fixed of ['Hello\n', 'Still wrong\n']) {
    const t = await setup({
      deviceCheck: true, build: '[ -e out/installed ] || cp app.js out/installed', fix: { 'app.js': fixed },
      drive: (job) => (job.prompt.includes('before the fix') || seen(job) === 'Hello' ? undefined : { shown: false, note: `it says ${seen(job)}` }),
    });
    assert.ok(await t.once());
    const after = t.builds().slice(1);
    const good = fixed === 'Hello\n';
    assert.deepEqual(after.map((b) => b.cwd.split('/').at(-2)), ['worktrees', 'after', 'after']);
    assert.deepEqual(after.map((b) => b.reused), ['Helo', '', good ? 'Hello' : ''], 'the device check never goes back to the old build');
    const progress = JSON.parse(readFileSync(join(t.state, 'runs', task.id, 'progress.json'), 'utf8'));
    assert.equal(!progress.after.videos[0].attempt, good);
    assert.equal(progress.deviceChecks[0].state, good ? 'PASS' : 'NOT CHECKED');
    assert.deepEqual(t.left(), []);
  }
});

test('in place: a fix that really doesn\'t work costs one extra clean build, not one per try', async () => {
  const t = await setup({ drive: (job) => (job.prompt.includes('before the fix') ? undefined : { shown: false, reproduced: true, reason: 'still wrong' }), onFix: (job) => writeFiles(job.cwd, { 'app.js': `${readFileSync(join(job.cwd, 'app.js'), 'utf8').trim()}!\n` }) });
  assert.ok(await t.once());
  const tries = 1 + t.deps.config.proof.retries;
  assert.ok(tries > 2);
  assert.equal(t.builds().filter((b) => b.cwd.includes('/after/')).length, 1);
  assert.equal(t.builds().length, 1 + tries + 1);
  assert.deepEqual(t.left(), []);
});

test('in place: which changes a build on top of the old one is sure to show', async () => {
  const repo = await fixtureRepo({ ...FILES, 'src/a.tsx': 'a\n', 'src/NativeThing.ts': 'a\n', 'plugins/p.js': 'a\n', 'babel.config.js': 'a\n', 'src/en.json': '{}\n', 'img.png': 'a\n', 'android/build.gradle.kts': 'a\n' });
  const base = await gitIn(repo, 'rev-parse', 'HEAD');
  const check = async (files: Record<string, string>) => {
    writeFiles(repo, files);
    await gitIn(repo, 'add', '-A');
    await gitIn(repo, 'commit', '-q', '-m', 'change');
    const sure = await onlyCodeChanged(gitAndFakes(), repo, base);
    await gitIn(repo, 'reset', '-q', '--hard', base);
    return sure;
  };
  for (const file of ['app.js', 'src/a.tsx', 'src/new.test.ts', 'Main.swift', 'src/with space é.ts']) assert.equal(await check({ [file]: 'b\n' }), true, file);
  for (const file of ['app/src/test/kotlin/com/x/NewTest.kt', 'app/src/androidTest/java/T.java', 'Core/Tests/CoreTests/NewTests.swift', '__tests__/a.js']) assert.equal(await check({ 'app.js': 'b\n', [file]: 'b\n' }), true, `${file} is no part of the app`);
  for (const file of ['app/src/test/resources/x.json', 'src/latest/New.kt', 'src/contests/New.kt', 'src/en.json', 'img.png', 'app.json', 'pnpm-lock.yaml', 'babel.config.js', 'app.config.ts', 'plugins/p.js', 'src/NativeThing.ts', 'patches/x.patch', 'android/build.gradle.kts', 'New.kt', 'Package.swift', '.env.local']) {
    assert.equal(await check({ 'app.js': 'b\n', [file]: 'b\n' }), false, file);
  }
  // Documents about the code, at the top of the repo, are in no build. One that another file names could be.
  for (const file of ['README.md', 'CHANGELOG.md', 'AGENTS.md', 'CONTRIBUTING.md']) assert.equal(await check({ 'app.js': 'b\n', [file]: 'b\n' }), true, file);
  assert.equal(await check({ 'app.js': 'b\n', 'README.md': 'See CHANGELOG.md\n', 'CHANGELOG.md': 'b\n', '.github/workflows/release.yml': 'CHANGELOG.md\n' }), false, 'a workflow is not a document');
  assert.equal(await check({ 'app.js': "import news from './CHANGELOG.md'\n", 'CHANGELOG.md': 'b\n' }), false, 'shown in the app');
  assert.equal(await check({ 'app.js': "import news from './CHANGELOG'\n", 'CHANGELOG.md': 'b\n' }), false, 'shown in the app, by its short name');
  for (const file of ['src/help.md', 'docs/terms.md', 'assets/README.md', 'privacy.md', 'README.txt', 'src/page.mdx']) assert.equal(await check({ 'app.js': 'b\n', [file]: 'b\n' }), false, file);
  assert.equal(await onlyCodeChanged(gitAndFakes(), repo, '0'.repeat(40)), false, 'when git can\'t tell');
});

test('in place: nothing the build leaves behind reaches the fix or blocks it', async () => {
  // A tracked file changed, a loose file, and a generated android/ folder: its own .gitignore hides build output,
  // and it holds a downloaded git repo, which `git clean` leaves alone.
  const mess = `echo changed > app.json; echo x > loose.txt; mkdir -p android/build android/dep; echo build/ > android/.gitignore; echo o > android/build/o; git init -q android/dep; echo d > android/dep/d`;
  for (const plan of [true, false]) {
    const t = await setup({ build: mess, android: 'true', plan });
    assert.ok(await t.once(), (await t.item()).error);
    assert.deepEqual(await t.fixFiles(), ['app.js']);
    assert.deepEqual(t.builds().map((b) => b.app), ['Helo', 'Helo', 'Hello', 'Hello'], 'both platforms, before and after');
    assert.equal(t.builds()[2].reused, '', 'a checkout that could not be cleaned is replaced');
  }
});

test('in place: a build that changes a lockfile is not reused', async () => {
  const t = await setup({ build: 'echo "a: 9" > pnpm-lock.yaml' });
  assert.ok(await t.once());
  assert.equal(t.builds()[1].reused, '');
  assert.deepEqual(await t.fixFiles(), ['app.js']);
});

test('in place: a commit made while filming is not taken for the fix', async () => {
  const t = await setup({ build: 'grep -q Hello app.js || { echo y > app.json; git commit -qam oops; }' });
  assert.ok(await t.once());
  assert.deepEqual(await t.fixFiles(), ['app.js']);
  assert.equal(t.agent.jobs.filter((j) => j.schema === FIX_SCHEMA).length, 1);
});

test('in place: a failed before build is tried again from a clean checkout, and leaves nothing on disk', async () => {
  const gate = join(tempDir(), 'ok');
  const t = await setup({ build: `[ -e '${gate}' ]` });
  assert.equal(await t.once(), undefined);
  assert.match((await t.item()).error ?? '', /did not build before the fix/);
  assert.ok(!existsSync(join(t.wt, 'out')), 'the failed build is gone');
  writeFiles(join(gate, '..'), { ok: '' });
  assert.ok(await t.once());
  assert.deepEqual(t.builds().map((b) => b.reused), ['', '', 'Helo']);
});

test('in place: with two platforms, one failed build means neither is reused', async () => {
  const t = await setup({ android: '[ "$(cat app.js)" = Hello ]' });
  assert.ok(await t.once());
  assert.deepEqual(t.builds().map((b) => `${b.app}:${b.reused}`), ['Helo:', 'Helo:Helo', 'Hello:', 'Hello:Hello']);
});

const noLsof = (await run('lsof', ['-v'])).code === 127 && 'needs lsof';
test('in place: a server the build leaves running in the worktree is stopped, and one elsewhere is not', { skip: noLsof }, async () => {
  const ports = tempDir();
  // Like Metro in CI mode: serves the app as it was when it started, and is kept when one is already up.
  const server = (name: string) => `require('node:http').createServer((q, s) => s.end(app)).listen(0, function () { require('node:fs').writeFileSync('${ports}/${name}', process.pid + ' ' + this.address().port); }); const app = require('node:fs').readFileSync('${name === 'metro' ? 'app.js' : '/dev/null'}', 'utf8')`;
  const start = (name: string, cwd: string) => `if ! kill -0 $(cut -d' ' -f1 '${ports}/${name}' 2>/dev/null) 2>/dev/null; then rm -f '${ports}/${name}'; (cd ${cwd} && nohup '${process.execPath}' -e "${server(name)}" >/dev/null 2>&1 </dev/null &); while ! [ -s '${ports}/${name}' ]; do sleep 0.1; done; fi; `;
  const t = await setup({ build: `${start('metro', '.')}${start('backend', ports)}cat '${ports}/backend' >> '${ports}/backends'; echo >> '${ports}/backends'; '${process.execPath}' -e "fetch('http://localhost:' + require('node:fs').readFileSync('${ports}/metro', 'utf8').split(' ')[1]).then((r) => r.text()).then((x) => require('node:fs').appendFileSync('${ports}/served', x))"` });
  const real = t.deps.exec;
  try {
    assert.ok(await t.once({ exec: (cmd, args, opts) => (cmd === 'lsof' ? run(cmd, args, opts) : real(cmd, args, opts)) }), (await t.item()).error);
    assert.equal(readFileSync(join(ports, 'served'), 'utf8'), 'Helo\nHello\n', 'the after build is served the fix');
    const backends = readFileSync(join(ports, 'backends'), 'utf8').trim().split('\n');
    assert.equal(backends[0], backends[1], 'a server outside the worktree keeps running');
  } finally {
    for (const name of ['metro', 'backend']) try { process.kill(Number(readFileSync(join(ports, name), 'utf8').split(' ')[0])); } catch { /* already gone */ }
  }
});

test('in place: a server started in the clean checkout is stopped before the checkout goes, even one that ignores the request', { skip: noLsof }, async () => {
  const pids = join(tempDir(), 'pids');
  const server = `process.on('SIGTERM', () => {}); require('node:http').createServer().listen(0, () => require('node:fs').appendFileSync('${pids}', process.pid + '\\n'))`;
  const t = await setup({ fix: { 'app.js': 'Hello\n', 'app.json': '{"a":1}\n' }, build: `nohup '${process.execPath}' -e "${server}" >/dev/null 2>&1 </dev/null & n=$(cat '${pids}' 2>/dev/null | wc -l); while [ "$(cat '${pids}' 2>/dev/null | wc -l)" -eq "$n" ]; do sleep 0.1; done` });
  const real = t.deps.exec;
  const started = () => readFileSync(pids, 'utf8').trim().split('\n').map(Number);
  const up = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    assert.ok(await t.once({ exec: (cmd, args, opts) => (cmd === 'lsof' ? run(cmd, args, opts) : real(cmd, args, opts)) }), (await t.item()).error);
    assert.ok(t.builds()[1].cwd.endsWith(`after/${task.id}`));
    assert.equal(started().length, 2);
    for (let i = 0; i < 30 && started().some(up); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(started().filter(up), []);
  } finally {
    for (const pid of started().filter(up)) process.kill(pid, 'SIGKILL');
  }
});

test('in place: adb, an emulator and a Gradle daemon started from the worktree keep running', async () => {
  const dir = realpathSync(tempDir());
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const gone = new Promise((r) => child.once('exit', r));
  const found = (name: string) => gitAndFakes((cmd, args) => (cmd === 'lsof' ? { stdout: args.includes('-t') ? `${child.pid}\n` : `p${child.pid}\nc${name}\nfcwd\nn${dir}\n` } : undefined));
  try {
    for (const name of ['adb', 'qemu-system-aarch64', 'java']) await stopServers(found(name), dir);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(child.signalCode, null);
    await stopServers(found('node'), dir);
    await gone;
    assert.equal(child.signalCode, 'SIGTERM');
  } finally {
    child.kill('SIGKILL');
  }
});

test('in place: a problem that could not be reproduced leaves no build on disk', async () => {
  const t = await setup({ drive: () => ({ shown: false, reproduced: false, reason: 'it said Hello' }) });
  assert.equal(await t.once(), undefined);
  assert.equal((await t.item()).state, 'not-reproduced');
  assert.ok(existsSync(t.wt) && !existsSync(join(t.wt, 'out')));
});

for (const env of [false, true]) test(`in place: Ctrl-C while filming, then a resume, starts from a clean checkout${env ? ', and an added .env' : ''}`, async () => {
  const stop = new AbortController();
  const t = await setup({
    build: 'echo changed > app.json',
    drive: (job) => { if (!stop.signal.aborted) { stop.abort(); writeFiles(job.cwd, { 'out/half': '', 'notes.txt': 'from the build\n' }); } return undefined; },
  });
  assert.equal(await t.once({ exec: untilStopped(stop), signal: stop.signal }), undefined);
  assert.equal((await t.item()).state, 'claimed');
  assert.equal(await gitIn(t.wt, 'status', '--porcelain', '--ignored'), '', 'what the cut-short build made is gone');
  await t.deps.queue.release(task.id);
  if (env) writeFiles(t.wt, { '.env': 'SECRET=hunter2\n' });

  assert.ok(await t.once(), (await t.item()).error);
  assert.deepEqual(t.builds().map((b) => b.reused), ['', '', env ? '' : 'Helo'], 'the half-made build is not reused');
  if (env) assert.equal(readFileSync(join(t.wt, '.env'), 'utf8'), 'SECRET=hunter2\n', 'a file git ignores is still there');
  assert.ok(!existsSync(join(t.wt, 'out/half')));
  assert.deepEqual(await t.fixFiles(), ['app.js']);
  for (const file of readdirSync(t.state, { recursive: true, withFileTypes: true })) {
    if (file.isFile() && file.name !== '.env') assert.ok(!readFileSync(join(file.parentPath, file.name), 'utf8').includes('hunter2'), file.name);
  }
});

test('in place: after Gridbuild was killed while filming, the resume deletes nothing and builds elsewhere', async () => {
  const t = await setup();
  const stop = new AbortController();
  // Killed: no step gets to tidy up.
  const dead: RunnerDeps['exec'] = async (cmd, args, opts) => (stop.signal.aborted ? { code: 130, stdout: '', stderr: '', timedOut: false } : t.deps.exec(cmd, args, opts));
  const [ios, android] = t.deps.devices;
  await t.once({ exec: dead, signal: stop.signal, devices: [{ ...ios, async record(id, file) { stop.abort(); return ios.record(id, file); } }, android] });
  await t.deps.queue.release(task.id);
  writeFiles(t.wt, { 'out/mine/key': 'KEY=1\n' });
  assert.ok(await t.once(), (await t.item()).error);
  assert.equal(readFileSync(join(t.wt, 'out/mine/key'), 'utf8'), 'KEY=1\n');
  assert.deepEqual(t.builds().map((b) => `${b.cwd.split('/').at(-2)} ${b.app}:${b.reused}`), ['worktrees Helo:', 'before Helo:', 'after Hello:']);
});

test('in place: a worktree someone worked in is never touched', async () => {
  for (const plan of [true, false]) {
    // Uncommitted work: filmed elsewhere, planned, then left for a person.
    const t = await setup({ plan });
    await createWorktree(t.deps.exec, { repoDir: t.repo, stateDir: t.state, taskId: task.id, baseRef: 'main' });
    writeFiles(t.wt, { 'app.js': 'half\n', 'new.js': 'mine\n' });
    assert.equal(await t.once(), undefined);
    assert.equal((await t.item()).state, 'needs-attention');
    assert.ok(t.builds()[0].cwd.endsWith(`before/${task.id}`));
    assert.equal(readFileSync(join(t.wt, 'app.js'), 'utf8'), 'half\n');
    assert.equal(readFileSync(join(t.wt, 'new.js'), 'utf8'), 'mine\n');

    // Committed work, and a file git ignores.
    const c = await setup({ plan });
    await createWorktree(c.deps.exec, { repoDir: c.repo, stateDir: c.state, taskId: task.id, baseRef: 'main' });
    writeFiles(c.wt, { 'app.js': 'Hello\n' });
    await gitIn(c.wt, 'commit', '-qam', 'My fix');
    const mine = await gitIn(c.wt, 'rev-parse', 'HEAD');
    writeFiles(c.wt, { '.env': 'KEY=1\n' });
    assert.ok(await c.once());
    assert.equal(await gitIn(c.wt, 'rev-parse', 'HEAD'), mine);
    assert.equal(readFileSync(join(c.wt, '.env'), 'utf8'), 'KEY=1\n');
    assert.deepEqual(c.builds().map((b) => `${b.app}:${b.reused}`), ['Helo:', 'Hello:']);
    assert.ok(c.builds()[0].cwd.endsWith(`before/${task.id}`));
    assert.deepEqual(c.left(), []);
  }
});
