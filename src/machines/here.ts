// What `gridbuild machines add` asks of each machine: look at itself, keep the shared settings, let a helper's key
// in, and build the app. On another machine it arrives as `gridbuild machines here <action>` over SSH, with the
// question on stdin and one line back on stdout; on this one it's a plain call. Both run the same code.
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, realpath, statfs, writeFile } from 'node:fs/promises';
import { homedir, hostname, totalmem, userInfo } from 'node:os';
import { join } from 'node:path';
import { dropAllKeys, dropKeys, keepKeys, keysRepo, savedKeys } from '../app-keys.ts';
import { CONFIG_FILE, ConfigError, gridbuildHome, loadConfig, parseConfig, repoIdentity } from '../config.ts';
import { androidEmulator } from '../devices/android.ts';
import { iosSimulator } from '../devices/ios.ts';
import { firstLine, type Exec } from '../exec.ts';
import { NAME, parseFleet, readFleet, REPO, writeFleet, type Fleet } from '../fleet.ts';
import { IOS_NEEDS_MAC, isMac } from '../platform.ts';
import { hideKeys, hideKeysInState, hideValues } from '../redact.ts';
import { look } from '../setup.ts';
import { missingFromJobs, tryApp, type Tried } from '../trial.ts';
import type { DeviceProvider } from '../types.ts';
import { KEY_NAME, keyProblem } from './app-keys.ts';
import { inLoginSession } from './session.ts';
import { checkKeys, keyFile, lookUp, plain, quote, sshToMachineInCharge, trust, writeWhole } from './ssh.ts';

/** `none`: missing, and that may be fine. */
export interface Finding {
  state: 'ok' | 'fix' | 'none';
  /** A few words, for the table. */
  text: string;
  /** What to do about it. */
  fix?: string;
}

export const PARTS = ['ios', 'android', 'memory', 'disk', 'github', 'claude', 'codex'] as const;
export type Checked = Record<(typeof PARTS)[number], Finding> & { laptop: boolean };

export interface PublicKey { type: string; key: string }

interface Actions {
  check: [Record<string, never>, Checked];
  /** This machine's own Gridbuild key, made when there is none, and the host keys it shows over SSH. */
  keys: [Record<string, never>, { own: PublicKey; host: PublicKey[]; user: string }];
  /** Only these helpers' keys may ask this machine for Gridbuild's work from now on, and the ones it has of `keep`. */
  allow: [{ helpers: { name: string; key: PublicKey }[]; keep?: string[] }, true];
  /** This machine's copy of the shared settings, and the host keys of the machine in charge. */
  save: [{ fleet: Fleet; trust?: { lookup: string; keys: PublicKey[] } }, true];
  /** Another machine is out of the team: forget it, and its key. */
  leave: [{ name: string }, true];
  /** Whether this machine reaches the one in charge with its own key. */
  hello: [Record<string, never>, { ok: boolean; why?: string }];
  /** Builds and opens the app. `config`: the gridbuild.json to use when the repo has none in git. */
  build: [App, Tried[]];
  /** The names of the settings the app's build here won't have. Never a value. */
  missingKeys: [App, string[]];
  /** The app's keys, for this machine to keep. */
  takeKeys: [{ repo: string; keys: Record<string, string> }, true];
  /** Deletes the keys of one app, or of all of them. Returns how many there were. */
  dropKeys: [{ repo?: string }, number];
}
interface App { repo: string; config: unknown; dir?: string }
export type Action = keyof Actions;
/** Asks one machine. */
export type Here = <A extends Action>(action: A, body: Actions[A][0], timeoutMs?: number) => Promise<Actions[A][1]>;

const VERSION = 2;
/** Starts the reply's line: a shell's startup files may print lines of their own before it. */
const MARK = 'gridbuild-here ';
/** These need the Keychain or a screen. */
const NEEDS_LOGIN: Action[] = ['check', 'build', 'missingKeys', 'takeKeys', 'dropKeys'];
const HOUR = 3600_000;

