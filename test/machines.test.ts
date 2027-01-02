// `gridbuild machines`: a whole team on this one computer. Each pretend machine is a home folder of its own, and a
// pretend ssh runs commands there, so keys, settings and the forced command are the real files and the real code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, type Exec, type RunResult } from '../src/exec.ts';
import { readFleet, withFleetModels } from '../src/fleet.ts';
import { parseConfig } from '../src/config.ts';
import { overSsh, thisMachine } from '../src/machines/here.ts';
import { findMachines } from '../src/machines/find.ts';
import { quietScreen, type Screen } from '../src/machines/screen.ts';
import { inLoginSession } from '../src/machines/session.ts';
import { hideValues } from '../src/redact.ts';
import { addMachines, parseMachine, readMachineAnswers, removeMachine, settleAgents, table } from '../src/machines/setup.ts';
import { plain } from '../src/machines/ssh.ts';
import { defaultAsk } from '../src/setup.ts';
import { fakeExec, fixtureRepo, gitIn, tempDir } from './fakes.ts';

const src = (file: string) => fileURLToPath(new URL(`../src/${file}`, import.meta.url));
const script = (file: string, text: string) => { writeFileSync(file, `#!/bin/sh\n${text}\n`); chmodSync(file, 0o755); };
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false });
const THEIRS = 'ssh-ed25519 AAAAtheirs me@phone';

/** Machines by name. `changed`: shows another host key than the one ssh knows. */
async function network(names: string[]) {
  const root = tempDir('gridbuild-net-');
  const homes: Record<string, string> = {};
  const codes: Record<string, string> = {};
  const keyLines: Record<string, string> = {};
  const state = { changed: '', off: '', moved: '', sent: [] as string[] };
  for (const name of ['laptop', ...names]) {
    const home = homes[name] = join(root, name);
    mkdirSync(join(home, 'bin'), { recursive: true });
    mkdirSync(join(home, 'etc'));
    mkdirSync(join(home, '.ssh'), { mode: 0o700 });
    writeFileSync(join(home, '.ssh/authorized_keys'), `${THEIRS}\n`);
    writeFileSync(join(home, '.profile'), `PATH="${home}/bin:/usr/bin:/bin"; export PATH\n`);
    const key = join(home, 'etc/ssh_host_ed25519_key');
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    codes[name] = /SHA256:\S+/.exec((await run('ssh-keygen', ['-lf', `${key}.pub`])).stdout)![0];
    keyLines[name] = readFileSync(`${key}.pub`, 'utf8').split(' ').slice(0, 2).join(' ');
    // The real code of `gridbuild machines here`, with host keys from the pretend /etc/ssh.
    writeFileSync(join(home, 'here.ts'), `import { run } from ${JSON.stringify(src('exec.ts'))};
import { answerHere, thisMachine } from ${JSON.stringify(src('machines/here.ts'))};
let input = ''; for await (const c of process.stdin) input += c;
console.log('Welcome back!');
console.log(await answerHere(thisMachine({ exec: run, hostKeysDir: ${JSON.stringify(join(home, 'etc'))}, self: [process.execPath, ${JSON.stringify(src('cli.ts'))}] }), process.argv[2], input));
`);
    script(join(home, 'bin/gridbuild'), `exec '${process.execPath}' '${home}/here.ts' "$3"`);
    script(join(home, 'bin/gh'), 'exit 0');
    script(join(home, 'bin/claude'), `echo '{"loggedIn": true}'`);
    for (const missing of ['codex', 'xcodebuild', 'xcrun', 'adb', 'npm', 'brew', 'agent-device', 'argent']) script(join(home, 'bin', missing), 'exit 127');
    // With Gridbuild's key: what sshd does with the line for that key in authorized_keys, and nothing else.
    script(join(home, 'bin/ssh'), `if [ "$1" = -G ]; then printf 'user me\\nhostname %s\\nport 22\\nhostkeyalias boss\\nuserknownhostsfile %s\\n' "\${3#*@}" "$HOME/.ssh/known_hosts"; exit; fi
for a; do case "$a" in *@*) to=$a;; esac; done
to="${root}/\${to#*@}"
key=$(cut -d' ' -f2 "$HOME/.gridbuild/id_ed25519.pub")
line=$(grep -F "$key" "$to/.ssh/authorized_keys") || { echo 'Permission denied (publickey).' >&2; exit 255; }
command=$(printf '%s' "$line" | sed -e 's/^restrict,command="//' -e 's/" ssh-ed25519 .*//' -e 's/\\\\"/"/g')
HOME="$to" exec /bin/sh -c "$command"`);
  }
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === 'ssh-keyscan') return ok(names.includes(args.at(-1)!) ? `${args.at(-1)} ${keyLines[args.at(-1)!]}\n` : '');
    if (cmd === 'tailscale') return { ...ok(), code: 127 };
    if (cmd === 'gh') return ok();
    if (cmd !== 'ssh') return run(cmd, args, opts);
    if (args[0] === '-G') return ok(`user me\nhostname ${args.at(-1)!.replace(/^.*@/, '')}\nport 22\nuserknownhostsfile ${homes.laptop}/.ssh/known_hosts\n`);
    if (args.includes('-i')) return run(join(homes.laptop, 'bin/ssh'), args, opts);
    let name = args[args.indexOf('--') + 1].replace(/^.*@/, '');
    if (name === state.moved) name = 'tower';
    if (name === state.off) return { ...ok(), code: 255, stderr: `ssh: connect to host ${name} port 22: Operation timed out` };
    if (args.includes('-M') && name === state.changed) return { ...ok(), code: 255, stderr: '@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.' };
    if (args.includes('-M') || args.includes('-O')) return ok();
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    state.sent.push(name);
    return run('/bin/sh', ['-c', args.at(-1)!], { ...opts, cleanEnv: true, env: { HOME: homes[name], SHELL: '/bin/sh', PATH: '/usr/bin:/bin' } });
  };
  return { homes, codes, keyLines, state, exec, root };
}

