// The packed package runs once installed: Node won't run TypeScript from inside node_modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/exec.ts';
import { tempDir } from './fakes.ts';

test('package: packed and installed in an empty folder, gridbuild starts and holds only what it needs', async () => {
  const dir = tempDir();
  const npm = async (args: string[], cwd: string) => {
    const r = await run('npm', [...args, '--cache', join(dir, 'cache'), '--no-audit', '--no-fund', '--no-update-notifier'], { cwd, timeoutMs: 120_000 });
    assert.equal(r.code, 0, r.stderr);
  };
  await npm(['pack', '--pack-destination', dir], fileURLToPath(new URL('..', import.meta.url)));
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'))!;
  await npm(['install', '--global', '--offline', '--prefix', join(dir, 'global'), join(dir, tarball)], dir);

  const installed = join(dir, 'global', 'lib', 'node_modules', 'gridbuild');
  assert.deepEqual(readdirSync(installed).sort(), ['LICENSE', 'README.md', 'dist', 'package.json']);
  const help = await run(join(dir, 'global', 'bin', 'gridbuild'), ['--help'], { cwd: dir, timeoutMs: 30_000 });
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /Usage: gridbuild <command>/);
  for (const f of readdirSync(join(installed, 'dist'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js'))) {
    assert.doesNotMatch(readFileSync(join(installed, 'dist', f), 'utf8'), /^import .*\.ts'/m, f);
  }
});
