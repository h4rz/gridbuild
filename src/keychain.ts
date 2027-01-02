// Where an app's keys are kept on a Mac: encrypted, in a keychain file of Gridbuild's own. Its random password is
// in your login keychain, so there is none to type, and nothing opens while the Mac is locked out of it (over SSH).
//
// What was tried, and why it is built like this:
// - A value in `security`'s arguments shows in the process list. So every command goes through `security -i`, which
//   reads them from standard input. It hangs on a line over 4 KB, so a value has a length limit.
// - Anything that runs as you can ask `security` for an item `security` made. So the file is one the AI engineer's
//   processes can't open (see agent/fence.ts): without the file, the password alone is no use.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, gridbuildHome } from './config.ts';
import type { Exec } from './exec.ts';
import { hideValues } from './redact.ts';

/** Nothing of the AI engineer's may read this folder. */
export const keysDir = () => join(gridbuildHome(), 'keys');
export const keychainFile = () => join(keysDir(), 'app-keys.keychain-db');
const loginKeychain = () => join(homedir(), 'Library', 'Keychains', 'login.keychain-db');

const SERVICE = 'Gridbuild app keys';
const LOCKED = 'This Mac\'s Keychain is locked. Log in on its own screen, and start Gridbuild there, not over SSH.';
/** In characters, so a command stays under the 4 KB `security -i` can read. */
export const LONGEST_KEY = 1000;

/** For a line of `security -i`. Names and paths only: a value goes in as hex. */
function quoted(text: string): string {
  if (/["\\\n\r]/.test(text)) throw new ConfigError('The Keychain can\'t take that name.');
  return `"${text}"`;
}

async function security(exec: Exec, lines: string[]): Promise<{ stdout: string; failed: boolean; locked: boolean; gone: boolean }> {
  // A locked keychain asks for its password on the screen, which no one may be at.
  const r = await exec('security', ['-i'], { input: lines.map((l) => `${l}\n`).join(''), timeoutMs: 20_000 });
  return { stdout: r.stdout, gone: /could not be found|-25300/i.test(r.stderr), failed: r.code !== 0 || r.stderr.trim() !== '', locked: r.timedOut || /interaction is not allowed|-25308|obtain authorization|-60008|is locked/i.test(r.stderr) };
}

const find = (account: string, file: string) => `find-generic-password -s ${quoted(SERVICE)} -a ${quoted(account)} -w ${quoted(file)}`;
const add = (account: string, text: string, file: string) => `add-generic-password -U -s ${quoted(SERVICE)} -a ${quoted(account)} -X ${Buffer.from(Buffer.from(text).toString('base64')).toString('hex')} ${quoted(file)}`;
const decode = (stdout: string) => Buffer.from(stdout.trim(), 'base64').toString('utf8');

/** Opens Gridbuild's keychain, and makes it the first time. */
async function open(exec: Exec): Promise<void> {
  const file = keychainFile();
  const known = await security(exec, [find('password', loginKeychain())]);
  if (known.locked) throw new ConfigError(LOCKED);
  if (known.failed && !known.gone) throw new ConfigError('The Keychain didn\'t answer. Try again.');
  let password = known.failed ? '' : decode(known.stdout);
  if (!password) {
    if (existsSync(file)) throw new ConfigError(`The password of ${file} is gone from your login keychain, so the keys in it can't be read. Delete that file and add the keys again.`);
    await mkdir(keysDir(), { recursive: true, mode: 0o700 });
    await chmod(keysDir(), 0o700);
    password = randomBytes(32).toString('hex');
    hideValues([password]);
    if ((await security(exec, [add('password', password, loginKeychain())])).locked) throw new ConfigError(LOCKED);
    const saved = await security(exec, [find('password', loginKeychain())]);
    if (saved.locked) throw new ConfigError(LOCKED);
    if (decode(saved.stdout) !== password) throw new ConfigError('The Keychain didn\'t save Gridbuild\'s password.');
  }
  hideValues([password]);
  if (!existsSync(file)) {
    await security(exec, [`create-keychain -p ${quoted(password)} ${quoted(file)}`]);
    if (!existsSync(file)) throw new ConfigError('The Keychain couldn\'t make a file for the keys.');
    await chmod(file, 0o600);
  }
  // Locks again on its own after a minute, and when the Mac sleeps.
  const opened = await security(exec, [`unlock-keychain -p ${quoted(password)} ${quoted(file)}`, `set-keychain-settings -l -u -t 60 ${quoted(file)}`]);
  if (opened.failed) throw new ConfigError(`${file} didn't open. If it is damaged, delete it and add the keys again.`);
}

const account = (repo: string, name: string) => `${repo.toLowerCase()} ${name}`;

/** Throws when one couldn't be read back. */
export async function saveToKeychain(exec: Exec, repo: string, keys: Record<string, string>): Promise<void> {
  hideValues(Object.values(keys), repo);
  await open(exec);
  for (const [name, value] of Object.entries(keys)) await security(exec, [add(account(repo, name), value, keychainFile())]);
  const saved = await readKeychain(exec, repo, Object.keys(keys));
  const lost = Object.keys(keys).filter((n) => saved[n] !== keys[n]);
  if (lost.length) throw new ConfigError(`The Keychain didn't save ${lost.join(', ')}.`);
}

/** Every value read is hidden from then on. One that is gone is left out. */
export async function readKeychain(exec: Exec, repo: string, names: string[]): Promise<Record<string, string>> {
  if (!names.length || !existsSync(keychainFile())) return {};
  await open(exec);
  const found: Record<string, string> = {};
  for (const name of names) {
    const r = await security(exec, [find(account(repo, name), keychainFile())]);
    if (r.gone) continue;
    const value = r.failed ? '' : decode(r.stdout);
    // No answer isn't the same as no key.
    if (!value) throw new ConfigError(r.locked ? LOCKED : `The Keychain didn't answer about ${name}. Try again.`);
    hideValues([value], repo);
    found[name] = value;
  }
  return found;
}

export async function removeFromKeychain(exec: Exec, repo: string, names: string[]): Promise<void> {
  if (!names.length || !existsSync(keychainFile())) return;
  await open(exec);
  for (const name of names) await security(exec, [`delete-generic-password -s ${quoted(SERVICE)} -a ${quoted(account(repo, name))} ${quoted(keychainFile())}`]);
  const still = Object.keys(await readKeychain(exec, repo, names));
  if (still.length) throw new ConfigError(`The Keychain still has ${still.join(', ')}.`);
}
