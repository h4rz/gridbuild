import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { nativeResults } from '../src/proof/native-results.ts';
import { runTests, type ProofContext } from '../src/proof/proof.ts';
import { failedAssertion, namedResult, verifyRegression } from '../src/proof/regression.ts';
import { fakeAgent, fixtureRepo, gitIn, tempDir, writeFiles } from './fakes.ts';

// What `xcodebuild test` printed in Xcode 27 for a sample package.
const XCODE = `Test Suite 'CrashTests' started at 2026-12-30 17:02:48.128.
Test Case '-[KitTests.CrashTests testCrash]' started.
Swift/ContiguousArrayBuffer.swift:695: Fatal error: Index out of range

Restarting after unexpected exit, crash, or test timeout; summary will include totals from previous launches.

Test Case '-[KitTests.KitTests testAdds]' started.
/app/Tests/KitTests/KitTests.swift:7: error: -[KitTests.KitTests testAdds] : XCTAssertEqual failed: ("-1") is not equal to ("3") - sum
wrong
Test Case '-[KitTests.KitTests testAdds]' failed (0.310 seconds).
Test Case '-[KitTests.KitTests testAssertCatchesThrow]' started.
/app/Tests/KitTests/KitTests.swift:12: error: -[KitTests.KitTests testAssertCatchesThrow] : XCTAssertEqual failed: threw error "Oops()"
Test Case '-[KitTests.KitTests testAssertCatchesThrow]' failed (0.001 seconds).
Test Case '-[KitTests.KitTests testBoth]' started.
/app/Tests/KitTests/KitTests.swift:18: error: -[KitTests.KitTests testBoth] : XCTAssertEqual failed: ("-1") is not equal to ("3")
/app/Tests/KitTests/KitTests.swift:18: error: -[KitTests.KitTests testBoth] : failed: caught error: "Oops()"
Test Case '-[KitTests.KitTests testBoth]' failed (0.001 seconds).
Test Case '-[KitTests.KitTests testFails]' started.
/app/Tests/KitTests/KitTests.swift:8: error: -[KitTests.KitTests testFails] : failed - no
Test Case '-[KitTests.KitTests testFails]' failed (0.001 seconds).
Test Case '-[KitTests.KitTests testPasses]' started.
Test Case '-[KitTests.KitTests testPasses]' passed (0.000 seconds).
Test Case '-[KitTests.KitTests testSkips]' started.
/app/Tests/KitTests/KitTests.swift:14: -[KitTests.KitTests testSkips] : Test skipped - later
Test Case '-[KitTests.KitTests testSkips]' skipped (0.001 seconds).
Test Case '-[KitTests.KitTests testThrows]' started.
/app/Tests/KitTests/KitTests.swift:10: error: -[KitTests.KitTests testThrows] : failed: caught error: "Oops()"
Test Case '-[KitTests.KitTests testThrows]' failed (0.001 seconds).
Test Case '-[KitTests.KitTests testUnwrap]' started.
/app/Tests/KitTests/KitTests.swift:11: error: -[KitTests.KitTests testUnwrap] : XCTUnwrap failed: expected non-nil value of type "Int"
Test Case '-[KitTests.KitTests testUnwrap]' failed (0.001 seconds).
Test Case '-[KitTests.KitTests testWaits]' started.
/app/Tests/KitTests/KitTests.swift:17: error: -[KitTests.KitTests testWaits] : Asynchronous wait failed: Exceeded timeout of 0.1 seconds, with unfulfilled expectations: "never".
Test Case '-[KitTests.KitTests testWaits]' failed (0.106 seconds).
Test Case '-[KitTests.OtherTests testAdds]' started.
Test Case '-[KitTests.OtherTests testAdds]' passed (0.000 seconds).
Test Case '-[ObjTests testEq]' started.
/app/Tests/ObjTests/ObjTests.m:4: error: -[ObjTests testEq] : ((1) equal to (2)) failed: ("1") is not equal to ("2")
Test Case '-[ObjTests testEq]' failed (0.332 seconds).
Test Case '-[ObjTests testEqThrow]' started.
/app/Tests/ObjTests/ObjTests.m:10: error: -[ObjTests testEqThrow] : ((@"a") equal to ([@[] objectAtIndex:3])) failed: throwing "NSRangeException: *** -[__NSArray0 objectAtIndex:]: index 3 beyond bounds for empty array"
Test Case '-[ObjTests testEqThrow]' failed (0.001 seconds).
Test Case '-[ObjTests testThrow]' started.
/app/Tests/ObjTests/ObjTests.m:9: error: -[ObjTests testThrow] : x (Boom)
Test Case '-[ObjTests testThrow]' failed (0.002 seconds).
`;

