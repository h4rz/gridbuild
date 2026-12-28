import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import { installPackages } from '../src/packages.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce } from '../src/runner.ts';
import type { Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const TOOLS = ['npm', 'pnpm', 'yarn', 'bun'];

/** A repo with `files`, and pretend package managers that make node_modules, then `leave` files or fail. */
async function setup(files: Record<string, string>, o: { code?: number; leave?: Record<string, string> } = {}) {
  const dir = await fixtureRepo({ '.gitignore': 'node_modules/\n', ...files });
  const state = tempDir();
  const exec = gitAndFakes((cmd, _args, opts) => {
    if (!TOOLS.includes(cmd)) return undefined;
    if (o.code) return { code: o.code, stderr: 'no such package' };
    writeFiles(opts.cwd!, { 'node_modules/expo/index.js': '', ...o.leave });
    return { code: 0 };
  });
  const activity = fileActivity(state);
  return {
    dir, state, exec, activity,
    install: () => installPackages({ config: parseConfig({ stateDir: state }, dir), exec, activity }, { task: 't', dir }),
    calls: () => exec.calls.filter((c) => TOOLS.includes(c.cmd)),
    ran: () => exec.calls.filter((c) => TOOLS.includes(c.cmd)).map((c) => `${c.opts.cwd!.slice(dir.length)}: ${c.cmd} ${c.args.join(' ')}`),
  };
}

test('packages: the lockfile picks the package manager, and is never changed', async () => {
  for (const [files, want] of [
    [{ 'package-lock.json': '{}' }, 'npm ci --prefer-offline --no-audit --no-fund'],
    [{ 'pnpm-lock.yaml': '' }, 'pnpm install --frozen-lockfile --prefer-offline'],
    [{ 'yarn.lock': '# yarn lockfile v1\n' }, 'yarn install --frozen-lockfile --prefer-offline'],
    [{ 'yarn.lock': '__metadata:\n  version: 8\n' }, 'yarn install --immutable'],
    [{ 'bun.lock': '{}' }, 'bun install --frozen-lockfile'],
    [{ 'yarn.lock': '', 'package-lock.json': '{}', 'package.json': '{"packageManager": "npm@11.0.0"}' }, 'npm ci --prefer-offline --no-audit --no-fund'],
  ] as [Record<string, string>, string][]) {
    const t = await setup({ 'package.json': '{}', ...files });
    assert.equal(await t.install(), undefined);
    assert.deepEqual(t.ran(), [`: ${want}`]);
  }
});

test('packages: only the root and React Native apps with their own lockfile', async () => {
  const app = '{"dependencies":{"react-native":"1"}}';
  const t = await setup({
    'package.json': '{}', 'pnpm-lock.yaml': '', 'packages/ui/package.json': app,
    'mobile/package.json': app, 'mobile/yarn.lock': '', 'web/package.json': '{}', 'web/yarn.lock': '',
  });
  await t.install();
  assert.deepEqual(t.ran(), [': pnpm install --frozen-lockfile --prefer-offline', '/mobile: yarn install --frozen-lockfile --prefer-offline']);
  const nested = await setup({ 'mobile/package.json': '{"workspaces":["app"]}', 'mobile/package-lock.json': '{}', 'mobile/app/package.json': app });
  await nested.install();
  assert.equal(nested.calls().length, 1, 'a workspace whose app is one level down');
  const swift = await setup({ 'App.swift': '' });
  assert.equal(await swift.install(), undefined);
  assert.deepEqual(swift.ran(), [], 'an app with no lockfile needs nothing');
});

test('packages: installed again only when a lockfile, package.json or patch changed, or the last try did not finish', async () => {
  const t = await setup({ 'package.json': '{}', 'package-lock.json': '{}', 'patches/a.patch': 'a' });
  await t.install();
  await t.install();
  assert.equal(t.calls().length, 1);
  for (const file of ['package-lock.json', 'patches/a.patch']) {
    writeFileSync(join(t.dir, file), '{ }');
    await gitIn(t.dir, 'commit', '-qam', 'change');
    await t.install();
    await t.install();
  }
  assert.equal(t.calls().length, 3);

  const failing = await setup({ 'package.json': '{}', 'package-lock.json': '{}' }, { code: 1 });
  assert.match((await failing.install())!, /installing the app's packages failed: `npm ci .*exit code 1; see packages\.log/);
  assert.match(readFileSync(join(failing.state, 'runs/t/packages.log'), 'utf8'), /no such package/);
  await failing.install();
  assert.equal(failing.calls().length, 2);

  // Files git would see are thrown away after a build, so the next build needs the install again.
  const messy = await setup({ 'package.json': '{}', 'package-lock.json': '{}' }, { leave: { 'generated.js': '' } });
  await messy.install();
  await messy.install();
  assert.equal(messy.calls().length, 2);
});

test('packages: installed again after any change when an install script may make code from the app\'s own', async () => {
  for (const [script, installs] of [['node build.js', 2], ['patch-package && node build.js', 2], ['patch-package', 1]] as const) {
    const t = await setup({ 'package.json': JSON.stringify({ scripts: { postinstall: script } }), 'package-lock.json': '{}', 'src.js': 'old' });
    await t.install();
    await t.install();
    writeFiles(t.dir, { 'src.js': 'new', 'node_modules/.yarn-integrity': '' });
    await gitIn(t.dir, 'commit', '-qam', 'fix');
    await t.install();
    assert.equal(t.calls().length, installs, script);
    assert.equal(existsSync(join(t.dir, 'node_modules/.yarn-integrity')), installs === 1, 'or Yarn skips the script');
  }
});

test('packages: install scripts never see GitHub credentials, and are not told this is CI', async () => {
  process.env.GH_TOKEN = 'ghp_test';
  try {
    const t = await setup({ 'package.json': '{}', 'package-lock.json': '{}' });
    await t.install();
    const { env, cleanEnv } = t.calls()[0].opts;
    assert.equal(cleanEnv, true);
    assert.equal(env!.GH_TOKEN, undefined);
    assert.equal(env!.GH_CONFIG_DIR, join(t.state, 'isolated/gh'));
    assert.equal(env!.CI, undefined, 'some apps skip generating files in CI');
  } finally {
    delete process.env.GH_TOKEN;
  }
});

test('packages: a task installs them before the first build, and says so when that is why the app does not build', async () => {
  const task: Task = { id: 'github-3', source: 'github', ref: '3', title: 'Fix the typo', body: 'Helo should be Hello' };
  for (const code of [0, 1]) {
    const t = await setup({ 'package.json': '{}', 'package-lock.json': '{}', 'app.js': 'Helo\n' }, { code });
    const agent = fakeAgent((job) => {
      if (job.schema === DRIVE_SCHEMA) return { data: { shown: true } };
      if (job.schema === FIX_SCHEMA) writeFiles(job.cwd, { 'app.js': 'Hello\n' });
      return { data: { wrong: 'A typo.', changed: 'Fixed.', tested: 'Read it.', notChecked: [] } };
    });
    const queue = fileQueue(t.state);
    await queue.add(task);
    const run = 'test -e node_modules/expo/index.js';
    const pr = await runOnce({
      config: parseConfig({ stateDir: t.state, test: run, proof: { ios: { run } } }, t.dir),
      exec: t.exec, queue, activity: t.activity, lessons: fileLessons(t.state), agent, devices: [fakeDevice('ios')], sources: [], dryRun: false,
      host: { async publishProof() { return {}; }, async push() {}, async open(r) { return { url: 'https://github.com/example/app/pull/1', number: 1, branch: r.branch, worktree: r.worktree }; } },
    }, task.id);
    if (!code) {
      assert.ok(pr, (await queue.list())[0].error);
      assert.equal(t.calls().length, 1, 'once for the before video, the fix, the tests and the after video');
      assert.ok(existsSync(join(pr.worktree, 'node_modules')));
      assert.equal(await gitIn(pr.worktree, 'diff', '--name-only', 'main', 'HEAD'), 'app.js');
    } else {
      assert.equal(pr, undefined);
      assert.match((await queue.list())[0].error!, /installing the app's packages failed: `npm ci.*Then the app did not build/);
      assert.equal(agent.jobs.length, 0, 'no AI spend');
    }
  }
});
