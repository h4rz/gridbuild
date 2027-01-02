// `gridbuild machines add`: builds your team. It finds your machines, makes sure each is really yours, checks what
// each can do, asks who is in charge, which repos and which model, and opens your app on each. Until you have
// answered, it changes nothing but what you say yes to on the way. Everything can be a flag.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keylessConfig } from '../app-keys.ts';
import { CONFIG_FILE, ConfigError } from '../config.ts';
import { firstLine, type Exec, type Interactive } from '../exec.ts';
import { fleetFile, NAME, readFleet, REPO, SSH, type Fleet, type Machine } from '../fleet.ts';
import { resolveRepo } from '../github.ts';
import { MODELS, type Model } from '../models.ts';
import type { Tried } from '../trial.ts';
import { readKeysFile, sendAppKeys } from './app-keys.ts';
import { findMachines, type FoundMachine } from './find.ts';
import { hasGridbuild, install, INSTALL, overSsh, ownName, PARTS, type Checked, type Finding, type Here } from './here.ts';
import { bold, dim, green, yellow, type Screen } from './screen.ts';
import { checkKeys, connect, hostName, isInCharge, KeyChanged, knownKeys, lookUp, plain, shownKey, trust, written, type Address, type Connection } from './ssh.ts';

/** The options of `gridbuild machines add`, for `parseArgs`. */
export const MACHINE_OPTIONS = {
  'in-charge': { type: 'string' },
  repos: { type: 'string' },
  model: { type: 'string' },
  trust: { type: 'string', multiple: true },
  'first-bug': { type: 'string' },
  watch: { type: 'boolean' },
} as const;

export interface MachineAnswers {
  inCharge?: string;
  repos?: string[];
  model?: Model;
  /** Host key codes read on the machines themselves. */
  trust: string[];
  tryBuild?: boolean;
  /** A settings file with the app's keys. */
  keysFile?: string;
  /** An issue number, or "none". */
  firstBug?: string;
  watch?: boolean;
}

