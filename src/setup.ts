// `gridbuild init`: sets up this machine and the repo. It looks first and changes nothing, asks
// which coding agent to use (only that one is installed, signed in and used for every step),
// lets you tick what to install, shows each command before running it, signs you in, and
// writes gridbuild.json. Xcode and Android Studio need you, so it says what to do instead.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { CONFIG_FILE, loadConfig, starterConfig } from './config.ts';
import { androidEmulator } from './devices/android.ts';
import { iosSimulator } from './devices/ios.ts';
import { findDeviceTools, type DeviceTools } from './devices/tools.ts';
import type { Exec, Interactive } from './exec.ts';
import { isMac } from './platform.ts';
import type { DeviceProvider } from './types.ts';

export type Provider = 'claude' | 'codex';

/** Something Gridbuild can install, shown in the checklist with the command it runs. */
export interface Item {
  name: string;
  why: string;
  /** The command as you would type it. */
  show: string;
  command: string[];
  ticked: boolean;
}

/** The questions `init` asks. `terminalAsk` asks them; `defaultAsk` takes every default, for `--yes`. */
export interface Ask {
  choose(question: string, options: string[], picked: number): Promise<number>;
  checklist(items: Item[]): Promise<boolean[]>;
  confirm(question: string, yes: boolean): Promise<boolean>;
  /** Lets go of the terminal before an installer or sign-in takes it. */
  pause?(): void;
}

export const defaultAsk: Ask = {
  choose: async (_q, _options, picked) => picked,
  checklist: async (items) => items.map((i) => i.ticked),
  confirm: async (_q, yes) => yes,
};

export function terminalAsk(write: (line: string) => void): Ask {
  // One reader for all the questions, so answers typed ahead are kept. It is closed while an
  // installer or sign-in has the terminal, and opened again for the next question.
  let rl: Interface | undefined;
  let ended = false;
  let pausing = false;
  const queue: string[] = [];
  let waiting: ((line: string) => void) | undefined;
  const deliver = (line: string) => {
    if (!waiting) return void queue.push(line);
    const w = waiting;
    waiting = undefined;
    w(line);
  };
  const open = () => {
    if (rl || ended) return;
    rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on('line', (l) => deliver(l.trim()));
    rl.on('SIGINT', () => { write(''); process.exit(130); });
    rl.on('close', () => {
      rl = undefined;
      if (!pausing) {
        ended = true;
        if (waiting) deliver('');
      }
      pausing = false;
    });
  };
  const question = (q: string) => {
    open();
    process.stdout.write(q);
    if (queue.length) return Promise.resolve(queue.shift()!);
    if (ended) {
      process.stdout.write('\n');
      return Promise.resolve('');
    }
    return new Promise<string>((resolve) => { waiting = resolve; });
  };
  return {
    async choose(q, options, picked) {
      write(q);
      options.forEach((o, i) => write(`  ${i + 1}. ${o}`));
      for (;;) {
        const a = await question(`Choose 1-${options.length} [${picked + 1}]: `);
        if (!a) return picked;
        const n = Number(a);
        if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
      }
    },
    async checklist(items) {
      const ticked = items.map((i) => i.ticked);
      for (;;) {
        items.forEach((it, i) => write(`  ${i + 1}. [${ticked[i] ? 'x' : ' '}] ${it.name}: ${it.why}\n         ${it.show}`));
        const a = await question('Type numbers to tick or untick (like "2" or "1 3"), or press Enter to install what is ticked: ');
        if (!a) return ticked;
        for (const t of a.split(/[\s,]+/)) {
          const n = Number(t);
          if (Number.isInteger(n) && n >= 1 && n <= items.length) ticked[n - 1] = !ticked[n - 1];
        }
      }
    },
    async confirm(q, yes) {
      const a = (await question(`${q} [${yes ? 'Y/n' : 'y/N'}] `)).toLowerCase();
      return a ? a.startsWith('y') : yes;
    },
    pause() {
      if (!rl) return;
      pausing = true;
      rl.close();
    },
  };
}