async function saved(text: string) {
  const file = join(tempDir(), 'tests.txt');
  await writeFile(file, text);
  return { file } as Parameters<typeof namedResult>[0];
}

test('native results: XCTest, by any of the names Xcode uses for a test', async () => {
  const out = await saved(XCODE);
  assert.equal(await namedResult(out, 'testPasses'), 'pass');
  for (const name of ['KitTests.testAdds', 'KitTests/testAdds()', 'KitTests/KitTests/testAdds', '-[KitTests.KitTests testAdds]']) {
    assert.equal(await namedResult(out, name), 'fail', name);
    assert.equal(failedAssertion(XCODE, name), true, name);
  }
  assert.equal(await namedResult(out, 'OtherTests/testAdds'), 'pass');
  // Two classes have one.
  assert.equal(await namedResult(out, 'testAdds'), undefined);
  assert.match(nativeResults(XCODE, 'testAdds').problem!, /more than one test is called "testAdds"/);
  for (const name of ['testSkips', 'testCrash', 'Adds', 'Tests.testPasses', 'testPasses2']) assert.equal(await namedResult(out, name), undefined, name);
  // Run again after it failed, as with -retry-tests-on-failure.
  assert.equal(await namedResult(await saved(`${XCODE}Test Case '-[KitTests.KitTests testFails]' passed (0.001 seconds).\n`), 'testFails'), undefined);
  // Crashed the first time, and passed when it was run again.
  assert.equal(await namedResult(await saved(`${XCODE}Test Case '-[KitTests.CrashTests testCrash]' started.\nTest Case '-[KitTests.CrashTests testCrash]' passed (0.001 seconds).\n`), 'testCrash'), undefined);
});

test('native results: only a failed check counts in XCTest, not an error, a crash or a wait that ran out', () => {
  for (const name of ['testFails', 'testUnwrap', 'testEq']) assert.equal(failedAssertion(XCODE, name), true, name);
  for (const name of ['testThrows', 'testAssertCatchesThrow', 'testBoth', 'testWaits', 'testCrash', 'testThrow', 'testEqThrow']) assert.equal(failedAssertion(XCODE, name), false, name);
});

test('native results: Xcode leaves out why a test failed when it runs them in parallel', async () => {
  const out = "Test case 'KitTests.testAdds()' failed on 'Clone 1 of iPhone 17 - Kit (19206)' (0.362 seconds)\n";
  assert.equal(await namedResult(await saved(out), 'testAdds'), undefined);
  assert.match(nativeResults(out, 'testAdds').hint!, /-parallel-testing-enabled NO/);
  // A Swift Testing result next to it still counts.
  assert.equal(await namedResult(await saved(`${out}✔ Test opens() passed after 0.8 seconds.\n`), 'opens()'), 'pass');
});

test('native results: Swift Testing in xcodebuild, with its invisible space, and never an error that was thrown', async () => {
  const out = `\u200b✘ Test swiftAdds() recorded an issue at KitTests.swift:21:45: Expectation failed: sum(1, 2) == 3
\u200b✘ Test swiftAdds() failed after 0.001 seconds with 1 issue.
✘ Test thrown() recorded an issue at Sw2.swift:7:31: Expectation failed: 1 == 2
✘ Test thrown() recorded an issue at Sw2.swift:7:3: Caught error: Oops2()
✘ Test expThrow() recorded an issue at Sw2.swift:4:45: Expectation failed: an error was thrown when none was expected: "Oops2()"
`;
  assert.equal(await namedResult(await saved(out), 'swiftAdds()'), 'fail');
  assert.deepEqual(['swiftAdds()', 'thrown()', 'expThrow()'].map((name) => failedAssertion(out, name)), [true, false, false]);
});

