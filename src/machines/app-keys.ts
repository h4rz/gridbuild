// The private keys an app's build needs, sent to the machines that build it. Gridbuild names the missing ones, and
// you pick a settings file or paste each value without it showing. A value is never part of a command, a file name,
// a log or an error: errors here name the key or the file, and nothing else.
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { closeFile } from '../agent/fence.ts';
import { ConfigError } from '../config.ts';
import { LONGEST_KEY } from '../keychain.ts';
import { isMac } from '../platform.ts';
import { hideKeys, hideValues } from '../redact.ts';
import type { Here } from './here.ts';
import { bold, green, yellow, type Screen } from './screen.ts';
import { plain } from './ssh.ts';

/** The only settings Gridbuild can tell are missing, so the only ones it takes. Neither PATH nor a GitHub token can pass for one. */
export const KEY_NAME = /^EXPO_PUBLIC_[A-Za-z0-9_]{1,100}$/;
/** Shorter ones can't be hidden in a log without hiding half the log. */
const SHORTEST = 6;
const LARGEST_FILE = 1024 * 1024;

const SIGNING_FILE = /^\.(p8|p12|pfx|jks|keystore|mobileprovision|provisionprofile)$/i;
const SIGNING = 'Gridbuild never takes signing files or service accounts: whoever has one can publish apps or open your accounts.';

/** A private key or a service account, also when it is packed as base64. */
function forSigning(text: string): boolean {
  const packed = /^[A-Za-z0-9+/_\s-]{40,}=*\s*$/.test(text) ? Buffer.from(text, 'base64').toString('utf8') : '';
  return [text, packed].some((t) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t) || /\\?"type\\?"\s*:\s*\\?"service_account\\?"/.test(t));
}

/** Why this value can't be sent, without saying what it is. */
export function keyProblem(name: string, value: unknown): string | undefined {
  if (!KEY_NAME.test(name)) return 'That isn\'t the name of an app setting Gridbuild can send.';
  if (typeof value !== 'string' || !value.trim()) return `${name} is empty.`;
  if (forSigning(value)) return `${name} holds a signing key or a service account. ${SIGNING}`;
  if (/\p{Cc}/u.test(value)) return `${name} has more than one line, or characters no key has.`;
  if (value.trim().length < SHORTEST) return `${name} is too short: a key has at least ${SHORTEST} characters. Gridbuild couldn't hide a shorter one in its logs.`;
  if (value.length > LONGEST_KEY) return `${name} is too long for a key.`;
  return undefined;
}

