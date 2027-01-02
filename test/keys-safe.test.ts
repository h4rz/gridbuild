// What must not go wrong with an app's keys: the wrong repo, a Keychain that stops answering, a file they came from.
// Every key is made up, and the Keychain is a pretend one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { closeFile, fenced } from '../src/agent/fence.ts';
import { dropAllKeys, dropKeys, hideAllKeys, keepKeys, notTried, readiness, savedAt, savedKeys } from '../src/app-keys.ts';
import { fileActivity } from '../src/activity.ts';
import { buildAgent } from '../src/cli.ts';
import { parseConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { githubHost } from '../src/pr/host.ts';
import { taskSpend } from '../src/limits.ts';
import { fileLessons } from '../src/lessons.ts';
import { buildAndOpen, runTests, type BuildFailed } from '../src/proof/proof.ts';
import { parseRemote } from '../src/github.ts';
import { keychainFile } from '../src/keychain.ts';
import { readKeysFile } from '../src/machines/app-keys.ts';
import { fileQueue } from '../src/queue.ts';
import { hideKeys, hideKeysInState, hideValues } from '../src/redact.ts';
import { fakeDevice, fakeExec, tempDir, writeFiles } from './fakes.ts';
import { pretendMac } from './pretend-mac.ts';

Object.defineProperty(process, 'platform', { value: 'darwin' });

const KEY = 'EXPO_PUBLIC_SHOP_KEY';
const MAPS = 'EXPO_PUBLIC_MAPS_KEY';
const REPO = 'octo/shop';

test('keys: one saved a moment ago is left out of the next pull request, question to the AI engineer, answer and log line', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const mac = pretendMac();
  const [asked, whileAnswering, whileGitHubAnswers, later] = ['before-it-is-asked', 'while-it-answers', 'while-github-answers', 'before-the-log'].map((x) => `made-up-key-${x}`);
  const told: string[] = [];
  const exec = fakeExec((cmd, args, o) => {
    const r = mac.handle(cmd, args, o?.input);
    if (r && !args.includes('pretend')) return r;
    if (cmd !== 'gh') { mac.elsewhere(REPO, KEY, whileAnswering); told.push(`${args} ${o?.input}`); return { stdout: JSON.stringify({ type: 'result', subtype: 'success', result: `I saw ${whileAnswering}` }) }; }
    if (args[1] === 'list') { mac.elsewhere(REPO, KEY, whileGitHubAnswers); return { stdout: '[]' }; }
    return { stdout: 'https://github.com/octo/shop/pull/1\n' };
  });
  await keepKeys(exec, REPO, { [KEY]: 'made-up-key-from-before' });
  const dir = tempDir();

  mac.elsewhere(REPO, KEY, asked);
  const agent = buildAgent(parseConfig({ agent: { command: 'pretend' } }, dir, 'x'), exec);
  const answer = await agent.run({ prompt: `Fix ${asked}`, cwd: dir, timeoutMs: 20_000 });
  assert.equal(told.length, 1);
  assert.match(told[0], /Fix \[redacted\]/);
  assert.equal(answer.text, 'I saw [redacted]');

  const host = githubHost({ repoDir: dir, baseBranch: 'main', stateDir: dir, repo: REPO, exec });
  await host.open({ task: { id: 'github-1', source: 'github', ref: '1', title: 'x', body: '' }, branch: 'b', worktree: dir, title: `On ${whileGitHubAnswers}`, body: `About ${whileGitHubAnswers}`, draft: false, runDir: dir });
  assert.ok(exec.calls.some((c) => c.args.includes('On [redacted]')));
  assert.equal(readFileSync(join(dir, 'pr-body.md'), 'utf8'), 'About [redacted]');

  mac.elsewhere(REPO, KEY, later);
  await fileActivity(dir, undefined, () => hideAllKeys(exec)).log('failed', { error: later });
  assert.ok(!readFileSync(join(dir, 'activity.jsonl'), 'utf8').includes(later));
});

