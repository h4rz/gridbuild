// Your other machines: the Macs and Linux boxes on your Tailscale, under the name your SSH settings have for them.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from '../exec.ts';
import { SSH } from '../fleet.ts';
import { ownName } from './here.ts';
import { lookUp } from './ssh.ts';

export interface FoundMachine {
  name: string;
  ssh: string;
  system: 'Mac' | 'Linux';
  online: boolean;
}

export interface FoundMachines {
  /** `off`: installed, but not connected. */
  tailscale: 'on' | 'off' | 'missing';
  self: { name: string; host?: string };
  others: FoundMachine[];
}

interface Peer { DNSName?: string; OS?: string; Online?: boolean; UserID?: number; TailscaleIPs?: string[] }

const MAC_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export async function findMachines(exec: Exec, sshConfig = join(homedir(), '.ssh', 'config')): Promise<FoundMachines> {
  let r = await exec('tailscale', ['status', '--json'], { timeoutMs: 15_000 });
  if (r.code === 127 && existsSync(MAC_APP)) r = await exec(MAC_APP, ['status', '--json'], { timeoutMs: 15_000 });
  if (r.code === 127) return { tailscale: 'missing', self: { name: ownName() }, others: [] };
  let status: { BackendState?: string; Self?: Peer; Peer?: Record<string, Peer> | null } = {};
  try { status = JSON.parse(r.stdout); } catch { /* not running */ }
  const { Self: self } = status;
  if (status.BackendState !== 'Running' || !self) return { tailscale: 'off', self: { name: ownName() }, others: [] };
  const systems: Record<string, FoundMachine['system']> = { macOS: 'Mac', linux: 'Linux' };
  const dns = (p: Peer) => { const name = String(p.DNSName ?? '').replace(/\.$/, ''); return SSH.test(name) ? name : ''; };
  // Only your own: a shared network has other people's machines too.
  const peers = Object.values(status.Peer ?? {}).filter((p) => p.UserID === self.UserID && systems[p.OS ?? ''] && dns(p));
  const aliases = peers.length ? await sshNames(exec, sshConfig) : [];
  return {
    tailscale: 'on',
    self: { name: ownName(dns(self) || undefined), host: dns(self) || undefined },
    others: peers.map((p) => {
      const same = [dns(p), dns(p).split('.')[0], ...(p.TailscaleIPs ?? [])].map((h) => h.toLowerCase());
      const alias = aliases.find((a) => same.includes(a.host.toLowerCase()));
      return { name: ownName(alias?.name ?? dns(p)), ssh: alias?.name ?? dns(p), system: systems[p.OS!], online: !!p.Online };
    }).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
  };
}

/** The names in your SSH settings, with the host each one stands for. They may carry a user name or key SSH needs. */
async function sshNames(exec: Exec, file: string): Promise<{ name: string; host: string }[]> {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const names = [...text.matchAll(/^\s*Host[\s=]+(.+)$/gim)].flatMap((m) => m[1].split(/\s+/)).filter((n) => /^[A-Za-z0-9][\w.-]*$/.test(n)).slice(0, 50);
  const all = await Promise.all(names.map(async (name) => ({ name, host: (await lookUp(exec, name).catch(() => undefined))?.host ?? '' })));
  return all.filter((a) => a.host);
}
