// On a Mac that keeps app keys, everything the AI engineer starts runs inside a macOS sandbox that can't open the
// keys or the builds made with them. Claude Code's own sandbox covers only its shell commands, not its file tools,
// and neither its nor Codex's lets a command drive a simulator. So Gridbuild puts the same macOS sandbox around the
// whole coding agent. Everything else stays as it was: this stops a peek, and is no wall against hostile code.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gridbuildHome, type Config } from '../config.ts';
import type { Exec } from '../exec.ts';
import { keychainFile, keysDir } from '../keychain.ts';
import { isMac } from '../platform.ts';

/** Builds with keys happen in here, and nowhere else. */
export const keyedDir = () => join(gridbuildHome(), 'keyed');

/** The settings files keys were taken from: they still have the same values in them. */
const filesList = () => join(keysDir(), 'files.json');
const closedFiles = (): string[] => (existsSync(filesList()) ? JSON.parse(readFileSync(filesList(), 'utf8')) as string[] : []);
/** From now on the AI engineer can't open this file. `path` is the real one, not a link to it. */
export function closeFile(path: string): void {
  const files = closedFiles();
  if (files.includes(path)) return;
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  writeFileSync(filesList(), JSON.stringify([...files, path]), { mode: 0o600 });
}

const text = (path: string) => `"${path.replace(/[\\"]/g, '\\$&')}"`;
const pattern = (path: string) => path.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** Where Metro, the development server of a React Native app, listens. */
const SERVER_PORTS = [8081, 8082];

function profile(keyedApp = false): string {
  // The sandbox compares real paths, so the folders have to exist.
  const closed = [keysDir(), keyedDir()].map((dir) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); return realpathSync(dir); });
  const home = realpathSync(homedir());
  return [
    '(version 1)', '(allow default)',
    `(deny file-read* file-write* ${closed.map((dir) => `(subpath ${text(dir)})`).join(' ')})`,
    ...closedFiles().map((file) => `(deny file-read* file-write* (literal ${text(file)}))`),
    // The built app, as a simulator keeps it.
    `(deny file-read* (regex #"^${pattern(`${home}/Library/Developer/CoreSimulator/Devices/`)}[^/]+/data/Containers/Bundle/"))`,
    // A development server hands out the app's code with the keys filled in.
    ...(keyedApp ? SERVER_PORTS.map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`) : []),
    '(deny process-info* (target others))',
  ].join('\n');
}

/** Whether this Mac keeps keys, for any app, or has a settings file they were taken from. Then every AI engineer on it works inside the sandbox. */
export const keysAreKept = () => isMac() && (existsSync(keychainFile()) || existsSync(filesList()));
/** Once no keys are left. */
export const openFiles = () => rmSync(filesList(), { force: true });

/** After the last key was removed, a job that had some may still have its build. */
const buildsLeft = () => isMac() && existsSync(keyedDir()) && readdirSync(keyedDir(), { withFileTypes: true }).some((d) => d.isDirectory() && readdirSync(join(keyedDir(), d.name)).length > 0);

const inside = (cmd: string, args: string[], keyedApp = false): [string, string[]] => ['/usr/bin/sandbox-exec', ['-p', profile(keyedApp), cmd, ...args]];

/** For the coding agent: the same `exec`, closed off from the keys when this Mac keeps any. `keyedApp`: the app of this job has some. */
export function fenced(exec: Exec, keyedApp = false): Exec {
  return (cmd, args, opts) => (keysAreKept() || buildsLeft() ? exec(...inside(cmd, args, keyedApp), opts) : exec(cmd, args, opts));
}

/** macOS can't start a sandbox inside another one, so a coding agent that brings its own couldn't run a command in this one. */
export function fenceProblems(agent: Pick<Config['agent'], 'provider' | 'args'>): string[] {
  if (!keysAreKept() || agent.provider !== 'codex' || agent.args.some((a) => /^(--dangerously-bypass-approvals-and-sandbox|--yolo)$/.test(a))) return [];
  return ['this Mac keeps app keys, so Gridbuild runs Codex in its own sandbox, and Codex can\'t use another one inside it. Put "--dangerously-bypass-approvals-and-sandbox" in "agent.args", or remove the keys with `gridbuild secret remove --all`'];
}

/** Tries it with a made-up file. No keys leave the Keychain on a Mac where this fails. */
export async function fenceHolds(exec: Exec): Promise<boolean> {
  if (!isMac()) return false;
  const files = [keysDir(), keyedDir()].map((dir) => join(dir, `try-${process.pid}`));
  const word = 'the-sandbox-is-open';
  try {
    profile();
    for (const f of files) writeFileSync(f, word, { mode: 0o600 });
    const works = await exec(...inside('/bin/echo', ['ok']), { timeoutMs: 15_000 });
    if (works.code !== 0 || works.stdout.trim() !== 'ok') return false;
    for (const f of files) {
      const r = await exec(...inside('/bin/cat', [f]), { timeoutMs: 15_000 });
      if (r.code === 0 || r.stdout.includes(word)) return false;
    }
    return true;
  } catch { return false; } finally { for (const f of files) rmSync(f, { force: true }); }
}
