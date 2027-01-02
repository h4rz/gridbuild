// The job list several machines share. It lives on one machine, the one in charge: free machines
// ask it for work, and it alone opens pull requests.
//
// A claim runs out unless its machine keeps renewing it, and every time a job is handed out it gets
// a new attempt number. A machine that lost its job, or slept through a rescue, holds an old number,
// so nothing it sends can change the job. Times come only from this machine's clock.
//
// Each message arrives in its own process, so the list is in SQLite (part of Node): one change at a
// time across processes, and a crash leaves the list as it was before the change.
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { KeyMark } from '../app-keys.ts';
import type { AgentProvider } from '../config.ts';
import { addSpend, monthCap, monthOf, NO_SPEND, type Spend } from '../limits.ts';
import type { DeviceProvider, Task } from '../types.ts';

export type Platform = DeviceProvider['platform'];

/** What a machine says about itself when it asks for work. */
export interface Machine {
  name: string;
  platforms: Platform[];
  /** The coding agents it is signed in to. */
  agents: AgentProvider[];
  /** The repos it takes jobs from, as "owner/name". */
  repos: string[];
  /** Undefined: it can't tell. */
  freeMemoryGb?: number;
  freeDiskGb?: number;
  /** All it spent on AI this month, in every project, jobs from this list or not. `month` is like "2026-11". */
  month: string;
  spent: Spend;
  /** The stops for a key it has, or goes on without (the salt of each `KeyMark`), and when the app opened there with its keys. */
  keysFor?: { stops: string[]; opened: string };
}

/** A committed fix. Whoever takes the job over starts from it, and films and tests it again. */
export interface Fix {
  base: string;
  commit: string;
  /** What the AI engineer said about it. */
  summary?: object;
  /** Everyone whose words it was made from: none of them may be without write access when a build gets keys. */
  authors?: string[];
}
/** With the commits themselves, as a git bundle in base64. */
export type PackedFix = Fix & { bundle: string };

/** The pull request a machine wrote, for the machine in charge to open. */
export interface PrText {
  title: string;
  body: string;
  draft: boolean;
  labels: string[];
}

/**
 * `waiting`: for a free machine. `publishing`: the work is done and the machine in charge is opening
 * the pull request. `blocked`: needs a person. `stopped`: ended by a person, and nobody picks it up.
 */
export type JobState = 'waiting' | 'working' | 'publishing' | 'done' | 'failed' | 'blocked' | 'stopped';

export interface NewJob {
  /** "owner/name". */
  repo: string;
  task: Task;
  platforms: Platform[];
  agent: AgentProvider;
}

export interface Job extends NewJob {
  /** "owner/name#42". */
  id: string;
  /** In the list because of its label on GitHub, so it goes when the label does. */
  labelled?: boolean;
  /** `stopped` because that label went, not by a person: it goes on when the label is back. */
  unlabelled?: boolean;
  state: JobState;
  /** The attempt number is the position in this list, from 1. The last one is the only one that counts. */
  attempts: { machine: string; startedAt: number }[];
  /** All each machine has spent on this job. */
  spent: (Spend & { machine: string })[];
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
  /** While `blocked` for a key: a machine that has it takes the job by itself. */
  needsKey?: KeyMark;
  /** While `working`: the key it needed when this machine took it. If the machine gives it back or is gone, it goes to one that has that key too. */
  neededKey?: KeyMark;
  /** Machines that stopped for a key, and when the app had opened there. Not again until it opens there with other keys. */
  keyStops?: Record<string, string>;
  pr?: string;
  /** Gridbuild's label on the issue now. */
  label?: string;
}

/** A job handed to a machine. */
export interface Work {
  job: string;
  attempt: number;
  task: Task;
  fix?: PackedFix;
  /** What other machines have spent on it. */
  spentElsewhere: Spend;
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
}

export type Outcome = { state: 'waiting' | 'failed' | 'blocked'; reason?: string; /** Blocked for a key. `opened`: when the app opened there with its keys. */ needsKey?: KeyMark & { opened?: string } };

/** Why a job is blocked that goes on by itself where the key is. Never which key. */
export const NEEDS_KEY = 'needs a key';

/** There is nothing to do, and nothing holds jobs back. */
export const NO_JOB = 'no job for this machine';

/** Refused, with a reason for the person who asked. */
export class GridError extends Error {}

