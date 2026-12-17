// Anonymous usage counts: which command ran and how it ended, so the project can see how
// Gridbuild is used. Never code, repo names, paths, issue text or anything typed by the user.
// On by default; off with --no-telemetry, GRIDBUILD_TELEMETRY=0 or DO_NOT_TRACK=1.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const TELEMETRY_URL = 'https://gridbuild.iterelle.tech/api/t';

/** What one `gridbuild` command sends. Every field is a fixed word, a number or a version. */
export interface UsageEvent {
  command: string;
  exitCode: number;
  dryRun?: boolean;
  provider?: 'claude' | 'codex';
  /** For `once`: a pull request (or a dry-run folder) came out of it. */
  pr?: boolean;
}

const off = (v: string | undefined) => !!v && /^(0|false|off|no)$/i.test(v.trim());

/** Off when asked, and always under `node --test` so the tests never reach the network. */
export function telemetryEnabled(flagOff: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (flagOff || env.NODE_TEST_CONTEXT) return false;
  if (env.DO_NOT_TRACK && !off(env.DO_NOT_TRACK)) return false;
  return !off(env.GRIDBUILD_TELEMETRY);
}

export const NOTICE = 'Gridbuild sends anonymous usage counts: the command, how it ended, your OS and versions. Never code, repo names, paths or issue text. Turn it off with --no-telemetry or GRIDBUILD_TELEMETRY=0.';

/** A random id for this machine, made on first use, so counts can tell machines apart. `isNew` is true the first time. */
export function machineId(dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gridbuild')): { id: string; isNew: boolean } {
  const file = join(dir, 'telemetry-id');
  try {
    if (existsSync(file)) {
      const id = readFileSync(file, 'utf8').trim();
      if (/^[0-9a-f-]{36}$/.test(id)) return { id, isNew: false };
    }
    mkdirSync(dir, { recursive: true });
    const id = randomUUID();
    writeFileSync(file, id + '\n', { mode: 0o600 });
    return { id, isNew: true };
  } catch {
    return { id: 'unknown', isNew: false };
  }
}

export function payload(e: UsageEvent, id: string, version: string): Record<string, unknown> {
  return {
    id,
    version,
    command: e.command,
    exitCode: e.exitCode,
    dryRun: !!e.dryRun,
    provider: e.provider,
    pr: e.pr,
    os: process.platform,
    arch: process.arch,
    node: process.versions.node.split('.')[0],
  };
}

/** Sends one event, waiting at most two seconds. Never throws: a failure only means one count is lost. */
export async function sendUsage(e: UsageEvent, version: string, notice: (text: string) => void, url = TELEMETRY_URL): Promise<void> {
  const { id, isNew } = machineId();
  if (isNew) notice(NOTICE);
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload(e, id, version)),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Offline, blocked or slow: skip it.
  }
}