type Net = Awaited<ReturnType<typeof network>>;
const said: string[] = [];

async function inHome<T>(net: Net, work: () => Promise<T>): Promise<T> {
  const before = process.env.HOME;
  process.env.HOME = net.homes.laptop;
  said.length = 0;
  try { return await work(); } finally { process.env.HOME = before; }
}

function options(net: Net, screen?: Partial<Screen>) {
  const write = (l: string) => { said.push(plain(l)); };
  const signedIn = { exec: (async (cmd, args, o) => (['gh', 'claude'].includes(cmd) ? ok('{"loggedIn": true}') : ['ssh', 'ssh-keygen'].includes(cmd) ? net.exec(cmd, args, o) : { ...ok(), code: 127 })) as Exec };
  return {
    exec: net.exec, terminal: async () => 1, interactive: !!screen, write, screen: { ...quietScreen(defaultAsk, write), ...screen },
    here: thisMachine({ ...signedIn, env: {}, hostKeysDir: join(net.homes.laptop, 'etc'), self: [process.execPath, src('cli.ts')] }),
  };
}

const lines = (net: Net, name: string) => readFileSync(join(net.homes[name], '.ssh/authorized_keys'), 'utf8').trim().split('\n');
const fleetOf = (net: Net, name: string) => readFleet(join(net.homes[name], '.gridbuild/config.json'));