const problem = (type: string, text = `${type}: why`) => `<failure message="why" type="${type}">${text}\n\tat app.CartTest.keeps(CartTest.kt:7)\n</failure>`;
const report = (cases: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="app.CartTest" tests="1">\n${cases}\n  <system-out><![CDATA[<testcase name="printed" classname="app.CartTest"/>\n]]></system-out>\n</testsuite>\n`;
const testcase = (name: string, inside = '', className = 'app.CartTest') => `  <testcase name="${name}" classname="${className}" time="0.1">${inside}</testcase>`;

/** Runs `command` where Gradle would, and gives back the saved output. */
async function gradle(worktree: string, command: string) {
  const ctx: ProofContext = { exec: run, config: parseConfig({ test: command }, worktree), agent: fakeAgent(() => ({})), devices: [], activity: { log: async () => {}, read: async () => [] } };
  const result = (await runTests(ctx, { worktree, outDir: tempDir() }))!;
  return { ctx, result, text: await readFile(result.file, 'utf8') };
}

test('native results: Gradle, from its report files', async () => {
  const worktree = await fixtureRepo({ '.gitignore': 'build/\n', 'new.xml': report([
    '  <testcase name="passes()" classname="app.CartTest" time="0.003"/>',
    testcase('keeps two &amp; &quot;three&quot;', problem('org.junit.ComparisonFailure')),
    testcase('adds', problem('java.lang.AssertionError')),
    testcase('adds', '', 'app.OtherTest'),
    testcase('truth', problem('com.google.common.truth.ComparisonFailureWithFacts', 'value of: sum()\nexpected: 3')),
    // As the Android Gradle plugin writes it for tests on a device.
    testcase('device', '<failure>java.lang.AssertionError: why\n</failure>'),
    testcase('crashes', problem('java.lang.IllegalStateException')),
    testcase('noThrow()', problem('org.opentest4j.AssertionFailedError', 'org.opentest4j.AssertionFailedError: Unexpected exception thrown\nCaused by: java.lang.IllegalStateException: boom')),
    testcase('rerun', problem('java.lang.AssertionError') + '<rerunFailure message="why" type="java.lang.IllegalStateException"><stackTrace>why</stackTrace></rerunFailure>'),
    ...['org.opentest4j.AssertionFailedError', 'java.lang.IllegalStateException'].map((last, i) => testcase(`all${i}`, problem('org.opentest4j.MultipleFailuresError',
      `org.opentest4j.MultipleFailuresError: Multiple Failures (2 failures)\n\tSuppressed: org.opentest4j.AssertionFailedError: why\n\tSuppressed: ${last}: why`))),
    testcase('empty', '<failure/>'),
    testcase('off', '<skipped/>'),
    testcase('flaky', '<flakyFailure message="why" type="java.lang.AssertionError"><stackTrace>why</stackTrace></flakyFailure>'),
    testcase('inner()', problem('org.opentest4j.AssertionFailedError'), 'app.CartTest$Nested'),
  ].join('\n')) });
  const { text } = await gradle(worktree, 'mkdir -p app/build/test-results/test && cp new.xml app/build/test-results/test/TEST-app.CartTest.xml');
  const out = await saved(text);
  for (const name of ['passes', 'passes()', 'CartTest.passes', 'app.CartTest > passes()', 'OtherTest > adds']) assert.equal(await namedResult(out, name), 'pass', name);
  for (const name of ['keeps two & "three"', 'CartTest.adds', 'truth', 'device', 'all0', 'Nested > inner()', 'CartTest > Nested > inner()']) {
    assert.equal(await namedResult(out, name), 'fail', name);
    assert.equal(failedAssertion(text, name), true, name);
  }
  for (const name of ['crashes', 'noThrow()', 'rerun', 'all1', 'empty']) assert.equal(failedAssertion(text, name), false, name);
  for (const name of ['off', 'flaky', 'adds', 'printed', 'three"', 'missing']) assert.equal(await namedResult(out, name), undefined, name);
  // Another tool's test doesn't fail a check because one in Gradle did.
  assert.equal(failedAssertion(`not ok 1 - loads\n  error: 'offline'\n${text}`, 'loads'), false);
});

test('native results: a Gradle report from an earlier run never counts', async () => {
  const worktree = await fixtureRepo({ '.gitignore': 'build/\n' });
  const old = 'app/build/outputs/androidTest-results/connected/debug/TEST-phone.xml';
  writeFiles(worktree, { [old]: report(testcase('adds', problem('java.lang.AssertionError'))), 'build/test-results/notes.xml': 'kept' });
  // Such as when the old code doesn't build.
  const { result, text } = await gradle(worktree, 'exit 1');
  assert.equal(await namedResult(result, 'adds'), undefined);
  assert.doesNotMatch(text, /Gradle/);
  assert.ok(!existsSync(join(worktree, old)) && existsSync(join(worktree, 'build/test-results/notes.xml')));
});

/** What the check says about a change whose test command writes the report `base` before it, and a passing one after it. */
async function verify(base: string, o: { files?: Record<string, string>; testFile?: string } = {}) {
  const testFile = o.testFile ?? 'app/src/test/CartTest.kt';
  const worktree = await fixtureRepo({ '.gitignore': 'build/\n', 'app/src/main/Cart.kt': 'old\n', ...o.files });
  const before = await gitIn(worktree, 'rev-parse', 'HEAD');
  writeFiles(worktree, { 'app/src/main/Cart.kt': 'new\n', [testFile]: 'keeps\n', ...Object.fromEntries(Object.keys(o.files ?? {}).map((f) => [f, 'new\n'])) });
  await gitIn(worktree, 'add', '-A');
  await gitIn(worktree, 'commit', '-qm', 'Fix');
  const fix = await gitIn(worktree, 'rev-parse', 'HEAD');
  const dir = tempDir();
  writeFiles(dir, { 'fixed.sh': `mkdir -p build/test-results/test; cat > build/test-results/test/TEST-a.xml <<'END'\n${report(testcase('keeps'))}\nEND\n`, 'base.sh': base });
  const { ctx, result } = await gradle(worktree, `if grep -q new app/src/main/Cart.kt; then . ${dir}/fixed.sh; else . ${dir}/base.sh; fi`);
  const c = await verifyRegression(ctx, { task: 't', test: { name: 'keeps', files: [testFile] }, base: before, fix, tests: result, worktree, outDir: tempDir(), timeoutMs: 30_000 });
  return [c.state, c.reason];
}
const writes = (xml: string) => `mkdir -p build/test-results/test; cat > build/test-results/test/TEST-a.xml <<'END'\n${report(xml)}\nEND\nexit 1\n`;

test('native results: PASS only when the test failed a check on the old code, with a clear reason otherwise', async () => {
  assert.equal((await verify(writes(testcase('keeps', problem('java.lang.AssertionError')))))[0], 'PASS');
  assert.equal((await verify(`${writes(testcase('keeps')).replace('exit 1', '')}`))[0], 'FAIL');
  const crash = await verify(writes(testcase('keeps', problem('java.lang.IllegalStateException'))));
  assert.equal(crash[0], 'NOT CHECKED');
  assert.match(crash[1]!, /stopped with an error instead of a failed assertion/);
  assert.deepEqual(await verify(writes(testcase('keeps', '<skipped/>'))), ['NOT CHECKED', 'on the base, the named test was skipped']);
  const unbuilt = await verify("echo \"e: file:///app/src/test/CartTest.kt:9:38 Unresolved reference 'sum'.\"; exit 1\n");
  assert.equal(unbuilt[0], 'NOT CHECKED');
  assert.match(unbuilt[1]!, /the test does not build on the base/);
  for (const inside of [problem('java.lang.AssertionError'), '']) {
    const other = await verify(writes(testcase('keeps', inside, 'app.OtherTest')));
    assert.equal(other[0], 'NOT CHECKED');
    assert.match(other[1]!, /a different test with that name/);
  }
  // Another tool has a test with that name too, and there it stopped with an error.
  assert.equal((await verify(`printf "not ok 1 - keeps\\n  error: 'offline'\\n"; ${writes(testcase('keeps', problem('java.lang.AssertionError')))}`))[0], 'NOT CHECKED');
  const project = await verify('exit 0\n', { files: { 'App.xcodeproj/project.pbxproj': 'old\n' } });
  assert.equal(project[0], 'NOT CHECKED');
  assert.match(project[1]!, /also edits App\.xcodeproj\/project\.pbxproj/);
});