const GB = 1024 ** 3;
/** One build of an app for iOS and Android, with its simulator and emulator, wants about this much. */
const DISK_GB = 20;
const MEMORY_GB = 8;

export interface HereDeps {
  exec: Exec;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  devices?: DeviceProvider[];
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
  /** How to run this Gridbuild again: Node and the script. */
  self?: string[];
  authorizedKeys?: string;
  hostKeysDir?: string;
  /** Stands in for this Mac's Keychain. */
  keepKeys?: (repo: string, keys: Record<string, string>) => Promise<void>;
}

/** Node and Gridbuild as your PATH names them, which stays right after an update. */
export async function selfCommand(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  let node = process.execPath;
  for (const dir of (env.PATH ?? '').split(':')) {
    if (dir.startsWith('/') && (await realpath(join(dir, 'node')).catch(() => '')) === (await realpath(process.execPath))) { node = join(dir, 'node'); break; }
  }
  return [node, process.argv[1]];
}

export function thisMachine(d: HereDeps): Here {
  const env = d.env ?? process.env;
  return (async (action: Action, body: any, timeoutMs = 120_000) => {
    // Signed in to this Mac over SSH: the work goes to its login session, where the Keychain is open.
    if (isMac(d.platform) && env.SSH_CONNECTION && NEEDS_LOGIN.includes(action)) {
      const r = await inLoginSession(d.exec, [...(d.self ?? await selfCommand(env)), 'machines', 'here', action], ask(body), { timeoutMs, env });
      return unpack(r.stdout, r.timedOut ? 'it took too long' : firstLine(r.stderr) || 'it sent no reply');
    }
    return act(d, action, body);
  }) as Here;
}

const ask = (body: unknown) => JSON.stringify({ v: VERSION, body });

function unpack(output: string, otherwise: string): unknown {
  const line = output.split('\n').findLast((l) => l.startsWith(MARK));
  if (!line) throw new Error(hideKeys(plain(otherwise)));
  let r: { v: number; ok: boolean; value?: unknown; error?: string };
  // Safe to print from here on, whatever it sent.
  try { r = JSON.parse(line.slice(MARK.length), (_key, value) => (typeof value === 'string' ? hideKeys(plain(value)) : value)); } catch { throw new Error(UNREADABLE); }
  if (r.v !== VERSION) throw new ConfigError(OLD);
  if (!r.ok) throw new ConfigError(String(r.error));
  return r.value;
}

const UNREADABLE = 'Its reply makes no sense';
const text = (v: any) => typeof v === 'string';
const isKey = (k: any) => text(k?.type) && text(k?.key);
/** What setup reads from a reply. The rest of these actions reply only that they are done. */
const SHAPES: Partial<Record<Action, (v: any) => boolean>> = {
  check: (v) => PARTS.every((p) => ['ok', 'fix', 'none'].includes(v?.[p]?.state) && text(v[p].text) && (v[p].fix === undefined || text(v[p].fix))),
  keys: (v) => isKey(v?.own) && Array.isArray(v.host) && v.host.every(isKey) && text(v.user),
  dropKeys: (v) => Number.isInteger(v),
  hello: (v) => typeof v?.ok === 'boolean' && (v.why === undefined || text(v.why)),
  missingKeys: (v) => Array.isArray(v) && v.every((n) => text(n) && KEY_NAME.test(n)),
  build: (v) => Array.isArray(v) && v.every((t) => ['ios', 'android'].includes(t?.platform) && ['opened', 'failed', 'not tried'].includes(t.result) && text(t.detail)),
};

const OLD = 'It has another version of Gridbuild. Update both machines.';

