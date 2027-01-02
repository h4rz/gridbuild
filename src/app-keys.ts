// Which app has which keys on this machine, and whether the app opened here with them. Names and dates only: the
// values are in the Keychain (see keychain.ts). A job gets its app's keys only when people with write access wrote it.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fenceHolds, openFiles } from './agent/fence.ts';
import { ConfigError, type Config } from './config.ts';
import type { Exec } from './exec.ts';
import { resolveRepo } from './github.ts';
import { keychainFile, keysDir, readKeychain, removeFromKeychain, saveToKeychain } from './keychain.ts';
import { isMac } from './platform.ts';
import { hideKeys, writePrivate } from './redact.ts';
import { writeState } from './state-file.ts';
import type { Source, Task } from './types.ts';

interface App {
  /** Each key's name, and when it was saved. */
  keys: Record<string, string>;
  /** When the app was last seen open here with exactly these keys. */
  openedAt?: string;
  /** Why it didn't open with them, the last time it was tried, and the key its build asked for or refused. */
  failed?: { at: string; why: string; needs?: { name: string; wrong: boolean } };
  /** Why it couldn't be tried at all, the last time. */
  notTried?: string;
  /** Being tried now, by this process. */
  trying?: { at: string; pid: number };
  /** Keys that jobs here stopped for: task id -> name. */
  waiting?: Record<string, string>;
}
type Apps = Record<string, App>;

const file = () => join(keysDir(), 'apps.json');
const id = (repo: string) => repo.toLowerCase();

function read(): Apps {
  if (!existsSync(file())) return {};
  try { return JSON.parse(readFileSync(file(), 'utf8')) as Apps; } catch { throw new ConfigError(`${file()} is damaged. Delete it, then add the keys again with \`gridbuild secret add\`.`); }
}

/** One change at a time, also across processes: the page, a job and `gridbuild secret` can all make one. */
async function change(repo: string, fn: (app: App) => void): Promise<void> {
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  const lock = `${file()}.lock`;
  for (let tries = 0; ; tries++) {
    try { writeFileSync(lock, '', { flag: 'wx' }); break; } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // Left by a process that was killed: a change takes milliseconds.
      const age = (() => { try { return Date.now() - statSync(lock).mtimeMs; } catch { return 0; } })();
      if (age > 10_000 || tries > 400) rmSync(lock, { force: true });
      await sleep(25);
    }
  }
  try {
    const apps = read();
    const app = (apps[id(repo)] ??= { keys: {} });
    fn(app);
    if (!Object.keys(app.keys).length && !Object.keys(app.waiting ?? {}).length) delete apps[id(repo)];
    await writeState(file(), apps);
  } finally { rmSync(lock, { force: true }); }
}

export const savedKeys = (repo: string): string[] => Object.keys(read()[id(repo)]?.keys ?? {}).sort();
export const savedAt = (repo: string, name: string): string | undefined => read()[id(repo)]?.keys[name];
export const appsWithKeys = (): string[] => Object.entries(read()).filter(([, a]) => Object.keys(a.keys).length).map(([repo]) => repo).sort();

/** Another one each time a key is saved or removed here, and empty without any. What was searched for keys before is searched again then. */
export const keyStamp = (): string => { const apps = appsWithKeys(); return apps.length ? createHash('sha256').update(JSON.stringify(apps.map((repo) => [repo, keyTimes(repo)]))).digest('hex') : ''; };

/** True when the app needs no keys from Gridbuild here, or has been seen open here with the ones it has. */
export const isReady = (repo: string): boolean => { const app = read()[id(repo)]; return !app || !Object.keys(app.keys).length || !!app.openedAt; };
/** True from when a job here stops for a key until the app opens with it, or a person says to go on without. */
export const waitsForKey = (repo: string): boolean => Object.keys(read()[id(repo)]?.waiting ?? {}).length > 0;

/** When the app was last seen open here with the keys it has now. */
export const openedAt = (repo: string): string | undefined => { const app = read()[id(repo)]; return app && Object.keys(app.keys).length ? app.openedAt : undefined; };

