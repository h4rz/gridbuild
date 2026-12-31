// The results of XCTest and Gradle tests, one by one. XCTest prints them. Gradle prints next to nothing about a
// test that passes and leaves its results in JUnit report files, so those are added to the saved test output.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Exec } from '../exec.ts';

interface NativeResult {
  className: string;
  method: string;
  /** `error`: it failed, but not (only) because a check in the test did. `unclear`: it never finished, or passed only when run again. */
  state: 'pass' | 'fail' | 'error' | 'skip' | 'unclear';
}

/** Gradle's report files in a checkout, for tests on this machine and on a device. Undefined when they can't be listed. */
async function reportFiles(exec: Exec, dir: string): Promise<string[] | undefined> {
  const globs = ['test-results', 'androidTest-results'].map((folder) => `:(glob)**/${folder}/**/TEST-*.xml`);
  const r = await exec('git', ['ls-files', '-z', '--others', '--', ...globs], { cwd: dir, timeoutMs: 120_000 }).catch(() => undefined);
  return r?.code === 0 ? r.stdout.split('\0').filter(Boolean).map((f) => join(dir, f)) : undefined;
}

/**
 * Takes away the reports of earlier runs, which stay behind when the code no longer builds. Without them Gradle
 * also runs a test task again that it would skip as up to date. False when it can't tell if there are any.
 */
export async function clearReports(exec: Exec, dir: string): Promise<boolean> {
  const files = await reportFiles(exec, dir);
  await Promise.all((files ?? []).map((f) => rm(f, { force: true })));
  return files !== undefined;
}

const HEADER = "From Gradle's test reports:";
const WORDS = { PASSED: 'pass', FAILED: 'fail', ERROR: 'error', SKIPPED: 'skip', FLAKY: 'unclear' } as const;

/** The test output without what `readReports` added. */
export const printedOutput = (output: string) => output.split(`\n${HEADER}\n`)[0];