/** `gridbuild machines here <action>`: the reply to print. */
export async function answerHere(here: Here, action: string, input: string): Promise<string> {
  const reply = (r: object) => `${MARK}${JSON.stringify({ v: VERSION, ...r })}`;
  let m: { v?: number; body?: any };
  // What Node says about a question it can't read quotes it, and there may be a key in it.
  try { m = JSON.parse(input); } catch { return reply({ ok: false, error: 'The question makes no sense' }); }
  try {
    if (m.v !== VERSION) throw new ConfigError(OLD);
    const value = await here(action as Action, m.body, HOUR * 2);
    // These two are names and SSH keys only, and have to arrive as they are.
    return reply({ ok: true, value: ['missingKeys', 'keys'].includes(action) ? value : hideKeysInState(value) });
  } catch (err) {
    return reply({ ok: false, error: hideKeys((err as Error).message) });
  }
}

/** Finds what your shell has on its PATH: a command over SSH gets almost none of it. */
const YOUR_SHELL = `for o in -lc -ilc; do
  e=$("\${SHELL:-/bin/sh}" $o /usr/bin/env </dev/null 2>/dev/null)
  for v in PATH ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME DEVELOPER_DIR; do
    x=$(printf "%s\\n" "$e" | sed -n "s/^$v=//p" | tail -n 1); [ -n "$x" ] && export "$v=$x"
  done
  command -v gridbuild >/dev/null && break
done
`;
export const MISSING = 'gridbuild-is-missing';
export const INSTALL = 'npm install -g --install-links --allow-git=all github:h4rz/gridbuild';

type Run = (script: string, o?: { input?: string; timeoutMs?: number }) => ReturnType<Exec>;

/** Another machine, through a connection from `connect`. */
export function overSsh(run: Run): Here {
  return (async (action: Action, body: unknown, timeoutMs = 120_000) => {
    const r = await run(`${YOUR_SHELL}command -v gridbuild >/dev/null || { echo ${MISSING}; exit 0; }\nexec gridbuild machines here ${quote(action)}`, { input: ask(body), timeoutMs });
    const value = unpack(r.stdout, r.timedOut ? 'it took too long to answer' : firstLine(r.stderr) || 'it sent no reply');
    if (SHAPES[action]?.(value) === false) throw new Error(UNREADABLE);
    return value;
  }) as Here;
}

/** Whether a machine has a Gridbuild that can answer: `yes`, `no`, or `old`. */
export async function hasGridbuild(run: Run): Promise<'yes' | 'no' | 'old'> {
  const r = await run(`${YOUR_SHELL}command -v gridbuild >/dev/null || { echo ${MISSING}; exit 0; }\nexec gridbuild machines here version`, { input: ask({}), timeoutMs: 60_000 });
  if (r.stdout.includes(MISSING)) return 'no';
  try { return unpack(r.stdout, '') === VERSION ? 'yes' : 'old'; } catch { if (r.code === 255 || r.timedOut) throw new Error(plain(firstLine(r.stderr)) || 'it stopped answering'); return 'old'; }
}

export async function install(run: Run): Promise<string | undefined> {
  const r = await run(`${YOUR_SHELL}command -v npm >/dev/null || { echo "Node.js isn't there. Install Node 24.2 or newer first." >&2; exit 1; }\n${INSTALL}`, { timeoutMs: 15 * 60_000 });
  return r.code === 0 ? undefined : plain(r.stderr.trim().split('\n').filter((l) => !/^npm (warn|notice)/i.test(l)).slice(0, 3).join(' ')) || 'npm failed';
}