/** What the machine in charge says about a repo each time it looks after it. */
export interface Tended {
  /** Why no new job may start. */
  hold?: string;
  /** The monthly limit. */
  perMonthUsd?: number;
  /** How many more pull requests the repo takes. */
  room?: number;
  /** Only this job may start: `gridbuild once` is running there, not `watch`. */
  only?: string;
}

export type JobList = ReturnType<typeof jobList>;

/** After a machine stopped answering this many times on one job, the job is the likely reason. */
const MAX_LOST = 3;
/** Nobody looked after a repo for this long: `gridbuild watch` isn't running on the machine in charge. */
const TENDED_MS = 3 * 60_000;

interface State {
  machines: GridStatus['machines'];
  jobs: (Job & {
    request?: PrText;
    /** The `keyStamp` its text, and the commits of its fix, were searched with. Until that is today's, no machine gets them. */
    textFor?: string;
    fixFor?: string;
  })[];
  repos: (Tended & { repo: string; at: number })[];
  /** The last change, to notice that the list was out of reach. */
  changedAt: number;
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What every machine together spent on AI in `month`. */
export const teamSpend = (machines: Machine[], month: string): Spend =>
  machines.filter((m) => m.month === month).reduce((sum, m) => addSpend(sum, m.spent), NO_SPEND);

/** Why this machine can't run this job, or undefined when it can. */
function mismatch(job: Job, m: Machine): string | undefined {
  if (!m.repos.some((r) => sameRepo(r, job.repo))) return `\`gridbuild watch\` hasn't run for ${job.repo} on ${m.name}`;
  const missing = job.platforms.filter((p) => !m.platforms.includes(p));
  if (missing.length) return `${m.name} can't run ${missing.map((p) => (p === 'ios' ? 'iOS' : 'Android')).join(' or ')}`;
  if (!m.agents.includes(job.agent)) return `${m.name} isn't signed in to ${job.agent === 'claude' ? 'Claude Code' : 'Codex'}`;
  return undefined;
}

/** The job a person means by "42", "#42" or "owner/name#42". */
function find(s: State, ref: string): State['jobs'][number] {
  const text = ref.replace(/^#/, '');
  const found = s.jobs.filter((j) => j.id.toLowerCase() === text.toLowerCase() || j.task.ref === text);
  if (found.length > 1) throw new GridError(`More than one repo has a job ${text}. Say which: ${found.map((j) => j.id).join(', ')}`);
  if (!found[0]) throw new GridError(`There is no job ${text} in the list`);
  return found[0];
}

/** Changes every text in a value. */
const inAll = (v: unknown, text: (t: string) => string): unknown => (typeof v === 'string' ? text(v) : Array.isArray(v) ? v.map((x) => inAll(x, text))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inAll(x, text)])) : v);