test('keys: one saved while a command runs is left out of its log, and a log is not kept when the keys can\'t be read', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const mac = pretendMac();
  let late = 'made-up-key-while-the-tests-run';
  const exec = fakeExec((cmd, args, o) => {
    const r = mac.handle(cmd, args, o?.input);
    if (r) return r;
    if (cmd !== '/bin/sh') return { stdout: '' };
    mac.elsewhere(REPO, KEY, late);
    return { stdout: `calls ${late}` };
  });
  await keepKeys(exec, REPO, { [KEY]: 'made-up-key-from-before' });
  const dir = tempDir();
  const ctx = { exec, config: parseConfig({ test: 'run them' }, dir, 'x') } as Parameters<typeof runTests>[0];
  const log = async () => { const r = await runTests(ctx, { worktree: dir, outDir: dir, cleanup: false }); return readFileSync(r!.file, 'utf8') + JSON.stringify(r); };
  assert.match(await log(), /calls \[redacted\]/);

  late = 'made-up-key-nobody-can-read';
  mac.broken.on = /find-generic-password/;
  const hides = (text: string) => { assert.match(text, /\(not shown/); assert.ok(!text.includes(late), text); };
  hides(await log());
  const failing = { ...ctx, exec: (async (cmd, args, o) => ({ ...(await exec(cmd, args, o)), code: cmd === '/bin/sh' ? 1 : 0 })) as typeof exec };
  hides(await buildAndOpen(failing, { device: fakeDevice('android'), deviceId: 'x', run: 'true', worktree: dir, outDir: dir, step: 'try' }).then(() => '', (e: BuildFailed) => e.output + readFileSync(join(dir, 'build-try.log'), 'utf8')));
  const activity = fileActivity(dir, undefined, () => hideAllKeys(exec));
  await activity.log('agent.finished', { task: 'github-1', costUsd: 1, error: late, nested: { title: late } });
  hides(readFileSync(join(dir, 'activity.jsonl'), 'utf8'));
  assert.equal(taskSpend(await activity.read(), 'github-1').usd, 1);
  assert.equal(await fileLessons(dir, () => hideAllKeys(exec)).addProcess(`Use ${late}`), false);
});

test('keys: an answer nobody can look through is thrown away, and its cost still counts', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const mac = pretendMac();
  const exec = fakeExec((cmd, args, o) => {
    const r = mac.handle(cmd, args, o?.input);
    if (r && !args.includes('pretend')) return r;
    mac.elsewhere(REPO, KEY, 'made-up-key-in-an-answer');
    mac.broken.on = /find-generic-password/;
    return { stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'I saw made-up-key-in-an-answer', total_cost_usd: 1 }) };
  });
  await keepKeys(exec, REPO, { [KEY]: 'made-up-key-from-before' });
  const r = await buildAgent(parseConfig({ agent: { command: 'pretend' } }, tempDir(), 'x'), exec).run({ prompt: 'Fix it', cwd: tempDir(), timeoutMs: 20_000 });
  assert.deepEqual([r.ok, r.unread, r.costUsd, r.text], [false, true, 1, '']);
});

test('keys: only a real GitHub address gets an app\'s keys', () => {
  for (const url of ['git@github.com:demo/test.git', 'github.com:demo/test', 'git@github.com-work:demo/test.git', 'https://github.com/demo/test', 'https://x:y@github.com/demo/test.git/', 'ssh://git@github.com/demo/test.git', 'ssh://git@ssh.github.com:443/demo/test.git', 'https://www.github.com/demo/test\n']) {
    assert.equal(parseRemote(url), 'demo/test', url);
  }
  for (const url of ['https://mirror.example/github.com/demo/test.git', 'https://notgithub.com/demo/test', 'https://github.com-evil.example/demo/test', 'git@github.com-evil.example:demo/test', 'https://github.com@evil.example/demo/test', 'git@evil.example:github.com/demo/test', '/tmp/github.com/demo/test.git']) {
    assert.equal(parseRemote(url), undefined, url);
  }
});

test('keys: they are hidden as hex, over two lines, and inside longer base64', () => {
  const key = 'made-up-key-for-hiding-42';
  hideValues([key]);
  const hex = Buffer.from(key).toString('hex');
  for (const text of [hex, hex.toUpperCase(), `${key.slice(0, 9)}\n    ${key.slice(9)}`, `${hex.slice(0, 20)}\r\n${hex.slice(20)}`]) assert.equal(hideKeys(`a ${text} b`), 'a [redacted] b');
  for (const before of ['', 'K', 'KE', 'KEY=']) {
    const left = hideKeys(Buffer.from(`${before}${key} and more`).toString('base64'));
    assert.match(left, /\[redacted\]/);
    assert.doesNotMatch(Buffer.from(left.replace('[redacted]', ''), 'base64').toString('latin1'), /made|hiding/);
  }
});

test('keys: a plain word of up to 12 letters is a setting', () => {
  hideValues(['subscription', 'Subscription', 'subscriptions']);
  assert.equal(hideKeys('a subscription, a Subscription'), 'a subscription, a Subscription');
  assert.equal(hideKeys('two subscriptions'), 'two [redacted]');
});

test('keys: a very long one is hidden too, on one line or broken over many', () => {
  const key = 'made-up.'.repeat(700);
  hideValues([key]);
  assert.equal(hideKeys(`a ${key} b\nc`), 'a [redacted] b\nc');
  assert.equal(hideKeys(`x\n  y ${key.match(/.{1,64}/g)!.join('\r\n\t')} b\n\n  c ${key}\nd`), 'x\n  y [redacted] b\n\n  c [redacted]\nd');
  assert.equal(hideKeys('one\n  two\n\nthree'), 'one\n  two\n\nthree');
});

