// The job list several machines share. It lives on one machine, the one in charge: free machines
// ask it for work, and it alone opens pull requests.
//
// A claim runs out unless its machine keeps renewing it, and every time a job is handed out it gets
// a new attempt number. A machine that lost its job, or slept through a rescue, holds an old number,
// so nothing it sends can change the job. Times come only from this machine's clock.
//
// Each message arrives in its own process, so the list is in SQLite (part of Node): one change at a
// time across processes, and a crash leaves the list as it was before the change.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentProvider } from '../config.ts';
import { monthOf, usd, type Spend } from '../limits.ts';
import type { DeviceProvider, Task } from '../types.ts';

export type Platform = DeviceProvider['platform'];

/** What a machine says about itself when it asks for work. */
export interface Machine {
  name: string;
  platforms: Platform[];
  /** The coding agents it is signed in to. */
  agents: AgentProvider[];
  /** The repos set up on it, as "owner/name". */
  repos: string[];
  freeMemoryGb: number;
  freeDiskGb: number;
}

/** A committed fix. Whoever takes the job over starts from it, and films and tests it again. */
export interface Fix {
  base: string;
  commit: string;
}

export interface Attempt {
  machine: string;
  startedAt: number;
  /** All the AI spend of this attempt so far. */
  spent: Spend;
}

/**
 * `waiting`: for a free machine. `publishing`: the work is done and the machine in charge is opening
 * the pull request. `blocked`: needs a person. `stopped`: ended by a person, and nobody picks it up.
 */
export type JobState = 'waiting' | 'working' | 'publishing' | 'done' | 'failed' | 'blocked' | 'stopped';

export interface Job {
  /** "owner/name#42". */
  id: string;
  repo: string;
  task: Task;
  platforms: Platform[];
  agent: AgentProvider;
  state: JobState;
  /** The attempt number is the position in this list, from 1. The last one is the only one that counts. */
  attempts: Attempt[];
  /** While `working`: when the claim runs out. */
  leaseUntil?: number;
  /** The claim got extra time because the list was out of reach. Once, until its machine renews it. */
  graced?: boolean;
  /** Only this machine may take it. */
  only?: string;
  fix?: Fix;
  /** How many times a machine stopped answering while it had this job, since a person last put it in the list. */
  lost: number;
  /** Why it failed, or what it needs from a person. */
  reason?: string;
  pr?: string;
}

/** A job handed to a machine. */
export interface Work {
  job: string;
  attempt: number;
  repo: string;
  task: Task;
  fix?: Fix;
  /** What every attempt so far has spent, this one included. */
  spent: Spend;
}

/** Which attempt is speaking. */
export interface Claim {
  machine: string;
  job: string;
  attempt: number;
}

export interface GridStatus {
  machines: (Machine & { seenAt: number })[];
  jobs: Job[];
  /** This month's AI spend on every job in the list, from all repos. */
  month: Spend;
}

export type Outcome = { state: 'waiting' | 'failed' | 'blocked'; reason?: string };

/** Refused, with a reason for the person who asked. */
export class GridError extends Error {}

export interface JobListOptions {
  now?: () => number;
  /** How long a claim lasts without being renewed. */
  leaseMs?: number;
  /** Less free memory or disk than this, and a machine gets no new job. */
  minMemoryGb?: number;
  minDiskGb?: number;
  /** Most AI spend in a calendar month. Once reached, no job is handed out. */
  perMonthUsd?: number;
}

export type JobList = ReturnType<typeof jobList>;

/** After a machine stopped answering this many times on one job, the job is the likely reason. */
const MAX_LOST = 3;

interface State {
  machines: GridStatus['machines'];
  jobs: Job[];
  months: Record<string, Spend>;
  /** The last change, to notice that the list was out of reach. */
  changedAt: number;
}

const none = (): Spend => ({ usd: 0, runs: 0, unknown: 0 });
const plus = (a: Spend, b: Spend): Spend => ({ usd: a.usd + b.usd, runs: a.runs + b.runs, unknown: a.unknown + b.unknown });
export const jobSpend = (job: Job): Spend => job.attempts.reduce((sum, a) => plus(sum, a.spent), none());

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Why this machine can't run this job, or undefined when it can. */
function mismatch(job: Job, m: Machine): string | undefined {
  if (!m.repos.some((r) => sameRepo(r, job.repo))) return `${job.repo} isn't set up on ${m.name}`;
  const missing = job.platforms.filter((p) => !m.platforms.includes(p));
  if (missing.length) return `${m.name} can't run ${missing.map((p) => (p === 'ios' ? 'iOS' : 'Android')).join(' or ')}`;
  if (!m.agents.includes(job.agent)) return `${m.name} isn't signed in to ${job.agent === 'claude' ? 'Claude Code' : 'Codex'}`;
  return undefined;
}