async function act(d: HereDeps, action: string, body: any): Promise<unknown> {
  switch (action) {
    case 'version': return VERSION;
    case 'check': return check(d);
    case 'keys': return keys(d);
    case 'allow': return allow(d, body.helpers, body.keep ?? []);
    case 'save': {
      const fleet = parseFleet(body.fleet);
      if (body.trust) {
        const [lookup, keys] = [host(body.trust.lookup), body.trust.keys.map(publicKey)];
        // This machine's own SSH may know it already, by another key.
        await checkKeys(d.exec, await lookUp(d.exec, fleet.inChargeAt!), keys, lookup);
        await trust(lookup, keys);
      }
      await writeFleet(fleet);
      return true;
    }
    case 'leave': {
      const fleet = await readFleet();
      await writeKeys(d, (lines) => lines.filter((l) => !l.endsWith(` ${TAG}${body.name}`)));
      if (fleet.inCharge !== body.name) await writeFleet({ ...fleet, machines: fleet.machines.filter((m) => m.name !== body.name || m.name === fleet.thisMachine) });
      return true;
    }
    case 'hello': return hello(d.exec);
    case 'build': return build(d, body);
    case 'missingKeys': {
      // Only a question, so it writes no settings: the ones sent along are used from memory.
      const dir = await copyOf(d, body);
      const config = body.dir || await inGit(d, dir) ? await loadConfig(dir, d.exec) : parseConfig(body.config, dir, await repoIdentity(dir, d.exec));
      const repo = await keysRepo(d.exec, config.repoDir);
      const has = repo ? savedKeys(repo) : [];
      return (await missingFromJobs(d.exec, config)).filter((n) => KEY_NAME.test(n) && !has.includes(n));
    }
    case 'takeKeys': return takeKeys(d, body);
    case 'dropKeys':
      if (body.repo !== undefined && !REPO.test(body.repo)) throw new ConfigError('Not a valid repo name');
      return body.repo === undefined ? dropAllKeys(d.exec) : (await dropKeys(d.exec, body.repo)).length;
    default: throw new ConfigError(OLD);
  }
}

async function isLaptop(exec: Exec, mac: boolean): Promise<boolean> {
  if (mac) return (await exec('pmset', ['-g', 'batt'], { timeoutMs: 10_000 })).stdout.includes('InternalBattery');
  try { return readdirSync('/sys/class/power_supply').some((n) => n.startsWith('BAT')); } catch { return false; }
}

async function check(d: HereDeps): Promise<Checked> {
  const mac = isMac(d.platform);
  const devices = d.devices ?? [iosSimulator({ exec: d.exec, platform: d.platform }), androidEmulator({ exec: d.exec, platform: d.platform })];
  const [m, laptop, disk] = await Promise.all([
    look(d.exec, d.env ?? process.env, mac, devices, { ios: mac, android: true }), isLaptop(d.exec, mac), statfs(homedir()),
  ]);
  const device = (problems: string[], short: [RegExp, string][]): Finding =>
    problems.length ? { state: 'fix', text: short.find(([re]) => re.test(problems.join(' ')))?.[1] ?? 'not ready', fix: problems.join(' ') } : { state: 'ok', text: 'ready' };
  const room = (have: number, need: number, fix: string): Finding => (have >= need ? { state: 'ok', text: `${have} GB` } : { state: 'fix', text: `${have} GB`, fix });
  const signIn = (a: { installed: boolean; signedIn: boolean }, name: string, command: string, get: string): Finding =>
    a.signedIn ? { state: 'ok', text: 'signed in' }
      : a.installed ? { state: 'fix', text: 'signed out', fix: `Sign in to ${name}: \`${command}\`` } : { state: 'none', text: 'not installed', fix: get };
  const free = Math.floor((disk.bavail * disk.bsize) / GB);
  const memory = Math.round(totalmem() / GB);
  const github = signIn({ installed: m.gh, signedIn: m.ghSignedIn }, 'GitHub', 'gh auth login', 'Install the GitHub CLI from https://cli.github.com, then run `gh auth login`.');
  return {
    laptop,
    ios: !mac ? { state: 'none', text: 'needs a Mac', fix: IOS_NEEDS_MAC }
      : !m.xcode ? { state: 'fix', text: 'no Xcode', fix: 'Install Xcode from the App Store and open it once.' } : device(m.ios, [[/No iOS simulators/, 'no simulator']]),
    android: device(m.android, [[/adb is not installed/, 'no Android tools'], [/No Android virtual/, 'no emulator'], [/kvm/, 'too slow']]),
    memory: room(memory, MEMORY_GB, `${memory} GB of memory is little for a build with a simulator. Expect it to be slow.`),
    disk: room(free, DISK_GB, `Free up some disk space: a build with its simulator and emulator wants about ${DISK_GB} GB.`),
    github: github.state === 'none' ? { ...github, state: 'fix' } : github,
    claude: signIn(m.agents.claude, 'Claude Code', 'claude auth login', 'Install Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`, then `claude auth login`.'),
    codex: signIn(m.agents.codex, 'Codex', 'codex login', 'Install Codex: `npm install -g @openai/codex`, then `codex login`.'),
  };
}

