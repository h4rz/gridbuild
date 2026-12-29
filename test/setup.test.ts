// `gridbuild init`: asks first, installs only what is ticked, signs in only the chosen coding agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { doctor } from '../src/doctor.ts';
import { settleUsageCounts, setup, type Ask, type Item } from '../src/setup.ts';
import { telemetryEnabled } from '../src/telemetry.ts';
import { fakeDevice, fakeExec, fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

/** A Mac with Homebrew, npm, git, Xcode and gh (signed out); nothing else until the fake terminal installs it. */
function machine() {
  const installed = new Set(['npm', 'brew', 'git', 'gh', 'xcodebuild']);
  const signedIn = new Set<string>();
  const exec = fakeExec((cmd, args) => {
    if (cmd === 'git') return args[0] === '--version' ? { stdout: 'git version 2.50.0' } : { code: 1 };
    if (!installed.has(cmd)) return { code: 127, stderr: `command not found: ${cmd}` };
    if (cmd === 'gh' && args[0] === 'auth') return signedIn.has('gh') ? {} : { code: 1 };
    if (cmd === 'codex' && args[0] === 'login') return signedIn.has('codex') ? { stdout: 'Logged in' } : { code: 1 };
    if (cmd === 'claude' && args[0] === 'auth') return { stdout: JSON.stringify({ loggedIn: signedIn.has('claude') }) };
    return { stdout: '1.0.0' };
  });
  const ran: string[] = [];
  const terminal = async (cmd: string, args: string[]) => {
    const line = [cmd, ...args].join(' ');
    ran.push(line);
    if (line === 'npm install -g @openai/codex') installed.add('codex');
    if (line === 'npm install -g agent-device') installed.add('agent-device');
    if (line === 'gh auth login') signedIn.add('gh');
    if (line === 'codex login') signedIn.add('codex');
    return 0;
  };
  return { exec, terminal, ran, installed };
}

function scripted(choices: number[], tick: (items: Item[]) => boolean[] = (items) => items.map((i) => i.ticked)): Ask & { asked: string[]; offered: Item[] } {
  const asked: string[] = [];
  const offered: Item[] = [];
  return {
    asked,
    offered,
    async choose(q, _options, picked) { asked.push(q); return choices.shift() ?? picked; },
    async checklist(items) { offered.push(...items); return tick(items); },
    async confirm(q) { asked.push(q); return true; },
  };
}

const devices = () => [fakeDevice('ios', ['No iOS simulators are installed. Add one in Xcode > Settings > Components.']), fakeDevice('android', ['No Android virtual devices. Create one in Android Studio > Device Manager.'])];

test('init: with Codex picked, installs and signs in only Codex, offers Argent unticked for React Native, and writes the choice', async () => {
  const repo = tempDir();
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'jest' }, dependencies: { expo: '^54.0.0', 'react-native': '0.81.0' } }));
  const { exec, terminal, ran } = machine();
  const ask = scripted([1, 0, 2]);
  const lines: string[] = [];
  await setup({ repoDir: repo, exec, terminal, ask, interactive: true, write: (l) => lines.push(l), platform: 'darwin', env: {}, devices: devices() });

  assert.deepEqual(ask.offered.map((i) => [i.name, i.ticked]), [['Codex', true], ['agent-device', true], ['Argent', false], ['iOS simulator', true]]);
  assert.deepEqual(ran, ['npm install -g @openai/codex', 'npm install -g agent-device', 'xcodebuild -downloadPlatform iOS', 'gh auth login', 'codex login']);
  assert.ok(!ran.some((l) => l.includes('claude')), 'Claude Code is never installed or signed in when Codex is picked');
  const config = JSON.parse(readFileSync(join(repo, 'gridbuild.json'), 'utf8'));
  assert.equal(config.agent.provider, 'codex');
  assert.ok(config.proof.ios && config.proof.android);
  assert.equal(config.proof.retries, 1, 'the retries picked (Once) are written');
  const said = lines.join('\n');
  assert.match(said, /Nothing is installed or changed until you say so/);
  assert.match(said, /Still to do:\n {2}- Android: No Android virtual devices/);
});

test('init: nothing runs that is not ticked, and with no one to sign in it lists the sign-ins instead', async () => {
  const repo = tempDir();
  const { exec, terminal, ran } = machine();
  const ask = scripted([0, 2], (items) => items.map(() => false));
  const lines: string[] = [];
  await setup({ repoDir: repo, exec, terminal, ask, interactive: false, write: (l) => lines.push(l), platform: 'darwin', env: {}, devices: devices() });
  assert.deepEqual(ran, []);
  const said = lines.join('\n');
  assert.match(said, /Sign in to GitHub: `gh auth login`/);
  assert.ok(!said.includes('iOS:'), 'Android only: no iOS steps');
  const config = JSON.parse(readFileSync(join(repo, 'gridbuild.json'), 'utf8'));
  assert.equal(config.agent.provider, 'claude');
});

test('init: an existing gridbuild.json is kept, and its coding agent is used without asking', async () => {
  const repo = tempDir();
  const file = join(repo, 'gridbuild.json');
  const text = JSON.stringify({ agent: { provider: 'codex' }, stateDir: tempDir(), proof: { android: { run: 'true' } } });
  writeFileSync(file, text);
  const { exec, terminal } = machine();
  const ask = scripted([]);
  const lines: string[] = [];
  await setup({ repoDir: repo, exec, terminal, ask, interactive: true, write: (l) => lines.push(l), platform: 'darwin', env: {}, devices: devices() });
  assert.deepEqual(ask.asked.filter((q) => /coding agent|which devices|try again/i.test(q)), []);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.match(lines.join('\n'), /Coding agent: Codex, from your gridbuild\.json[\s\S]*Kept your gridbuild\.json/);
});

