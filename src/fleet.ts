// ~/.gridbuild/config.json: your machines, and what holds for all of them: the repos, models and limits.
// The only code that reads or writes that file. Each repo's own settings stay in its gridbuild.json.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, findSecrets, obj, positiveNumber, strings } from './config.ts';
import { readState, writeState } from './state-file.ts';

export interface Machine {
  /** What you call it, such as "studio". */
  name: string;
  /** Where SSH reaches it: a host, user@host, or a name from your SSH settings. None for the machine this file is on. */
  ssh?: string;
}

export interface Fleet {
  machines: Machine[];
  /** The name of the machine that keeps the job list and opens the pull requests. */
  inCharge?: string;
  /** "owner/name" on GitHub. */
  repos: string[];
  models: { plan?: string; write?: string };
  limits: { perTaskUsd?: number; perMonthUsd?: number };
}

export const fleetFile = () => join(homedir(), '.gridbuild', 'config.json');

/** Letters and numbers first, so neither can pass for an option of a command it is given to. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const SSH = /^([A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*$/;
const REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_.][\w.-]*$/;

export function parseFleet(raw: unknown, file = fleetFile()): Fleet {
  const wrong = (why: string) => new ConfigError(`${file}: ${why}`);
  const c = obj(raw, file);
  const secrets = findSecrets(c);
  if (secrets.length) throw wrong(`it must not hold secrets (${secrets.join(', ')})`);
  if (c.machines !== undefined && !Array.isArray(c.machines)) throw wrong('"machines" must be a list');
  const machines = ((c.machines ?? []) as unknown[]).map((value, i): Machine => {
    const m = obj(value, `machines[${i}]`);
    if (typeof m.name !== 'string' || !NAME.test(m.name)) throw wrong(`"machines[${i}].name" must be letters, numbers and dashes, like "studio"`);
    if (m.ssh !== undefined && (typeof m.ssh !== 'string' || !SSH.test(m.ssh))) throw wrong(`"machines[${i}].ssh" must be a host, user@host, or a name from your SSH settings`);
    return { name: m.name, ...(m.ssh ? { ssh: m.ssh } : {}) };
  });
  const twice = machines.find((m, i) => machines.findIndex((x) => x.name.toLowerCase() === m.name.toLowerCase()) !== i);
  if (twice) throw wrong(`two machines are named "${twice.name}"`);
  if (machines.filter((m) => !m.ssh).length > 1) throw wrong('only one machine, this one, can be without "ssh"');
  if (c.inCharge !== undefined && !machines.some((m) => m.name === c.inCharge)) throw wrong(`"inCharge" must be the name of one of the machines, not "${c.inCharge}"`);
  const repos = strings(c.repos, 'repos');
  const odd = repos.find((r) => !REPO.test(r));
  if (odd !== undefined) throw wrong(`"repos" takes "owner/name", not "${odd}"`);
  const models = obj(c.models, 'models');
  for (const step of ['plan', 'write']) if (models[step] !== undefined && (typeof models[step] !== 'string' || !models[step])) throw wrong(`"models.${step}" must be a model name`);
  const limits = obj(c.limits, 'limits');
  return {
    machines,
    inCharge: c.inCharge,
    repos,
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
