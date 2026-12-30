import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { run, type Exec } from '../src/exec.ts';
import { runTests, type ProofContext } from '../src/proof/proof.ts';
import { namedResult, verifyRegression } from '../src/proof/regression.ts';
import { fakeAgent, fixtureRepo, gitIn, tempDir, writeFiles } from './fakes.ts';

for (const throwDuringBase of [false, true]) {
  test(throwDuringBase ? 'regression restores the fix when the base test throws' : 'regression uses dependencies in the fix checkout and restores added and deleted files', async () => {
    const worktree = await fixtureRepo({
      '.gitignore': 'node_modules/\n',
      'greeting.txt': 'Helo\n',
      'deleted.txt': 'present on base\n',
    });
    const base = await gitIn(worktree, 'rev-parse', 'HEAD');
    writeFiles(worktree, {
      'greeting.txt': 'Hello\n',
      'added.txt': 'present on fix\n',
      'node_modules/helper.txt': 'installed dependency\n',
      'greeting.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { existsSync, readFileSync } from 'node:fs';",
        "import { test } from 'node:test';",
        "assert.equal(readFileSync('node_modules/helper.txt', 'utf8').trim(), 'installed dependency');",
        "const greeting = readFileSync('greeting.txt', 'utf8').trim();",
        "assert.equal(existsSync('added.txt'), greeting === 'Hello');",
        "assert.equal(existsSync('deleted.txt'), greeting === 'Helo');",
        "test('greets correctly', () => assert.equal(greeting, 'Hello'));",
      ].join('\n'),
    });
    await rm(join(worktree, 'deleted.txt'));
    await gitIn(worktree, 'add', '-A');
    await gitIn(worktree, 'commit', '-qm', 'Fix greeting');
    const fix = await gitIn(worktree, 'rev-parse', 'HEAD');
    const outDir = tempDir();
    let testingBase = false;
    let baseStarted = false;
    const exec: Exec = async (cmd, args, opts) => {
      if (throwDuringBase && testingBase && cmd === '/bin/sh') {
        assert.equal(opts?.cwd, worktree);
        assert.equal(await readFile(join(worktree, 'greeting.txt'), 'utf8'), 'Helo\n');
        await writeFile(join(worktree, 'greeting.txt'), 'rewritten by test\n');
        await writeFile(join(worktree, 'test-report.txt'), 'test artifact\n');
        baseStarted = true;
        throw new Error('test runner stopped');
      }
      return run(cmd, args, opts);
    };
    const ctx: ProofContext = {
      exec,
      config: parseConfig({ test: 'node --test --test-reporter=tap greeting.test.mjs' }, worktree),
      agent: fakeAgent(() => ({})),
      devices: [],
      activity: { log: async () => {}, read: async () => [] },
    };
    const tests = await runTests(ctx, { worktree, outDir });
    testingBase = true;
    assert.equal(tests?.passed, true);
    const result = await verifyRegression(ctx, { task: 't', test: { name: 'greets correctly', files: ['greeting.test.mjs'] }, base, fix, tests, worktree, outDir, timeoutMs: 5_000 });
    assert.equal(result.state, throwDuringBase ? 'NOT CHECKED' : 'PASS', result.reason);
    if (throwDuringBase) assert.equal(baseStarted, true);
    assert.equal(await gitIn(worktree, 'rev-parse', 'HEAD'), fix);
    assert.equal(await gitIn(worktree, 'status', '--porcelain'), '');
    assert.equal(await readFile(join(worktree, 'node_modules/helper.txt'), 'utf8'), 'installed dependency\n');
  });
}

test('regression: never PASS when the output was too long to keep whole, since the missing part could say otherwise', async () => {
  const worktree = await fixtureRepo({ 'fixed.txt': 'no\n' });
  const base = await gitIn(worktree, 'rev-parse', 'HEAD');
  writeFiles(worktree, {
    'fixed.txt': 'yes\n',
    // On the base, the same name fails at the start and passes in the part left out.
    'long.test.mjs': `
      import { readFileSync } from 'node:fs';
      const fixed = readFileSync('fixed.txt', 'utf8') === 'yes\\n';
      const filler = ('# ' + 'x'.repeat(97) + '\\n').repeat(300_000);
      process.stdout.write(fixed ? 'ok 1 - it works\\n' : 'not ok 1 - it works\\n' + filler + 'ok 2 - it works\\n' + filler);
      process.exitCode = fixed ? 0 : 1;
    `,
  });
  await gitIn(worktree, 'add', '-A');
  await gitIn(worktree, 'commit', '-qm', 'Fix');
  const fix = await gitIn(worktree, 'rev-parse', 'HEAD');
  const outDir = tempDir();
  const ctx: ProofContext = {
    exec: run,
    config: parseConfig({ test: 'node long.test.mjs' }, worktree),
    agent: fakeAgent(() => ({})),
    devices: [],
    activity: { log: async () => {}, read: async () => [] },
  };
  const tests = await runTests(ctx, { worktree, outDir });
  const result = await verifyRegression(ctx, { task: 't', test: { name: 'it works', files: ['long.test.mjs'] }, base, fix, tests, worktree, outDir, timeoutMs: 60_000 });
  assert.deepEqual([result.state, result.reason], ['NOT CHECKED', 'the test output was too long to keep whole']);
});

test('regression: reads the named test from vitest verbose output, colours and project names included', async () => {
  const file = join(tempDir(), 'tests.txt');
  await writeFile(file, [
    ' RUN  v5.1.2 /app',
    " \x1b[32m✓\x1b[39m |unit| src/lib/mermaidSvg.test.ts > mermaidSvgForNative > turns Pele's CSS variables into attributes 6ms",
    ' × src/b.test.ts > shows the label 12ms',
    ' ✓  react  src/c.test.tsx > renders the badge 3ms',
    ' ✓ src/b.test.ts > shows the label twice',
  ].join('\n'));
  const result = { passed: true, file } as Parameters<typeof namedResult>[0];
  assert.equal(await namedResult(result, "turns Pele's CSS variables into attributes"), 'pass');
  assert.equal(await namedResult(result, "mermaidSvgForNative > turns Pele's CSS variables into attributes"), 'pass');
  assert.equal(await namedResult(result, 'shows the label'), 'fail');
  assert.equal(await namedResult(result, 'renders the badge'), 'pass');
  assert.equal(await namedResult(result, 'missing'), undefined);
});

test('regression: reads the named test from Swift Testing output', async () => {
  const file = join(tempDir(), 'tests.txt');
  await writeFile(file, [
    '◇ Test "a level adds one sheet" started.',
    '✔ Test "a level adds one sheet" passed after 0.819 seconds.',
    '✘ Test zoomResets() recorded an issue at PageZoomTests.swift:12:5',
    '✘ Test zoomResets() failed after 0.002 seconds with 1 issue.',
  ].join('\n'));
  const result = { passed: false, file } as Parameters<typeof namedResult>[0];
  assert.equal(await namedResult(result, 'a level adds one sheet'), 'pass');
  assert.equal(await namedResult(result, 'zoomResets()'), 'fail');
});