test('machines: a new machine is refused until its code was read there, then the team is set up and every helper gets through', async () => {
  const net = await network(['studio', 'tower']);
  await inHome(net, async () => {
    const repoDir = await fixtureRepo({ 'a.txt': 'a' });
    const add = (trust: string[]) => addMachines({
      ...options(net), repoDir, machines: ['me@studio', 'me@tower'], answers: readMachineAnswers({ 'in-charge': 'studio', repos: 'octo/shop', trust, 'no-try-build': true }),
    });
    await assert.rejects(add([]), (e: Error) => /studio is new to this machine/.test(e.message) && !e.message.includes(net.codes.studio));
    await assert.rejects(add([net.codes.tower]), /The one you gave is not the code it shows/);
    assert.deepEqual([net.state.sent, existsSync(join(net.homes.laptop, '.gridbuild'))], [[], false], 'nothing sent, nothing kept');

    await add([net.codes.studio, net.codes.tower]);
    const self = (await fleetOf(net, 'laptop')).thisMachine!;
    assert.deepEqual(lines(net, 'studio').map((l) => l.split(' ').at(-1)), ['me@phone', `gridbuild-helper:${self}`, 'gridbuild-helper:tower']);
    for (const l of lines(net, 'studio').slice(1)) assert.match(l, /^restrict,command="'[^"]+' machines answer [\w-]+" ssh-ed25519 /);
    assert.deepEqual([lines(net, 'tower'), lines(net, 'laptop')], [[THEIRS], [THEIRS]], 'only the machine in charge lets anyone in');
    for (const name of ['laptop', 'studio', 'tower']) {
      const f = await fleetOf(net, name);
      assert.deepEqual([f.inCharge, f.inChargeAt, f.repos, f.agent, f.models.write, f.machines.length], ['studio', `${userInfo().username}@studio`, ['octo/shop'], 'claude', 'opus', 3]);
    }
    assert.equal((await fleetOf(net, 'tower')).thisMachine, 'tower');
    assert.match(said.join('\n'), /every helper reaches studio/);
    assert.equal(readFileSync(join(net.homes.tower, '.gridbuild/known_hosts'), 'utf8'), `studio ${net.keyLines.studio}\n`);

    // Someone else's keys, in a reply or while the one in charge is away, change nothing.
    const hostKey = join(net.homes.studio, 'etc/ssh_host_ed25519_key.pub');
    const [mine, before] = [readFileSync(hostKey, 'utf8'), lines(net, 'studio')];
    writeFileSync(hostKey, readFileSync(join(net.homes.tower, 'etc/ssh_host_ed25519_key.pub')));
    await assert.rejects(add([]), /leads to another machine/);
    const saved = join(net.homes.laptop, '.gridbuild/known_hosts');
    renameSync(saved, join(net.homes.laptop, '.ssh/known_hosts'));
    await assert.rejects(add([]), /another host key than the one this machine knows/, 'also when only SSH itself knows it');
    renameSync(join(net.homes.laptop, '.ssh/known_hosts'), saved);
    writeFileSync(hostKey, mine);
    await assert.rejects(addMachines({ ...options(net), repoDir, machines: ['studio=me@tower', 'tower2=me@studio'], answers: readMachineAnswers({ 'no-try-build': true }) }), /me@tower leads to another machine/);
    writeFileSync(join(net.homes.tower, '.ssh/known_hosts'), `boss ${net.keyLines.tower}\n`);
    writeFileSync(join(net.homes.tower, '.gridbuild/known_hosts'), '');
    assert.equal(await add([]), false);
    assert.match(said.join('\n'), /tower didn't save the team's settings: Stopped: boss gives another host key/);
    writeFileSync(join(net.homes.tower, '.ssh/known_hosts'), '');
    net.state.off = 'studio';
    const takeOver = { ...options(net), repoDir, machines: [], answers: readMachineAnswers({ 'in-charge': 'tower', 'no-try-build': true }) };
    await assert.rejects(addMachines(takeOver), /studio is in charge, but it can't be reached/);
    net.state.off = 'tower';
    assert.equal(await add([]), false);
    net.state.off = '';
    assert.deepEqual(lines(net, 'studio').toSorted(), before.toSorted(), 'one that is asleep keeps its key');
    assert.deepEqual([(await fleetOf(net, 'laptop')).inCharge], ['studio']);

    await assert.rejects(removeMachine(options(net), 'studio'), /studio is in charge/);
    net.state.off = 'studio';
    assert.equal(await removeMachine(options(net), 'tower'), false);
    assert.match(said.join('\n'), /studio still lets tower ask/);
    net.state.off = '';
    net.state.moved = 'studio';
    assert.equal(await removeMachine(options(net), 'tower'), false);
    assert.match(said.join('\n'), /leads to another machine/, 'studio now leads to tower');
    net.state.moved = '';
    assert.equal(await removeMachine(options(net), 'tower'), true, 'it can be run again');
    assert.deepEqual(lines(net, 'studio').map((l) => l.split(' ').at(-1)), ['me@phone', `gridbuild-helper:${self}`]);
    assert.deepEqual((await fleetOf(net, 'laptop')).machines.map((m) => m.name), [self, 'studio']);

    // From a helper that didn't build the team: it knows only the one in charge.
    await add([]);
    const file = join(net.homes.laptop, '.gridbuild/config.json');
    const own = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...own, machines: own.machines.map(({ name }: { name: string }) => ({ name })) }));
    await assert.rejects(addMachines({ ...options(net), repoDir, machines: [], answers: readMachineAnswers({ 'no-try-build': true }) }), /no address for tower/);
    assert.equal(await removeMachine(options(net), 'tower'), true);
    assert.deepEqual(lines(net, 'studio').map((l) => l.split(' ').at(-1)), ['me@phone', `gridbuild-helper:${self}`]);
  });
});

