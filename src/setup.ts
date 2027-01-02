// `gridbuild init`: sets up this machine and the repo. It looks first and changes nothing, asks
// which coding agent to use (only that one is installed, signed in and used for every step),
// lets you tick what to install, shows each command before running it, signs you in, and
// finds the app, tries its build, and writes gridbuild.json. Xcode and Android Studio need you, so it says what to do instead.
// Every answer can be a flag, so a coding agent can run it with no one at the terminal.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { CONFIG_FILE, ConfigError, loadConfig, parseConfig, repoIdentity, starterConfig } from './config.ts';
import { androidEmulator } from './devices/android.ts';
import { iosSimulator } from './devices/ios.ts';
import { findDeviceTools, type DeviceTools } from './devices/tools.ts';
import type { Exec, Interactive } from './exec.ts';
import { appFinder, type AppFinder, type Found } from './find-app.ts';
import { IOS_NEEDS_MAC, isMac } from './platform.ts';
import { saveAnswer, telemetryEnabled } from './telemetry.ts';
import { tryBuilds } from './trial.ts';
import type { DeviceProvider } from './types.ts';

export type Provider = 'claude' | 'codex';

/** Something Gridbuild can install, shown in the checklist with the command it runs. */
export interface Item {
  /** What `--install` calls it. */
  id: string;
  name: string;
  why: string;
  /** The command as you would type it. */
  show: string;
  command: string[];
  ticked: boolean;
}

const INSTALLABLE = ['gh', 'claude', 'codex', 'agent-device', 'argent', 'ios-simulator'];

/** The options of `gridbuild init` that answer its questions, for `parseArgs`. */
export const ANSWER_OPTIONS = {
  agent: { type: 'string' },
  platforms: { type: 'string' },
  'ios-app': { type: 'string' },
  'android-app': { type: 'string' },
  'ios-run': { type: 'string' },
  'android-run': { type: 'string' },
  test: { type: 'string' },
  'base-branch': { type: 'string' },
  'deep-link': { type: 'string' },
  retries: { type: 'string' },
  install: { type: 'string' },
  'try-build': { type: 'boolean' },
  'no-try-build': { type: 'boolean' },
  telemetry: { type: 'boolean' },
} as const;

/** Answers given as flags. Whatever is missing is asked, or takes its default when no one is there. */
export interface Answers {
  provider?: Provider;
  platforms?: ('ios' | 'android')[];
  /** Which of the apps found in the repo, by the name `init` gives it. */
  iosApp?: string;
  androidApp?: string;
  iosRun?: string;
  androidRun?: string;
  test?: string;
  baseBranch?: string;
  deepLink?: string;
  retries?: number;
  /** Ids of what to install. Empty for nothing. */
  install?: string[];
  /** Build, install and open the app now, to see that it works. */
  tryBuild?: boolean;
}

/** Reads the answers from the flags, and refuses one that makes no sense before anything is changed. */
export function readAnswers(v: { [K in keyof typeof ANSWER_OPTIONS]?: string | boolean }, mac = isMac()): Answers {
  const text = (name: keyof typeof ANSWER_OPTIONS) => {
    const value = v[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`--${name} needs a value`);
    return value.trim();
  };
  const list = <T extends string>(name: 'platforms' | 'install', allowed: readonly T[]) => {
    const names = text(name)?.split(/[\s,]+/).filter(Boolean) as T[] | undefined;
    const wrong = names?.find((n) => !allowed.includes(n));
    if (wrong) throw new ConfigError(`--${name} takes ${allowed.join(', ')}, separated by commas, not "${wrong}"`);
    return names;
  };
  const provider = text('agent');
  if (provider && provider !== 'claude' && provider !== 'codex') throw new ConfigError(`--agent must be claude or codex, not "${provider}"`);
  const platforms = list('platforms', ['ios', 'android']);
  if (platforms?.includes('ios') && !mac) throw new ConfigError(`--platforms can't include ios on this machine: ${IOS_NEEDS_MAC}`);
  const run = { ios: text('ios-run'), android: text('android-run') };
  const app = { ios: text('ios-app'), android: text('android-app') };
  for (const p of ['ios', 'android'] as const) {
    for (const [name, value] of [['run', run[p]], ['app', app[p]]]) if (value && !platforms?.includes(p)) throw new ConfigError(`--${p}-${name} needs --platforms to include ${p}`);
    if (run[p] && app[p]) throw new ConfigError(`--${p}-app picks an app Gridbuild found, and --${p}-run is your own command: give one of them`);
  }
  if (v['try-build'] && v['no-try-build']) throw new ConfigError('--try-build and --no-try-build: give one of them');
  const retries = text('retries');
  if (retries && !/^\d+$/.test(retries)) throw new ConfigError(`--retries must be a whole number, 0 or more, not "${retries}"`);
  return {
    provider: provider as Provider | undefined,
    platforms,
    iosApp: app.ios,
    androidApp: app.android,
    iosRun: run.ios,
    androidRun: run.android,
    test: text('test'),
    baseBranch: text('base-branch'),
    deepLink: text('deep-link'),
    retries: retries === undefined ? undefined : Number(retries),
    install: v.install === 'none' ? [] : list('install', INSTALLABLE),
    tryBuild: v['try-build'] ? true : v['no-try-build'] ? false : undefined,
  };
}