function publicKey(k: PublicKey): PublicKey {
  if (!/^(ssh|ecdsa)-[a-z0-9-]+$/.test(k?.type) || !/^[A-Za-z0-9+/]+=*$/.test(k?.key)) throw new ConfigError('Not a valid public key');
  return { type: k.type, key: k.key };
}
const host = (lookup: unknown): string => {
  if (typeof lookup !== 'string' || !/^(\[[\w.-]+\]:\d+|[\w.-]+)$/.test(lookup)) throw new ConfigError('Not a valid host name');
  return lookup;
};
const parseKey = (line: string): PublicKey => { const [type, key] = line.trim().split(/\s+/); return publicKey({ type, key }); };

async function keys(d: HereDeps) {
  if (!existsSync(keyFile())) {
    await mkdir(gridbuildHome(), { recursive: true });
    const r = await d.exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'gridbuild', '-f', keyFile()], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`ssh-keygen failed: ${firstLine(r.stderr)}`);
  }
  const dir = d.hostKeysDir ?? '/etc/ssh';
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^ssh_host_(ed25519|ecdsa|rsa)_key\.pub$/.test(f)) : [];
  return {
    own: parseKey(await readFile(`${keyFile()}.pub`, 'utf8')),
    host: await Promise.all(files.map(async (f) => parseKey(await readFile(join(dir, f), 'utf8')))),
    user: userInfo().username,
  };
}

/** Ends each line Gridbuild adds to authorized_keys, so it finds only its own again. */
const TAG = 'gridbuild-helper:';

async function allow(d: HereDeps, helpers: { name: string; key: PublicKey }[], keep: string[]): Promise<true> {
  const self = d.self ?? await selfCommand(d.env);
  const lines = helpers.map(({ name, key }) => {
    if (!NAME.test(name)) throw new ConfigError('Not a valid machine name');
    const command = `${self.map(quote).join(' ')} machines answer ${name}`;
    const k = publicKey(key);
    // `restrict`: no shell, no forwarding, no terminal. `command`: whatever it asks for, only this runs.
    return `restrict,command="${command.replace(/"/g, '\\"')}" ${k.type} ${k.key} ${TAG}${name}`;
  });
  await writeKeys(d, (ours) => [...ours.filter((l) => keep.some((name) => l.endsWith(` ${TAG}${name}`))), ...lines]);
  return true;
}

/** Changes only the lines Gridbuild added. */
async function writeKeys(d: HereDeps, change: (ours: string[]) => string[]): Promise<void> {
  let file = d.authorizedKeys ?? join(homedir(), '.ssh', 'authorized_keys');
  file = await realpath(file).catch(() => file);
  const before = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return ''; throw err; });
  const ours = (l: string) => l.startsWith('restrict,command="') && l.includes(` ${TAG}`);
  const others = before.split('\n').filter((l) => !ours(l));
  while (others.at(-1) === '') others.pop();
  const after = [...others, ...change(before.split('\n').filter(ours))].map((l) => `${l}\n`).join('');
  if (after.trimEnd() !== before.trimEnd()) await writeWhole(file, after);
}

export const HELLO = 'gridbuild-hello';

/** `gridbuild machines answer <name>`, the only command a helper's key can run: it says who asked. */
export async function answerHelper(name: string): Promise<string> {
  const fleet = await readFleet();
  if (fleet.inCharge !== fleet.thisMachine || !fleet.machines.some((m) => m.name === name)) throw new ConfigError(`This machine doesn't know a helper called ${plain(name)}`);
  return `${HELLO} ${name}`;
}