export function readMachineAnswers(v: { 'first-bug'?: string; watch?: boolean; 'in-charge'?: string; repos?: string; model?: string; trust?: string[]; 'try-build'?: boolean; 'no-try-build'?: boolean; 'keys-file'?: string }): MachineAnswers {
  if (v['try-build'] && v['no-try-build']) throw new ConfigError('--try-build and --no-try-build: give one of them');
  const repos = v.repos?.split(/[\s,]+/).filter(Boolean);
  const odd = repos?.find((r) => !REPO.test(r));
  if (odd || repos?.length === 0) throw new ConfigError(`--repos takes owner/name, separated by commas${odd ? `, not "${odd}"` : ''}`);
  const model = v.model === undefined ? undefined : MODELS.find((m) => m.model === v.model);
  if (v.model !== undefined && !model) throw new ConfigError(`--model takes ${MODELS.map((m) => m.model).join(', ')}, not "${v.model}"`);
  const trust = v.trust ?? [];
  const wrong = trust.find((t) => !/^SHA256:[A-Za-z0-9+/]{43}$/.test(t));
  if (wrong !== undefined) throw new ConfigError(`--trust takes the code \`ssh-keygen -l\` prints, like SHA256:…, not "${wrong}"`);
  const firstBug = v['first-bug']?.replace(/^#/, '');
  if (firstBug !== undefined && !/^([1-9]\d*|none)$/.test(firstBug)) throw new ConfigError(`--first-bug takes an issue number or none, not "${v['first-bug']}"`);
  return { inCharge: v['in-charge'], repos, model, trust, firstBug, watch: v.watch, keysFile: v['keys-file'], tryBuild: v['try-build'] ? true : v['no-try-build'] ? false : undefined };
}

export interface AddOptions {
  exec: Exec;
  /** For a password or a sign-in. */
  terminal: Interactive;
  screen: Screen;
  /** A person is at the terminal. If not, what isn't answered takes its default, except whether to trust a machine. */
  interactive: boolean;
  /** SSH addresses, or name=address. */
  machines: string[];
  answers: MachineAnswers;
  repoDir: string;
  write: (line: string) => void;
  /** This machine. */
  here: Here;
}

interface Member extends Machine {
  here: Here;
  address?: Address;
  connection?: Connection;
  checked?: Checked;
  problem?: string;
}

const NAMES: Record<(typeof PARTS)[number], string> = { ios: 'iOS', android: 'Android', memory: 'Memory', disk: 'Free disk', github: 'GitHub', claude: 'Claude', codex: 'Codex' };
const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** "studio=me@studio.local", or an address alone. */
export function parseMachine(text: string): Machine {
  const [, given, ssh] = /^(?:([^=]*)=)?(.*)$/.exec(text)!;
  if (!SSH.test(ssh)) throw new ConfigError(`"${plain(text)}" isn't an SSH address, like studio or me@studio.local`);
  const host = ssh.replace(/^ssh:\/\//, '').replace(/^.*@/, '').replace(/:\d+$/, '');
  // An IP address makes a poor name, but its first number alone would make a wrong one.
  const name = given ?? (/^[\d.]+$/.test(host) ? host.replaceAll('.', '-') : ownName(host));
  if (!NAME.test(name)) throw new ConfigError(`"${plain(name)}" isn't a machine name: use letters, numbers and dashes`);
  return { name, ssh };
}

/** False when something still needs you. Throws, having changed nothing on any machine, when it can't go on. */
export async function addMachines(o: AddOptions): Promise<boolean> {
  const { exec, screen, write, answers } = o;
  const fleet = await readFleet();
  write(`${bold("Let's build your team.")} Nothing changes until you say so.\n`);
  const found = await findMachines(exec);
  const self: Member = { name: fleet.thisMachine ?? found.self.name, here: o.here };
  const members = [self, ...await pickMachines(o, fleet, found, self.name)];
  const doubled = members.find((m, i) => members.findIndex((x) => x.name.toLowerCase() === m.name.toLowerCase()) !== i);
  if (doubled) throw new ConfigError(`Two machines are called "${doubled.name}". Name one yourself: \`gridbuild machines add other-name=address\`.`);
  const unknown = fleet.machines.filter((m) => !addressOf(m, fleet) && !members.some((x) => x.name === m.name));
  if (unknown.length) throw new ConfigError(`This machine has no address for ${unknown.map((m) => m.name).join(', ')}. Run this on the machine you built your team from, or give the address too, like ${unknown[0].name}=me@${unknown[0].name}. Nothing was changed.`);
  const wanted = answers.inCharge;
  if (wanted && !members.some((m) => m.name === wanted)) throw new ConfigError(`--in-charge: no machine "${wanted}". You have: ${members.map((m) => m.name).join(', ')}`);

  try {
    for (const m of members) {
      if (m === self) continue;
      try {
        await reach(o, m);
        // The one in charge has its own check, and an address you give now is your word for it.
        const known = fleet.machines.find((x) => x.name === m.name)?.id;
        const given = o.machines.some((x) => parseMachine(x).name === m.name);
        if (known && !given && m.name !== fleet.inCharge && (await m.here('keys', {})).own.key !== known) {
          throw new ConfigError(`${m.ssh} leads to another machine or account than the ${m.name} in your team. If you moved it there yourself, name its address: \`gridbuild machines add ${m.name}=${m.ssh}\`.`);
        }
      } catch (err) {
        // Someone may be in between: stop everything, not only this machine.
        if (err instanceof KeyChanged || (!o.interactive && !fleet.machines.some((x) => x.name === m.name))) throw err;
        m.problem = why(err);
        write(`${yellow('!')} ${m.name} is left out: ${m.problem}`);
      }
    }
    const team = members.filter((m) => !m.problem);
    const left: string[] = members.filter((m) => m.problem).map((m) => `${m.name}: ${m.problem} Then run \`gridbuild machines add\` again.`);
    // One already in the team that can't be reached now stays in it.
    const away = fleet.machines.filter((m) => !team.some((t) => t.name === m.name));

    left.push(...await checkTeam(o, team, providerOf(o.repoDir)));
    const inCharge = await whoIsInCharge(o, team, fleet, away);
    const helpers = team.filter((m) => m !== inCharge);
    if (helpers.length) {
      write(`\nGridbuild adds a key to ${inCharge.name} for ${helpers.map((h) => h.name).join(', ')}. That key can only run\nGridbuild's own commands. It can't open a shell.`);
      if (!await screen.confirm('Add it?', true)) throw new ConfigError('Stopped: without that key the machines can\'t work together. Nothing was saved.');
    }
    const repos = await whichRepos(o, fleet);
    const model = await whichModel(o, team, fleet);

    const asked = providerOf(o.repoDir);
    if (model && asked && asked !== model.agent) write(dim(`This folder's ${CONFIG_FILE} uses ${NAMES[asked]}, so it keeps its own model.`));
    const next: Fleet = {
      ...fleet,
      machines: [...team.map(({ name, ssh }) => ({ name, ...(ssh ? { ssh } : {}) })), ...away],
      thisMachine: self.name, inCharge: inCharge.name, repos,
      ...(model ? { agent: model.agent, models: { plan: model.model, write: model.model } } : {}),
    };
    left.push(...await joinUp({ exec, fleet: next, before: fleet, team, away, inCharge, self, selfHost: found.self.host, write }));
    left.push(...await giveKeys(o, team));
    const built = await tryApp(o, team, left);
    showTeam(write, next, team, built);
    if (left.length) write(`\n${bold('Still to do:')}\n${left.map((l) => `  - ${l}`).join('\n')}`);
    else write(`\n${bold('Ready.')}`);
    return !left.length;
  } finally {
    await Promise.all(members.map((m) => m.connection?.close().catch(() => {})));
  }
}

/** Only the machine the team was set up from has every address. The others know the one in charge. */
export const addressOf = (m: Machine, fleet: Fleet) => m.ssh ?? (m.name === fleet.inCharge ? fleet.inChargeAt : undefined);

/** Before keys are sent to a machine or deleted there: its address may lead to another one by now, or to another account. */
export async function sameMachine(m: Machine, here: Here): Promise<void> {
  if (!m.id) throw new ConfigError(`this machine can't tell whether that is still ${m.name}. Run \`gridbuild machines add\` once on the machine you built your team from.`);
  if ((await here('keys', {})).own.key !== m.id) throw new ConfigError(`its address leads to another machine or account than the ${m.name} in your team.`);
}

async function pickMachines(o: AddOptions, fleet: Fleet, found: Awaited<ReturnType<typeof findMachines>>, self: string): Promise<Member[]> {
  const member = (m: Machine): Member => ({ ...m, here: o.here });
  const already = fleet.machines.filter((m) => m.name !== self).map((m) => ({ ...m, ssh: addressOf(m, fleet) })).filter((m) => m.ssh);
  if (o.machines.length || !o.interactive) {
    const named = o.machines.map(parseMachine);
    return [...already.filter((m) => !named.some((n) => n.name === m.name)), ...named].map(member);
  }
  if (found.tailscale === 'missing') o.write('Tailscale isn\'t on this machine. It is the easy way for your machines to find each other, also\naway from home: https://tailscale.com/download. Without it, type each machine\'s SSH address.\n');
  if (found.tailscale === 'off') o.write('Tailscale is here but not connected. Open it and sign in to see your machines, or type an SSH address.\n');
  const others: FoundMachine[] = found.others.filter((f) => f.name !== self);
  if (others.length) o.write('Found on your Tailscale:');
  const all = [...already.filter((m) => !others.some((f) => f.name === m.name || f.ssh === m.ssh)), ...others.map((f) => already.find((m) => m.name === f.name || m.ssh === f.ssh) ?? f)];
  const rows = [
    { text: self, note: 'this one', fixed: true },
    ...all.map((m) => {
      const f = others.find((x) => x.name === m.name || x.ssh === m.ssh);
      const has = already.includes(m);
      return { text: m.name, picked: has || (f?.online && f.system === 'Mac'), note: [f?.system, f && (f.online ? 'online' : 'asleep'), f?.system === 'Linux' && 'Android only', has && 'in your team'].filter(Boolean).join(' · ') };
    }),
  ];
  const typed = new Map<string, Machine>();
  const picked = await o.screen.many(rows, {
    what: 'an SSH address, like me@studio',
    row: (text) => {
      try {
        const m = parseMachine(text);
        if (m.name === self) return `${m.name} is this machine.`;
        typed.set(m.name, m);
        return { text: m.name, note: m.ssh };
      } catch (err) { return why(err); }
    },
  });
  return picked.filter((r) => r.text !== self).map((r) => member(typed.get(r.text) ?? all.find((m) => m.name === r.text)!)).map(({ name, ssh, here }) => ({ name, ssh, here }));
}

/** Makes sure it is really that machine, signs in, and gets Gridbuild there. */
async function reach(o: AddOptions, m: Member): Promise<void> {
  const { exec, screen, write } = o;
  const a = m.address = await lookUp(exec, m.ssh!);
  if (!(await knownKeys(exec, a)).length) {
    const shown = await shownKey(exec, a);
    const read = `ssh-keygen -lf ${shown.file}`;
    if (o.answers.trust.includes(shown.code)) {
      // Read on the machine itself, and passed on as a flag.
    } else if (!o.interactive) {
      throw new ConfigError(`${m.name} is new to this machine, so check that it is really yours. On ${m.name} itself (not over the network), run \`${read}\` and pass the code it prints with --trust SHA256:… ${o.answers.trust.length ? 'The one you gave is not the code it shows. ' : ''}Nothing was changed there.`);
    } else {
      write(`\nNew machine: ${bold(m.name)}\nIts ID code: ${bold(shown.code)}\n\nOn ${m.name}, open Terminal and run:\n  ${read}\n`);
      if (!await screen.confirm('Do the two codes match?', false)) throw new ConfigError('its ID code wasn\'t confirmed.');
    }
    await trust(a.lookup, [shown]);
    write(`${green('✓')} ${m.name} is yours.`);
  } else {
    write(`${green('✓')} ${m.name}: this machine already knows it.`);
  }
  screen.pause?.();
  const c = m.connection = await connect(exec, a, { terminal: o.interactive ? o.terminal : undefined });
  m.here = overSsh(c.run);
  const has = await hasGridbuild(c.run);
  if (has === 'yes') return;
  write(`\n${has === 'no' ? `Gridbuild isn't on ${m.name} yet.` : `Gridbuild on ${m.name} is another version.`} To ${has === 'no' ? 'install' : 'update'} it there:\n  ${INSTALL}`);
  if (!await screen.confirm(`${has === 'no' ? 'Install' : 'Update'} it?`, true)) throw new ConfigError('it needs Gridbuild.');
  const problem = await screen.live((spin) => [`${spin} Getting Gridbuild on ${m.name}`], install(c.run));
  if (problem) throw new ConfigError(`Gridbuild couldn't be installed on ${m.name}: ${problem}`);
  if (await hasGridbuild(c.run) !== 'yes') throw new ConfigError(`${m.name} still has another version of Gridbuild. Update this machine too: \`${INSTALL}\`.`);
}

const COLUMN = 18;
const MARKS = { ok: green('✓'), fix: yellow('!'), none: dim('–') };

/** One column for each machine, as many side by side as fit. */
export function table(team: { name: string; checked?: Checked; problem?: string }[], spin: string, width = process.stdout.columns || 80): string[] {
  const each = Math.max(1, Math.floor((width - 12) / COLUMN));
  const lines: string[] = [];
  for (let i = 0; i < team.length; i += each) {
    const part = team.slice(i, i + each);
    if (i) lines.push('');
    lines.push(`${' '.repeat(11)}${part.map((m) => bold(m.name.slice(0, COLUMN - 2).padEnd(COLUMN))).join('')}`);
    for (const p of PARTS) {
      lines.push(`${NAMES[p].padEnd(11)}${part.map((m) => {
        const f: Finding | undefined = m.checked?.[p];
        if (!f) return `${m.problem ? MARKS.none : spin}${' '.repeat(COLUMN - 1)}`;
        const text = f.text.slice(0, COLUMN - 3).padEnd(COLUMN - 2);
        return `${MARKS[f.state]} ${f.state === 'none' ? dim(text) : text}`;
      }).join('')}`);
    }
  }
  return lines;
}

/** The coding agent this repo's gridbuild.json asks for. */
function providerOf(repoDir: string): 'claude' | 'codex' | undefined {
  const c = localConfig(repoDir) as { agent?: { provider?: unknown } } | undefined;
  return !c ? undefined : c.agent?.provider === 'codex' ? 'codex' : 'claude';
}

function localConfig(repoDir: string): object | undefined {
  try { return JSON.parse(readFileSync(join(repoDir, CONFIG_FILE), 'utf8')) as object; } catch { return undefined; }
}

/** One coding agent is enough: the other one is only worth a note, unless the repo asks for it. */
export function settleAgents(c: Checked, needed?: 'claude' | 'codex'): Checked {
  const other = { claude: 'codex', codex: 'claude' } as const;
  const settled = { ...c };
  for (const p of ['claude', 'codex'] as const) {
    if (c[p].state === 'ok') continue;
    const must = needed ? p === needed : c[other[p]].state !== 'ok' && (c[p].state === 'fix' || p === 'claude' && c.codex.state === 'none');
    settled[p] = { ...c[p], state: must ? 'fix' : 'none' };
  }
  return settled;
}

/** Shows the table, and with you there, goes through what needs fixing. Returns what is left. */
async function checkTeam(o: AddOptions, team: Member[], needed?: 'claude' | 'codex'): Promise<string[]> {
  for (;;) {
    for (const m of team) { m.checked = undefined; m.problem = undefined; }
    o.write('');
    await o.screen.live((spin) => table(team, spin), Promise.all(team.map(async (m) => {
      try { m.checked = settleAgents(await m.here('check', {}, 180_000), needed); } catch (err) { m.problem = why(err); }
    })));
    const fixes = team.flatMap((m) => (m.problem ? [{ m, text: m.problem }] : PARTS.filter((p) => m.checked?.[p].state === 'fix').map((p) => ({ m, text: m.checked![p].fix ?? m.checked![p].text }))));
    if (!fixes.length) return [];
    const lines = fixes.map((f) => `${f.m.name}: ${f.text}`);
    if (!o.interactive) return lines;
    o.write(`\n${bold(`${fixes.length} thing${fixes.length > 1 ? 's' : ''} to fix.`)} Do each one on that machine itself:\n${lines.map((l) => `  - ${l}`).join('\n')}\n`);
    if (await o.screen.confirm('Done some of them? I can check again. (No goes on without)', false)) continue;
    return lines;
  }
}

/** The helpers' keys are on that machine, in that account: taking them off another one would only look done. */
async function stillInCharge(fleet: Fleet, a: Address, here: Here): Promise<void> {
  if (fleet.inChargeAt && !await isInCharge(fleet.inChargeAt, a, await here('keys', {}))) {
    throw new ConfigError(`${fleet.inCharge} is in charge at ${fleet.inChargeAt}, and ${a.ssh} leads to another machine or account now. Give a new machine another name. Nothing was changed.`);
  }
}

async function whoIsInCharge(o: AddOptions, team: Member[], fleet: Fleet, away: Machine[]): Promise<Member> {
  // Also when another one takes over: the helpers' keys have to come off it.
  if (away.some((m) => m.name === fleet.inCharge)) throw new ConfigError(`${fleet.inCharge} is in charge, but it can't be reached now. Wake it up and try again. If it is gone for good, delete ${fleetFile()} and add your machines again. Nothing was saved.`);
  const lead = team.find((m) => m.name === fleet.inCharge);
  if (lead?.address) await stillInCharge(fleet, lead.address, lead.here);
  const given = team.find((m) => m.name === o.answers.inCharge);
  if (o.answers.inCharge && !given) throw new ConfigError(`${o.answers.inCharge} can't be in charge: it can't be reached now.`);
  if (given || team.length === 1) return given ?? team[0];
  const stays = (m: Member) => m.checked?.laptop === false;
  const at = Math.max(0, team.findIndex((m) => m.name === fleet.inCharge), fleet.inCharge ? -1 : team.findIndex(stays));
  o.write(`\n${bold('Which machine is in charge?')} It keeps the job list, so pick one that stays on.`);
  return team[await o.screen.one(team.map((m, i) => ({ text: m.name, note: `${m.checked ? (m.checked.laptop ? 'laptop' : 'desktop, stays on') : 'not checked'}${i === at ? ' · suggested' : ''}` })), at)];
}

async function whichRepos(o: AddOptions, fleet: Fleet): Promise<string[]> {
  if (o.answers.repos) return o.answers.repos;
  const current = await resolveRepo(o.exec, o.repoDir);
  const chosen = fleet.repos.length ? fleet.repos : current ? [current] : [];
  if (!o.interactive) return chosen;
  const r = await o.exec('gh', ['repo', 'list', '--limit', '30', '--no-archived', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner'], { timeoutMs: 30_000 });
  const yours = r.code === 0 ? r.stdout.split('\n').filter((n) => REPO.test(n)) : [];
  const names = [...new Set([...chosen, ...(current ? [current] : []), ...yours])].slice(0, Math.max(8, chosen.length + 1));
  o.write(`\n${bold('Which repos should your team watch?')}`);
  const picked = await o.screen.many(names.map((n) => ({ text: n, picked: chosen.includes(n), note: n === current ? 'this folder' : undefined })), {
    what: 'a repo, like owner/name',
    row: (text) => (REPO.test(text) ? { text } : `"${plain(text)}" isn't a repo: use owner/name.`),
  });
  return picked.map((p) => p.text);
}

async function whichModel(o: AddOptions, team: Member[], fleet: Fleet): Promise<Model | undefined> {
  const signedIn = (m: Model) => team.some((t) => t.checked?.[m.agent].state === 'ok');
  if (o.answers.model) {
    if (!signedIn(o.answers.model)) throw new ConfigError(`--model ${o.answers.model.model}: no machine is signed in to ${NAMES[o.answers.model.agent]}. Nothing was saved.`);
    return o.answers.model;
  }
  const models = MODELS.filter(signedIn);
  if (!models.length) return undefined;
  const at = Math.max(0, models.findIndex((m) => m.agent === fleet.agent && m.model === fleet.models.write));
  if (!o.interactive) return models[at];
  o.write(`\n${bold('Which model should plan and write the fixes?')} It runs on your own account. Best at coding first.`);
  return models[await o.screen.one(models.map((m, i) => ({ text: m.name, note: [m.note, i === 0 && 'recommended'].filter(Boolean).join(' · ') || undefined })), at)];
}

/** Lets the helpers in on the machine in charge, and gives every machine its copy of the settings. Returns what didn't work. */
async function joinUp(o: { exec: Exec; fleet: Fleet; before: Fleet; team: Member[]; away: Machine[]; inCharge: Member; self: Member; selfHost?: string; write: (line: string) => void }): Promise<string[]> {
  const { team, inCharge, self } = o;
  let { fleet } = o;
  const left: string[] = [];
  const behind: Member[] = [];
  const helpers = team.filter((m) => m !== inCharge);
  let trusted: { lookup: string; keys: { type: string; key: string }[] } | undefined;
  let address = o.before.inCharge === inCharge.name ? o.before.inChargeAt : undefined;
  if (helpers.length) {
    const own = await inCharge.here('keys', {});
    if (!own.host.length) throw new ConfigError(`${inCharge.name} doesn't let anyone in over SSH yet. On a Mac, turn on System Settings > General > Sharing > Remote Login. Nothing was saved.`);
    const at = { host: inCharge.address?.host ?? o.selfHost ?? `${ownName()}.local`, port: inCharge.address?.port ?? '22', user: own.user };
    address = written(at);
    trusted = { lookup: hostName(at), keys: own.host };
    // This machine checked who it is, so it says so before anything changes if the keys don't match.
    if (inCharge.address) await checkKeys(o.exec, inCharge.address, own.host);
    const allowed = await Promise.all(helpers.map(async (m) => ({ name: m.name, key: (await m.here('keys', {})).own })));
    const ids = new Map([...allowed, { name: inCharge.name, key: own.own }].map((m) => [m.name, m.key.key]));
    fleet = { ...fleet, machines: fleet.machines.map((m) => ({ ...m, id: ids.get(m.name) ?? m.id })) };
    const stays = o.before.inCharge === inCharge.name;
    await inCharge.here('allow', { helpers: allowed, keep: stays ? o.away.map((m) => m.name) : [] });
    if (o.away.length) left.push(`${o.away.map((m) => m.name).join(', ')}: can't be reached now, so ${stays ? 'it keeps its old settings' : `${inCharge.name} doesn't let it in`}. Run \`gridbuild machines add\` when it is back.`);
  }
  // Another machine was in charge until now: its helpers' keys go.
  const old = team.find((m) => m.name === o.before.inCharge);
  if (old && old !== inCharge) await old.here('allow', { helpers: [] });
  for (const m of team) {
    // The addresses are as you gave them here, so they may mean nothing on another machine.
    const machines = m === self ? fleet.machines : fleet.machines.map(({ name, id }) => ({ name, id }));
    const saved = m.here('save', { fleet: { ...fleet, machines, thisMachine: m.name, inChargeAt: address }, trust: m === inCharge ? undefined : trusted });
    if (m === self || m === inCharge) await saved;
    else await saved.catch((err) => { behind.push(m); left.push(`${m.name} didn't save the team's settings: ${why(err)}`); });
  }
  for (const m of helpers.filter((x) => !behind.includes(x))) {
    const r = await m.here('hello', {}).catch((err) => ({ ok: false, why: why(err) }));
    if (!r.ok) left.push(`${m.name} can't reach ${inCharge.name}: ${r.why}. On ${inCharge.name}, check that Remote Login is on, then run \`gridbuild machines add\` again.`);
  }
  o.write(`\n${left.length ? yellow('!') : green('✓')} Saved${helpers.length ? `, and ${left.length ? 'some helpers can\'t reach' : 'every helper reaches'} ${inCharge.name}` : ''}.`);
  return left;
}

/** All that finding the missing keys takes, by name: no one said yes to sending a key that is in a command. */
function namesOnly(config: object): object {
  const c = config as { baseBranch?: unknown; github?: { repo?: unknown }; agent?: { env?: unknown }; proof?: Record<string, { run?: unknown } | undefined> };
  const proof = (['ios', 'android'] as const).flatMap((p) => {
    const run = c.proof?.[p]?.run;
    return typeof run === 'string' ? [[p, { run: ['build', ...(run.match(/EXPO_PUBLIC_\w+=/g) ?? [])].join(' ') }]] : [];
  });
  return { baseBranch: c.baseBranch, github: { repo: c.github?.repo }, agent: { env: c.agent?.env }, proof: Object.fromEntries(proof) };
}

/** The keys this folder's app needs, to each machine that takes them. Before the app is tried there: it may not open without. */
async function giveKeys(o: AddOptions, team: Member[]): Promise<string[]> {
  const config = localConfig(o.repoDir);
  const repo = config && await resolveRepo(o.exec, o.repoDir);
  // Looking makes a copy of the repo on each machine, so only for an app that will be built there.
  if (!repo || o.answers.tryBuild === false && !o.answers.keysFile) return [];
  // Known before anything is sent, so the settings of a project that has one of them in a command stay here.
  if (o.answers.keysFile) await readKeysFile(o.answers.keysFile, [], process.cwd(), repo);
  const named = o.machines.map((m) => parseMachine(m).name);
  const left: string[] = [];
  const machines = (await Promise.all(team.map(async (m) => {
    const ask = async () => m.here('missingKeys', { repo, config: m.ssh ? await keylessConfig(o.exec, namesOnly(config)) : config, ...(m.ssh ? {} : { dir: o.repoDir }) }, 20 * 60_000);
    const missing = await ask().catch((err): string[] => { left.push(`${m.name}: couldn't tell which keys your app's builds miss there: ${why(err)}`); return []; });
    return { name: m.name, here: m.here, missing, bystander: m.ssh !== undefined && !named.includes(m.name) };
  }))).filter((m) => m.missing.length);
  return [...left, ...await sendAppKeys({ screen: o.screen, interactive: o.interactive, write: o.write, repo, machines, file: o.answers.keysFile, dir: process.cwd() })];
}

type Built = Map<string, Tried[]>;

async function tryApp(o: AddOptions, team: Member[], left: string[]): Promise<Built> {
  const built: Built = new Map();
  const config = localConfig(o.repoDir);
  if (!config) {
    if (o.answers.tryBuild !== false) left.push(`No ${CONFIG_FILE} in this folder, so no app was tried. In your app's repo, run \`gridbuild init\`, then \`gridbuild machines add\` again.`);
    return built;
  }
  const repo = await resolveRepo(o.exec, o.repoDir);
  if (!(o.answers.tryBuild ?? await o.screen.confirm(`\nBuild your app on each machine now? This runs its code there, and can take many minutes.`, true))) return built;
  const began = Date.now();
  const problems = new Map<string, string>();
  const lines = (spin: string) => team.flatMap((m) => {
    const name = `  ${m.name.padEnd(Math.max(...team.map((t) => t.name.length)) + 2)}`;
    const tried = built.get(m.name);
    if (problems.has(m.name)) return [`${name}${yellow('!')} ${problems.get(m.name)}`];
    if (!tried) return [`${name}${spin} building, ${Math.floor((Date.now() - began) / 60_000)} min so far`];
    return tried.map((t) => `${name}${NAMES[t.platform].padEnd(9)}${t.result === 'opened' ? `${green('✓')} opened` : `${yellow('!')} ${t.result === 'failed' ? 'the build does not work yet' : 'not tried'}`}`);
  });
  await o.screen.live(lines, Promise.all(team.map(async (m) => {
    try {
      if (m.ssh && !repo) throw new Error('this repo has no GitHub address to copy it from');
      const tried = await m.here('build', { repo: repo ?? 'local/app', config: m.ssh ? await keylessConfig(o.exec, config) : config, ...(m.ssh ? {} : { dir: o.repoDir }) }, 2 * 3600_000);
      built.set(m.name, tried);
      for (const t of tried) if (t.result !== 'opened') left.push(`${m.name}, ${NAMES[t.platform]}: ${plain(firstLine(t.detail))}`);
    } catch (err) {
      problems.set(m.name, why(err));
      left.push(`${m.name}: the app wasn't tried: ${why(err)}`);
    }
  })));
  return built;
}

function showTeam(write: (line: string) => void, fleet: Fleet, team: Member[], built: Built): void {
  write(`\n${bold('Your team')}`);
  const wide = Math.max(...team.map((m) => m.name.length));
  for (const m of team) {
    // Seen working when the app was built here, else what the check found.
    const tried = built.get(m.name);
    const films = (['ios', 'android'] as const).filter((p) => (tried ? tried.some((t) => t.platform === p && t.result === 'opened') : m.checked?.[p].state === 'ok')).map((p) => NAMES[p]);
    write(`  ${green('●')} ${bold(m.name.padEnd(wide))}   ${(m.name === fleet.inCharge ? 'in charge' : 'helper').padEnd(9)}   ${films.join(' + ') || dim('no devices yet')}`);
  }
}

/** `gridbuild machines`. */
export function listMachines(fleet: Fleet): string {
  if (!fleet.machines.length) return 'No machines yet. Build your team: `gridbuild machines add`';
  const wide = Math.max(...fleet.machines.map((m) => m.name.length));
  const model = MODELS.find((m) => m.agent === fleet.agent && m.model === fleet.models.write)?.name ?? fleet.models.write;
  return [
    ...fleet.machines.map((m) => `${bold(m.name.padEnd(wide))}   ${(m.name === fleet.inCharge ? 'in charge' : 'helper').padEnd(9)}   ${m.name === fleet.thisMachine ? dim('this one') : m.ssh ?? ''}`.trimEnd()),
    '',
    `Repos: ${fleet.repos.join(', ') || 'none'}`,
    ...(model ? [`Model: ${model}, unless a repo's ${CONFIG_FILE} names one`] : []),
  ].join('\n');
}

/** `gridbuild machines remove <name>`: takes it out, and its key off the machine in charge. */
export async function removeMachine(o: Pick<AddOptions, 'exec' | 'terminal' | 'interactive' | 'here' | 'write'>, name: string): Promise<boolean> {
  const fleet = await readFleet();
  const gone = fleet.machines.find((m) => m.name === name);
  if (!gone) throw new ConfigError(`No machine "${plain(name)}". You have: ${fleet.machines.map((m) => m.name).join(', ') || 'none'}`);
  if (name === fleet.thisMachine) throw new ConfigError(`${name} is this machine. Remove it from another one.`);
  if (name === fleet.inCharge) throw new ConfigError(`${name} is in charge. Pick another one first: \`gridbuild machines add --in-charge <name>\`.`);
  const machines = fleet.machines.filter((m) => m.name !== name);
  const others = machines.filter((m) => m.name !== fleet.thisMachine);
  const unknown = others.filter((m) => !addressOf(m, fleet));
  if (unknown.length) throw new ConfigError(`This machine has no address for ${unknown.map((m) => m.name).join(', ')}, so run this on the machine you built your team from. Nothing was changed.`);
  const left: string[] = [];
  let kept = false;
  for (const m of others) {
    let connection: Connection | undefined;
    try {
      const a = await lookUp(o.exec, addressOf(m, fleet)!);
      connection = await connect(o.exec, a, { terminal: o.interactive ? o.terminal : undefined });
      const there = overSsh(connection.run);
      if (m.name === fleet.inCharge) await stillInCharge(fleet, a, there);
      await there('leave', { name });
    } catch (err) {
      kept ||= m.name === fleet.inCharge;
      left.push(m.name === fleet.inCharge
        ? `${m.name} still lets ${name} ask for Gridbuild's work: ${why(err)} To end that, run this again when it is back, or delete the line ending in "gridbuild-helper:${name}" from ~/.ssh/authorized_keys there.`
        : `${m.name} still lists ${name}: ${why(err)}`);
    } finally {
      await connection?.close();
    }
  }
  const keysLeft = await deleteKeysOn(o, gone, fleet);
  // Last, and not while its key still works: then this can be run again.
  if (!kept) await o.here('leave', { name });
  o.write(left.length ? `${name} isn't fully removed:\n${left.map((l) => `  - ${l}`).join('\n')}` : `${green('✓')} ${name} is out of your team. Gridbuild itself is still installed there.`);
  if (keysLeft) o.write(`${yellow('!')} ${keysLeft}`);
  return !left.length;
}

/** Its apps' keys go with it. Returns what is left to do when they couldn't be deleted. */
async function deleteKeysOn(o: Pick<AddOptions, 'exec' | 'terminal' | 'interactive' | 'write'>, m: Machine, fleet: Fleet): Promise<string | undefined> {
  const still = (reason: string) => `Any app keys Gridbuild saved on ${m.name} are still there: ${reason} To delete them, run \`gridbuild secret remove --all\` on ${m.name} itself. If you lost that machine, replace the keys.`;
  const address = addressOf(m, fleet);
  if (!address) return still('this machine has no address for it.');
  let connection: Connection | undefined;
  try {
    connection = await connect(o.exec, await lookUp(o.exec, address), { terminal: o.interactive ? o.terminal : undefined });
    const there = overSsh(connection.run);
    await sameMachine(m, there);
    const count = await there('dropKeys', {});
    if (count) o.write(`${green('✓')} Deleted ${count} app key${count === 1 ? '' : 's'} on ${m.name}.`);
    return undefined;
  } catch (err) { return still(why(err).replace(/\.?$/, '.')); } finally { await connection?.close(); }
}