export function jobList(file: string, o: { now?: () => number; leaseMs?: number; /** Which keys this machine keeps. Empty: none. */ keyStamp?: () => string } = {}) {
  const now = o.now ?? Date.now;
  /** It may have a key of this machine in it, which only the machine itself can look for. */
  const unsearched = (stamp?: string) => { const today = o.keyStamp?.() ?? ''; return !!today && stamp !== today; };
  const { leaseMs = 10 * 60_000 } = o;
  mkdirSync(dirname(file), { recursive: true });
  // Loaded here, and not at the top: some versions of Node print a warning when it is.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { timeout: 10_000 });
  chmodSync(file, 0o600);
  db.exec(`CREATE TABLE IF NOT EXISTS grid (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bundles (job TEXT PRIMARY KEY, data TEXT NOT NULL)`);

  function load(): State {
    const row = db.prepare('SELECT state FROM grid WHERE id = 1').get();
    return row ? (JSON.parse(row.state as string) as State) : { machines: [], jobs: [], repos: [], changedAt: now() };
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
  const renewed = <J extends Job>(j: J) => Object.assign(j, { leaseUntil: now() + leaseMs, graced: undefined });
  const settle = <J extends Job>(j: J, state: JobState, reason?: string) => Object.assign(j, { state, reason, needsKey: undefined, neededKey: undefined, leaseUntil: undefined, graced: undefined });
  const bundleOf = (j: Job) => db.prepare('SELECT data FROM bundles WHERE job = ?').get(j.id)?.data as string;

  function setFix(j: State['jobs'][number], { bundle, ...fix }: PackedFix): void {
    if (fix.commit !== j.fix?.commit) delete j.fixFor;
    delete j.textFor;
    j.fix = fix;
    db.prepare('INSERT INTO bundles (job, data) VALUES (?, ?) ON CONFLICT (job) DO UPDATE SET data = excluded.data').run(j.id, bundle);
  }

  function handOver(j: State['jobs'][number]): Work {
    const me = j.attempts.at(-1)!.machine;
    return {
      job: j.id, attempt: j.attempts.length, task: shown(j).task, fix: j.fix && { ...j.fix, bundle: bundleOf(j) },
      spentElsewhere: j.spent.filter((x) => x.machine !== me).reduce(addSpend, NO_SPEND),
    };
  }

  /** Why its saved fix can't go to a machine yet, not even to the one that made it. */
  const unread = (j: State['jobs'][number]) => (j.fix && (unsearched(j.fixFor) || unsearched(j.textFor)) ? 'the machine in charge first searches its saved fix for your keys. Try again in a minute' : undefined);

  /** Why no job of this repo may start. */
  function closed(s: State, job: State['jobs'][number]): string | undefined {
    const r = s.repos.find((x) => sameRepo(x.repo, job.repo));
    if (!r || now() - r.at > TENDED_MS || (r.only && r.only !== job.id)) return `\`gridbuild watch\` isn't running for ${job.repo} on the machine in charge`;
    const searching = unread(job);
    if (searching) return searching;
    const over = monthCap(r.perMonthUsd, teamSpend(s.machines, monthOf(new Date(now()))));
    if (over ?? r.hold) return over ?? r.hold;
    const coming = s.jobs.filter((j) => j !== job && sameRepo(j.repo, job.repo) && (j.state === 'publishing' || (j.state === 'working' && !lapsed(j)))).length;
    return r.room !== undefined && coming >= r.room ? 'enough pull requests are open or on their way (publicRepo.maxOpenPrs)' : undefined;
  }

  /**
   * Counts what a machine has spent on a job, then returns the job if that attempt still counts. An old
   * attempt's money was spent all the same, so it is counted first. `spent` is the machine's total for the
   * job and never goes down, so a message sent twice, or late, counts once.
   */
  function heard(s: State, c: Claim, spent: Spend, states: JobState[]): State['jobs'][number] | undefined {
    const j = s.jobs.find((x) => x.id === c.job);
    if (!j || j.attempts[c.attempt - 1]?.machine !== c.machine) return undefined;
    const machine = s.machines.find((m) => m.name === c.machine);
    const before = j.spent.find((x) => x.machine === c.machine) ?? NO_SPEND;
    const total = { machine: c.machine, usd: Math.max(before.usd, spent.usd), runs: Math.max(before.runs, spent.runs), unknown: Math.max(before.unknown, spent.unknown) };
    j.spent = [...j.spent.filter((x) => x.machine !== c.machine), total];
    if (machine) {
      machine.seenAt = now();
      // Until it says what its whole month is, the next time it asks for work.
      if (machine.month === monthOf(new Date(now()))) machine.spent = addSpend(machine.spent, { usd: total.usd - before.usd, runs: total.runs - before.runs, unknown: total.unknown - before.unknown });
    }
    return c.attempt === j.attempts.length && states.includes(j.state) ? j : undefined;
  }

  /** Stopped for a key this machine has, and the app opened there with it since it last stopped there. */
  const keyIsHere = (j: Job, { name, keysFor }: Machine) => {
    const mark = j.needsKey ?? j.neededKey;
    return !!mark && !!keysFor?.stops.includes(mark.salt) && j.keyStops?.[name] !== keysFor.opened;
  };

  /** The key it needed stays noted. */
  const begin = <J extends Job>(j: J) => {
    const neededKey = j.needsKey ?? j.neededKey;
    return Object.assign(renewed(settle(j, 'working')), { neededKey });
  };

  /** Puts a job back in the list, for one machine or for any. An attempt in progress stops counting. */
  function putBack(j: Job, only?: string): void {
    if (j.state === 'publishing' || j.state === 'done') throw new GridError(j.pr ? `${j.id} is done: ${j.pr}` : `${j.id} is finished, and its pull request is being opened`);
    settle(j, 'waiting');
    Object.assign(j, { only, lost: 0, unlabelled: undefined });
  }

  /** For anyone who asks: without what the AI engineer wrote, and without text that may have a key in it. */
  const shown = ({ request, fix, textFor, fixFor, ...j }: State['jobs'][number]): Job => ({
    ...j, ...(fix ? { fix: { base: fix.base, commit: fix.commit } } : {}),
    ...(unsearched(textFor) ? { task: { ...j.task, title: `Issue ${j.task.ref}` }, reason: j.reason && (j.needsKey ? NEEDS_KEY : '`gridbuild status` on the machine in charge says why') } : {}),
  });
  /** Gives up a claim. If the job needed a key, any machine could take it now, so it waits for one that has it. */
  const giveBack = (j: Job) => {
    const { neededKey } = j;
    settle(j, 'waiting');
    if (neededKey) settle(j, 'blocked', NEEDS_KEY).needsKey = neededKey;
  };

  function put(s: State, job: NewJob & { labelled?: boolean }): boolean {
    const id = `${job.repo}#${job.task.ref}`;
    if (s.jobs.some((j) => j.id.toLowerCase() === id.toLowerCase())) return false;
    s.jobs.push({ ...job, id, state: 'waiting', attempts: [], spent: [], lost: 0 });
    return true;
  }

  return {
    /** Returns false when the job is in the list already, whatever its state. */
    add(job: NewJob & { labelled?: boolean }): boolean {
      return change((s) => put(s, job));
    },

    /**
     * A free machine asks for work. A machine that has a job already gets the same one again. `look` only
     * asks whether there is any. `job` asks for that one, as a person did: it goes in the list if it isn't there,
     * and a refusal with the reason leaves the list as it was.
     */
    ask(machine: Machine, o: { look?: boolean; job?: NewJob } = {}): Work | { wait: string } | { ready: true } {
      return change((s) => {
        const { keysFor, ...about } = machine;
        const before = s.machines.find((m) => m.name === machine.name);
        const has = (repo: string) => machine.repos.some((r) => sameRepo(r, repo));
        // Each repo has its own `gridbuild watch`, and each of them names only its own.
        const repos = [...machine.repos, ...(before?.repos ?? []).filter((r) => !has(r))];
        s.machines = [...s.machines.filter((m) => m !== before), { ...about, repos, seenAt: now() }];

        const held = s.jobs.find((j) => holder(j) === machine.name);
        if (held && !has(held.repo) && !lapsed(held)) return { wait: `${machine.name} has ${held.id}` };
        let mine = held && has(held.repo) ? held : undefined;
        // Its key was taken away while Gridbuild was stopped there.
        const lostKey = !!mine?.neededKey && !o.look && !keyIsHere(mine, machine);
        if (lostKey) { giveBack(mine!); mine = undefined; }
        let job: State['jobs'][number] | undefined;
        if (o.job) {
          const added = put(s, o.job);
          job = find(s, `${o.job.repo}#${o.job.task.ref}`);
          const busy = holder(job);
          const moved = job.state === 'stopped' && !job.unlabelled ? 'a person stopped it' : job.only && job.only !== machine.name ? `it was given to ${job.only}` : undefined;
          const keyed = job.needsKey ?? job.neededKey;
          const why = mismatch(job, machine) ?? (moved && `${moved}. Run \`gridbuild assign ${job.task.ref} ${machine.name}\` first`) ?? (busy && busy !== machine.name && !lapsed(job) ? `${busy} is working on it` : job === mine ? undefined
            : keyed && !keyIsHere(job, machine) ? `it needs a key, and the app hasn't opened with that key on ${machine.name}. To try it there anyway, run \`gridbuild assign ${job.task.ref} ${machine.name}\` first` : closed(s, job));
          if (why) {
            if (!lostKey) throw new GridError(`Can't start ${job.id}: ${why}`);
            // Not an error, which would undo that the other job was given back.
            if (added) s.jobs = s.jobs.filter((j) => j !== job);
            return { wait: why };
          }
          if (job !== mine) {
            if (mine) giveBack(mine);
            // Still this machine's job, when a person gave it to this one.
            const { only } = job;
            putBack(job);
            Object.assign(job, { only, neededKey: keyed });
          }
        } else if (!mine) {
          for (const j of s.jobs.filter(lapsed)) {
            if (j.lost + 1 >= MAX_LOST) settle(j, 'failed', `${MAX_LOST} times, the machine working on it stopped answering`);
          }
          const fits = s.jobs.filter((j) => !mismatch(j, machine) && ((lapsed(j) && (!j.neededKey || keyIsHere(j, machine))) || ((j.state === 'waiting' || (j.state === 'blocked' && keyIsHere(j, machine))) && (!j.only || j.only === machine.name))));
          const open = fits.filter((j) => !closed(s, j));
          // A job given to this machine, then a fix that only needs its proof, then the oldest.
          job = open.find((j) => j.only === machine.name) ?? open.find((j) => j.fix) ?? open[0];
          if (!job) return { wait: fits[0] ? closed(s, fits[0])! : NO_JOB };
        }
        if (o.look) return { ready: true };
        if (mine && (!job || job === mine)) {
          renewed(mine);
          const searching = unread(mine);
          return searching ? { wait: searching } : handOver(mine);
        }

        // Its machine stopped, so the job is anyone's now, even if it was given to that machine.
        if (job!.state === 'working') Object.assign(job!, { lost: job!.lost + 1, only: undefined });
        job!.attempts.push({ machine: machine.name, startedAt: now() });
        return handOver(begin(job!));
      });
    },

    /**
     * Keeps a claim, and saves its fix once that is committed. False when the job is no longer this
     * attempt's: stop working on it. A claim that ran out is still good until another machine takes it.
     */
    renew(c: Claim, spent: Spend, fix?: PackedFix): boolean {
      return change((s) => {
        const j = heard(s, c, spent, ['working', 'publishing', 'done']);
        if (j?.state === 'working') {
          renewed(j);
          if (fix) setFix(j, fix);
        }
        return !!j;
      });
    },

    /** The work is done: exactly `fix` was tested and filmed. From here on only the machine in charge has it. */
    ready(c: Claim, spent: Spend, fix: PackedFix, pr: PrText): boolean {
      return change((s) => {
        const j = heard(s, c, spent, ['working', 'publishing', 'done']);
        // Sent again after a lost reply: what is being published doesn't change.
        if (j?.state === 'working') {
          setFix(j, fix);
          settle(j, 'publishing').request = pr;
        }
        return !!j;
      });
    },

    /** The machine is done with the job without a pull request. `waiting` gives it back to the list. */
    end(c: Claim, spent: Spend, outcome: Outcome): boolean {
      return change((s) => {
        const j = heard(s, c, spent, ['working']);
        if (!j) return false;
        if (outcome.state === 'waiting') giveBack(j);
        else settle(j, outcome.state, outcome.reason);
        delete j.textFor;
        if (outcome.needsKey) {
          const { opened, ...mark } = outcome.needsKey;
          j.needsKey = mark;
          if (opened) j.keyStops = { ...j.keyStops, [c.machine]: opened };
        }
        return true;
      });
    },

    /** A person gave the machine what it was waiting for, such as a yes to its plan, or told it to try again, so the same attempt goes on. */
    resume(c: Claim, spent: Spend): Work | { wait: string } {
      return change((s) => {
        const j = heard(s, c, spent, ['blocked', 'failed']);
        if (!j) return { wait: 'the job is no longer with this machine' };
        const held = s.jobs.find((x) => holder(x) === c.machine);
        const why = held ? `${c.machine} has ${held.id}` : closed(s, j);
        if (why) return { wait: why };
        delete j.keyStops?.[c.machine];
        return handOver(begin(j));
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
        return shown(j);
      });
    },

    /** Puts a job back in the list, for any free machine. */
    unassign(ref: string): Job {
      return change((s) => {
        const j = find(s, ref);
        putBack(j);
        return shown(j);
      });
    },

    /** Ends a job. Nobody picks it up until a person assigns or unassigns it. */
    stop(ref: string): Job {
      return change((s) => {
        const j = find(s, ref);
        putBack(j);
        return shown(settle(j, 'stopped'));
      });
    },

    /** Only reads. */
    status(): GridStatus {
      const s = load();
      return { machines: s.machines, jobs: s.jobs.map(shown) };
    },

    // The rest is for the machine in charge only. No message reaches it.

    /** It is looking after this repo now. Until it is again, jobs may start within `t`. */
    tend(repo: string, t: Tended): void {
      change((s) => { s.repos = [...s.repos.filter((r) => !sameRepo(r.repo, repo)), { ...t, repo, at: now() }]; });
    },

    /** Takes this machine's keys out of the text it keeps, which goes to other machines. `stamp` is from before the keys were read. */
    hide(text: (t: string) => string, stamp: string): void {
      change((s) => {
        for (const j of s.jobs) {
          j.task.title = text(j.task.title);
          if (j.reason) j.reason = text(j.reason);
          if (j.fix?.summary) j.fix.summary = inAll(j.fix.summary, text) as object;
          if (j.request) Object.assign(j.request, { title: text(j.request.title), body: text(j.request.body) });
          j.textFor = stamp;
        }
      });
    },

    /** The saved fixes of a repo that weren't searched for the keys this machine has now. */
    unsearchedFixes(repo: string): { id: string; task: Task; fix: PackedFix }[] {
      return load().jobs.filter((j) => j.fix && j.state !== 'done' && j.state !== 'publishing' && sameRepo(j.repo, repo) && unsearched(j.fixFor))
        .map((j) => ({ id: j.id, task: j.task, fix: { ...j.fix!, bundle: bundleOf(j) } }));
    },

    /** That exact fix was searched. One with a key in it goes to nobody: the next machine starts over. */
    searchedFix(id: string, commit: string, stamp: string, hasKey: boolean): void {
      change((s) => {
        const j = s.jobs.find((x) => x.id === id);
        if (j?.fix?.commit !== commit || j.state === 'done' || j.state === 'publishing') return;
        if (!hasKey) { j.fixFor = stamp; return; }
        delete j.fix;
        db.prepare('DELETE FROM bundles WHERE job = ?').run(id);
      });
    },

    /** The finished jobs of a repo whose pull requests it has to open. */
    unpublished(repo: string): { id: string; attempt: number; task: Task; fix: PackedFix; pr: PrText }[] {
      return load().jobs.filter((j) => j.state === 'publishing' && sameRepo(j.repo, repo))
        .map((j) => ({ id: j.id, attempt: j.attempts.length, task: j.task, fix: { ...j.fix!, bundle: bundleOf(j) }, pr: j.request! }));
    },

    /** The pull request is open, or couldn't be. */
    published(id: string, attempt: number, result: { pr: string } | { error: string }): void {
      change((s) => {
        const j = find(s, id);
        if (j.state !== 'publishing' || j.attempts.length !== attempt) throw new GridError(`Attempt ${attempt} of ${j.id} isn't waiting for its pull request`);
        delete j.request;
        delete j.textFor;
        if ('error' in result) return settle(j, 'failed', result.error);
        db.prepare('DELETE FROM bundles WHERE job = ?').run(j.id);
        return Object.assign(settle(j, 'done'), { pr: result.pr });
      });
    },

    /** What the issue's label says now. */
    setLabel(id: string, label: string | undefined): void {
      change((s) => { find(s, id).label = label; });
    },

    /**
     * What GitHub's labels say about a job. `was` is the job as it was before GitHub was asked: when it changed
     * meanwhile, the answer is too old. `has` is undefined when the issue is closed or lost the watch label.
     * True when the job went back in the list, because a person took Gridbuild's label off or put theirs back.
     */
    seen(was: Job, has: string[] | undefined): boolean {
      return change((s) => {
        const j = s.jobs.find((x) => x.id === was.id);
        if (!j || j.state !== was.state || j.attempts.length !== was.attempts.length || j.label !== was.label) return false;
        if (!has) {
          // One that needs a key would go on by itself too.
          if (!(j.state === 'waiting' || j.needsKey) || !j.labelled) return false;
          // One that was started keeps its attempt numbers, its fix and what it spent, for when the label is back.
          if (j.attempts.length) settle(j, 'stopped', 'its label was removed').unlabelled = true;
          else s.jobs = s.jobs.filter((x) => x !== j);
          return false;
        }
        const again = j.state === 'stopped' ? j.unlabelled : (j.state === 'failed' || j.state === 'blocked') && j.label && !has.includes(j.label);
        if (!again) return false;
        putBack(j);
        j.label = undefined;
        return true;
      });
    },

    close: () => db.close(),
  };
}

export const thisMonth = () => monthOf(new Date());
