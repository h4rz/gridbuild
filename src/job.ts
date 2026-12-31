// What a job (`once`, `check`, or one piece of work in `watch`) needs from this machine before it starts:
// no other Gridbuild job running, enough free memory and disk, and a Mac that stays awake until it ends.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { homedir, totalmem } from 'node:os';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { run, start, type Exec, type Start } from './exec.ts';
import { isMac } from './platform.ts';
import { alive } from './queue.ts';
import type { DeviceProvider } from './types.ts';

/** The machine can't take a job now, and the message says why. Nothing was started. */
export class JobCantStart extends Error {}

/** Written once and never changed, so another process can read it at any time. */
interface Holder {
  /** Like "`gridbuild once 42` in /code/app". */
  job: string;
  pid: number;
  /** The process's command line. After a restart its PID can belong to something else. */
  command?: string;
  since: string;
}

/** The devices this process may have started. On Ctrl-C they are released while commands can still run. */
export const devicesInUse = new Set<DeviceProvider>();

/** Says so when it fails, and never throws: one stuck device must not hold up the rest. */
export async function shutDown(device: DeviceProvider): Promise<void> {
  await device.release?.().catch((err: Error) => process.stderr.write(`Couldn't shut down ${device.name}, so it may still be running: ${err.message}\n`));
}

/** The locks this process holds. */
const held = new Set<string>();

async function commandOf(exec: Exec, pid: number): Promise<string | undefined> {
  const r = await exec('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeoutMs: 15_000 });
  return (r.code === 0 && r.stdout.trim()) || undefined;
}

/** Another job that is running, if any. Files left by processes that ended are removed. */
async function otherJob(exec: Exec, dir: string, mine: string): Promise<Holder | undefined> {
  for (const name of readdirSync(dir)) {
    if (name === mine || !name.endsWith('.json')) continue;
    let h: Holder | undefined;
    try {
      h = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Holder;
    } catch { /* removed just now, or damaged by a power cut: a running job's file is always whole */ }
    if (h && (h.pid === process.pid ? held.has(name) : alive(h.pid))) {
      const now = h.command && h.pid !== process.pid ? await commandOf(exec, h.pid) : undefined;
      if (!now || now === h.command) return h;
    }
    rmSync(join(dir, name), { force: true });
  }
  return undefined;
}

/**
 * Takes this machine for one job, whatever project it is for. Throws JobCantStart, naming the job that has it.
 * Each process writes a file of its own and then looks for others. So two can never both get the machine, and
 * removing the file of a process that died can never remove someone else's lock.
 */
export async function lockMachine(job: string, o: { exec?: Exec; dir?: string } = {}): Promise<{ release(): void }> {
  const exec = o.exec ?? run;
  const dir = o.dir ?? join(homedir(), '.gridbuild', 'running');
  const name = `${process.pid}-${randomUUID()}.json`;
  const file = join(dir, name);
  const release = () => {
    held.delete(name);
    process.off('exit', release);
    rmSync(file, { force: true });
  };
  const me: Holder = { job, pid: process.pid, command: await commandOf(exec, process.pid), since: new Date().toISOString() };
  mkdirSync(dir, { recursive: true });
  for (let tries = 1; ; tries++) {
    writeFileSync(`${file}.tmp`, JSON.stringify(me) + '\n', { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    held.add(name);
    process.once('exit', release);
    let other: Holder | undefined;
    try {
      other = await otherJob(exec, dir, name);
    } catch (err) {
      release();
      throw err;
    }
    if (!other) return { release };
    release();
    if (tries === 3) {
      throw new JobCantStart(`This machine is already running a Gridbuild job: ${other.job} (PID ${other.pid}, since ${new Date(other.since).toLocaleString()}). It runs one at a time, so wait for that one to finish, or stop it.`);
    }
    // It may only have been looking, at the same moment.
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 250));
  }
}

const GB = 1024 ** 3;

/** In bytes. Undefined: this machine can't tell. */
export interface Room {
  memory?: number;
  disks: { path: string; free: number }[];
}

/** Free memory counts what the system can take back from caches. */
export async function freeRoom(paths: string[], exec: Exec = run, platform: NodeJS.Platform = process.platform): Promise<Room> {
  let memory: number | undefined;
  if (isMac(platform)) {
    // Node's own count leaves out memory the Mac gives back when asked, so it is close to nothing on any busy Mac.
    const r = await exec('sysctl', ['-n', 'kern.memorystatus_level'], { timeoutMs: 15_000 });
    const percent = /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout) : undefined;
    if (r.code === 0 && percent !== undefined) memory = (totalmem() * percent) / 100;
  } else {
    memory = process.availableMemory();
  }
  const disks: Room['disks'] = [];
  for (const path of paths) {
    const s = await statfs(path).catch(() => undefined);
    if (s) disks.push({ path, free: s.bavail * s.bsize });
  }
  return { memory, disks };
}

/** What is missing for a job that films on `platforms` platforms, or undefined when there is room. */
export function roomProblem(room: Room, platforms: number): string | undefined {
  // A simulator or emulator with the app and its build: under this, builds fail or the machine grinds to a halt.
  const memory = platforms ? 2 * platforms : 1;
  const disk = 2 + 5 * platforms;
  const gb = (bytes: number) => (bytes < GB ? 'less than 1 GB' : `${Math.floor(bytes / GB)} GB`);
  const missing: string[] = [];
  if (room.memory !== undefined && room.memory < memory * GB) missing.push(`${gb(room.memory)} of memory is free and it needs ${memory} GB (close some apps)`);
  const full = room.disks.find((d) => d.free < disk * GB);
  if (full) missing.push(`${gb(full.free)} of disk space is free for ${full.path} and it needs ${disk} GB (delete something)`);
  return missing.length ? `Not enough room to start a job: ${missing.join(', and ')}.` : undefined;
}

export interface Job {
  /** Shuts down the devices the job started, then lets the next job have the machine. */
  release(): Promise<void>;
}

export interface JobOptions {
  job: string;
  config: Config;
  devices: DeviceProvider[];
  /** Aborted on Ctrl-C. The machine is then kept until this process exits, when everything it ran is gone. */
  signal?: AbortSignal;
  exec?: Exec;
  start?: Start;
  dir?: string;
  platform?: NodeJS.Platform;
  room?: (paths: string[]) => Promise<Room>;
}

export async function startJob(o: JobOptions): Promise<Job> {
  const exec = o.exec ?? run;
  const lock = await lockMachine(o.job, { exec, dir: o.dir });
  try {
    // Xcode and Gradle keep their builds in the home folder, wherever the state folder is.
    const room = await (o.room ?? ((paths) => freeRoom(paths, exec, o.platform)))([o.config.stateDir, homedir()]);
    const problem = roomProblem(room, o.devices.filter((d) => o.config.proof[d.platform] && !d.unsupported).length);
    if (problem) throw new JobCantStart(problem);
  } catch (err) {
    lock.release();
    throw err;
  }
  for (const device of o.devices) devicesInUse.add(device);
  // Ends with this process, even one that is killed. The screen may still turn off.
  const awake = isMac(o.platform) ? (o.start ?? start)('caffeinate', ['-i', '-s', '-w', String(process.pid)], { timeoutMs: 24 * 3600_000 }) : undefined;
  return {
    async release() {
      if (o.signal?.aborted) return;
      try {
        // Before the next job can pick one of these devices.
        for (const device of o.devices) await shutDown(device);
      } finally {
        await awake?.stop('SIGTERM');
        lock.release();
      }
    },
  };
}
