// The device tools the AI engineer can use while filming, found on this machine at start:
// agent-device (Callstack) taps and types by element on iOS and Android; Argent (Software
// Mansion) also shows a React Native app's components, console logs and requests. Gridbuild
// picks the job for each in the filming prompt. Without either, the prompt falls back to
// simctl and adb.
//
// Every agent-device command, the AI engineer's and Gridbuild's own, reads a config file that names
// the session and pins one device: nobody types those flags, and agent-device refuses any other device.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstLine, type Exec, type RunResult } from '../exec.ts';
import type { Activity } from '../types.ts';

export interface DeviceTools {
  agentDevice: boolean;
  argent: boolean;
  /** The version of an installed agent-device that is too old to use. */
  oldAgentDevice?: string;
}

export const NO_DEVICE_TOOLS: DeviceTools = { agentDevice: false, argent: false };

/** The first agent-device that can pin a device in its config file. */
export const MIN_AGENT_DEVICE = '0.22.0';

function atLeast(version: string, min: string): boolean {
  const [have, want] = [version, min].map((v) => v.split('.').map(Number));
  const i = want.findIndex((n, at) => have[at] !== n);
  return i < 0 || have[i] > want[i];
}

export async function findDeviceTools(exec: Exec): Promise<DeviceTools> {
  const ask = (command: string) => exec(command, ['--version'], { timeoutMs: 15_000 });
  const [agentDevice, argent] = await Promise.all([ask('agent-device'), ask('argent')]);
  const tools = { agentDevice: false, argent: argent.code === 0 };
  if (agentDevice.code !== 0) return tools;
  const version = /\d+\.\d+\.\d+/.exec(agentDevice.stdout)?.[0];
  if (version && atLeast(version, MIN_AGENT_DEVICE)) return { ...tools, agentDevice: true };
  return { ...tools, oldAgentDevice: version ?? '(unknown version)' };
}

/** What each tool is used for, for `gridbuild doctor` and the run log. */
export function describeDeviceTools(t: DeviceTools): string {
  if (t.oldAgentDevice) return `agent-device ${t.oldAgentDevice} is too old to use: Gridbuild needs ${MIN_AGENT_DEVICE} or newer. Update it with \`npm install -g agent-device@latest\``;
  if (t.agentDevice && t.argent) return 'agent-device taps and types; Argent shows React Native components, logs and requests';
  if (t.agentDevice) return 'agent-device taps and types';
  if (t.argent) return 'Argent taps and types, and shows React Native components, logs and requests';
  return 'none';
}

/**
 * One agent-device session per recording, so the AI engineer never picks up another run's state.
 * `repo` (the state folder's name) keeps two repos' tasks with the same id apart.
 */
export function deviceSession(repo: string, task: string, step: string): string {
  return `gridbuild-${repo}-${task}-${step}`.replace(/[^A-Za-z0-9._-]+/g, '-');
}

/** One agent-device session, held to one device by its config file. */
export interface DeviceSession {
  name: string;
  config: string;
  /** agent-device's own state for this repo, apart from anything else on this machine that uses it. */
  stateDir: string;
  /** When it started, in milliseconds: agent-device's logs can hold an earlier session with this name. */
  since: number;
}

const toolsDir = (stateDir: string) => join(stateDir, 'agent-device');

/** Points agent-device at this session and its device. All three are set, so none comes from the user's shell. */
function sessionEnv(s: DeviceSession): Record<string, string> {
  return { AGENT_DEVICE_CONFIG: s.config, AGENT_DEVICE_SESSION: s.name, AGENT_DEVICE_STATE_DIR: s.stateDir };
}

/** The variable that holds a device's config file when the AI engineer has several devices at once. */
export const deviceVariable = (platform: 'ios' | 'android') => `GB_${platform.toUpperCase()}`;

/**
 * The environment for an AI engineer working with these devices. With several, each command picks one with
 * `--config`: the default is a file that doesn't exist, so a command that names no device is refused.
 */
export function devicesEnv(devices: { platform: 'ios' | 'android'; session: DeviceSession }[]): Record<string, string> {
  if (!devices.length) return {};
  const { session } = devices[0];
  if (devices.length === 1) return sessionEnv(session);
  return {
    AGENT_DEVICE_STATE_DIR: session.stateDir,
    AGENT_DEVICE_CONFIG: join(session.stateDir, 'add---config-to-pick-a-device'),
    ...Object.fromEntries(devices.map((d) => [deviceVariable(d.platform), d.session.config])),
  };
}

