// Reaching your other machines over the SSH you already have. A machine's identity is always checked: SSH must
// know its host key already, or you compare the code yourself. Gridbuild never accepts a new key on its own,
// and keeps the ones you confirm in ~/.gridbuild/known_hosts, not in your own SSH files.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ConfigError, gridbuildHome } from '../config.ts';
import { atStop, firstLine, type Exec, type Interactive, type RunResult } from '../exec.ts';
import type { Fleet } from '../fleet.ts';

export const knownHostsFile = () => join(gridbuildHome(), 'known_hosts');
/** The key a helper reaches the machine in charge with. That machine lets it run only `gridbuild machines answer`. */
export const keyFile = () => join(gridbuildHome(), 'id_ed25519');

/** Text from another machine or from GitHub, safe to print: one line, and nothing that can move the cursor or change what the terminal shows. */
export const plain = (text: string) => stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();

/** For /bin/sh. */
export const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

export interface Address {
  /** What SSH was given. */
  ssh: string;
  /** What known_hosts lists it under. */
  lookup: string;
  host: string;
  port: string;
  user: string;
  knownHosts: string[];
}

type Place = Pick<Address, 'user' | 'host' | 'port'>;
/** What known_hosts lists it under, whatever the SSH settings on a machine say. */
export const hostName = (a: Place) => (a.port === '22' ? a.host : `[${a.host}]:${a.port}`);
/** Its address without anything from the SSH settings here, so it means the same on every machine. */
export const written = (a: Place) => (a.port === '22' ? `${a.user}@${a.host}` : `ssh://${a.user}@${a.host}:${a.port}`);

export async function lookUp(exec: Exec, ssh: string): Promise<Address> {
  const r = await exec('ssh', ['-G', '--', ssh], { timeoutMs: 15_000 });
  if (r.code !== 0) throw new ConfigError(`SSH can't use the address ${ssh}: ${plain(firstLine(r.stderr))}`);
  const get = (name: string) => new RegExp(`^${name} (.+)$`, 'm').exec(r.stdout)?.[1].trim() ?? '';
  const [host, port, user, alias] = [get('hostname'), get('port') || '22', get('user'), get('hostkeyalias')];
  const files = `${get('userknownhostsfile')} ${get('globalknownhostsfile')}`.split(/\s+/).filter((f) => f && f !== 'none').map((f) => f.replace(/^~(?=\/)/, homedir()));
  const a = { host, port, user };
  return {
    ssh, ...a,
    lookup: alias || hostName(a),
    knownHosts: [...files, knownHostsFile()],
  };
}

/** The host keys SSH on this machine knows it by, as "type key". */
export async function knownKeys(exec: Exec, a: Address): Promise<string[]> {
  const found = await Promise.all(a.knownHosts.map((file) => exec('ssh-keygen', ['-F', a.lookup, '-f', file], { timeoutMs: 15_000 })));
  return found.flatMap((r) => (r.code === 0 ? r.stdout.split('\n') : [])).filter((l) => l && !/^[#@]/.test(l)).map((l) => l.split(/\s+/).slice(1, 3).join(' '));
}

export interface HostKey {
  type: string;
  key: string;
  /** What `ssh-keygen -l` prints for it. */
  code: string;
  /** Where the machine itself keeps it. */
  file: string;
}

/** The host key a machine shows. Anyone in between could show another one, so its code has to be compared on the machine itself. */
export async function shownKey(exec: Exec, a: Address): Promise<HostKey> {
  const r = await exec('ssh-keyscan', ['-T', '10', '-p', a.port, '-t', 'ed25519,ecdsa,rsa', a.host], { timeoutMs: 40_000 });
  const keys = r.stdout.split('\n').map((l) => /^\S+ ((?:ssh|ecdsa)-[\w-]+) ([A-Za-z0-9+/]+=*)$/.exec(l.trim())).filter((m) => m !== null);
  const best = ['ssh-ed25519', 'ecdsa-sha2', 'ssh-rsa'].map((t) => keys.find((m) => m[1].startsWith(t))).find((m) => m);
  if (!best) throw new ConfigError(`${a.ssh} doesn't answer over SSH. ${REMOTE_LOGIN} If you reach it through another machine, connect once yourself with \`ssh ${a.ssh}\`, then try again.`);
  const [, type, key] = best;
  const kind = type === 'ssh-ed25519' ? 'ed25519' : type === 'ssh-rsa' ? 'rsa' : 'ecdsa';
  return { type, key, code: `SHA256:${createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')}`, file: `/etc/ssh/ssh_host_${kind}_key.pub` };
}

const REMOTE_LOGIN = 'Check that it is awake and online. On a Mac, turn on System Settings > General > Sharing > Remote Login.';

/** Writes a file whole, so a crash never leaves half of one. */
export async function writeWhole(file: string, text: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.${process.pid}.tmp`, text, { mode });
  await rename(`${file}.${process.pid}.tmp`, file);
}

/** Throws when one of `keys` is another key than the one `known` for that host. */
function sameKeys(lookup: string, keys: { type: string; key: string }[], known: string[]): void {
  if (keys.some((k) => known.some((l) => l.startsWith(`${k.type} `)) && !known.includes(`${k.type} ${k.key}`))) {
    throw new KeyChanged(`Stopped: ${lookup} gives another host key than the one this machine knows it by. If you set it up again yourself, remove the old key with \`ssh-keygen -R ${quote(lookup)}\` and from ${knownHostsFile()}, then try again.`);
  }
}

/** The same, for all that SSH and Gridbuild on this machine know, under the name its SSH settings give that host and under its own. */
export async function checkKeys(exec: Exec, a: Address, keys: { type: string; key: string }[], own = hostName(a)): Promise<void> {
  for (const lookup of new Set([a.lookup, own])) sameKeys(lookup, keys, await knownKeys(exec, { ...a, lookup }));
}