/** The job a person means by "42", "#42" or "owner/name#42". */
function find(s: State, ref: string): Job {
  const text = ref.replace(/^#/, '');
  const found = s.jobs.filter((j) => j.id.toLowerCase() === text.toLowerCase() || j.task.ref === text);
  if (found.length > 1) throw new GridError(`More than one repo has a job ${text}. Say which: ${found.map((j) => j.id).join(', ')}`);
  if (!found[0]) throw new GridError(`There is no job ${text} in the list`);
  return found[0];
}

export function jobList(file: string, o: JobListOptions = {}) {
  const now = o.now ?? Date.now;
  const { leaseMs = 10 * 60_000, minMemoryGb = 4, minDiskGb = 10 } = o;
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 10_000 });
  db.exec('CREATE TABLE IF NOT EXISTS grid (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)');

  function load(): State {
    const row = db.prepare('SELECT state FROM grid WHERE id = 1').get();
    return row ? (JSON.parse(row.state as string) as State) : { machines: [], jobs: [], months: {}, changedAt: now() };
  }

  /** One change, alone: other processes wait for it. Nothing is saved when `fn` throws. */
  function change<T>(fn: (s: State) => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const s = load();
      // This machine was off or asleep, so nobody could renew. Give each claim one more lease, or a
      // restart here would take work away from machines that never stopped.
      if (now() - s.changedAt > leaseMs / 2) {
        for (const j of s.jobs) if (j.state === 'working' && !j.graced) Object.assign(j, { leaseUntil: now() + leaseMs, graced: true });
      }
      s.changedAt = now();
      const result = fn(s);
      db.prepare('INSERT INTO grid (id, state) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state').run(JSON.stringify(s));
      db.exec('COMMIT');
      return result;
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }

  const lapsed = (j: Job) => j.state === 'working' && j.leaseUntil! < now();
  const holder = (j: Job) => (j.state === 'working' ? j.attempts.at(-1)!.machine : undefined);
  const renewed = (j: Job) => Object.assign(j, { leaseUntil: now() + leaseMs, graced: undefined });
  const settle = (j: Job, state: JobState, reason?: string) => Object.assign(j, { state, reason, leaseUntil: undefined, graced: undefined });

  function handOver(j: Job): Work {
    return { job: j.id, attempt: j.attempts.length, repo: j.repo, task: j.task, fix: j.fix, spent: jobSpend(j) };
  }

  /**
   * Counts what an attempt has spent, then returns its job if that attempt still counts. An old
   * attempt's money was spent all the same, so it is counted first. `spent` is the attempt's total
   * and never goes down, so a message sent twice, or late, counts once.
   */
  function heard(s: State, c: Claim, spent: Spend, states: JobState[]): Job | undefined {
    const j = s.jobs.find((x) => x.id === c.job);
    const attempt = j?.attempts[c.attempt - 1];
    if (!j || !attempt || attempt.machine !== c.machine) return undefined;
    const machine = s.machines.find((m) => m.name === c.machine);
    if (machine) machine.seenAt = now();
    const before = attempt.spent;
    const total = { usd: Math.max(before.usd, spent.usd), runs: Math.max(before.runs, spent.runs), unknown: Math.max(before.unknown, spent.unknown) };
    const more = { usd: total.usd - before.usd, runs: total.runs - before.runs, unknown: total.unknown - before.unknown };
    attempt.spent = total;
    const month = monthOf(new Date(now()));
    s.months[month] = plus(s.months[month] ?? none(), more);
    return c.attempt === j.attempts.length && states.includes(j.state) ? j : undefined;
  }

  /** Puts a job back in the list, for one machine or for any. An attempt in progress stops counting. */
  function putBack(j: Job, only?: string): void {
    if (j.state === 'publishing' || j.state === 'done') throw new GridError(j.pr ? `${j.id} is done: ${j.pr}` : `${j.id} is finished, and its pull request is being opened`);
    settle(j, 'waiting');
    Object.assign(j, { only, lost: 0 });
  }

  return {
    /** Returns false when the job is in the list already, whatever its state. */
    add(job: { repo: string; task: Task; platforms: Platform[]; agent: AgentProvider }): boolean {
      return change((s) => {
        const id = `${job.repo}#${job.task.ref}`;
        if (s.jobs.some((j) => j.id.toLowerCase() === id.toLowerCase())) return false;
        s.jobs.push({ ...job, id, state: 'waiting', attempts: [], lost: 0 });
        return true;
      });
    },

    /** A free machine asks for work. A machine that has a job already gets the same one again. */
    ask(machine: Machine): Work | { wait: string } {
      return change((s) => {
        s.machines = [...s.machines.filter((m) => m.name !== machine.name), { ...machine, seenAt: now() }];
        const held = s.jobs.find((j) => holder(j) === machine.name);
        if (held) return handOver(renewed(held));
        if (machine.freeMemoryGb < minMemoryGb) return { wait: `less than ${minMemoryGb} GB of memory is free` };
        if (machine.freeDiskGb < minDiskGb) return { wait: `less than ${minDiskGb} GB of disk is free` };
        const month = s.months[monthOf(new Date(now()))] ?? none();
        if (o.perMonthUsd !== undefined && month.usd >= o.perMonthUsd) return { wait: `the monthly limit of ${usd(o.perMonthUsd)} is reached` };

        for (const j of s.jobs.filter(lapsed)) {
          if (j.lost + 1 >= MAX_LOST) settle(j, 'failed', `${MAX_LOST} times, the machine working on it stopped answering`);
        }
        const open = s.jobs.filter((j) => !mismatch(j, machine) && (lapsed(j) || (j.state === 'waiting' && (!j.only || j.only === machine.name))));
        // A job given to this machine, then a fix that only needs its proof, then the oldest.
        const job = open.find((j) => j.only === machine.name) ?? open.find((j) => j.fix) ?? open[0];
        if (!job) return { wait: 'no job for this machine' };
        // Its machine stopped, so the job is anyone's now, even if it was given to that machine.
        const lost = job.state === 'working' ? job.lost + 1 : job.lost;
        if (job.state === 'working') job.only = undefined;
        job.attempts.push({ machine: machine.name, startedAt: now(), spent: none() });
        Object.assign(job, { state: 'working', reason: undefined, leaseUntil: now() + leaseMs, graced: undefined, lost });
        return handOver(job);
      });
    },

    /**
     * Keeps a claim, and saves its fix once that is committed. False when the job is no longer this
     * attempt's: stop working on it. A claim that ran out is still good until another machine takes it.
     */
    renew(c: Claim, spent: Spend, fix?: Fix): boolean {
      return change((s) => {
        const j = heard(s, c, spent, ['working']);
        if (!j) return false;
        renewed(j);
        if (fix) j.fix = fix;
        return true;
      });
    },

    /** The work is done: exactly `fix` was tested and filmed. From here on only the machine in charge has it. */
    ready(c: Claim, spent: Spend, fix: Fix): boolean {
      return change((s) => {
        const j = heard(s, c, spent, ['working', 'publishing']);
        if (!j) return false;
        // Sent again after a lost reply: what is being published doesn't change.
        if (j.state === 'working') settle(j, 'publishing').fix = fix;
        return true;
      });
    },

    /** The machine is done with the job without a pull request. `waiting` gives it back to the list. */
    end(c: Claim, spent: Spend, outcome: Outcome): boolean {
      return change((s) => {
        const j = heard(s, c, spent, ['working']);
        if (!j) return false;
        settle(j, outcome.state, outcome.reason);
        return true;
      });
    },

    /** For the machine in charge: the pull request is open, or couldn't be. */
    published(id: string, attempt: number, result: { pr: string } | { error: string }): void {
      change((s) => {
        const j = find(s, id);
        if (j.state !== 'publishing' || j.attempts.length !== attempt) throw new GridError(`Attempt ${attempt} of ${j.id} isn't waiting for its pull request`);
        if ('pr' in result) Object.assign(settle(j, 'done'), { pr: result.pr });
        else settle(j, 'failed', result.error);
      });
    },

    /** Gives a job to one machine, taking it from another if it has to. It waits for that machine. */
    assign(ref: string, machine: string): Job {
      return change((s) => {
        const j = find(s, ref);
        const m = s.machines.find((x) => x.name.toLowerCase() === machine.toLowerCase());
        if (!m) throw new GridError(`No machine called ${machine} has asked for work yet. Known: ${s.machines.map((x) => x.name).join(', ') || 'none'}`);
        const why = mismatch(j, m);
        if (why) throw new GridError(`Can't give ${j.id} to ${m.name}: ${why}`);
        if (holder(j) === m.name) j.only = m.name;
        else putBack(j, m.name);
        return j;
      });
    },

    /** Puts a job back in the list, for any free machine. */
    unassign(ref: string): Job {
      return change((s) => {
        const j = find(s, ref);
        putBack(j);
        return j;
      });
    },

    /** Ends a job. Nobody picks it up until a person assigns or unassigns it. */
    stop(ref: string): Job {
      return change((s) => {
        const j = find(s, ref);
        putBack(j);
        return settle(j, 'stopped');
      });
    },

    /** Only reads. */
    status(): GridStatus {
      const s = load();
      return { machines: s.machines, jobs: s.jobs, month: s.months[monthOf(new Date(now()))] ?? none() };
    },

    close: () => db.close(),
  };
}