function agentDevice(exec: Exec, s: DeviceSession, args: string[], timeoutMs: number): Promise<RunResult> {
  return exec('agent-device', args, { timeoutMs, env: sessionEnv(s) });
}

const whyFailed = (r: RunResult) => (r.timedOut ? 'timed out' : firstLine(r.stderr || r.stdout) || `exit code ${r.code}`);

/**
 * Ends the sessions an earlier, stopped run of this task left open: one keeps the device, and every
 * tap of the new run fails with "device in use". Returns the names it ended.
 */
export async function endLeftoverDeviceSessions(exec: Exec, t: DeviceTools, stateDir: string, repo: string, task: string): Promise<string[]> {
  if (!t.agentDevice) return [];
  const env = { AGENT_DEVICE_STATE_DIR: toolsDir(stateDir) };
  const r = await exec('agent-device', ['session', 'list'], { timeoutMs: 15_000, env });
  if (r.code !== 0) return [];
  const prefix = deviceSession(repo, task, '');
  let names: string[];
  try {
    const sessions: unknown = JSON.parse(r.stdout).sessions;
    names = (Array.isArray(sessions) ? sessions : []).map((x) => x?.name).filter((n): n is string => typeof n === 'string' && n.startsWith(prefix));
  } catch {
    return [];
  }
  for (const name of names) await exec('agent-device', ['close', '--session', name], { timeoutMs: 30_000, env });
  return names;
}

/** The agent-device sessions started and not yet ended, so stopping Gridbuild can end them. */
const openSessions = new Map<string, DeviceSession>();
/** The state folders this process used agent-device with. */
const usedDirs = new Set<string>();

/**
 * Pins a session to a device. On iOS, agent-device also builds a small test runner before its first tap,
 * which takes minutes once per machine: doing it here keeps that wait out of the filming time.
 * `problem` is something to log.
 */
export async function startDeviceSession(
  exec: Exec, t: DeviceTools, o: { stateDir: string; name: string; platform: 'ios' | 'android'; deviceId: string },
): Promise<{ session: DeviceSession; problem?: string }> {
  const stateDir = toolsDir(o.stateDir);
  const session = { name: o.name, config: join(stateDir, `${o.name}.json`), stateDir, since: Date.now() };
  if (!t.agentDevice) return { session };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const devicePin = { platform: o.platform, [o.platform === 'ios' ? 'udid' : 'serial']: o.deviceId };
  await writeFile(session.config, JSON.stringify({ session: o.name, stateDir, devicePin }) + '\n');
  openSessions.set(session.config, session);
  usedDirs.add(stateDir);
  if (o.platform !== 'ios') return { session };
  const r = await agentDevice(exec, session, ['prepare', 'ios-runner'], 6 * 60_000);
  return r.code === 0 ? { session } : { session, problem: `\`agent-device prepare ios-runner\` failed: ${whyFailed(r)}` };
}

/** Brings the app to the front, so the session holds it from the start. Throws with the reason when it can't. */
export async function openInSession(exec: Exec, session: DeviceSession, app: string, relaunch = false): Promise<void> {
  const r = await agentDevice(exec, session, ['open', app, '--no-snapshot', ...(relaunch ? ['--relaunch'] : [])], 120_000);
  if (r.code !== 0) throw new Error(`the app (${app}) could not be brought to the front: ${whyFailed(r)}`);
}

/** Ends a session, so it doesn't hold the device, and logs its failed commands. Best effort. */
export async function endDeviceSession(exec: Exec, t: DeviceTools, session: DeviceSession, log: { activity: Activity; task: string; step: string }): Promise<void> {
  if (!t.agentDevice) return;
  try {
    // First: agent-device deletes its record of the session when the session closes.
    for (const failed of await failedCommands(exec, session)) await log.activity.log('device.failed', { task: log.task, step: log.step, ...failed });
  } finally {
    await agentDevice(exec, session, ['close'], 30_000);
    openSessions.delete(session.config);
  }
}