test('machines: an address that leads to another machine now is noticed before any key is deleted there', async () => {
  const net = await network(['studio', 'tower']);
  await inHome(net, async () => {
    const repoDir = await fixtureRepo({ 'a.txt': 'a' });
    const asked: string[] = [];
    const o = options(net);
    const exec: Exec = (cmd, args, x) => { asked.push(args.at(-1) ?? ''); return o.exec(cmd, args, x); };
    const add = (machines: string[]) => addMachines({ ...o, exec, repoDir, machines, answers: readMachineAnswers({ trust: [net.codes.studio, net.codes.tower], 'no-try-build': true }) });
    await add(['me@studio', 'me@tower']);
    const ids = (await fleetOf(net, 'laptop')).machines.map((m) => m.id);
    assert.equal(new Set(ids.filter(Boolean)).size, 3);
    net.state.moved = 'studio';
    said.length = 0;
    await add([]);
    assert.match(said.join('\n'), /studio is left out: me@studio leads to another machine or account/);
    assert.deepEqual((await fleetOf(net, 'laptop')).machines.find((m) => m.name === 'studio')?.id, ids[1]);
    asked.length = 0;
    await removeMachine({ ...o, exec }, 'studio');
    assert.match(said.join('\n'), /keys Gridbuild saved on studio are still there: its address leads to another machine/);
    assert.ok(!asked.some((a) => a.includes('dropKeys')));
    await removeMachine({ ...o, exec }, 'tower');
    assert.ok(asked.some((a) => a.includes('dropKeys')));
  });
});