/** What the reports say, to add to the test output: `FAILED com.example.CartTest > keeps the second item`. */
export async function readReports(exec: Exec, dir: string): Promise<string> {
  const lines: string[] = [];
  for (const file of (await reportFiles(exec, dir) ?? []).sort()) lines.push(...reportLines(await readFile(file, 'utf8')));
  return lines.length ? `\n${HEADER}\n${lines.join('\n')}\n` : '';
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (xml: string) => xml.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, word) => {
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return word ? ENTITIES[word] ?? all : code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
const attribute = (tag: string, name: string) => unescape(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '');

/** The errors JUnit, Kotlin, Truth, Kotest, Espresso and Mockito throw when a check fails. */
const CHECK_FAILED = /(?:^|[.$])(?:Assertion|ComparisonFailure)\w*$|^org\.mockito\.exceptions\.verification\./;

function reportLines(xml: string): string[] {
  const lines: string[] = [];
  // What the tests printed could look like a result.
  const cases = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').matchAll(/<testcase\b((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/testcase>)/g);
  for (const [, tag, inside = ''] of cases) {
    const problems = [...inside.matchAll(/<(failure|error|rerunFailure|rerunError)\b((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/\1>)/g)]
      .map(([, , attributes, text = '']) => ({ type: attribute(attributes, 'type'), text: unescape(text).trim() }));
    const checks = problems.length > 0 && problems.every(({ type, text }) => {
      // An unexpected error inside a check, such as assertDoesNotThrow, is the cause of the failed check.
      const others = [...text.matchAll(/^\s*(?:Caused by|Suppressed): ([\w.$]+)/gm)].map((m) => m[1]);
      const own = type || (/^[\w.$]+/.exec(text)?.[0] ?? '');
      // JUnit 5's assertAll wraps what went wrong in one error, and lists it.
      const wraps = own === 'org.opentest4j.MultipleFailuresError' && others.length > 0;
      return (wraps ? others : [own, ...others]).every((t) => CHECK_FAILED.test(t));
    });
    const word = /<flaky(?:Failure|Error)\b/.test(inside) ? 'FLAKY' : /<(?:failure|error)\b/.test(inside) ? (checks ? 'FAILED' : 'ERROR') : /<skipped\b/.test(inside) ? 'SKIPPED' : 'PASSED';
    lines.push(`${word} ${attribute(tag, 'classname')} > ${attribute(tag, 'name').replace(/\s+/g, ' ')}`);
    for (const { text } of problems) lines.push(...text.split('\n').map((l) => `  | ${l}`));
  }
  return lines;
}

/** A check that failed, in Swift and Objective-C, and not an error thrown while checking. A wait that ran out of time may only mean a slow machine. */
const XCT_CHECK = /^(?:XCT\w+ failed\b|failed(?: - |$)|\(\(.*\) failed\b)(?!.*(?:threw error "|throwing "))/;

function allResults(output: string): NativeResult[] {
  const results: NativeResult[] = [];
  const [printed, reports] = output.split(`\n${HEADER}\n`);
  const running = new Map<string, NativeResult>();
  let errors: { test: string; check: boolean }[] = [];
  for (const line of printed.split('\n')) {
    // /app/CartTests.swift:7: error: -[AppTests.CartTests testKeepsItem] : XCTAssertEqual failed: ("1") is not equal to ("2")
    const error = /: error: -\[(\S+ \S+)\] : (.*)$/.exec(line);
    if (error) errors.push({ test: error[1], check: XCT_CHECK.test(error[2]) });
    const end = /^Test Case '-\[(\S+) (\S+)\]' (started|passed|failed|skipped)\b/.exec(line);
    if (!end) continue;
    const [, className, method, word] = end;
    const test = `${className} ${method}`;
    const own = errors.filter((e) => e.test === test);
    // Started again without an end: the first go crashed.
    if (word === 'started' && running.has(test)) results.push(running.get(test)!);
    if (word === 'started') running.set(test, { className, method, state: 'unclear' });
    else running.delete(test);
    if (word !== 'started') results.push({ className, method, state: word === 'passed' ? 'pass' : word === 'skipped' ? 'skip' : own.length && own.every((e) => e.check) ? 'fail' : 'error' });
    errors = errors.filter((e) => !own.includes(e));
  }
  results.push(...running.values());
  for (const line of reports?.split('\n') ?? []) {
    const m = /^(PASSED|FAILED|ERROR|SKIPPED|FLAKY) (\S*) > (.+)$/.exec(line);
    if (m) results.push({ className: m[2], method: m[3], state: WORDS[m[1] as keyof typeof WORDS] });
  }
  return results;
}

/** `testAdds`, `CartTests.testAdds`, `AppTests/CartTests/testAdds()`, `-[AppTests.CartTests testAdds]` or `com.example.CartTest > adds one`. */
function isNamed(r: NativeResult, name: string): boolean {
  const wanted = name.replace(/^-\[(\S+) (.+)\]$/, '$1.$2').replace(/\(\)$/, '');
  const method = r.method.replace(/\(\)$/, '');
  if (!wanted.endsWith(method)) return false;
  const before = wanted.slice(0, wanted.length - method.length);
  const className = /^(.+?)(?: > |[./])$/.exec(before)?.[1];
  return !before || (!!className && `.${r.className.replaceAll('$', '.')}`.endsWith(`.${className.replace(/ > |[/$]/g, '.')}`));
}

/** Every result of the named test and its full name, or why there is no clear one. `hint`: why it may be missing. */
export function nativeResults(output: string, name: string): { states: NativeResult['state'][]; test?: string; problem?: string; hint?: string } {
  const found = allResults(output).filter((r) => isNamed(r, name));
  if (new Set(found.map((r) => `${r.className} ${r.method}`)).size > 1) return { states: [], problem: `more than one test is called "${name}": put its class in front, such as ${found[0].className}.${found[0].method}` };
  if (found.some((r) => r.state === 'unclear')) return { states: found.map((r) => r.state), problem: 'the named test has no clear result: it never finished, or passed only when it was run again' };
  if (found.some((r) => r.state === 'skip')) return { states: found.map((r) => r.state), problem: 'the named test was skipped' };
  if (!found.length && /^Test case '.+' (?:passed|failed) on '/m.test(output)) return { states: [], hint: "Xcode doesn't print why a test failed when it runs tests in parallel: add `-parallel-testing-enabled NO` to the test command" };
  return { states: found.map((r) => r.state), ...(found.length ? { test: `${found[0].className}.${found[0].method}` } : {}) };
}