/** Reads the settings called `names`, and nothing else, from a file such as .env. */
export async function readKeysFile(path: string, names: string[], from = process.cwd(), repo = ''): Promise<Record<string, string>> {
  const file = resolve(from, path.trim().replace(/^~(?=\/|$)/, homedir()));
  const shown = plain(file);
  // Also behind a link with another name.
  const real = await realpath(file).catch(() => { throw new ConfigError(`There is no file ${shown}.`); });
  if ([file, real].some((f) => SIGNING_FILE.test(extname(f)))) throw new ConfigError(`${shown} is a signing file. ${SIGNING}`);
  let text: string;
  try {
    const f = await open(real, 'r');
    try {
      const s = await f.stat();
      if (!s.isFile() || s.size > LARGEST_FILE) throw new Error();
      text = await f.readFile('utf8');
    } finally { await f.close(); }
  } catch { throw new ConfigError(`${shown} can't be read as a settings file.`); }
  // JSON isn't a settings file, and a service account is JSON.
  if (/^\s*\{/.test(text) || text.includes('\0') || /^\s*-----BEGIN /.test(text)) throw new ConfigError(`${shown} isn't a settings file with a NAME=value on each line. ${SIGNING}`);
  let all: NodeJS.Dict<string>;
  // What Node says about a file it can't read may quote it.
  try { all = parseEnv(text); } catch { throw new ConfigError(`${shown} isn't a settings file with a NAME=value on each line.`); }
  const found = Object.fromEntries(names.filter((n) => all[n]).map((n) => [n, all[n]!]));
  // Also the ones nobody asked for: they are keys all the same.
  hideValues(Object.entries(all).flatMap(([n, v]) => (KEY_NAME.test(n) && v ? [v] : [])), repo);
  if (isMac() && Object.keys(found).length) closeFile(real);
  for (const [name, value] of Object.entries(found)) {
    const problem = keyProblem(name, value);
    if (problem) throw new ConfigError(problem);
  }
  return found;
}

/** Said before any key is taken. */
export const RISK = 'Use test keys, not live ones. Gridbuild keeps them away from the AI engineer, but the code it writes runs inside your app and its build, so bad code could still read them.';

export interface SendKeys {
  screen: Screen;
  /** A person is at the terminal. If not, only `file` sends anything. */
  interactive: boolean;
  write: (line: string) => void;
  /** "owner/name": the keys are for this app only. */
  repo: string;
  /** Each machine, with the names of the settings the app's build there won't have. */
  machines: { name: string; here: Here; missing: string[]; /** Not one the command was for, so without a terminal it gets nothing. */ bystander?: boolean }[];
  /** A settings file named as an option: without a terminal, that is the yes. */
  file?: string;
  /** Where a path you type starts. */
  dir: string;
}

/** Shows what is missing, gets the values, and sends each machine its own after a yes for it. Returns what is left to do. */
export async function sendAppKeys(o: SendKeys): Promise<string[]> {
  const { screen, write, repo } = o;
  const short = o.machines.filter((m) => m.missing.length);
  if (!short.length) return [];
  write(`\n${bold(`Keys ${repo} needs`)}\n${short.map((m) => `  ${m.name}: ${m.missing.join(', ')}`).join('\n')}`);
  const todo = (ms: typeof short) => ms.map((m) => `${m.name}: builds of ${repo} there won't have ${m.missing.join(', ')}.`);
  const names = [...new Set(short.flatMap((m) => m.missing))].sort();
  if (!o.interactive && !o.file) return todo(short);

  write(`\n${yellow('!')} ${RISK}`);
  const values = o.file ? await readKeysFile(o.file, names, o.dir, o.repo) : await askValues(o, names);
  const given = Object.keys(values);
  if (o.file && !given.length) throw new ConfigError(`${plain(o.file)} has none of them. Nothing was sent.`);

  const left: string[] = [];
  for (const m of short) {
    const mine = m.missing.filter((n) => given.includes(n));
    let sent: string[] = [];
    if (mine.length && (o.interactive ? await screen.confirm(`Send ${mine.join(', ')} to ${m.name}, for ${repo} only?`, false) : !m.bystander)) {
      try {
        await m.here('takeKeys', { repo, keys: Object.fromEntries(mine.map((n) => [n, values[n]])) });
        sent = mine;
        write(`${green('✓')} ${m.name} has ${mine.join(', ')}.`);
      } catch (err) {
        left.push(`${m.name} didn't take the keys: ${hideKeys(err instanceof Error ? err.message : String(err))}`);
        continue;
      }
    }
    const still = m.missing.filter((n) => !sent.includes(n));
    if (still.length) left.push(...todo([{ ...m, missing: still }]));
  }
  return left;
}

async function askValues(o: SendKeys, names: string[]): Promise<Record<string, string>> {
  const { screen, write } = o;
  for (;;) {
    const how = await screen.choose('\nHow do you want to give them?', ['Pick a settings file, such as .env', 'Paste each one (it won\'t show)', 'Skip this'], 2);
    if (how === 2) return {};
    if (how === 0) {
      const path = await screen.text('Path of the file: ');
      if (!path) continue;
      try {
        const found = await readKeysFile(path, names, o.dir, o.repo);
        const absent = names.filter((n) => !found[n]);
        if (absent.length) write(yellow(`Not in that file: ${absent.join(', ')}`));
        if (absent.length < names.length) return found;
      } catch (err) { write(yellow((err as Error).message)); }
      continue;
    }
    const values: Record<string, string> = {};
    for (const name of names) {
      for (;;) {
        const value = (await screen.secret(`${name} (hidden, Enter skips it): `)).trim();
        if (!value) break;
        hideValues([value], o.repo);
        const problem = keyProblem(name, value);
        if (!problem) { values[name] = value; break; }
        write(yellow(problem));
      }
    }
    return values;
  }
}
