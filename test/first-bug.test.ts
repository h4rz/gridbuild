// The end of `gridbuild machines add`: which bug to fix first, and whether to keep watching.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepKeys } from '../src/app-keys.ts';
import { findBugs, firstBug, type FirstBugOptions } from '../src/machines/first-bug.ts';
import { quietScreen, type Row } from '../src/machines/screen.ts';
import { readMachineAnswers } from '../src/machines/setup.ts';
import { defaultAsk } from '../src/setup.ts';
import { fakeExec, tempDir } from './fakes.ts';
import { pretendMac } from './pretend-mac.ts';

const issue = (number: number, title: string, o: { labels?: string[]; by?: string; comments?: string[] } = {}) =>
  ({ number, title, labels: (o.labels ?? []).map((name) => ({ name })), author: { login: o.by ?? 'owner' }, comments: (o.comments ?? []).map((login) => ({ author: { login } })) });

/** `owner` can write to the repo, no one else can. */
const github = (issues: object[], visibility = 'PUBLIC') => fakeExec((_cmd, args) => {
  if (args[0] === 'issue') return { stdout: JSON.stringify(issues) };
  if (args[0] === 'repo') return { stdout: `${visibility}\n` };
  return args[1].includes('/owner/') ? { stdout: 'admin\n' } : { code: 1, stderr: 'gh: Not Found (HTTP 404)' };
});

test('first bug: up to five that look like bugs, labelled ones first, with outside text marked in a public repo', async () => {
  const issues = [
    issue(9, 'Add dark mode'), issue(8, 'App crashes on \x1b[2Jlaunch', { by: 'amy' }), issue(7, 'Login is broken', { labels: ['gridbuild-working'] }),
    issue(6, 'Crash report export', { labels: ['enhancement'] }), issue(5, 'Total', { labels: ['type: bug'], comments: ['bob'] }), issue(4, 'Save button does not work'),
    issue(3, 'Blank screen'), issue(2, 'Text is cut off'), issue(1, 'Keyboard stuck open'),
  ];
  const exec = github(issues);
  const bugs = await findBugs(exec, 'octo/shop');
  assert.deepEqual(bugs!.map((b) => [b.number, b.stranger]), [[5, true], [8, true], [4, false], [3, false], [2, false]]);
  assert.deepEqual([bugs![1].title, bugs![1].by], ['App crashes on launch', 'amy']);
  assert.ok(exec.calls.every((c) => ['list', 'view'].includes(c.args[1]) || /permission$/.test(c.args[1])), 'only reads');
  assert.ok((await findBugs(github(issues, 'PRIVATE'), 'octo/shop'))!.every((b) => !b.stranger));
  assert.equal(await findBugs(fakeExec(() => ({ code: 1 })), 'octo/shop'), undefined);
});

test('first bug: a key pasted into a title never shows, nor does a title when the keys can\'t be read', async () => {
  const [{ HOME }, platform] = [process.env, process.platform];
  process.env.HOME = tempDir('gridbuild-home-');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    const mac = pretendMac();
    const gh = github([issue(3, 'Blank screen with made-up-title-key and made-up-other-app')]);
    let locked = false;
    const exec = fakeExec(async (cmd, args, o) => (cmd === 'gh' ? gh(cmd, args, o) : locked ? { code: 36, stderr: 'User interaction is not allowed.' } : mac.handle(cmd, args, o.input) ?? {}));
    await keepKeys(exec, 'octo/shop', { EXPO_PUBLIC_SHOP_KEY: 'made-up-title-key' });
    // Another app's key, which this process has never seen.
    await keepKeys(exec, 'octo/other', { EXPO_PUBLIC_SHOP_KEY: 'made-up-first-value' });
    const other = [...mac.items.keys()].find((k) => k.includes('octo/other'))!;
    mac.items.set(other, Buffer.from('made-up-other-app').toString('base64'));
    locked = true;
    assert.match((await findBugs(exec, 'octo/shop'))![0].title, /^\(title not shown/);
    locked = false;
    assert.equal((await findBugs(exec, 'octo/shop'))![0].title, 'Blank screen with [redacted] and [redacted]');
  } finally {
    process.env.HOME = HOME;
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

/** Runs it, with the answers of a person when given, and says what was started. */
async function end(o: Partial<FirstBugOptions>, person?: { pick: number; yes: RegExp }) {
  const started: string[] = [];
  const said: string[] = [];
  const write = (l: string) => { said.push(l); };
  let rows: Row[] = [];
  const screen = { ...quietScreen(defaultAsk, write), ...(person && { one: async (r: Row[]) => { rows = r; return person.pick; }, confirm: async (q: string, yes: boolean) => { assert.equal(yes, false, 'Enter alone starts nothing'); return person.yes.test(q); } }) };
  const code = await firstBug({
    exec: github([issue(3, 'Blank screen')]), screen, interactive: !!person, repo: 'octo/shop', watchLabel: 'fix-me', write,
    once: async (n) => { started.push(`once ${n}`); return 0; }, keepWatching: async () => { started.push('watch'); return 0; }, ...o,
  });
  return { code, started, rows, said: said.join('\n') };
}

test('first bug: nothing starts without a clear yes or a flag that names it', async () => {
  assert.deepEqual((await end({})).started, [], '--yes alone');
  assert.match((await end({})).said, /gridbuild watch/);
  assert.deepEqual((await end({ firstBug: '3', watch: true })).started, ['once 3', 'watch']);
  assert.deepEqual((await end({}, { pick: 0, yes: /Fix #3/ })).started, ['once 3']);
  assert.deepEqual((await end({}, { pick: 0, yes: /never/ })).started, []);
  assert.deepEqual((await end({}, { pick: 1, yes: /Keep watching.*"fix-me"/ })).started, ['watch'], 'none for now');
  assert.deepEqual((await end({ firstBug: 'none', watchLabel: undefined }, { pick: 0, yes: /./ })).started, [], 'a fork can\'t be watched');

  const stopped: string[] = [];
  assert.equal((await end({ firstBug: '3', watch: true, once: async () => 130, keepWatching: async () => { stopped.push('watch'); return 0; } })).code, 130);
  assert.deepEqual(stopped, [], 'Ctrl-C ends it');

  const long = await end({ exec: github([issue(3, `Blank screen ${'x'.repeat(200)}`, { by: 'a'.repeat(39) })]) }, { pick: 1, yes: /never/ });
  assert.ok(`› ${long.rows[0].text}  ${long.rows[0].note}`.length < 80 && long.rows[0].note!.startsWith('from outside'));

  const none = await end({ exec: github([]) }, { pick: 0, yes: /./ });
  assert.deepEqual(none.started, []);
  assert.match(none.said, /No open issue in octo\/shop looks like a bug[\s\S]*gridbuild watch/);
  assert.match((await end({ exec: fakeExec(() => ({ code: 1 })) }, { pick: 0, yes: /never/ })).said, /Couldn't read the issues[\s\S]*gridbuild watch/);
  assert.equal((await end({ repo: undefined, firstBug: '3' })).code, 1);
  assert.equal(readMachineAnswers({ 'first-bug': '#42' }).firstBug, '42');
  assert.throws(() => readMachineAnswers({ 'first-bug': 'task.md' }), /--first-bug takes an issue number or none/);
});
