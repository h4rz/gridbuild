// Sending an app's keys to your machines. Every value here is made up, and every machine is a pretend one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildAgent } from '../src/cli.ts';
import { parseConfig } from '../src/config.ts';
import { run, type Exec } from '../src/exec.ts';
import { readKeysFile, sendAppKeys } from '../src/machines/app-keys.ts';
import { answerHere, overSsh, thisMachine, type Here } from '../src/machines/here.ts';
import { quietScreen, readHidden, type Screen } from '../src/machines/screen.ts';
import { hideKeys, hideValues, redact, writePrivate } from '../src/redact.ts';
import { defaultAsk } from '../src/setup.ts';
import { fakeExec, fixtureRepo, gitAndFakes, gitIn, tempDir, writeFiles } from './fakes.ts';

const STORE = 'EXPO_PUBLIC_STORE_KEY';
const MAPS = 'EXPO_PUBLIC_MAPS_KEY';
const PEM = '-----BEGIN PRIVATE KEY-----\nbWFkZSB1cA==\n-----END PRIVATE KEY-----\n';
const ACCOUNT = '{"type": "service_account", "client_email": "made@up.example"}';
const rejected = async (p: Promise<unknown>) => { try { await p; } catch (e) { return (e as Error).message; } throw new Error('it was accepted'); };

