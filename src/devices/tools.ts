// The device tools the AI engineer can use while filming, found on this machine at start:
// agent-device (Callstack) taps and types by element on iOS and Android; Argent (Software
// Mansion) also shows a React Native app's components, console logs and requests. Gridbuild
// picks the job for each in the filming prompt. Without either, the prompt falls back to
// simctl and adb.
import { firstLine, type Exec } from '../exec.ts';

export interface DeviceTools {
  agentDevice: boolean;
  argent: boolean;
}

export const NO_DEVICE_TOOLS: DeviceTools = { agentDevice: false, argent: false };

export async function findDeviceTools(exec: Exec): Promise<DeviceTools> {
  const has = async (command: string) => (await exec(command, ['--version'], { timeoutMs: 15_000 })).code === 0;
  const [agentDevice, argent] = await Promise.all([has('agent-device'), has('argent')]);
  return { agentDevice, argent };
}

/** What each tool is used for, for `gridbuild doctor` and the run log. */
export function describeDeviceTools(t: DeviceTools): string {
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

/**
 * Ends the sessions an earlier, stopped run of this task left open: one keeps the device, and every
 * tap of the new run fails with "device in use". Returns the names it ended.
 */
export async function endLeftoverDeviceSessions(exec: Exec, t: DeviceTools, repo: string, task: string): Promise<string[]> {
  if (!t.agentDevice) return [];
  const r = await exec('agent-device', ['session', 'list'], { timeoutMs: 15_000 });
  if (r.code !== 0) return [];
  const prefix = deviceSession(repo, task, '');
  let names: string[];
  try {
    const sessions: unknown = JSON.parse(r.stdout).sessions;
    names = (Array.isArray(sessions) ? sessions : []).map((x) => x?.name).filter((n): n is string => typeof n === 'string' && n.startsWith(prefix));
  } catch {
    return [];
  }
  for (const name of names) await exec('agent-device', ['close', '--session', name], { timeoutMs: 30_000 });
  return names;
}

export function agentDeviceTarget(platform: 'ios' | 'android', deviceId: string): string {
  return platform === 'ios' ? `--platform ios --udid ${deviceId}` : `--platform android --serial ${deviceId}`;
}

/**
 * On iOS, agent-device builds a small test runner before its first tap, which takes minutes once
 * per machine. Doing it before the recording starts keeps that wait out of the filming time.
 * Returns a problem to log, or undefined.
 */
export async function warmUpDeviceTools(exec: Exec, t: DeviceTools, platform: 'ios' | 'android', deviceId: string, session: string): Promise<string | undefined> {
  if (t.agentDevice) openSessions.add(session);
  if (!t.agentDevice || platform !== 'ios') return undefined;
  const r = await exec('agent-device', ['prepare', 'ios-runner', '--platform', 'ios', '--udid', deviceId, '--session', session], { timeoutMs: 6 * 60_000 });
  return r.code === 0 ? undefined : `\`agent-device prepare ios-runner\` failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`;
}

/** The agent-device sessions started and not yet ended, so stopping Gridbuild can end them. */
const openSessions = new Set<string>();

/** Ends the recording's agent-device session, so it doesn't hold the device. Best effort. */
export async function endDeviceSession(exec: Exec, t: DeviceTools, session: string): Promise<void> {
  openSessions.delete(session);
  if (t.agentDevice) await exec('agent-device', ['close', '--session', session], { timeoutMs: 30_000 });
}

/**
 * For Ctrl-C: ends every session still open. A session left open keeps the device, and the next run's
 * tools fail with "device in use". Call it before `shutdown`, which refuses new commands.
 */
export async function endOpenDeviceSessions(exec: Exec): Promise<void> {
  const sessions = [...openSessions];
  openSessions.clear();
  await Promise.all(sessions.map((s) => exec('agent-device', ['close', '--session', s], { timeoutMs: 15_000 })));
}