async function hello(exec: Exec): Promise<{ ok: boolean; why?: string }> {
  const fleet = await readFleet();
  const to = sshToMachineInCharge(fleet);
  if (!to) return { ok: true };
  const r = await exec('ssh', [...to.args, '--', to.host, 'hello'], { timeoutMs: 40_000 });
  return r.stdout.split('\n').includes(`${HELLO} ${fleet.thisMachine}`) ? { ok: true } : { ok: false, why: plain(r.stderr.trim().split('\n').at(-1) ?? '') || 'no answer' };
}

async function takeKeys(d: HereDeps, o: { repo: string; keys: Record<string, string> }): Promise<true> {
  const keys = Object.entries(o.keys && typeof o.keys === 'object' ? o.keys : {});
  // Before anything can go wrong with them.
  hideValues(keys.map(([, value]) => value).filter((v) => typeof v === 'string'), REPO.test(o.repo) ? o.repo : '');
  if (!REPO.test(o.repo)) throw new ConfigError('Not a valid repo name');
  const problem = keys.length ? keys.map(([name, value]) => keyProblem(name, value)).find(Boolean) : 'No keys were sent.';
  if (problem) throw new ConfigError(problem);
  await (d.keepKeys ?? ((repo, all) => keepKeys(d.exec, repo, all, d.platform)))(o.repo, Object.fromEntries(keys));
  return true;
}

/** This machine's copy of the app's repo. */
async function copyOf(d: HereDeps, o: App): Promise<string> {
  if (!REPO.test(o.repo)) throw new ConfigError('Not a valid repo name');
  let dir = o.dir;
  if (!dir) {
    dir = join(gridbuildHome(), 'repos', ...o.repo.split('/'));
    if (!existsSync(join(dir, '.git'))) {
      const r = await d.exec('gh', ['repo', 'clone', o.repo, dir], { timeoutMs: 20 * 60_000 });
      if (r.code !== 0) throw new Error(`Couldn't get a copy of ${o.repo}: ${firstLine(r.stderr)}`);
    }
  }
  return dir;
}
const inGit = async (d: HereDeps, dir: string) => (await d.exec('git', ['ls-files', '--error-unmatch', CONFIG_FILE], { cwd: dir, timeoutMs: 15_000 })).code === 0;

async function build(d: HereDeps, o: App): Promise<Tried[]> {
  const dir = await copyOf(d, o);
  if (!o.dir && !(await inGit(d, dir))) await writeFile(join(dir, CONFIG_FILE), JSON.stringify(o.config, null, 2) + '\n');
  const config = await loadConfig(dir, d.exec);
  // Keys go by where a copy came from. One that can't be told would be built without them, and "opened" would say nothing about them.
  if (savedKeys(o.repo).length && (await keysRepo(d.exec, dir))?.toLowerCase() !== o.repo.toLowerCase()) {
    throw new ConfigError(`The copy of ${o.repo} in ${dir} has another address as its origin, so it can't be built with the app's keys. Set it there: \`git remote set-url origin https://github.com/${o.repo}.git\`.`);
  }
  const devices = d.devices ?? [
    iosSimulator({ exec: d.exec, platform: d.platform, device: config.proof.ios?.device }), androidEmulator({ exec: d.exec, platform: d.platform, avd: config.proof.android?.device }),
  ];
  const tried = await tryApp({ config, exec: d.exec, devices: devices.filter((x) => !x.unsupported), write: () => {}, signal: d.signal });
  if (!tried.length) throw new ConfigError(`${CONFIG_FILE} names no device that works on this machine.`);
  return tried.map((t) => ({ ...t, detail: firstLine(t.detail) }));
}

/** A name for this machine, from its own. */
export function ownName(name = hostname()): string {
  return name.split('.')[0].replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 63) || 'this-machine';
}
