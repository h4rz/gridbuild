import { existsSync } from 'node:fs';
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { RegressionTest } from '../agent/prompt.ts';
import { installPackages } from '../packages.ts';
import { discardChanges, hasChanges, head } from '../worktree.ts';
import { CUT, type Exec } from '../exec.ts';
import type { Check, CheckState } from './checks.ts';
import { nativeResults, printedOutput } from './native-results.ts';
import { runTests, type ProofContext, type TestResult } from './proof.ts';

export function parseRegression(value: unknown): RegressionTest | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { name, files } = value as Partial<RegressionTest>;
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\r\n]/.test(name)) return undefined;
  if (!Array.isArray(files) || !files.length || files.length > 20 || !files.every((p) =>
    typeof p === 'string' && !isAbsolute(p) && !p.includes('\0') && p.split('/').every((part) => part && !['.', '..', '.git'].includes(part.toLowerCase())),
  )) return undefined;
  return { name: name.trim(), files: [...new Set(files)] };
}

export function regressionCheck(state: CheckState, reason: string): Check {
  return { name: 'Regression test', state, reason };
}

/** Without colours, and without the invisible space Xcode puts in front of some Swift Testing results. */
const plain = (output: string) => stripVTControlCharacters(output).replaceAll('\u200b', '');

