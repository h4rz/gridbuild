// Every outside command (git, gh, claude, xcrun, adb, build and test scripts) goes through here,
// always with a timeout. Commands run in their own process group so a hung grandchild
// (for example `simctl` under `xcrun`) is killed along with its parent.
import { spawn, type ChildProcess } from 'node:child_process';
import { hideKeys } from './redact.ts';

export interface RunOptions {
  cwd?: string;
  input?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /** Give the command only `env`, not this process's environment (see `agentEnv` in config.ts). */
  cleanEnv?: boolean;
  /** What asks this command to stop, at its timeout or on Ctrl-C. Defaults to SIGTERM. */
  stopSignal?: NodeJS.Signals;
  /** Runs even while Gridbuild is stopping: only for what puts things back, such as `atStop` and shutting down devices. */
  whileStopping?: boolean;
  /** Stops this command when aborted, as its timeout would, or keeps it from starting. */
  signal?: AbortSignal;
  /** Gets the process group the command runs in, before it can do much: to find it again if this process is killed. */
  onStart?: (group: number) => void;
  /** Never starts while Gridbuild is stopping, but once it runs, `shutdown` lets it finish: for what would be left half done, such as booting a simulator. */
  letFinish?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** A long-running process, such as a screen recording. */
export interface Proc {
  output(): string;
  stop(signal?: NodeJS.Signals, graceMs?: number): Promise<RunResult>;
  done: Promise<RunResult>;
}

export type Exec = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;
export type Start = (cmd: string, args: string[], opts?: RunOptions) => Proc;

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 20 * 1024 * 1024;
/** Every running command, with the signal that asks it to stop. */
const live = new Map<ChildProcess, NodeJS.Signals>();
/** No new commands. */
let closing = false;
/** And the running ones were asked to stop. */
let stopping = false;

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** After the first `MAX_OUTPUT`, at least this much of the end is kept too. */
const MAX_END = 5 * 1024 * 1024;
/** On a line of its own where the middle of very long output was left out. Never valid JSON. */
export const CUT = '[Gridbuild left out the middle of this output because it was too long]';

/**
 * Keeps the start of a command's output, where the first error is, and the end, where the result is.
 * `older` and `end` take turns, so the last 5 to 10 MB are kept without copying on every chunk.
 */
function collect() {
  let start = '';
  let older = '';
  let end = '';
  let cut = false;
  return {
    add(text: string): void {
      if (start.length < MAX_OUTPUT) { start += text; return; }
      end += text;
      if (end.length < MAX_END) return;
      if (older) cut = true;
      older = end;
      end = '';
    },
    text(): string {
      const rest = older + end;
      // Drop the half line after the cut, so `not ok 1 - name` can't turn into `ok 1 - name`.
      return cut ? `${start}\n${CUT}\n${rest.slice(rest.indexOf('\n') + 1)}` : start + rest;
    },
  };
}

function launch(cmd: string, args: string[], opts: RunOptions, timeoutMs: number | undefined) {
  if ((closing || opts.signal?.aborted) && !opts.whileStopping) {
    const result = { code: 130, stdout: '', stderr: closing ? 'Gridbuild is stopping' : 'This job was stopped', timedOut: false };
    return { child: undefined, done: Promise.resolve(result), output: () => '' };
  }
  const stdout = collect();
  const stderr = collect();
  let timedOut = false;
  let child: ChildProcess;
  try {
    child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.cleanEnv ? { ...opts.env } : { ...process.env, ...opts.env },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    // Some failures, such as a symlink loop on PATH (ELOOP), throw instead of emitting 'error'.
    const result = { code: 1, stdout: '', stderr: `${cmd}: ${(err as Error).message}`, timedOut: false };
    return { child: undefined, done: Promise.resolve(result), output: () => result.stderr };
  }
  if (child.pid) opts.onStart?.(child.pid);
  const stopSignal = opts.stopSignal ?? 'SIGTERM';
  if (!opts.whileStopping && !opts.letFinish) live.set(child, stopSignal);
  const done = new Promise<RunResult>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', end);
      live.delete(child);
      resolve({ code, stdout: stdout.text(), stderr: stderr.text(), timedOut });
    };
    const end = () => {
      killGroup(child, stopSignal);
      setTimeout(() => killGroup(child, 'SIGKILL'), 3000).unref();
      setTimeout(() => finish(124), 6000).unref();
    };
    // Decoded as a stream, so a character split between two chunks stays whole.
    child.stdout?.setEncoding('utf8').on('data', stdout.add);
    child.stderr?.setEncoding('utf8').on('data', stderr.add);
    child.on('error', (err: NodeJS.ErrnoException) => {
      stderr.add(err.code === 'ENOENT' ? `command not found: ${cmd}` : err.message);
      finish(err.code === 'ENOENT' ? 127 : 1);
    });
    child.on('close', (code) => finish(code ?? 1));
    // If an orphaned grandchild keeps the pipes open, 'close' never fires; don't wait for it.
    child.on('exit', (code) => { setTimeout(() => finish(code ?? 1), 1000).unref(); });
    if (timeoutMs) timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
    if (!opts.whileStopping) opts.signal?.addEventListener('abort', end, { once: true });
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(opts.input ?? '');
  return { child, done, output: () => stdout.text() + stderr.text() };
}

