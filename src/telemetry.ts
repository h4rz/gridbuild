// Anonymous usage counts: which command ran and how it ended, so the project can see how
// Gridbuild is used. Never code, repo names, paths, issue text or anything typed by the user.
// On by default, and said so before the first one is sent. `gridbuild init --no-telemetry` turns it off on
// this machine; --no-telemetry, GRIDBUILD_TELEMETRY=0 and DO_NOT_TRACK=1 turn it off for one run.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDetached } from './exec.ts';

export const TELEMETRY_URL = 'https://gridbuild.h4rz.dev/api/t';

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

const configDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gridbuild');

const read = (file: string): string => {
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
};

/** What `init --telemetry` or `--no-telemetry` saved on this machine, or undefined when neither was used. */
export function savedAnswer(dir = configDir()): boolean | undefined {
  const answer = read(join(dir, 'telemetry'));
  return answer === 'yes' ? true : answer === 'no' ? false : undefined;
}

export function saveAnswer(yes: boolean, dir = configDir()): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'telemetry'), yes ? 'yes\n' : 'no\n', { mode: 0o600 });
}

/** Turned off here, whatever the saved answer: by the user, or by `node --test` so tests never reach the network. */
export function telemetryBlocked(flagOff: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOff || !!env.NODE_TEST_CONTEXT || (!!env.DO_NOT_TRACK && !off(env.DO_NOT_TRACK)) || off(env.GRIDBUILD_TELEMETRY);
}

export function telemetryEnabled(flagOff: boolean, env: NodeJS.ProcessEnv = process.env, dir = configDir()): boolean {
  return !telemetryBlocked(flagOff, env) && savedAnswer(dir) !== false;
}

export const NOTICE = 'Gridbuild sends anonymous usage counts: the command, how it ended, whether a pull request came out, Claude Code or Codex, your OS and versions, and a random id. Never code, repo names, paths or issue text. Turn them off with `gridbuild init --no-telemetry`.';

/** A random id for this machine, made on first use, so counts can tell machines apart. `isNew` is true the first time. */
export function machineId(dir = configDir()): { id: string; isNew: boolean } {
  const file = join(dir, 'telemetry-id');
  const saved = read(file);
  if (/^[0-9a-f-]{36}$/.test(saved)) return { id: saved, isNew: false };
  try {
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

/** What Node's `fetch` reads for proxies and certificates. The sender gets nothing else from the environment. */
const NETWORK_ENV = ['NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];

/** The sender is killed after this long, whatever it is stuck on. */
const SEND_LIMIT_MS = 5000;

/**
 * Sends one event from a small background process (the end of this file), so a slow or blocked
 * network never holds up the command. Never throws: a failure only means one count is lost.
 */
export function sendUsage(e: UsageEvent, version: string, notice: (text: string) => void, url = TELEMETRY_URL): void {
  const { id, isNew } = machineId();
  if (isNew) notice(NOTICE);
  const env = Object.fromEntries(NETWORK_ENV.map((name) => [name, process.env[name]]));
  runDetached(process.execPath, [fileURLToPath(import.meta.url), url], JSON.stringify(payload(e, id, version)), env);
}

// The background process: posts what sendUsage wrote to its input, then exits.
if (import.meta.main) {
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), SEND_LIMIT_MS);
  try {
    let body = '';
    for await (const chunk of process.stdin) body += chunk;
    await fetch(process.argv[2], { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  } catch {
    // Offline or blocked: skip it.
  }
  process.exit();
}
