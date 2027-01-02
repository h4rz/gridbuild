// ~/.gridbuild/config.json: your machines, and what holds for all of them: the repos, models and limits.
// The only code that reads or writes that file. Each machine has a copy, where `thisMachine` differs.
// Each repo's own settings stay in its gridbuild.json, and win.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, type AgentProvider, type Config, findSecrets, obj, positiveNumber, strings } from './config.ts';
import { readState, writeState } from './state-file.ts';

export interface Machine {
  /** What you call it, such as "studio". */
  name: string;
  /** Where SSH reaches it from here: a host, user@host, ssh://user@host:port, or a name from your SSH settings. */
  ssh?: string;
  /** The public key Gridbuild made for itself there. An address can lead to another machine or account later; this stays. */
  id?: string;
}

export interface Fleet {
  machines: Machine[];
  /** The name of the machine this file is on. */
  thisMachine?: string;
  /** The name of the machine that keeps the job list and opens the pull requests. */
  inCharge?: string;
  /** Where the helpers reach it with Gridbuild's own key, the same on every machine: nothing in it comes from one machine's SSH settings. */
  inChargeAt?: string;
  /** "owner/name" on GitHub. */
  repos: string[];
  /** The coding agent `models` are for. */
  agent?: AgentProvider;
  models: { plan?: string; write?: string };
  limits: { perTaskUsd?: number; perMonthUsd?: number };
}

export const fleetFile = () => join(homedir(), '.gridbuild', 'config.json');

/** Letters and numbers first, so neither can pass for an option of a command it is given to. */
export const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
export const SSH = /^(([A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*|ssh:\/\/([A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*(:\d{1,5})?)$/;
export const REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_.][\w.-]*$/;

export function parseFleet(raw: unknown, file = fleetFile()): Fleet {
  const wrong = (why: string) => new ConfigError(`${file}: ${why}`);
  const c = obj(raw, file);
  const secrets = findSecrets(c);
  if (secrets.length) throw wrong(`it must not hold secrets (${secrets.join(', ')})`);
  if (c.machines !== undefined && !Array.isArray(c.machines)) throw wrong('"machines" must be a list');
  const machines = ((c.machines ?? []) as unknown[]).map((value, i): Machine => {
    const m = obj(value, `machines[${i}]`);
    if (typeof m.name !== 'string' || !NAME.test(m.name)) throw wrong(`"machines[${i}].name" must be letters, numbers and dashes, like "studio"`);
    if (m.ssh !== undefined && (typeof m.ssh !== 'string' || !SSH.test(m.ssh))) throw wrong(`"machines[${i}].ssh" must be a host, user@host, ssh://user@host:port, or a name from your SSH settings`);
    if (m.id !== undefined && (typeof m.id !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(m.id))) throw wrong(`"machines[${i}].id" must be a public key`);
    return { name: m.name, ...(m.ssh ? { ssh: m.ssh } : {}), ...(m.id ? { id: m.id } : {}) };
  });
  const twice = machines.find((m, i) => machines.findIndex((x) => x.name.toLowerCase() === m.name.toLowerCase()) !== i);
  if (twice) throw wrong(`two machines are named "${twice.name}"`);
  for (const key of ['inCharge', 'thisMachine']) {
    if (c[key] !== undefined && !machines.some((m) => m.name === c[key])) throw wrong(`"${key}" must be the name of one of the machines, not "${c[key]}"`);
  }
  if (c.inChargeAt !== undefined && (typeof c.inChargeAt !== 'string' || !SSH.test(c.inChargeAt))) throw wrong('"inChargeAt" must be a host, user@host or ssh://user@host:port');
  const repos = strings(c.repos, 'repos');
  const odd = repos.find((r) => !REPO.test(r));
  if (odd !== undefined) throw wrong(`"repos" takes "owner/name", not "${odd}"`);
  if (c.agent !== undefined && c.agent !== 'claude' && c.agent !== 'codex') throw wrong('"agent" must be "claude" or "codex"');
  const models = obj(c.models, 'models');
  for (const step of ['plan', 'write']) if (models[step] !== undefined && (typeof models[step] !== 'string' || !models[step])) throw wrong(`"models.${step}" must be a model name`);
  const limits = obj(c.limits, 'limits');
  return {
    machines,
    thisMachine: c.thisMachine,
    inCharge: c.inCharge,
    inChargeAt: c.inChargeAt,
    repos,
    agent: c.agent,
    models: { plan: models.plan, write: models.write },
    limits: { perTaskUsd: positiveNumber(limits.perTaskUsd, 'limits.perTaskUsd'), perMonthUsd: positiveNumber(limits.perMonthUsd, 'limits.perMonthUsd') },
  };
}

/** Empty when there is no file yet: one machine working alone needs none. */
export async function readFleet(file = fleetFile()): Promise<Fleet> {
  return parseFleet(await readState(file), file);
}

/** Checks it first, so a file that can't be read back is never written. */
export async function writeFleet(fleet: Fleet, file = fleetFile()): Promise<void> {
  await writeState(file, parseFleet(fleet, file));
}

/** The limits and models set for all machines, where the repo's gridbuild.json sets none. */
export function withFleetSettings(config: Config, fleet: Fleet): Config {
  const { perTaskUsd = fleet.limits.perTaskUsd, perMonthUsd = fleet.limits.perMonthUsd } = config.limits;
  return withFleetModels({ ...config, limits: { perTaskUsd, perMonthUsd } }, fleet);
}

/** The models picked for all machines, for a repo whose gridbuild.json names none and uses the same coding agent. */
export function withFleetModels(config: Config, fleet: Fleet): Config {
  const { agent } = config;
  const named = [fleet.models.plan, fleet.models.write].filter((m) => m !== undefined);
  if (fleet.agent !== agent.provider || agent.model || agent.models.plan || agent.models.write) return config;
  if (agent.allowedModels.length && !named.every((m) => agent.allowedModels.includes(m))) return config;
  return { ...config, agent: { ...agent, models: { ...fleet.models } } };
}