export const run: Exec = (cmd, args, opts = {}) =>
  launch(cmd, args, opts, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS).done;

export const start: Start = (cmd, args, opts = {}) => {
  const p = launch(cmd, args, opts, opts.timeoutMs);
  return {
    done: p.done,
    output: p.output,
    async stop(signal = 'SIGINT', graceMs = 20_000) {
      const child = p.child;
      if (!child) return p.done;
      // `shutdown` already asked it to stop; a second signal could cut that short.
      if (!stopping) killGroup(child, signal);
      const timer = setTimeout(() => killGroup(child, 'SIGKILL'), graceMs);
      const result = await p.done;
      clearTimeout(timer);
      return result;
    },
  };
};

/** A command that talks to the person at the terminal, such as an installer or a sign-in. */
export type Interactive = (cmd: string, args: string[], opts?: { timeoutMs?: number; noInput?: boolean }) => Promise<number>;

/**
 * For `gridbuild init`: runs an installer or sign-in on this terminal, so it can ask its own
 * questions. Not in its own process group, since only the terminal's foreground group may read
 * from it; still killed after a timeout. With `noInput` it can't ask anything.
 */
export const runInTerminal: Interactive = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { stdio: [opts.noInput ? 'ignore' : 'inherit', 'inherit', 'inherit'] });
    } catch {
      return resolve(127);
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs ?? 30 * 60_000);
    child.on('error', () => { clearTimeout(timer); resolve(127); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code ?? 1); });
  });

/**
 * For a small job nobody waits for (the usage count). It runs in its own session, so it outlives
 * this process, Ctrl-C and a closed terminal, and `shutdown` doesn't stop it. No timeout here can
 * reach it once this process exits, so `cmd` must limit its own time. It gets only `env`.
 */
export function runDetached(cmd: string, args: string[], input: string, env: Record<string, string | undefined>): void {
  try {
    const child = spawn(cmd, args, { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.unref();
  } catch {
    // Couldn't start: nobody is waiting for it.
  }
}

const undos = new Set<() => Promise<void>>();

/**
 * For something that outlives this process unless it is undone, such as an open SSH connection. Returns what undoes
 * it, once. On Ctrl-C `shutdown` does it and waits, so its commands need `whileStopping`.
 */
export function atStop(undo: () => Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  const once = () => (done ??= undo().finally(() => { undos.delete(once); }));
  undos.add(once);
  return once;
}

/** Run a shell command line from gridbuild.json, such as the test or build command. */
export function shell(exec: Exec, command: string, opts: RunOptions): Promise<RunResult> {
  return exec('/bin/sh', ['-c', command], opts);
}

/** The first thing on Ctrl-C: whatever is shut down after this can't be started again by the work still going on. */
export function startNothingNew(): void {
  closing = true;
}

/**
 * For Ctrl-C: start no new commands, ask every running command's process group to stop,
 * wait up to `graceMs` for the groups to exit, then SIGKILL whatever is left, and undo what `atStop` holds.
 */
export async function shutdown(graceMs = 10_000): Promise<void> {
  closing = stopping = true;
  const running = [...live].flatMap(([c, signal]) => (c.pid === undefined ? [] : [{ pid: c.pid, signal }]));
  for (const { pid, signal } of running) {
    try { process.kill(-pid, signal); } catch { /* already gone */ }
  }
  const groups = running.map((r) => r.pid);
  const deadline = Date.now() + graceMs;
  while (groups.some(groupAlive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  for (const pid of groups.filter(groupAlive)) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  await Promise.allSettled([...undos].map((undo) => undo()));
}

/** Whoever calls while `fn` is still running waits for that same run. */
export function oneRun(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => (running ??= fn().finally(() => { running = undefined; }));
}

export function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() ?? '';
}

/** The part of a failed build's output that says why: Gradle's own summary, the compiler's errors, or else the last lines. */
export function usefulEnd(output: string, max = 15): string {
  const lines = hideKeys(output).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  const errors = [...new Set(lines.filter((l) => /(^|\s)(fatal )?error: |^e: /.test(l)))].slice(0, max);
  const from = lines.findIndex((l) => l.startsWith('* What went wrong:'));
  const to = lines.findIndex((l, i) => i > from && l.startsWith('* Try:'));
  const summary = from < 0 ? [] : lines.slice(from + 1, to < 0 ? undefined : to);
  const kept = [...errors, ...summary].slice(0, max);
  return (kept.length ? kept : lines.slice(-max)).map((l) => l.slice(0, 400)).join('\n');
}