/** Recognize a named TAP, verbose Jest or Vitest, Swift Testing, XCTest or Gradle test, ignoring suite summaries and skipped tests. */
export async function namedResult(run: TestResult, name: string): Promise<'pass' | 'fail' | undefined> {
  const output = plain(await readFile(run.file, 'utf8'));
  const lines = printedOutput(output).split('\n');
  const native = nativeResults(output, name);
  if (native.problem) return undefined;
  const results = new Set<'pass' | 'fail'>();
  for (const line of lines) {
    const tap = /^\s*(not ok|ok) \d+ - (.+)$/.exec(line);
    if (tap?.[2].trim() === name) results.add(tap[1] === 'ok' ? 'pass' : 'fail');
    const jest = /^\s*(✓|✕|√|×) (.+?)(?: \(\d+ ms\))?\s*$/.exec(line);
    if (jest?.[2] === name) results.add(jest[1] === '✓' || jest[1] === '√' ? 'pass' : 'fail');
    // vitest --reporter=verbose: `✓ |project| file.test.ts > suite > name 6ms`; in colour the project is a badge, ` unit `.
    const vitest = /^\s*(✓|×)\s+(?:\|[^|]+\|\s+|\S+\s{2,})?\S+ > (.+?)(?: \d+(?:\.\d+)?m?s)?\s*$/.exec(line);
    if (vitest && (vitest[2] === name || vitest[2].split(' > ').pop() === name)) results.add(vitest[1] === '✓' ? 'pass' : 'fail');
    // Swift Testing: `✔ Test "name" passed after 0.8 seconds.` (or `Test name()` without a display name)
    const swift = /^\s*[✔✘] Test (?:"(.+)"|(\S+)) (passed|failed) after /.exec(line);
    if (swift && (swift[1] ?? swift[2]) === name) results.add(swift[3] === 'passed' ? 'pass' : 'fail');
  }
  if (native.states.length) {
    // Two tools with a test of that name: their results can't be told apart.
    if (results.size) return undefined;
    for (const state of native.states) results.add(state === 'pass' ? 'pass' : 'fail');
  }
  return results.size === 1 ? [...results][0] : undefined;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CRASH = /\b(?:TypeError|ReferenceError)\b|is not a (?:function|constructor)\b|\bis not defined\b|Element type is invalid|\bMatcher error\b|: Caught error: |: Expectation failed: an error was thrown/;
/** How Node, Jest, Vitest, Swift Testing and Testing Library say that a check in the test failed. */
const ASSERTION = /\bAssertionError\b|ERR_ASSERTION|^\s*(?:Error: )?expect\(|: Expectation failed|Unable to find an? (?:accessible )?element/;

/**
 * Whether the named test failed because a check in it failed, going by what the reporter prints under its name.
 * Any other error on the old code can mean the test doesn't fit it: it calls something the change adds, or
 * passes what the old function didn't take. In a compiled language such a test doesn't build, so it is never named.
 */
export function failedAssertion(output: string, name: string): boolean {
  output = plain(output);
  const native = nativeResults(output, name).states;
  if (native.length) return native.every((state) => state === 'fail');
  const result = /^\s*(?:[●✓✔✕✘×√◇]|FAIL\b|(?:not )?ok \d)/;
  const exact = escaped(name);
  // Only the lines that print how long a test took may have more after its name.
  const heading = new RegExp(`^\\s*(?:(?:not ok \\d+ - |(?:●|FAIL)\\s+(?:.*[>›] )?)${exact}|[✘◇] Test "?${exact}"?(?: recorded an issue.*| failed after.*)?|[✕×]\\s+(?:.*[>›] )?${exact}(?:\\s+\\(?[\\d.]+ ?m?s\\)?)?)\\s*$`);
  const about: string[] = [];
  let inside = false;
  for (const line of printedOutput(output).split('\n')) {
    if (result.test(line)) inside = heading.test(line);
    if (inside) about.push(line);
  }
  return about.some((l) => ASSERTION.test(l)) && !about.some((l) => CRASH.test(l));
}

const pendingRestore = (outDir: string) => join(outDir, '.regression-in-progress');

/** Also called before testing on resume, in case the process stopped during the base run. */
export async function restoreRegression(exec: Exec, o: { worktree: string; outDir: string; fix?: string }): Promise<void> {
  const marker = pendingRestore(o.outDir);
  if (!existsSync(marker)) return;
  if (await head(exec, o.worktree) !== o.fix) throw new Error('The regression run changed HEAD. Restore the saved fix before continuing.');
  await discardChanges(exec, o.worktree);
  if (await head(exec, o.worktree) !== o.fix || await hasChanges(exec, o.worktree)) {
    throw new Error('Could not restore a clean checkout of the saved fix after the regression run.');
  }
  await rm(marker);
}

export async function verifyRegression(ctx: ProofContext, o: {
  task: string; test?: RegressionTest; base: string; fix?: string; tests?: TestResult; worktree: string;
  outDir: string; timeoutMs: number;
}): Promise<Check> {
  const check = regressionCheck;
  const test = o.test;
  if (!test) return check('NOT CHECKED', 'no changed regression test and exact test name were reported');
  if (!o.tests) return check('NOT CHECKED', 'no test command is set in gridbuild.json');
  if (o.tests.timedOut) return check('NOT CHECKED', 'the test command timed out on the fix');
  const { exec } = ctx;
  let restore = false;
  try {
    if (await head(exec, o.worktree) !== o.fix) return check('NOT CHECKED', 'the worktree moved past the saved fix');
    if (await hasChanges(exec, o.worktree)) return check('NOT CHECKED', 'the fix checkout has uncommitted changes');
    const stat = await exec('git', ['diff', '--name-only', '--no-renames', '--diff-filter=AM', '-z', o.base, o.fix!, '--'], { cwd: o.worktree });
    const changed = new Set(stat.stdout.split('\0'));
    if (stat.code || test.files.some((file) => !changed.has(file))) {
      return check('FAIL', 'the reported test files must all be added or changed by the fix');
    }
    const root = await realpath(o.worktree);
    for (const file of test.files) {
      const path = resolve(root, file);
      if (!(await lstat(path)).isFile() || await realpath(path) !== path) {
        return check('FAIL', 'the reported test files must be regular files in the worktree');
      }
    }

    const fixed = await namedResult(o.tests, test.name);
    if (fixed === 'fail') return check('FAIL', 'the named test failed on the fix');
    const onFix = nativeResults(plain(await readFile(o.tests.file, 'utf8')), test.name);
    if (fixed !== 'pass') return check('NOT CHECKED', onFix.problem ?? onFix.hint ?? 'the test output did not show the named test passing on the fix');

    const paths = test.files.map((file) => `:(exclude,literal)${file}`);
    const git = (args: string[], input?: string) => exec('git', args, { cwd: o.worktree, input });
    // Apply the base versions in place so the test can use this checkout's installed dependencies.
    // Applying to the index also lets Git refuse collisions with existing untracked files.
    const patch = await git(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', o.fix!, o.base, '--', ...paths]);
    if (patch.code || !patch.stdout) return check('NOT CHECKED', 'could not read a patch for the non-test changes');
    await writeFile(pendingRestore(o.outDir), '', { flag: 'wx' });
    restore = true;
    const applied = await git(['apply', '--index', '--binary', '--whitespace=nowarn'], patch.stdout);
    const matchesBase = !applied.code && (await git(['diff', '--cached', '--quiet', o.base, '--', ...paths])).code === 0;
    if (!matchesBase) return check('NOT CHECKED', 'could not restore the non-test files to the base');
    // The old code with the packages it asked for: does nothing when they are the same.
    const noPackages = await installPackages(ctx, { task: o.task, dir: o.worktree });
    if (noPackages) return check('NOT CHECKED', `on the base, ${noPackages}`);
    const base = await runTests(ctx, { worktree: o.worktree, outDir: o.outDir, name: 'regression-base.txt', timeoutMs: o.timeoutMs, cleanup: false });
    if (!base || base.timedOut) return check('NOT CHECKED', 'the test command did not finish on the base');
    const before = await namedResult(base, test.name);
    const output = plain(await readFile(base.file, 'utf8'));
    if (before && nativeResults(output, test.name).test !== onFix.test) return check('NOT CHECKED', 'a different test with that name ran on the base: put its class in front of the name');
    if (before === 'pass') return check('FAIL', 'the named test also passed on the base');
    if (before !== 'fail' || base.passed) {
      // A new test often uses code only the fix adds, so on the base it can't even build.
      const unbuilt = !base.passed && test.files.some((f) => new RegExp(`^e: .*/${escaped(basename(f))}:|${escaped(basename(f))}(?!.*error: -\\[)[^\n]*error`, 'm').test(output));
      if (unbuilt) return check('NOT CHECKED', 'the test does not build on the base (it uses code the fix adds), so it could not be run there');
      const { problem, hint } = nativeResults(output, test.name);
      if (problem ?? hint) return check('NOT CHECKED', `on the base, ${problem ?? hint}`);
      const project = [...changed].find((f) => f.endsWith('.pbxproj') && !test.files.includes(f));
      return check('NOT CHECKED', `the test output did not show the named test failing on the base${project && !before ? `. The change also edits ${project}, so the base project may not know the test's file` : ''}`);
    }
    // The part left out could hold another result for the same name.
    for (const run of [o.tests, base]) {
      if ((await readFile(run.file, 'utf8')).includes(CUT)) return check('NOT CHECKED', 'the test output was too long to keep whole');
    }
    if (!failedAssertion(output, test.name)) return check('NOT CHECKED', `on the old code the named test stopped with an error instead of a failed assertion. That can mean it doesn't fit the old code, so it proves nothing either way; see ${basename(base.file)}`);
    return check('PASS', 'the named test failed on the base and passed on the fix');
  } catch {
    return check('NOT CHECKED', 'could not prepare the base files or read the test output');
  } finally {
    if (restore) await restoreRegression(exec, o);
  }
}