test('machines: one SSH knows skips the code, and a changed key stops everything', async () => {
  const net = await network(['studio']);
  await inHome(net, async () => {
    const repoDir = await fixtureRepo({ 'a.txt': 'a' });
    writeFileSync(join(net.homes.laptop, '.ssh/known_hosts'), `studio ${net.keyLines.studio}\n`);
    const asked: string[] = [];
    const screen = { confirm: async (q: string, yes: boolean) => { asked.push(q); return yes; }, many: async (rows: { text: string; picked?: boolean; fixed?: boolean }[]) => rows.filter((r) => r.picked || r.fixed) };
    const add = () => addMachines({ ...options(net, screen), repoDir, machines: ['me@studio'], answers: readMachineAnswers({ 'no-try-build': true }) });
    net.state.changed = 'studio';
    await assert.rejects(add(), /Stopped: me@studio doesn't show the host key this machine knows it by/);
    assert.deepEqual([net.state.sent, asked], [[], []]);
    net.state.changed = '';
    await add();
    assert.ok(!asked.some((q) => /codes match/.test(q)));
    assert.match(said.join('\n'), /studio: this machine already knows it/);
  });
});

test('machines: a no to the code leaves that machine out, and a no to the key saves nothing', async () => {
  const net = await network(['studio']);
  await inHome(net, async () => {
    const repoDir = await fixtureRepo({ 'a.txt': 'a' });
    let no = /codes match/;
    const screen = { confirm: async (q: string) => !no.test(q) && !/check again/.test(q), many: async (rows: { text: string }[]) => rows };
    const add = () => addMachines({ ...options(net, screen), repoDir, machines: ['me@studio'], answers: readMachineAnswers({ 'no-try-build': true }) });
    assert.equal(await add(), false);
    assert.deepEqual(net.state.sent, []);
    assert.deepEqual((await fleetOf(net, 'laptop')).machines.length, 1);
    no = /Add it/;
    await assert.rejects(add(), /Nothing was saved/);
    assert.deepEqual(lines(net, 'studio'), [THEIRS]);
    assert.equal(existsSync(join(net.homes.studio, '.gridbuild')), false);
  });
});

test('machines: Gridbuild is installed where it is missing, and the app is tried on a copy of the repo there', async () => {
  const net = await network(['studio']);
  await inHome(net, async () => {
    const config = { proof: { android: { run: 'true' } } };
    const repoDir = await fixtureRepo({ 'gridbuild.json': JSON.stringify(config) });
    await gitIn(repoDir, 'remote', 'add', 'origin', 'https://github.com/octo/shop.git');
    const bin = join(net.homes.studio, 'bin');
    renameSync(join(bin, 'gridbuild'), join(bin, 'later'));
    script(join(bin, 'npm'), `[ "$1" = install ] && echo "$*" > "$HOME/npm-ran" && mv '${bin}/later' '${bin}/gridbuild'`);
    script(join(bin, 'gh'), `[ "$2" != clone ] || { [ "$3" = octo/shop ] && /usr/bin/git clone -q '${repoDir}' "$4"; }`);
    const done = await addMachines({ ...options(net), repoDir, machines: ['me@studio'], answers: readMachineAnswers({ trust: [net.codes.studio], 'try-build': true }) });
    assert.equal(done, false, 'there is no emulator to try it on');
    assert.match(readFileSync(join(net.homes.studio, 'npm-ran'), 'utf8'), /^install -g .*h4rz\/gridbuild/);
    assert.ok(existsSync(join(net.homes.studio, '.gridbuild/repos/octo/shop/gridbuild.json')));
    assert.match(said.join('\n'), /studio, Android: adb is not installed/);
    assert.deepEqual((await fleetOf(net, 'studio')).repos, ['octo/shop']);

    // Nobody said yes to sending a key that someone put in a command.
    const key = 'made-up-key-in-a-command';
    hideValues([key]);
    writeFileSync(join(repoDir, 'gridbuild.json'), JSON.stringify({ proof: { android: { run: `KEY=${key} true` } } }));
    const sent: string[] = [];
    const o = options(net);
    await addMachines({ ...o, exec: (cmd, args, x) => { sent.push(args.join(' '), x?.input ?? ''); return o.exec(cmd, args, x); }, repoDir, machines: ['me@studio'], answers: readMachineAnswers({ trust: [net.codes.studio], 'try-build': true }) });
    assert.match(said.join('\n'), /studio: the app wasn't tried: gridbuild\.json has one/);
    assert.doesNotMatch([...sent, ...said].join('\n'), /made-up-key-in/);
    writeFileSync(join(repoDir, 'gridbuild.json'), JSON.stringify(config));

    // Also when only the file named as an option says that it is one.
    const other = 'made-up-key-only-in-the-file';
    writeFileSync(join(repoDir, 'keys.env'), `EXPO_PUBLIC_MAP=${other}\n`);
    writeFileSync(join(repoDir, 'gridbuild.json'), JSON.stringify({ proof: { android: { run: `EXPO_PUBLIC_MAP=${other} true` } } }));
    sent.length = 0;
    await addMachines({ ...o, exec: (cmd, args, x) => { sent.push(args.join(' '), x?.input ?? ''); return o.exec(cmd, args, x); }, repoDir, machines: ['me@studio'], answers: readMachineAnswers({ trust: [net.codes.studio], 'try-build': true, 'keys-file': join(repoDir, 'keys.env') }) });
    assert.ok(sent.some((x) => x.includes('"run":"build EXPO_PUBLIC_MAP="')), 'the name is enough to tell what is missing');
    assert.doesNotMatch([...sent, ...said].join('\n'), /only-in-the-file/);
    writeFileSync(join(repoDir, 'gridbuild.json'), JSON.stringify(config));

    // One that can't tell which keys its builds miss is never taken for one that misses none.
    script(join(bin, 'gh'), 'echo "no access" >&2; exit 1');
    rmSync(join(net.homes.studio, '.gridbuild/repos'), { recursive: true });
    await addMachines({ ...options(net), repoDir, machines: ['me@studio'], answers: readMachineAnswers({ trust: [net.codes.studio], 'try-build': true }) });
    assert.match(said.join('\n'), /studio: couldn't tell which keys your app's builds miss there: .*no access/);
  });
});

test('machines: a reply can\'t change the screen, and one that makes no sense is refused', async () => {
  const check = (extra: object) => ({ ...Object.fromEntries(['ios', 'android', 'memory', 'disk', 'github', 'claude', 'codex'].map((p) => [p, { state: 'ok', text: 'a\x1b[2Jb\r\nc' }])), ...extra });
  const answer = (value: object) => overSsh(async () => ok(`gridbuild-here ${JSON.stringify({ v: 2, ok: true, value })}\n`))('check', {});
  assert.equal((await answer(check({}))).ios.text, 'ab c');
  await assert.rejects(answer(check({ ios: { state: 'odd', text: 'x' } })), /makes no sense/);
  await assert.rejects(answer(check({ ios: undefined })), /makes no sense/);
});

test('stopping undoes what would outlive Gridbuild, and waits for it', async () => {
  const r = await run(process.execPath, ['--input-type=module', '-e', `import { atStop, run, shutdown } from ${JSON.stringify(src('exec.ts'))};
const running = atStop(async () => { console.log((await run('sh', ['-c', 'sleep 0.2; echo undone'], { whileStopping: true })).stdout.trim()); });
const done = atStop(async () => { console.log('once'); });
await done();
void running();
await shutdown();
console.log((await run('echo', ['no'])).code);
process.exit();`]);
  assert.equal(r.stdout, 'once\nundone\n130\n', r.stderr);
});

test('machines: addresses, flags, one signed-in coding agent is enough, and text from elsewhere can\'t change the screen', () => {
  assert.deepEqual(parseMachine('me@Studio.local'), { name: 'studio', ssh: 'me@Studio.local' });
  assert.deepEqual(parseMachine('box=ssh://me@10.0.0.2:22'), { name: 'box', ssh: 'ssh://me@10.0.0.2:22' });
  assert.equal(parseMachine('10.0.0.2').name, '10-0-0-2');
  assert.throws(() => parseMachine('-oProxyCommand'), /isn't an SSH address/);
  assert.throws(() => readMachineAnswers({ model: 'gpt-1' }), /--model takes opus,/);
  assert.throws(() => readMachineAnswers({ trust: ['yes'] }), /--trust takes the code/);
  assert.equal(plain('a\x1b[2J\x1b]0;x\x07b\r\nc\u202e'), 'ab c');
  const f = (state: 'ok' | 'fix' | 'none') => ({ state, text: state });
  const c = { laptop: false, ios: f('ok'), android: f('ok'), memory: f('ok'), disk: f('ok'), github: f('ok'), claude: f('ok'), codex: f('fix') };
  assert.equal(settleAgents(c).codex.state, 'none');
  assert.equal(settleAgents(c, 'codex').codex.state, 'fix');
  assert.equal(settleAgents({ ...c, claude: f('none'), codex: f('none') }).claude.state, 'fix', 'one is needed');
  const wide = table(['a', 'b', 'c', 'd'].map((name) => ({ name, checked: c })), '-', 60).map(plain);
  assert.ok(wide.every((l) => l.length <= 60));
  assert.equal(wide.filter((l) => l.startsWith('GitHub')).length, 2, 'too many for one row of columns');
});

test('machines: found on Tailscale, only your own computers, under the name your SSH settings have', async () => {
  const peer = (DNSName: string, OS: string, UserID = 1, Online = true) => ({ DNSName: `${DNSName}.tail.ts.net.`, OS, UserID, Online, TailscaleIPs: [] });
  const status = { BackendState: 'Running', Self: peer('laptop', 'macOS'), Peer: { a: peer('mini-2', 'macOS'), b: peer('phone', 'iOS'), c: peer('colleague', 'macOS', 2), d: peer('box', 'linux', 1, false), e: peer('-oProxyCommand=x', 'linux'), f: peer('a\x1b[2J', 'macOS') } };
  const file = join(tempDir(), 'config');
  writeFileSync(file, 'Host mini *.example\n  User me\nHost github.com\n');
  const exec = fakeExec((cmd, args) => (cmd === 'tailscale' ? { stdout: JSON.stringify(status) } : cmd === 'ssh' ? { stdout: `hostname ${args.at(-1) === 'mini' ? 'mini-2.tail.ts.net' : args.at(-1)}\n` } : undefined));
  const found = await findMachines(exec, file);
  assert.equal(found.self.name, 'laptop');
  assert.deepEqual(found.others, [{ name: 'mini', ssh: 'mini', system: 'Mac', online: true }, { name: 'box', ssh: 'box.tail.ts.net', system: 'Linux', online: false }]);
});

test('machines: over SSH a Mac does its checks in the login session, and leaves nothing behind', async () => {
  const net = await network([]);
  await inHome(net, async () => {
    let job = '';
    const exec = fakeExec(async (cmd, args, o) => {
      if (cmd === 'mkfifo') return run(cmd, args, o);
      assert.equal(cmd, 'launchctl');
      if (args[0] === 'bootstrap') {
        job = readFileSync(args[2], 'utf8');
        const text = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        const argv = [...job.split('<array>')[1].split('</array>')[0].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => text(m[1]));
        void run(argv[0], argv.slice(1)); // launchd doesn't wait for it
      }
      return {};
    });
    const r = await inLoginSession(exec, ['/bin/sh', '-c', 'cat; echo "<&>"; exit 3'], 'question\n', { timeoutMs: 5000, env: { PATH: '/bin', GH_TOKEN: 'x' } });
    assert.deepEqual([r.code, r.stdout], [3, 'question\n<&>\n']);
    assert.ok(job.includes('<key>PATH</key>') && !job.includes('GH_TOKEN'));
    assert.equal(exec.calls.at(-1)!.args[0], 'bootout');
    assert.deepEqual((await run('ls', [join(net.homes.laptop, '.gridbuild')])).stdout, '');
    await assert.rejects(inLoginSession(fakeExec(() => ({ code: 113 })), ['x'], '', { timeoutMs: 5 }), /No one is logged in/);
  });
});

test('fleet models: used when the repo names none for the same coding agent, and never past its allowed list', () => {
  const fleet = { machines: [], repos: [], agent: 'claude' as const, models: { plan: 'opus', write: 'opus' }, limits: {} };
  const models = (agent: object) => withFleetModels(parseConfig({ agent }, '/x'), fleet).agent.models.write;
  assert.deepEqual([models({}), models({ model: 'sonnet' }), models({ provider: 'codex' }), models({ allowedModels: ['haiku'] })], ['opus', 'sonnet', undefined, undefined]);
});