/** Tells a team's other machines which key a job needs without its name: only one that has the same key can tell. Another one each time a job stops. */
export interface KeyMark { salt: string; hash: string }
export const keyMark = (name: string, salt: string = randomUUID()): KeyMark => ({ salt, hash: createHash('sha256').update(`${salt} ${name}`).digest('hex') });
export const hasMarked = (repo: string, mark: KeyMark): boolean => savedKeys(repo).some((name) => keyMark(name, mark.salt).hash === mark.hash);
/** Without the names of keys, for what a team's other machines get to see. */
export const withoutKeyNames = (text: string): string => text.replace(/\bEXPO_PUBLIC_\w+/g, '(a key)');

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } };
export type Readiness = { state: 'ready' } | { state: 'not tried'; why?: string } | { state: 'trying'; since: string } | { state: 'failed'; at: string; why: string; needs?: { name: string; wrong: boolean } };
export function readiness(repo: string): Readiness {
  const app = read()[id(repo)];
  if (app?.trying && alive(app.trying.pid)) return { state: 'trying', since: app.trying.at };
  if (app?.failed) return { state: 'failed', ...app.failed };
  return isReady(repo) ? { state: 'ready' } : { state: 'not tried', why: app?.notTried };
}

const now = () => new Date().toISOString();
export const startedTrying = (repo: string) => change(repo, (a) => { a.trying = { at: now(), pid: process.pid }; });
/** Which keys the app has, and since when. */
export const keyTimes = (repo: string): Record<string, string> => read()[id(repo)]?.keys ?? {};
/** Only for the keys it was tried `withKeys`: after one was added, changed or removed, it starts over. */
export const tried = (repo: string, withKeys: Record<string, string>, why?: string, needs?: { name: string; wrong: boolean }) => change(repo, (a) => {
  delete a.trying;
  delete a.notTried;
  if (!isDeepStrictEqual(a.keys, withKeys)) return;
  delete a.openedAt;
  delete a.failed;
  if (why === undefined) a.openedAt = now(); else a.failed = { at: now(), why: hideKeys(why), ...(needs ? { needs } : {}) };
});
/** It couldn't be tried at all, such as with no simulator: nothing was learned about the keys. */
export const notTried = (repo: string, why: string) => change(repo, (a) => { delete a.trying; a.notTried = hideKeys(why); });
export const jobWaits = (repo: string, task: string, name: string) => change(repo, (a) => { (a.waiting ??= {})[task] = name; });
export const jobGoesOn = (repo: string, task: string) => change(repo, (a) => { delete a.waiting?.[task]; });

export const MAC_ONLY = 'Gridbuild can\'t keep keys on this machine yet: it stores them only in a Mac\'s Keychain. Nothing was saved.';

/** Saves the keys of one app. Gridbuild then has to see the app open with them before it takes its jobs. */
export async function keepKeys(exec: Exec, repo: string, keys: Record<string, string>, platform = process.platform): Promise<void> {
  if (!isMac(platform)) throw new ConfigError(MAC_ONLY);
  // Checked before anything is saved: on a Mac where it fails, the AI engineer could read them.
  if (!await fenceHolds(exec)) throw new ConfigError('This Mac didn\'t keep a made-up file away from a sandboxed program, so the AI engineer could read the keys. Nothing was saved.');
  const names = Object.keys(keys);
  const before = Object.fromEntries(names.map((n) => [n, savedAt(repo, n)]));
  const noted = () => change(repo, (a) => { for (const n of names) a.keys[n] = now(); delete a.openedAt; delete a.failed; delete a.notTried; });
  // Noted first, and again once saved: whatever stops it halfway, no value is in the Keychain that nothing here knows of.
  await noted();
  try { await saveToKeychain(exec, repo, keys); } catch (err) {
    const fresh = names.filter((n) => !before[n]);
    const gone = await removeFromKeychain(exec, repo, fresh).then(() => true, () => false);
    // One that was there before may have its new value already. Without an answer it counts as new: the app has to open with it again.
    const there = await readKeychain(exec, repo, names.filter((n) => before[n])).catch(() => undefined);
    await change(repo, (a) => { for (const n of names) { if (!before[n]) { if (gone) delete a.keys[n]; } else if (there && there[n] !== keys[n]) a.keys[n] = before[n]; } });
    throw err;
  }
  await noted();
}