/** Why setup needs a yes before it looks for Android apps. */
const GRADLE_RUNS_CODE = "to list the Android apps, Gradle has to run this project's own build files";

/** The flags that are still needed when no one is there to ask, one line each. Installs and changes nothing, and runs the project's code only with `--try-build`. */
export async function missingAnswers(finder: AppFinder, repoDir: string, a: Answers): Promise<string[]> {
  if (existsSync(join(repoDir, CONFIG_FILE))) return [];
  const platforms = a.platforms ?? [];
  const missing: string[] = [];
  if (!a.provider) missing.push('--agent claude|codex: the coding agent the AI engineer runs on, on your own account');
  if (!platforms.length) missing.push('--platforms ios,android: the devices to film on (one or both)');
  // With no platform picked yet, the apps for every platform the repo has: all the questions in one go.
  for (const [p, run, app] of [['ios', a.iosRun, a.iosApp], ['android', a.androidRun, a.androidApp]] as const) {
    if (run || !(platforms.length ? platforms.includes(p) : finder.has[p] && (p !== 'ios' || isMac()))) continue;
    if (p === 'android' && finder.needsGradle && !a.tryBuild) {
      missing.push(`--android-run '<command>' or --try-build: ${GRADLE_RUNS_CODE}. --try-build allows that, and your own command doesn't need it`);
      continue;
    }
    const found = await finder.find(p, a.tryBuild);
    if (app) pickApp(p, found, app);
    else if (found.apps.length > 1) missing.push(`--${p}-app <name>: which app to build. Found, likeliest first: ${found.apps.map((x) => `"${x.name}"`).join(', ')}`);
    else if (!found.apps.length && platforms.length) missing.push(`--${p}-run '<command>': builds, installs and opens the app on the device, then exits. ${noApp(p, found)}`);
  }
  if (a.tryBuild === undefined) missing.push('--try-build or --no-try-build: whether to build the app now and see it open. It takes minutes and starts a simulator or emulator');
  return missing;
}

/** The app named with a flag. A name that isn't there stops `init`, with the names that are. */
function pickApp(p: 'ios' | 'android', found: Found, name: string): Found['apps'][number] {
  const app = found.apps.find((x) => x.name === name);
  if (!app) throw new ConfigError(`--${p}-app: no app "${name}". ${found.apps.length ? `Found: ${found.apps.map((x) => `"${x.name}"`).join(', ')}` : noApp(p, found)}`);
  return app;
}

const noApp = (p: 'ios' | 'android', found: Found) => `No ${p === 'ios' ? 'iOS' : 'Android'} app was found in this repo${found.problem ? `: ${found.problem}` : ''}.`;

/** The questions `init` asks. `terminalAsk` asks them; `defaultAsk` takes every default, for `--yes`. */
export interface Ask {
  choose(question: string, options: string[], picked: number): Promise<number>;
  checklist(items: Item[]): Promise<boolean[]>;
  confirm(question: string, yes: boolean): Promise<boolean>;
  /** Something to type in; empty to skip it. */
  text(question: string): Promise<string>;
  /** Lets go of the terminal before an installer or sign-in takes it. */
  pause?(): void;
}

export const defaultAsk: Ask = {
  choose: async (_q, _options, picked) => picked,
  checklist: async (items) => items.map((i) => i.ticked),
  confirm: async (_q, yes) => yes,
  text: async () => '',
};

export function terminalAsk(write: (line: string) => void): Ask {
  // One reader for all the questions, so answers typed ahead are kept. It is closed while an
  // installer or sign-in has the terminal, and opened again for the next question.
  let rl: Interface | undefined;
  let ended = false;
  let pausing = false;
  const queue: string[] = [];
  let waiting: { answer: (line: string) => void; stop: (err: Error) => void } | undefined;
  // Enter takes the default. A closed terminal is no answer at all, least of all a yes.
  const noAnswer = () => new ConfigError('The terminal closed before you answered, so init stopped.');
  const deliver = (line: string) => {
    if (!waiting) return void queue.push(line);
    const w = waiting;
    waiting = undefined;
    w.answer(line);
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
        waiting?.stop(noAnswer());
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
      return Promise.reject(noAnswer());
    }
    return new Promise<string>((answer, stop) => { waiting = { answer, stop }; });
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
    text: question,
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
}