test('init: with every answer given it asks nothing, installs only what was named, and writes the answers', async () => {
  const repo = tempDir();
  const { exec, terminal, ran } = machine();
  const ask = scripted([]);
  const lines: string[] = [];
  await setup({
    repoDir: repo, exec, terminal, ask, interactive: false, write: (l) => lines.push(l), platform: 'darwin', env: {}, devices: devices(),
    answers: { provider: 'codex', platforms: ['ios'], iosRun: 'make ios', test: 'make test', baseBranch: 'develop', deepLink: 'app://home', retries: 0, install: ['codex', 'argent'] },
  });
  assert.deepEqual([ask.asked, ask.offered], [[], []]);
  assert.deepEqual(ran, ['npm install -g @openai/codex']);
  const said = lines.join('\n');
  assert.match(said, /argent: nothing to install/, 'not a React Native app');
  assert.match(said, /agent-device is not installed .*gridbuild init --install agent-device/);
  assert.match(said, /Sign in to Codex: `codex login`/);
  assert.deepEqual(JSON.parse(readFileSync(join(repo, 'gridbuild.json'), 'utf8')), {
    baseBranch: 'develop',
    test: 'make test',
    agent: { provider: 'codex' },
    proof: { seconds: 90, deepLink: 'app://home', retries: 0, ios: { run: 'make ios' } },
  });
});

test('init: on Linux, --platforms android is kept in a repo that has only an ios folder', async () => {
  const repo = tempDir();
  mkdirSync(join(repo, 'ios'));
  const { exec, terminal } = machine();
  await setup({
    repoDir: repo, exec, terminal, ask: scripted([]), interactive: false, write: () => {}, platform: 'linux', env: {}, devices: devices(),
    answers: { provider: 'claude', platforms: ['android'], androidRun: 'make android', install: [] },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(repo, 'gridbuild.json'), 'utf8')).proof.android, { run: 'make android' });
});

test('init: usage counts stay on without a flag, and --no-telemetry keeps them off on this machine', () => {
  const dir = join(tempDir(), 'gridbuild');
  const lines: string[] = [];
  const settle = (answer?: boolean, env: NodeJS.ProcessEnv = {}) => {
    settleUsageCounts({ answer, env, dir, write: (l) => lines.push(l) });
    return telemetryEnabled(false, {}, dir);
  };
  assert.deepEqual([settle(), settle(false), settle(), settle(true)], [true, false, false, true]);
  assert.deepEqual(lines.map((l) => /: (on|off)\./.exec(l)?.[1]), ['on', 'off', 'off', 'on']);
  settle(undefined, { DO_NOT_TRACK: '1' });
  assert.match(lines.at(-1)!, /: off\./);
});

test('init and doctor: name the EXPO_PUBLIC_ settings the build here will not have, never their values', async () => {
  const repo = await fixtureRepo({
    'package.json': JSON.stringify({ dependencies: { expo: '^54.0.0' } }),
    '.gitignore': '.env.local\n',
    '.env': 'EXPO_PUBLIC_API_URL=https://secret.example\nEXPO_PUBLIC_EMPTY=\n',
    'src/a.ts': 'use(process.env.EXPO_PUBLIC_API_URL, process.env.EXPO_PUBLIC_STORE_KEY!, process.env.EXPO_PUBLIC_EMPTY);\n',
    'src/a.test.ts': 'process.env.EXPO_PUBLIC_ONLY_IN_TESTS;\n',
  });
  writeFileSync(join(repo, '.env.local'), 'EXPO_PUBLIC_STORE_KEY=appl_local\n'); // ignored by git, so not in a fresh checkout
  const lines: string[] = [];
  const { exec, terminal } = machine();
  const real = gitAndFakes((cmd, args, opts) => exec(cmd, args, opts));
  await setup({
    repoDir: repo, exec: real, terminal, ask: scripted([]), interactive: false, write: (l) => lines.push(l), platform: 'darwin', env: {}, devices: devices(),
    answers: { provider: 'claude', platforms: ['android'], install: [] },
  });
  assert.match(lines.join('\n'), /Still to do:[\s\S]*The app reads EXPO_PUBLIC_EMPTY, EXPO_PUBLIC_STORE_KEY, which its build here won't have/);
  const find = async () => (await doctor({ repoDir: repo, exec: real, devices: [] })).find((c) => c.id === 'app-settings');
  const warned = await find();
  assert.equal(warned?.status, 'warn');
  assert.doesNotMatch(JSON.stringify(warned), /secret\.example|appl_local|ONLY_IN_TESTS|API_URL/);
  // Listed in agent.env and set, or set by the run command itself.
  const file = join(repo, 'gridbuild.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.agent.env = ['EXPO_PUBLIC_STORE_KEY'];
  config.proof.android.run = `EXPO_PUBLIC_EMPTY=x ${config.proof.android.run}`;
  writeFileSync(file, JSON.stringify(config));
  assert.match((await find())?.detail ?? '', /reads EXPO_PUBLIC_STORE_KEY,/, 'listed, but not set');
  process.env.EXPO_PUBLIC_STORE_KEY = 'made-up';
  try { assert.equal((await find())?.status, 'ok'); } finally { delete process.env.EXPO_PUBLIC_STORE_KEY; }
});