/** Returns the names it removed. Without `names`, all the keys of the app. */
export async function dropKeys(exec: Exec, repo: string, names = savedKeys(repo)): Promise<string[]> {
  const had = savedKeys(repo).filter((n) => names.includes(n));
  await removeFromKeychain(exec, repo, had);
  if (had.length) await change(repo, (a) => { for (const n of had) delete a.keys[n]; delete a.openedAt; delete a.failed; delete a.notTried; });
  // Empty, it guards nothing. The settings files keys were taken from stay closed.
  if (had.length && !appsWithKeys().length) rmSync(keychainFile(), { force: true });
  return had;
}

export async function dropAllKeys(exec: Exec): Promise<number> {
  let count = 0;
  for (const repo of appsWithKeys()) count += (await dropKeys(exec, repo)).length;
  // Nothing to guard any more, so the AI engineer works without the sandbox again.
  rmSync(keychainFile(), { force: true });
  openFiles();
  return count;
}

/** The repo whose keys a checkout gets: always the one it came from. What its gridbuild.json says isn't asked, or it could name another app's. */
export const keysRepo = (exec: Exec, repoDir: string) => resolveRepo(exec, repoDir);

/** The values. Throws when one that was saved can't be read, such as with the Keychain locked. */
export async function readKeys(exec: Exec, repo: string): Promise<Record<string, string>> {
  const names = savedKeys(repo);
  if (!names.length) return {};
  if (!await fenceHolds(exec)) throw new ConfigError('The sandbox that keeps the AI engineer away from the app\'s keys doesn\'t work on this Mac now, so no job gets them.');
  const keys = await readKeychain(exec, repo, names);
  const gone = names.filter((n) => !keys[n]);
  if (gone.length) throw new ConfigError(`The Keychain no longer has ${gone.join(', ')}. Add it again: \`gridbuild secret add ${gone[0]}\`.`);
  return keys;
}

export const UNREADABLE = 'Not every key saved on this Mac can be read now, for this app or another one, so one could go unseen into what a job writes, and no job runs. Log in on the Mac\'s own screen and start Gridbuild there. If the Keychain lost a key, add it again or remove it with `gridbuild secret` in the folder of its app.';

/** Before any text of a job is read, kept or logged: someone may have pasted a key into an issue or a review. */
export async function hideSavedKeys(exec: Exec, config: Config): Promise<void> {
  const repo = await keysRepo(exec, config.repoDir);
  if (repo && isMac()) await readKeys(exec, repo);
  // Another app's may turn up as well.
  if (!await hideAllKeys(exec, true)) throw new ConfigError(UNREADABLE);
  const problem = keyInCommand(config);
  if (problem) throw new ConfigError(problem);
}

/** A key written in a command or the link the app is opened with would reach every job, also those that may not have it, and show in the process list. Call it once the keys are known. */
export function keyInCommand({ test, proof, agent }: Config): string | undefined {
  const commands = [test, proof.ios?.run, proof.android?.run, proof.deepLink, agent.command, ...agent.args];
  return commands.some((c) => c && hideKeys(c) !== c) ? 'A command or link in gridbuild.json has one of the saved keys in it, so nothing was started. Take it out of that file: Gridbuild gives the key to the builds itself.' : undefined;
}

let allHidden = '';
/**
 * The same for every app with keys here, for what shows text that was saved earlier: a key may be in there from before it
 * was added. False when they can't be read, and then that text isn't shown. Reads them again only after a change, or
 * when told to, as each job and trial build does.
 */