test('keys: one the Keychain doesn\'t answer about is never forgotten, and a save that stops halfway leaves none behind', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const mac = pretendMac();
  const exec = fakeExec((cmd, args, o) => mac.handle(cmd, args, o.input));
  const keys = { [KEY]: 'made-up-good-key', [MAPS]: 'made-up-maps-key' };
  const inKeychain = () => [...mac.items.keys()].filter((k) => k.includes(REPO));
  mac.broken.on = /add-generic-password.*MAPS_KEY/;
  await assert.rejects(keepKeys(exec, REPO, keys), /didn't save EXPO_PUBLIC_MAPS_KEY/);
  assert.deepEqual([inKeychain(), savedKeys(REPO)], [[], []]);
  mac.broken.on = /MAPS_KEY/;
  await assert.rejects(keepKeys(exec, REPO, keys));
  assert.deepEqual(savedKeys(REPO), [MAPS, KEY], 'it can\'t tell, so removing all still looks for them');
  mac.broken.on = undefined;
  await keepKeys(exec, REPO, keys);
  mac.broken.on = /(delete|find)-generic-password.*MAPS_KEY/;
  await assert.rejects(dropAllKeys(exec));
  assert.deepEqual(savedKeys(REPO), [MAPS, KEY]);
  mac.broken.on = undefined;
  assert.equal(await dropAllKeys(exec), 2);
  assert.deepEqual(inKeychain(), []);

  // Two changed at once, and only the first one made it.
  await keepKeys(exec, REPO, keys);
  const [shop, maps] = [savedAt(REPO, KEY)!, savedAt(REPO, MAPS)!];
  await new Promise((r) => setTimeout(r, 5));
  mac.broken.on = /add-generic-password.*MAPS_KEY/;
  await assert.rejects(keepKeys(exec, REPO, { [KEY]: 'made-up-newer-key', [MAPS]: 'made-up-newer-maps' }), /didn't save EXPO_PUBLIC_MAPS_KEY/);
  assert.ok(savedAt(REPO, KEY)! > shop);
  assert.equal(savedAt(REPO, MAPS), maps);
});

test('keys: a settings file they came from is closed to the AI engineer too', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const dir = realpathSync(tempDir());
  await writeFiles(dir, { '.env': `${KEY}=made-up-good-key\n`, other: 'open\n' });
  await readKeysFile('.env', [KEY], dir);
  assert.equal(existsSync(keychainFile()), false, 'also when the keys went only to another machine');
  const calls = fakeExec(() => ({}));
  await fenced(calls)('cat', ['x'], { timeoutMs: 1000 });
  assert.ok(calls.calls[0].args[1].includes(`(literal "${join(dir, '.env')}")`));
  if (!existsSync('/usr/bin/sandbox-exec')) return;
  closeFile(join(dir, 'not-there'));
  assert.equal((await fenced(run)('/bin/cat', [join(dir, 'other')], { timeoutMs: 10_000 })).stdout, 'open\n');
  assert.equal((await fenced(run)('/bin/cat', [join(dir, '.env')], { timeoutMs: 10_000 })).stdout, '');
});

test('keys: a value that is also a name Gridbuild uses breaks nothing, and stays out of the text it saves', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env.HOME = tempDir('gridbuild-home-');
  const { handle } = pretendMac();
  const exec = fakeExec((cmd, args, o) => handle(cmd, args, o?.input) ?? {});
  const repo = 'octo/pocket-budget';
  await keepKeys(exec, repo, { EXPO_PUBLIC_A_KEY: 'pocket-budget', EXPO_PUBLIC_B_KEY: 'github-77' });
  await notTried(repo, 'it printed github-77');
  assert.deepEqual(readiness(repo), { state: 'not tried', why: 'it printed [redacted]' });
  assert.equal(hideKeys(`https://github.com/${repo}`), `https://github.com/${repo}`);

  const queue = fileQueue(tempDir());
  await queue.add({ id: 'github-77', source: 'github', ref: '77', title: 'About github-77', body: 'It is github-77.' });
  await queue.fail('github-77', 'it said github-77');
  const [item] = await queue.list();
  assert.deepEqual([item.task.id, item.task.title, item.task.body, item.error], ['github-77', 'About [redacted]', 'It is [redacted].', 'it said [redacted]']);
  assert.deepEqual(hideKeysInState({ file: 'github-77/a.mp4', steps: ['saw github-77'] }), { file: 'github-77/a.mp4', steps: ['saw [redacted]'] });

  // A plain word is a setting: hiding it would break every reply and every commit that has it.
  hideValues(['android', 'github', 'Production']);
  assert.equal(hideKeys('github-42 on android in Production'), 'github-42 on android in Production');
  for (const key of ['abcdefghijklm', 'sk-abcdef', 'aBcDeFgH', 'abcdef12']) { hideValues([key]); assert.equal(hideKeys(key), '[redacted]'); }

  assert.equal((await dropKeys(exec, repo)).length, 2);
  assert.equal(existsSync(keychainFile()), false, 'empty, it would keep the sandbox on for nothing');
  assert.deepEqual(savedKeys(repo), []);
});