test('app keys: a settings file gives only the names asked for, and a problem with it never quotes it', async () => {
  const dir = tempDir();
  writeFiles(dir, { '.env': `export ${STORE}="made-up=store #1"\nOTHER_SECRET=made-up-other\n${MAPS}=\n` });
  assert.deepEqual(await readKeysFile('.env', [STORE, MAPS], dir), { [STORE]: 'made-up=store #1' });

  const refused: [string, string][] = [
    ['a.p8', PEM], ['b.P12', 'x'], ['c.jks', 'x'], ['d.keystore', 'x'], ['e.mobileprovision', 'x'],
    ['account.json', ACCOUNT], ['renamed.env', ACCOUNT], ['pem.env', PEM],
    ['inside.env', `${STORE}='${ACCOUNT}'`], ['pem-inside.env', `${STORE}="${PEM}"`],
    ['packed.env', `${STORE}=${Buffer.from(ACCOUNT).toString('base64')}`], ['packed-pem.env', `${STORE}=${Buffer.from(PEM).toString('base64')}`],
  ];
  for (const [name, text] of refused) {
    writeFileSync(join(dir, name), text);
    const why = await rejected(readKeysFile(name, [STORE], dir));
    assert.match(why, /signing|service account/, name);
    assert.doesNotMatch(why, /made|BEGIN|bWFk/, name);
  }
  symlinkSync(join(dir, 'b.P12'), join(dir, 'link.env'));
  assert.match(await rejected(readKeysFile('link.env', [STORE], dir)), /signing file/);
  writeFileSync(join(dir, 'short.env'), `${STORE}=abc12`);
  assert.doesNotMatch(await rejected(readKeysFile('short.env', [STORE], dir)), /abc12/);
  writeFileSync(join(dir, 'padded.env'), `${STORE}="   abc1   "`);
  assert.match(await rejected(readKeysFile('padded.env', [STORE], dir)), /too short/);
  assert.match(await rejected(readKeysFile('none.env', [STORE], dir)), /There is no file/);
  assert.match(await rejected(readKeysFile('.', [STORE], dir)), /can't be read/);
});

test('app keys: they stay out of what is published, logged, asked and answered, however they are written', async () => {
  const key = 'made/up+"key" of ours';
  hideValues([key, 'made/up+"key"']);
  const packed = Buffer.from(key).toString('base64');
  const forms = [key, JSON.stringify({ key }), encodeURIComponent(key), packed, `x ${packed.replace(/=+$/, '')} y`];
  for (const text of forms) for (const clean of [redact(text, {}), hideKeys(text)]) assert.doesNotMatch(clean, /made.{1,3}up|bWFkZS91/, text);

  const log = join(tempDir(), 'build.log');
  await writePrivate(log, `using ${key}\nghp_${'a'.repeat(30)}\n`);
  assert.equal(readFileSync(log, 'utf8'), `using [redacted]\nghp_${'a'.repeat(30)}\n`);

  const dir = tempDir();
  const command = join(dir, 'claude');
  writeFileSync(command, `#!${process.execPath}\nlet t = ''; process.stdin.on('data', (c) => t += c).on('end', () => { require('fs').writeFileSync(${JSON.stringify(join(dir, 'asked'))}, t); console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'I saw ' + ${JSON.stringify(key)}, structured_output: { changed: [${JSON.stringify(key)}] } })); });\n`, { mode: 0o755 });
  const agent = buildAgent(parseConfig({ agent: { command } }, dir, 'x'));
  const r = await agent.run({ prompt: `Fix ${key}`, cwd: dir, timeoutMs: 20_000 });
  assert.deepEqual([r.text, r.data, readFileSync(join(dir, 'asked'), 'utf8')], ['I saw [redacted]', { changed: ['[redacted]'] }, 'Fix [redacted]']);
});

/** Machines that keep what they get in memory, and a screen that answers from a list. */
function team(names: Record<string, string[]>) {
  const kept: Record<string, unknown> = {};
  const said: string[] = [];
  const write = (l: string) => { said.push(l); };
  const machines = Object.entries(names).map(([name, missing]) => ({
    name, missing, here: thisMachine({ exec: fakeExec(() => undefined), env: {}, keepKeys: async (repo, keys) => { kept[name] = { repo, keys }; } }) as Here,
  }));
  const screen = (answers: Partial<Screen>): Screen => ({ ...quietScreen(defaultAsk, write), ...answers });
  return { kept, said, write, machines, screen };
}

test('app keys: each machine gets only its own missing ones, after a yes for it, and the values never show', async () => {
  const t = team({ studio: [MAPS, STORE], tower: [STORE], laptop: [] });
  const asked: string[] = [];
  const pasted = ['abc', 'made-up-maps', 'made-up-store'];
  const left = await sendAppKeys({
    ...t, repo: 'octo/shop', dir: '/', interactive: true,
    screen: t.screen({
      choose: async () => 1,
      secret: async (q) => { asked.push(q); return pasted.shift()!; },
      confirm: async (q, yes) => { asked.push(q); assert.equal(yes, false, 'Enter alone sends nothing'); return q.includes('studio'); },
    }),
  });
  assert.deepEqual(t.kept, { studio: { repo: 'octo/shop', keys: { [MAPS]: 'made-up-maps', [STORE]: 'made-up-store' } } });
  assert.deepEqual(left, [`tower: builds of octo/shop there won't have ${STORE}.`]);
  assert.equal(asked.filter((q) => q.startsWith(MAPS)).length, 2, 'a value that is too short is asked for again');
  assert.match(t.said.join('\n'), /Use test keys, not live ones\. .* bad code could still read them/);
  assert.match(asked.join('\n'), /Send EXPO_PUBLIC_MAPS_KEY, EXPO_PUBLIC_STORE_KEY to studio, for octo\/shop only\?/);
  assert.doesNotMatch([...t.said, ...asked, ...left].join('\n'), /made-up|abc/);
});

test('app keys: with no one at the terminal, only a file named as an option sends anything', async () => {
  const dir = tempDir();
  writeFiles(dir, { '.env': `${STORE}=made-up-store\n`, 'empty.env': 'A=1\n' });
  const t = team({ studio: [MAPS, STORE] });
  const o = { ...t, screen: t.screen({}), repo: 'octo/shop', dir, interactive: false };
  assert.deepEqual(await sendAppKeys(o), [`studio: builds of octo/shop there won't have ${MAPS}, ${STORE}.`]);
  assert.match(await rejected(sendAppKeys({ ...o, file: 'empty.env' })), /has none of them/);
  assert.deepEqual(t.kept, {});
  assert.deepEqual(await sendAppKeys({ ...o, file: '.env' }), [`studio: builds of octo/shop there won't have ${MAPS}.`]);
  assert.deepEqual(t.kept, { studio: { repo: 'octo/shop', keys: { [STORE]: 'made-up-store' } } });

  // One that is in the team already, and wasn't named in the command.
  const old = team({ attic: [STORE] });
  const left = await sendAppKeys({ ...o, file: '.env', machines: old.machines.map((m) => ({ ...m, bystander: true })) });
  assert.deepEqual([old.kept, left], [{}, [`attic: builds of octo/shop there won't have ${STORE}.`]]);
});

test('app keys: over SSH they go through standard input only, and no error brings one back', async () => {
  const value = 'made-up-over-ssh';
  const sent: { script: string; input?: string }[] = [];
  const broken = thisMachine({ exec: fakeExec(() => undefined), env: {}, keepKeys: async (_repo, keys) => { throw new Error(`disk full: ${JSON.stringify(keys)}`); } });
  const there = (reply: (input: string) => Promise<{ stdout?: string; stderr?: string }>) => overSsh(async (script, o) => {
    sent.push({ script, input: o?.input });
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...await reply(o!.input!) };
  });
  const t = team({});
  const dir = tempDir();
  writeFiles(dir, { '.env': `${STORE}=${value}\n` });
  const send = (here: Here) => sendAppKeys({ ...t, screen: t.screen({}), repo: 'octo/shop', dir, interactive: false, file: '.env', machines: [{ name: 'studio', here, missing: [STORE] }] });
  const left = [
    ...await send(there(async (input) => ({ stdout: await answerHere(broken, 'takeKeys', input) }))),
    ...await send(there(async (input) => ({ stderr: `sh: can't read ${input}` }))),
  ];
  assert.match(left[0], /studio didn't take the keys: disk full/);
  assert.ok(sent.every((s) => s.input!.includes(value) && !s.script.includes(value)));
  assert.doesNotMatch([...left, ...t.said].join('\n'), /made-up/);

  // What the other machine itself replies: it may never have seen this value before.
  const quoted = await answerHere(broken, 'takeKeys', `{"v":2,"body":{"keys":{"A":"unseen-one"}`);
  assert.doesNotMatch(quoted, /unseen/);
  const ask = (body: object, here = broken) => answerHere(here, 'takeKeys', JSON.stringify({ v: 2, body }));
  assert.doesNotMatch(await ask({ repo: 'octo/shop', keys: { [STORE]: 'unseen-two' } }), /unseen/);
  for (const [repo, name, v] of [['../x', STORE, 'unseen-3'], ['octo/shop', 'PATH', 'unseen-4'], ['octo/shop', STORE, 'a\nunseen-5'], ['octo/shop', STORE, ACCOUNT]]) {
    const reply = await ask({ repo, keys: { [name]: v } });
    assert.match(reply, /"ok":false/);
    assert.doesNotMatch(reply, /unseen|made@up|disk full/);
  }
  assert.match(await ask({ repo: 'octo/shop', keys: { [STORE]: 'unseen-six' } }, thisMachine({ exec: fakeExec(() => undefined), env: {}, platform: 'linux' })), /can't keep keys on this machine/);
});

test('app keys: on a Mac over SSH, they reach its login session through a pipe, and never a file', async () => {
  process.env.HOME = tempDir('gridbuild-home-');
  const value = `made-up-mac-${'x'.repeat(900)}`;
  let onDisk = '';
  const exec: Exec = async (cmd, args, o) => {
    if (cmd === 'mkfifo') return run(cmd, args, o);
    assert.equal(cmd, 'launchctl');
    assert.ok(!args.join(' ').includes('made-up'));
    if (args[0] === 'bootstrap') {
      const dir = dirname(args[2]);
      assert.ok(statSync(join(dir, 'in')).isFIFO());
      // What launchd starts: it reads the pipe, and looks at what is in files meanwhile.
      void run('/bin/sh', ['-c', `cat "$0/in" > /dev/null; cat "$0"/job.plist "$0"/out "$0"/err > "$0/seen" 2>/dev/null; cp "$0/seen" "${dir}.seen"; echo 'gridbuild-here {"v":2,"ok":true,"value":true}' > "$0/out"; echo 0 > "$0/code"`, dir]);
      onDisk = `${dir}.seen`;
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };
  const here = thisMachine({ exec, platform: 'darwin', env: { SSH_CONNECTION: 'x' }, self: ['gridbuild'] });
  assert.equal(await here('takeKeys', { repo: 'octo/shop', keys: { [STORE]: value } }), true);
  assert.ok(!readFileSync(onDisk, 'utf8').includes('made-up'));
  assert.ok(!existsSync(onDisk.replace(/\.seen$/, '')));
});

test('app keys: a machine names what its builds won\'t have, without a value', async () => {
  const dir = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ proof: { ios: { run: 'build' } } }), 'a.ts': `use(process.env.${STORE}, process.env.${MAPS});\n`, '.env': `${MAPS}=made-up-maps\n` });
  const here = thisMachine({ exec: gitAndFakes(), env: {} });
  assert.deepEqual(await here('missingKeys', { repo: 'octo/shop', config: null, dir }), [STORE]);
  // The copy a machine has may be older than what its jobs build.
  const copy = join(tempDir(), 'copy');
  await run('git', ['clone', '-q', dir, copy]);
  writeFiles(dir, { 'b.ts': 'use(process.env.EXPO_PUBLIC_NEW_KEY);\n' });
  await gitIn(dir, 'add', '-A');
  await gitIn(dir, 'commit', '-qm', 'Newer');
  assert.deepEqual(await here('missingKeys', { repo: 'octo/shop', config: null, dir: copy }), ['EXPO_PUBLIC_NEW_KEY', STORE].sort());
  // Asking changes nothing: the settings someone made on that machine stay as they are.
  const bare = await fixtureRepo({ 'a.ts': `use(process.env.${STORE});\n` });
  const theirs = join(homedir(), '.gridbuild/repos/octo/bare');
  await run('git', ['clone', '-q', bare, theirs]);
  writeFiles(theirs, { 'gridbuild.json': '{"mine": true}' });
  assert.deepEqual(await here('missingKeys', { repo: 'octo/bare', config: { proof: { ios: { run: 'build' } } } }), [STORE]);
  assert.equal(readFileSync(join(theirs, 'gridbuild.json'), 'utf8'), '{"mine": true}');
  const slow = thisMachine({ exec: async (cmd, args, o) => (args.includes('grep') ? { code: 143, stdout: '', stderr: '', timedOut: true } : run(cmd, args, o)), env: {} });
  await assert.rejects(slow('missingKeys', { repo: 'octo/shop', config: null, dir }), /couldn't be searched.*timed out/);
  const odd = overSsh(async () => ({ code: 0, stdout: 'gridbuild-here {"v":2,"ok":true,"value":["PATH"]}\n', stderr: '', timedOut: false }));
  assert.match(await rejected(odd('missingKeys', { repo: 'octo/shop', config: null })), /makes no sense/);
  assert.equal(existsSync(join(dir, 'keys')), false);
});

test('app keys: what you paste never shows, also when it has more lines than one', async () => {
  const typing = (...chunks: string[]) => {
    const raw: boolean[] = [];
    const shown: string[] = [];
    const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: (on: boolean) => raw.push(on), resume() {}, pause() {} });
    const typed = readHidden('Key: ', input, (t) => shown.push(t), 20);
    for (const c of chunks) input.emit('data', Buffer.from(c));
    return { typed, raw, shown, input };
  };
  const one = typing('Made-Upx', '\x7f', '\x1b[D', ' é\r');
  assert.equal(await one.typed, 'Made-Up é');
  assert.deepEqual([one.raw, one.shown, one.input.listenerCount('data')], [[true, false], ['Key: ', '\n'], 0]);
  assert.equal(await typing('first\r', 'second\r').typed, 'first\rsecond', 'the rest never reaches the next question');
  assert.equal(await typing('wrong', '\x15', '\r').typed, '');
  assert.match(await rejected(typing('half', '\x04').typed), /terminal closed/);
  assert.match(await rejected(readHidden('Key: ', Object.assign(new EventEmitter(), { resume() {}, pause() {} }))), /no terminal/);
});
