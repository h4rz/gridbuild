import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { run, type Exec } from '../src/exec.ts';
import { runTests, type ProofContext } from '../src/proof/proof.ts';
import { verifyRegression } from '../src/proof/regression.ts';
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
    const result = await verifyRegression(ctx, { test: { name: 'greets correctly', files: ['greeting.test.mjs'] }, base, fix, tests, worktree, outDir, timeoutMs: 5_000 });
    assert.equal(result.state, throwDuringBase ? 'NOT CHECKED' : 'PASS', result.reason);
    if (throwDuringBase) assert.equal(baseStarted, true);
    assert.equal(await gitIn(worktree, 'rev-parse', 'HEAD'), fix);
    assert.equal(await gitIn(worktree, 'status', '--porcelain'), '');
    assert.equal(await readFile(join(worktree, 'node_modules/helper.txt'), 'utf8'), 'installed dependency\n');
  });
}