/** The repo's base branch, and whether it has a test script. */
async function readRepo(exec: Exec, repoDir: string): Promise<Repo> {
  const git = async (args: string[]) => {
    const r = await exec('git', args, { cwd: repoDir, timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout.trim() : '';
  };
  const baseBranch = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '') || (await git(['branch', '--show-current'])) || 'main';
  let pkg: { scripts?: Record<string, string> } = {};
  try { pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8')); } catch { /* not a JS project */ }
  return { baseBranch, hasTestScript: !!pkg.scripts?.test };
}

export interface Machine {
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

export async function look(exec: Exec, env: NodeJS.ProcessEnv, mac: boolean, devices: DeviceProvider[], wants: { ios: boolean; android: boolean }): Promise<Machine> {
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
    if (o.mac) items.push({ id: 'git', name: 'git', why: "Apple's command line tools, for branches and commits", show: 'xcode-select --install', command: ['xcode-select', '--install'], ticked: true });
    else manual.push('git: install it with your package manager, for example `sudo apt install git`.');
  }
  if (!m.gh) {
    if (m.brew) items.push({ id: 'gh', name: 'GitHub CLI', why: 'reads issues and opens pull requests', show: 'brew install gh', command: ['brew', 'install', 'gh'], ticked: true });
    else manual.push('GitHub CLI: install it from https://cli.github.com, then run `gridbuild init` again.');
  }
  if (!m.agents[o.provider].installed) {
    if (o.provider === 'claude') {
      const line = 'curl -fsSL https://claude.ai/install.sh | bash';
      items.push({ id: 'claude', name: 'Claude Code', why: 'the AI engineer, on your own account', show: line, command: ['/bin/sh', '-c', line], ticked: true });
    } else if (m.npm) {
      items.push({ id: 'codex', name: 'Codex', why: 'the AI engineer, on your own account', show: 'npm install -g @openai/codex', command: ['npm', 'install', '-g', '@openai/codex'], ticked: true });
    } else if (m.brew) {
      items.push({ id: 'codex', name: 'Codex', why: 'the AI engineer, on your own account', show: 'brew install --cask codex', command: ['brew', 'install', '--cask', 'codex'], ticked: true });
    } else {
      manual.push('Codex: install it from https://developers.openai.com/codex, then run `gridbuild init` again.');
    }
  }
  if (!m.tools.agentDevice && m.npm) {
    items.push({ id: 'agent-device', name: 'agent-device', why: 'lets the AI engineer tap and type through your app on iOS and Android (recommended)', show: 'npm install -g agent-device', command: ['npm', 'install', '-g', 'agent-device'], ticked: true });
  }
  if (o.reactNative && !m.tools.argent && m.npm) {
    items.push({ id: 'argent', name: 'Argent', why: "for React Native: the app's components, console logs and network requests. Has closed parts, and sends usage data unless you run `argent telemetry disable`", show: 'npx argent@latest init --global', command: ['npx', 'argent@latest', 'init', '--global'], ticked: false });
  }
  if (o.ios) {
    if (!m.xcode) manual.push('Xcode: install it from the App Store, open it once, then run `gridbuild init` again.');
    else if (m.ios.some((p) => NO_SIMULATORS.test(p))) items.push({ id: 'ios-simulator', name: 'iOS simulator', why: 'a simulator to film on (a large download)', show: 'xcodebuild -downloadPlatform iOS', command: ['xcodebuild', '-downloadPlatform', 'iOS'], ticked: true });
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
  /** A person is at the terminal, to sign in and to answer installers. */
  interactive: boolean;
  answers?: Answers;
  write: (line: string) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  devices?: DeviceProvider[];
  /** Pass the one `missingAnswers` used, so Gradle is asked once. */
  finder?: AppFinder;
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
}

/** False when a trial build was asked for and the app wasn't seen open. */
export async function setup(o: SetupOptions): Promise<boolean> {
  const { exec, ask, write } = o;
  const a = o.answers ?? {};
  const platform = o.platform ?? process.platform;
  const mac = isMac(platform);
  const repo = await readRepo(exec, o.repoDir);
  const finder = o.finder ?? await appFinder({ exec, repoDir: o.repoDir, write, platform });
  const existing = existsSync(join(o.repoDir, CONFIG_FILE)) ? await loadConfig(o.repoDir, exec) : undefined;
  const { install: _, tryBuild: __, ...forConfig } = a;
  if (existing && Object.values(forConfig).some((v) => v !== undefined)) {
    throw new ConfigError(`${CONFIG_FILE} is already there, and init never changes it. Edit it instead. With it there, init takes only --install, --try-build, --telemetry and --no-telemetry.`);
  }
  write('Gridbuild setup. Nothing is installed or changed until you say so.\n');

  // Which coding agent. Only this one is installed, signed in and used for every step.
  const before = await look(exec, o.env ?? process.env, mac, [], { ios: false, android: false });
  let provider: Provider;
  if (existing) {
    provider = existing.agent.provider;
    write(`Coding agent: ${AGENTS[provider].name}, from your gridbuild.json.`);
  } else if (a.provider) {
    provider = a.provider;
  } else {
    const state = (p: Provider) => (before.agents[p].installed ? (before.agents[p].signedIn ? 'installed, signed in' : 'installed') : 'not installed');
    const likely = before.agents.codex.installed && !before.agents.claude.installed ? 1 : 0;
    provider = (['claude', 'codex'] as const)[await ask.choose('Which coding agent should the AI engineer use? It runs on your own account.', [`Claude Code (${state('claude')})`, `Codex (${state('codex')})`], likely)];
  }

  // Which platforms to film.
  let ios = mac && (a.platforms?.includes('ios') ?? (existing ? !!existing.proof.ios || !existing.proof.android : finder.has.ios || !finder.has.android));
  let android = a.platforms?.includes('android') ?? (existing ? !!existing.proof.android || !existing.proof.ios : finder.has.android || !finder.has.ios);
  if (!mac) write('\nThis machine films Android only: iOS needs a Mac.');
  else if (!existing && !a.platforms) {
    const options = ['iOS and Android', 'iOS only', 'Android only'];
    const choice = await ask.choose('\nWhich devices should it film on?', options, ios && android ? 0 : ios ? 1 : 2);
    ios = choice !== 2;
    android = choice !== 1;
  }

  // Which app, and how to build it.
  const run = { ios: a.iosRun, android: a.androidRun };
  const todo: string[] = [];
  for (const p of ['ios', 'android'] as const) {
    if (existing || run[p] || !(p === 'ios' ? ios : android)) continue;
    const mayRunGradle = p === 'android' && finder.needsGradle
      && (a.tryBuild || await ask.confirm(`\nLet Gradle run now? ${GRADLE_RUNS_CODE[0].toUpperCase()}${GRADLE_RUNS_CODE.slice(1)}. It builds nothing, but can download the packages they need.`, true));
    ask.pause?.(); // so Ctrl-C stops Gradle too
    const found = await finder.find(p, mayRunGradle);
    const wanted = p === 'ios' ? a.iosApp : a.androidApp;
    const name = p === 'ios' ? 'iOS' : 'Android';
    const app = wanted ? pickApp(p, found, wanted)
      : found.apps.length > 1 ? found.apps[await ask.choose(`\nWhich ${name} app should it build?`, found.apps.map((x) => x.name), 0)]
      : found.apps[0];
    if (app) {
      run[p] = app.run;
      write(`\n${name} app: ${app.name}`);
      continue;
    }
    write(`\n${noApp(p, found)}`);
    run[p] = (await ask.text(`The command that builds, installs and opens it on the device, then exits (Enter to skip ${name}): `)) || undefined;
    if (!run[p]) todo.push(`Set "proof.${p}.run" in ${CONFIG_FILE}, or ${p} is not filmed.`);
  }

  // How hard to try when the fix doesn't work on the device.
  let retries = a.retries;
  if (!existing && retries === undefined) {
    const counts = [3, 2, 1, 0];
    retries = counts[await ask.choose('\nWhen the after video shows the fix not working, how many times should the AI engineer try again? Each try costs another fix and video.', ['3 times (recommended)', '2 times', 'Once', "Don't try again"], 0)];
  }

  const devices = o.devices ?? [iosSimulator({ exec, platform, device: existing?.proof.ios?.device }), androidEmulator({ exec, platform, avd: existing?.proof.android?.device })];
  let m = await look(exec, o.env ?? process.env, mac, devices, { ios, android });
  const { items, manual } = offers(m, { mac, provider, ios, reactNative: finder.reactNative });

  let picked: Item[] = [];
  if (items.length) {
    if (!a.install) write('\nGridbuild can install these for you:');
    const ticked = a.install ? items.map((i) => a.install!.includes(i.id)) : await ask.checklist(items);
    picked = items.filter((_i, n) => ticked[n]);
    for (const item of picked) {
      write(`\nInstalling ${item.name}: ${item.show}`);
      ask.pause?.();
      const code = await o.terminal(item.command[0], [...item.command.slice(1), ...(item.id === 'argent' && !o.interactive ? ['--yes', '--no-allowlist'] : [])], { noInput: !o.interactive });
      if (code !== 0) write(`That didn't finish (exit code ${code}). You can run it yourself: ${item.show}`);
      else if (item.command[0] === 'xcode-select') write("Finish Apple's installer window, then run `gridbuild init` again.");
    }
    if (picked.length) m = await look(exec, o.env ?? process.env, mac, devices, { ios, android });
  } else {
    write('\nNothing to install.');
  }

  // Sign-ins need a person at the terminal.
  if (!o.interactive) {
    for (const i of items.filter((x) => x.ticked && !picked.includes(x))) todo.push(`${i.name} is not installed (${i.why}). To install it: \`${i.show}\`, or \`gridbuild init --install ${i.id}\``);
    for (const id of a.install ?? []) if (!items.some((i) => i.id === id)) write(`\n${id}: nothing to install. It is already here, or this machine or repo can't use it.`);
  }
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
  if (!agent.installed && picked.some((i) => i.id === provider)) {
    todo.push(`${AGENTS[provider].name} isn't on your PATH yet: open a new terminal and run \`gridbuild init\` again.`);
  }

  const starter = starterConfig({
    hasTestScript: repo.hasTestScript, baseBranch: a.baseBranch ?? repo.baseBranch,
    ios, android, provider, retries, iosRun: run.ios, androidRun: run.android, test: a.test, deepLink: a.deepLink,
  });
  const config = existing ?? parseConfig(starter, o.repoDir, await repoIdentity(o.repoDir, exec));

  const listLeft = () => {
    const left = [...todo, ...manual];
    if (left.length) write(`\nStill to do:\n${left.map((l) => `  - ${l}`).join('\n')}`);
  };

  // Before the file is written, so it only ever holds a command that failed when you ask for that.
  let proven = true;
  const toTry = devices.filter((d) => config.proof[d.platform] && !d.unsupported);
  if (toTry.length) {
    const question = `\nBuild the app now, to see that it opens? It starts ${toTry.map((d) => `the ${d.name}`).join(' and ')} and can take many minutes.`;
    if (a.tryBuild ?? (!existing && await ask.confirm(question, true))) {
      ask.pause?.();
      const tried = await tryBuilds({ config, exec, devices: toTry, write, signal: o.signal });
      proven = tried.every((t) => t.result === 'opened');
      if (tried.some((t) => t.result === 'failed')) {
        write(existing
          ? `\nKept your ${CONFIG_FILE}. Change its "run" command, then run \`gridbuild init --try-build\` again.`
          : `\n${CONFIG_FILE} was not written. Fix the build and run init again, or add --no-try-build to write it as it is.`);
        listLeft();
        return false;
      }
      for (const t of tried) if (t.result === 'not tried') todo.push(`The ${t.platform === 'ios' ? 'iOS' : 'Android'} build was not tried. Once that is fixed: \`gridbuild init --try-build\``);
    } else if (!existing) {
      todo.push('Nobody has seen the build work yet. To try it: `gridbuild init --try-build`');
    }
  } else if (a.tryBuild) {
    proven = false;
    todo.push('There was no build to try.');
  }
  let kept = !!existing;
  try {
    if (!existing) writeFileSync(join(o.repoDir, CONFIG_FILE), JSON.stringify(starter, null, 2) + '\n', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    kept = true; // someone made one during the trial build
  }
  write(kept ? `\nKept your ${CONFIG_FILE}.` : `\nWrote ${CONFIG_FILE} (coding agent: ${AGENTS[provider].name}).`);

  listLeft();
  write(`
Next:
  1. Check "test" in ${CONFIG_FILE}. Set "deepLink" to open the right screen.
  2. Try one task without touching GitHub: \`gridbuild once <issue number> --dry-run\`.`);
  return proven;
}

/** Saves a --telemetry or --no-telemetry given to init for this machine, and says whether usage counts are on. */
export function settleUsageCounts(o: { answer?: boolean; write: (line: string) => void; env?: NodeJS.ProcessEnv; dir?: string }): void {
  if (o.answer !== undefined) saveAnswer(o.answer, o.dir);
  o.write(`\nAnonymous usage counts: ${telemetryEnabled(false, o.env, o.dir) ? 'on. Turn them off with `gridbuild init --no-telemetry`.' : 'off.'}`);
}