/** The keys Gridbuild saved for a host, as "type key". */
async function savedKeys(lookup: string): Promise<string[]> {
  const lines = (await readFile(knownHostsFile(), 'utf8').catch(() => '')).split('\n');
  return lines.filter((l) => l.startsWith(`${lookup} `)).map((l) => l.slice(lookup.length + 1));
}

/**
 * Whether the machine at `a` is still the one in charge: the same account, and a host key setup saved for it. What
 * `inChargeAt` says is taken as it is written, since a name in the SSH settings here may lead somewhere else by now.
 * With no key saved any more, you removed it and confirmed the machine again, so then the address has to be the same.
 */
export async function isInCharge(inChargeAt: string, a: Address, shown: { user: string; host: { type: string; key: string }[] }): Promise<boolean> {
  const [, user, host, port = '22'] = /^(?:ssh:\/\/)?([^@]*)@([^:]*)(?::(\d+))?$/.exec(inChargeAt) ?? [];
  const saved = host ? await savedKeys(hostName({ user, host, port })) : [];
  if (user !== shown.user) return false;
  return saved.length ? shown.host.some((k) => saved.includes(`${k.type} ${k.key}`)) : written({ ...a, user }) === inChargeAt;
}

/** Remembers a host's keys. Never replaces one. */
export async function trust(lookup: string, keys: { type: string; key: string }[]): Promise<void> {
  sameKeys(lookup, keys, await savedKeys(lookup));
  const saved = (await readFile(knownHostsFile(), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const added = keys.map((k) => `${lookup} ${k.type} ${k.key}`).filter((l) => !saved.includes(l));
  if (added.length) await writeWhole(knownHostsFile(), `${[...saved, ...added].join('\n')}\n`);
}

/** For every connection: only a known host key, no question about it, and nothing of this machine is shared. */
const strict = (knownHosts: string[]) => ['-T', '-a', '-x', ...[
  'StrictHostKeyChecking=yes', 'VerifyHostKeyDNS=no', 'UpdateHostKeys=no', `UserKnownHostsFile=${knownHosts.map((f) => `"${f}"`).join(' ')}`,
  'ClearAllForwardings=yes', 'RemoteCommand=none', 'ConnectTimeout=10', 'ServerAliveInterval=15', 'ServerAliveCountMax=4',
].flatMap((option) => ['-o', option])];

/** The machine's key is not the one SSH knows. */
export class KeyChanged extends ConfigError {}

export interface Connection {
  /** Runs a /bin/sh script there. */
  run(script: string, o?: { input?: string; timeoutMs?: number }): Promise<RunResult>;
  close(): Promise<void>;
}

/** Signs in once, asking for a password only when `terminal` is given, and sends every command through that one connection. */
export async function connect(exec: Exec, a: Address, o: { terminal?: Interactive } = {}): Promise<Connection> {
  // Short: a socket's path can't be longer than about 100 characters.
  const dir = await mkdtemp(join(tmpdir(), 'gb-'));
  const socket = join(dir, 's');
  const open = ['-M', '-N', '-f', '-S', socket, '-o', 'ControlPersist=yes', ...strict(a.knownHosts)];
  const close = atStop(async () => {
    await exec('ssh', ['-S', socket, '-O', 'exit', '--', a.ssh], { timeoutMs: 10_000, whileStopping: true });
    await rm(dir, { recursive: true, force: true });
  });
  const r = await exec('ssh', [...open, '-o', 'BatchMode=yes', '--', a.ssh], { timeoutMs: 30_000 });
  if (r.code !== 0) {
    const denied = /Permission denied|Too many authentication failures/i.test(r.stderr);
    if (!denied || !o.terminal || (await o.terminal('ssh', [...open, '--', a.ssh], { timeoutMs: 180_000 })) !== 0) {
      await close();
      if (/IDENTIFICATION HAS CHANGED|host key .*(changed|revoked)|Host key verification failed/i.test(r.stderr)) {
        throw new KeyChanged(`Stopped: ${a.ssh} doesn't show the host key this machine knows it by. Someone may be pretending to be it, or it was set up again. If you did that yourself, remove the old key with \`ssh-keygen -R ${quote(a.lookup)}\` (and from ${knownHostsFile()}, if it is there), then try again. Nothing was sent to it.`);
      }
      if (denied) throw new ConfigError(`${a.ssh} didn't let you in over SSH. Check the user name (like me@${a.host}) and that \`ssh ${a.ssh}\` works. To sign in without a password: \`ssh-copy-id ${a.ssh}\`.`);
      throw new ConfigError(`Can't reach ${a.ssh}: ${plain(r.stderr.trim().split('\n').at(-1) ?? '') || 'no answer'}. ${REMOTE_LOGIN}`);
    }
  }
  return {
    // Through /bin/sh, whatever the login shell is.
    run: (script, opts = {}) => exec('ssh', ['-S', socket, '-o', 'BatchMode=yes', ...strict(a.knownHosts), '--', a.ssh, `/bin/sh -c ${quote(script)}`], opts),
    close,
  };
}

/**
 * How this machine reaches the one in charge: with Gridbuild's own key, checking the host key setup saved,
 * and nothing from the SSH settings here. Undefined on the machine in charge itself.
 */
export function sshToMachineInCharge(fleet: Fleet): { host: string; args: string[] } | undefined {
  const host = fleet.inChargeAt;
  if (!host || fleet.inCharge === fleet.thisMachine) return undefined;
  return { host, args: ['-F', 'none', '-i', keyFile(), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', ...strict([knownHostsFile()])] };
}