export async function hideAllKeys(exec: Exec, again = false): Promise<boolean> {
  if (!isMac()) return true;
  try {
    const apps = appsWithKeys();
    const now = JSON.stringify([keysDir(), apps.map((repo) => [repo, keyTimes(repo)])]);
    if (now === allHidden && !again) return true;
    let all = true;
    for (const repo of apps) {
      const names = savedKeys(repo);
      // One the Keychain lost can't be looked for in the text. The others are still hidden, also the next app's.
      const found = await readKeychain(exec, repo, names).catch((): Record<string, string> => ({}));
      if (names.some((n) => !found[n])) all = false;
    }
    if (all) allHidden = now;
    return all;
  } catch { return false; }
}
/** Right before something leaves this machine: a job takes long, and a key may have been saved since it began. */
export async function knowAllKeys(exec: Exec): Promise<void> { if (!await hideAllKeys(exec)) throw new ConfigError(UNREADABLE); }
export const NOT_SHOWN = '(not shown: the saved keys can\'t be read now, and one may be in it)';
/** The output of a command or the AI engineer, which may have taken long, without a key saved since it began. */
export const withoutKeys = async (exec: Exec, text: string): Promise<string> => (await hideAllKeys(exec) ? hideKeys(text) : `${NOT_SHOWN}\n`);
export const writeLog = async (exec: Exec, file: string, text: string): Promise<void> => writePrivate(file, await withoutKeys(exec, text));

/** A project's settings, for another machine. Someone may have put a key in a command there, and no one said yes to sending it. */
export async function keylessConfig(exec: Exec, config: object): Promise<object> {
  if (!await hideAllKeys(exec)) throw new ConfigError('The saved keys can\'t be read now, and one may be in gridbuild.json, so it wasn\'t sent.');
  const text = JSON.stringify(config);
  if (hideKeys(text) !== text) throw new ConfigError('gridbuild.json has one of the app\'s keys in it, so it wasn\'t sent. Take the key out of that file first.');
  return config;
}

/** True when everyone who wrote the task may change the app's code anyway. */
export async function mayUseKeys(sources: Source[], task: Task): Promise<boolean> {
  if (task.change) return false; // `check` decides by where the code comes from
  if (task.source === 'file') return true;
  try { return !!(await sources.find((s) => s.name === task.source)?.onlyWriters?.(task)); } catch { return false; }
}

export const STRANGER = 'Gridbuild gives an app\'s keys only to jobs written by people with write access to the repo';

/** What a job has to do with its app's keys. Nothing for an app without any. */
export interface JobKeys {
  repo: string;
  repoDir: string;
  /** What its builds get. Empty when the app has none here, or the job may not have them. */
  values: Record<string, string>;
  /** The keys the app reads that aren't in its code: the only ones a job can ask for. */
  names: string[];
  /** Why this job can't have any. */
  refused?: string;
  /** What a person said to go on without. */
  skipped: string[];
}

export async function jobKeys(o: { exec: Exec; config: Config; names: string[]; allowed: () => Promise<boolean>; refusal?: string; skipped?: string[]; /** Other machines may have the key. */ inTeam?: boolean }): Promise<JobKeys | undefined> {
  const repo = await keysRepo(o.exec, o.config.repoDir);
  if (!repo) return undefined;
  const names = [...new Set([...savedKeys(repo), ...o.names])].sort();
  if (!names.length) return undefined;
  const app = { repo, repoDir: o.config.repoDir, names, skipped: o.skipped ?? [] };
  if (!isMac()) {
    // In a team it stops for the key all the same: a Mac that has it goes on with the job.
    const ask = o.inTeam && await o.allowed();
    return { ...app, values: {}, ...(ask ? {} : { refused: 'Gridbuild can\'t keep keys on this machine yet' }) };
  }
  if (!await o.allowed()) {
    // Read only to hide them, should one turn up in what the job prints.
    await readKeys(o.exec, repo).catch(() => {});
    return { ...app, values: {}, refused: o.refusal ?? STRANGER };
  }
  const values = await readKeys(o.exec, repo);
  return { ...app, values: Object.fromEntries(Object.entries(values).filter(([n]) => !app.skipped.includes(n))) };
}