/** What was tried, the kind of error and how long it took, from agent-device's record of the session, which leaves out typed text. */
async function failedCommands(exec: Exec, session: DeviceSession): Promise<{ command: string; kind: string; ms: number }[]> {
  const failed = [];
  let cursor: string | undefined = '0';
  while (cursor !== undefined) {
    const r = await agentDevice(exec, session, ['events', '500', cursor, '--json'], 15_000);
    let page: { events: any[]; nextCursor?: string };
    try { page = JSON.parse(r.stdout).data; } catch { break; }
    if (!Array.isArray(page?.events)) break;
    for (const e of page.events) {
      if (e.kind === 'request.finished' && e.status === 'error') failed.push({ command: String(e.command), kind: String(e.details?.code), ms: Number(e.details?.durationMs) });
    }
    cursor = page.nextCursor;
  }
  return [...failed, ...await mistypedCommands(session)];
}

/** Commands agent-device could not read, such as a wrong flag. They never reach the session, only a log file each, which doesn't name the command. With several devices at once they can't be told apart from other runs', so they aren't counted. */
async function mistypedCommands(session: DeviceSession): Promise<{ command: string; kind: string; ms: number }[]> {
  const dir = join(homedir(), '.agent-device', 'logs', session.name);
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const logs = await Promise.all(names.filter((n) => n.endsWith('.ndjson')).map((n) => readFile(join(dir, n), 'utf8').catch(() => '')));
  return logs.flatMap((log) => log.split('\n')).flatMap((line) => {
    try {
      const { phase, ts } = JSON.parse(line);
      return phase === 'cli_parse_failed' && Date.parse(ts) >= session.since ? [{ command: 'unreadable', kind: 'INVALID_ARGS', ms: 0 }] : [];
    } catch { return []; }
  });
}

/**
 * For Ctrl-C: ends every session still open. A session left open keeps the device, and the next run's
 * tools fail with "device in use". Call it before `shutdown`, which refuses new commands.
 */
export async function endOpenDeviceSessions(exec: Exec): Promise<void> {
  const sessions = [...openSessions.values()];
  openSessions.clear();
  await Promise.all(sessions.map((s) => agentDevice(exec, s, ['close'], 15_000)));
}

/**
 * For Ctrl-C, before a simulator is shut down: agent-device works in a background process of its own, one for each state
 * folder, and starts its test runner from there. Either would boot the simulator again, and the runner can outlive the
 * process that started it. The next run starts new ones. Best effort.
 */
export async function endDeviceDaemons(exec: Exec): Promise<void> {
  /** Every process: its parent and its command, by PID. */
  const processes = async () => new Map((await exec('ps', ['-axww', '-o', 'pid=,ppid=,command='], { timeoutMs: 15_000 })).stdout
    .split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); return m ? [[Number(m[1]), { parent: Number(m[2]), command: m[3] }] as const] : []; }));
  await Promise.all([...usedDirs].map(async (dir) => {
    usedDirs.delete(dir);
    try {
      const { pid } = JSON.parse(await readFile(join(dir, 'daemon.json'), 'utf8')) as { pid: number };
      // By PID and command: the file can outlive the process, and a PID can belong to another program by now.
      const ours = new Map<number, string>();
      const asked = new Set<number>();
      for (let i = 0; i < 60; i++) {
        const now = await processes();
        if (i === 0 && now.get(pid)?.command.includes('agent-device')) ours.set(pid, now.get(pid)!.command);
        // What it starts while it is being stopped counts too.
        for (let found = true; found;) {
          found = false;
          for (const [child, { parent, command }] of now) {
            if (ours.get(child) !== command && ours.has(parent) && now.get(parent)?.command === ours.get(parent)) { ours.set(child, command); found = true; }
          }
        }
        const left = [...ours].filter(([p, command]) => now.get(p)?.command === command).map(([p]) => p);
        if (!left.length) return;
        // Each is asked once, because a second signal could cut its own clean-up short; after 10 seconds, ended.
        for (const p of left) {
          if (i <= 50 && asked.has(p)) continue;
          asked.add(p);
          try { process.kill(p, i <= 50 ? 'SIGTERM' : 'SIGKILL'); } catch { /* already gone */ }
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch { /* none was started */ }
  }));
}