const AGENTS: Record<Provider, { name: string; signIn: string[] }> = {
  claude: { name: 'Claude Code', signIn: ['claude', 'auth', 'login'] },
  codex: { name: 'Codex', signIn: ['codex', 'login'] },
};

interface Repo {
  baseBranch: string;
  hasTestScript: boolean;
  expo: boolean;
  reactNative: boolean;
  ios: boolean;
  android: boolean;
}

/** What the repo is: its base branch, test script, and which platforms it has. */
export async function readRepo(exec: Exec, repoDir: string): Promise<Repo> {
  const git = async (args: string[]) => {
    const r = await exec('git', args, { cwd: repoDir, timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout.trim() : '';
  };
  const baseBranch = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '') || (await git(['branch', '--show-current'])) || 'main';
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try { pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8')); } catch { /* not a JS project */ }
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  const expo = !!deps.expo;
  const reactNative = expo || !!deps['react-native'];
  return {
    baseBranch,
    hasTestScript: !!pkg.scripts?.test,
    expo,
    reactNative,
    ios: expo || existsSync(join(repoDir, 'ios')),
    android: expo || existsSync(join(repoDir, 'android')),
  };
}

/** Writes a starter gridbuild.json. Returns false when one is already there: it is never overwritten. */
export function writeStarter(repoDir: string, repo: Repo, opts: { ios: boolean; android: boolean; provider?: Provider; retries?: number }): boolean {
  const file = join(repoDir, CONFIG_FILE);
  if (existsSync(file)) return false;
  const config = starterConfig({ baseBranch: repo.baseBranch, hasTestScript: repo.hasTestScript, expo: repo.expo, ...opts });
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return true;
}

interface Machine {
  brew: boolean;
  npm: boolean;
  git: boolean;
  gh: boolean;
  ghSignedIn: boolean;
  agents: Record<Provider, { installed: boolean; signedIn: boolean }>;
  tools: DeviceTools;
  xcode: boolean;
  ios: string[];
  android: string[];
}

async function look(exec: Exec, env: NodeJS.ProcessEnv, mac: boolean, devices: DeviceProvider[], wants: { ios: boolean; android: boolean }): Promise<Machine> {
  const ok = async (cmd: string, args = ['--version']) => (await exec(cmd, args, { timeoutMs: 15_000 })).code === 0;
  const claudeSignedIn = async () => {
    if (env.ANTHROPIC_API_KEY) return true;
    const r = await exec('claude', ['auth', 'status', '--json'], { timeoutMs: 15_000 });
    try { return r.code === 0 && JSON.parse(r.stdout).loggedIn === true; } catch { return false; }
  };
  const [brew, npm, git, gh, claude, codex, tools, xcode] = await Promise.all([
    mac ? ok('brew') : Promise.resolve(false), ok('npm'), ok('git'), ok('gh'), ok('claude'), ok('codex'), findDeviceTools(exec),
    mac && wants.ios ? ok('xcodebuild', ['-version']) : Promise.resolve(false),
  ]);
  const [ghSignedIn, claudeIn, codexIn] = await Promise.all([
    gh ? ok('gh', ['auth', 'token']) : Promise.resolve(false),
    claude ? claudeSignedIn() : Promise.resolve(false),
    codex ? ok('codex', ['login', 'status']) : Promise.resolve(false),
  ]);
  const problems = (platform: 'ios' | 'android', want: boolean) => {
    const d = devices.find((x) => x.platform === platform);
    return want && d ? d.check().catch((err: Error) => [err.message]) : Promise.resolve([]);
  };
  const [ios, android] = await Promise.all([problems('ios', wants.ios && xcode), problems('android', wants.android)]);
  return { brew, npm, git, gh, ghSignedIn, agents: { claude: { installed: claude, signedIn: claudeIn }, codex: { installed: codex, signedIn: codexIn } }, tools, xcode, ios, android };
}

const NO_SIMULATORS = /No iOS simulators/;

function offers(m: Machine, o: { mac: boolean; provider: Provider; ios: boolean; reactNative: boolean }): { items: Item[]; manual: string[] } {
  const items: Item[] = [];
  const manual: string[] = [];
  if (!m.git) {
    if (o.mac) items.push({ name: 'git', why: "Apple's command line tools, for branches and commits", show: 'xcode-select --install', command: ['xcode-select', '--install'], ticked: true });
    else manual.push('git: install it with your package manager, for example `sudo apt install git`.');
  }
  if (!m.gh) {
    if (m.brew) items.push({ name: 'GitHub CLI', why: 'reads issues and opens pull requests', show: 'brew install gh', command: ['brew', 'install', 'gh'], ticked: true });
    else manual.push('GitHub CLI: install it from https://cli.github.com, then run `gridbuild init` again.');
  }
  if (!m.agents[o.provider].installed) {
    if (o.provider === 'claude') {
      const line = 'curl -fsSL https://claude.ai/install.sh | bash';
      items.push({ name: 'Claude Code', why: 'the AI engineer, on your own account', show: line, command: ['/bin/sh', '-c', line], ticked: true });
    } else if (m.npm) {
      items.push({ name: 'Codex', why: 'the AI engineer, on your own account', show: 'npm install -g @openai/codex', command: ['npm', 'install', '-g', '@openai/codex'], ticked: true });
    } else if (m.brew) {
      items.push({ name: 'Codex', why: 'the AI engineer, on your own account', show: 'brew install --cask codex', command: ['brew', 'install', '--cask', 'codex'], ticked: true });
    } else {
      manual.push('Codex: install it from https://developers.openai.com/codex, then run `gridbuild init` again.');
    }
  }
  if (!m.tools.agentDevice && m.npm) {
    items.push({ name: 'agent-device', why: 'lets the AI engineer tap and type through your app on iOS and Android (recommended)', show: 'npm install -g agent-device', command: ['npm', 'install', '-g', 'agent-device'], ticked: true });
  }
  if (o.reactNative && !m.tools.argent && m.npm) {
    items.push({ name: 'Argent', why: "for React Native: the app's components, console logs and network requests. Has closed parts, and sends usage data unless you run `argent telemetry disable`", show: 'npx argent@latest init --global', command: ['npx', 'argent@latest', 'init', '--global'], ticked: false });
  }
  if (o.ios) {
    if (!m.xcode) manual.push('Xcode: install it from the App Store, open it once, then run `gridbuild init` again.');
    else if (m.ios.some((p) => NO_SIMULATORS.test(p))) items.push({ name: 'iOS simulator', why: 'a simulator to film on (a large download)', show: 'xcodebuild -downloadPlatform iOS', command: ['xcodebuild', '-downloadPlatform', 'iOS'], ticked: true });
    manual.push(...m.ios.filter((p) => !NO_SIMULATORS.test(p)).map((p) => `iOS: ${p}`));
  }
  manual.push(...m.android.map((p) => `Android: ${p}`));
  return { items, manual };
}

export interface SetupOptions {
  repoDir: string;
  exec: Exec;
  /** Runs installers and sign-ins on the terminal. */
  terminal: Interactive;
  ask: Ask;
  /** A person is at the terminal to sign in. */
  interactive: boolean;
  write: (line: string) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  devices?: DeviceProvider[];
}

export async function setup(o: SetupOptions): Promise<void> {
  const { exec, ask, write } = o;
  const platform = o.platform ?? process.platform;
  const mac = isMac(platform);
  const repo = await readRepo(exec, o.repoDir);
  const existing = existsSync(join(o.repoDir, CONFIG_FILE)) ? await loadConfig(o.repoDir, exec) : undefined;
  write('Gridbuild setup. Nothing is installed or changed until you say so.\n');

  // Which coding agent. Only this one is installed, signed in and used for every step.
  const before = await look(exec, o.env ?? process.env, mac, [], { ios: false, android: false });
  let provider: Provider;
  if (existing) {
    provider = existing.agent.provider;
    write(`Coding agent: ${AGENTS[provider].name}, from your gridbuild.json.`);
  } else {
    const state = (p: Provider) => (before.agents[p].installed ? (before.agents[p].signedIn ? 'installed, signed in' : 'installed') : 'not installed');
    const picked = before.agents.codex.installed && !before.agents.claude.installed ? 1 : 0;
    provider = (['claude', 'codex'] as const)[await ask.choose('Which coding agent should the AI engineer use? It runs on your own account.', [`Claude Code (${state('claude')})`, `Codex (${state('codex')})`], picked)];
  }

  // Which platforms to film.
  let ios = mac && (existing ? !!existing.proof.ios || !existing.proof.android : repo.ios || !repo.android);
  let android = existing ? !!existing.proof.android || !existing.proof.ios : repo.android || !repo.ios;
  if (!mac) write('\nThis machine films Android only: iOS needs a Mac.');
  else if (!existing) {
    const options = ['iOS and Android', 'iOS only', 'Android only'];
    const choice = await ask.choose('\nWhich devices should it film on?', options, ios && android ? 0 : ios ? 1 : 2);
    ios = choice !== 2;
    android = choice !== 1;
  }

  // How hard to try when the fix doesn't work on the device.
  let retries: number | undefined;
  if (!existing) {
    const counts = [3, 2, 1, 0];
    retries = counts[await ask.choose('\nWhen the after video shows the fix not working, how many times should the AI engineer try again? Each try costs another fix and video.', ['3 times (recommended)', '2 times', 'Once', "Don't try again"], 0)];
  }

  const devices = o.devices ?? [iosSimulator({ exec, platform }), androidEmulator({ exec, platform })];
  let m = await look(exec, o.env ?? process.env, mac, devices, { ios, android });
  const { items, manual } = offers(m, { mac, provider, ios, reactNative: repo.reactNative });

  if (items.length) {
    write('\nGridbuild can install these for you:');
    const ticked = await ask.checklist(items);
    for (const [i, item] of items.entries()) {
      if (!ticked[i]) continue;
      write(`\nInstalling ${item.name}: ${item.show}`);
      ask.pause?.();
      const code = await o.terminal(item.command[0], item.command.slice(1));
      if (code !== 0) write(`That didn't finish (exit code ${code}). You can run it yourself: ${item.show}`);
      else if (item.command[0] === 'xcode-select') write("Finish Apple's installer window, then run `gridbuild init` again.");
    }
    m = await look(exec, o.env ?? process.env, mac, devices, { ios, android });
  } else {
    write('\nNothing to install.');
  }

  // Sign-ins need a person at the terminal.
  const todo: string[] = [];
  const signIn = async (name: string, command: string[]) => {
    const line = command.join(' ');
    if (o.interactive && await ask.confirm(`\nSign in to ${name} now? (${line})`, true)) {
      ask.pause?.();
      if (await o.terminal(command[0], command.slice(1)) === 0) return;
    }
    todo.push(`Sign in to ${name}: \`${line}\``);
  };
  if (m.gh && !m.ghSignedIn) await signIn('GitHub', ['gh', 'auth', 'login']);
  const agent = m.agents[provider];
  if (agent.installed && !agent.signedIn) await signIn(AGENTS[provider].name, AGENTS[provider].signIn);
  if (!agent.installed && items.some((i) => i.name === AGENTS[provider].name)) {
    todo.push(`${AGENTS[provider].name} isn't on your PATH yet: open a new terminal and run \`gridbuild init\` again.`);
  }

  const wrote = writeStarter(o.repoDir, repo, { ios, android, provider, retries });
  write(wrote ? `\nWrote ${CONFIG_FILE} (coding agent: ${AGENTS[provider].name}).` : `\nKept your ${CONFIG_FILE}.`);

  const left = [...todo, ...manual];
  if (left.length) write(`\nStill to do:\n${left.map((l) => `  - ${l}`).join('\n')}`);
  write(`
Next:
  1. Check "test" and the proof.ios / proof.android "run" commands in ${CONFIG_FILE}. Each run
     command builds, installs and opens the app on the device, then exits. $GRIDBUILD_DEVICE_ID
     holds the simulator or emulator id. Set "deepLink" to open the right screen.
  2. Try one task without touching GitHub: \`gridbuild once <issue number> --dry-run\`.`);
}
