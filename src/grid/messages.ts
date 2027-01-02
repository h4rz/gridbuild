// How machines talk to the one in charge: one SSH command per message, over the user's own SSH.
// The message goes in on stdin and one line comes back on stdout. The machine in charge never
// connects out, and nothing listens on a port except the SSH server that was there already.
//
// What a working machine sends (ask, renew, ready, end, resume) can be sent again after a lost reply: asking
// twice gives the same job, and spending is sent as a total. A person's assign, unassign and stop act
// on the job as it is when they arrive, so they are never sent again on their own.
import type { AgentProvider } from '../config.ts';
import type { Exec } from '../exec.ts';
import { firstLine } from '../exec.ts';
import { REPO } from '../fleet.ts';
import type { Spend } from '../limits.ts';
import { GridError, type Claim, type GridStatus, type Job, type JobList, type Machine, type NewJob, type Outcome, type PackedFix, type Platform, type PrText, type Work } from './jobs.ts';

/** Raised when a message changes shape, so an older Gridbuild is told to update instead of guessing. */
const VERSION = 2;
/** Starts the reply's line. A shell's startup files may print lines of their own before it. */
const MARK = 'gridbuild-reply ';

type ClaimRef = Omit<Claim, 'machine'>;

/** Every message, and what it gets back. */
interface Messages {
  ask: [Omit<Machine, 'name'> & { look?: boolean; job?: Omit<NewJob, 'task'> & { issue: string; title: string } }, Work | { wait: string } | { ready: true }];
  renew: [ClaimRef & { spent: Spend; fix?: PackedFix }, boolean];
  ready: [ClaimRef & { spent: Spend; fix: PackedFix; pr: PrText }, boolean];
  end: [ClaimRef & { spent: Spend; outcome: Outcome }, boolean];
  resume: [ClaimRef & { spent: Spend }, Work | { wait: string }];
  assign: [{ job: string; to: string }, Job];
  unassign: [{ job: string }, Job];
  stop: [{ job: string }, Job];
  status: [Record<string, never>, GridStatus];
}
type Type = keyof Messages;

/** Talks to the machine in charge, from that machine itself or from another one. */
export type Grid = <T extends Type>(type: T, body: Messages[T][0]) => Promise<Messages[T][1]>;

/** The machine in charge didn't answer, or had a problem that may pass. The message may have arrived. */
export class Unreachable extends Error {}

const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

type Fields = Record<string, unknown>;
const bad = (what: string): never => { throw new GridError(`Not a valid message: ${what}`); };
const object = (v: unknown, what: string): Fields => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Fields) : bad(what));
const text = (v: unknown, what: string): string => (typeof v === 'string' && v ? v : bad(what));
const amount = (v: unknown, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : bad(what));
const commit = (v: unknown, what: string): string => (typeof v === 'string' && COMMIT.test(v) ? v : bad(what));
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], what: string): T => (allowed.includes(v as T) ? (v as T) : bad(what));
const list = <T>(v: unknown, each: (x: unknown) => T, what: string): T[] => (Array.isArray(v) ? v.map(each) : bad(what));

const flag = (v: unknown, what: string): boolean => (typeof v === 'boolean' ? v : bad(what));
const match = (v: unknown, re: RegExp, what: string): string => (typeof v === 'string' && re.test(v) ? v : bad(what));
const maybe = <T>(v: unknown, read: (x: unknown, what: string) => T, what: string): T | undefined => (v === undefined ? undefined : read(v, what));
const platforms = (v: unknown) => list(v, (p): Platform => oneOf(p, ['ios', 'android'], 'platforms'), 'platforms');

const fixOf = (v: unknown): PackedFix => {
  const f = object(v, 'fix');
  return {
    base: commit(f.base, 'fix.base'), commit: commit(f.commit, 'fix.commit'),
    summary: maybe(f.summary, object, 'fix.summary'),
    authors: maybe(f.authors, (v) => list(v, (a) => (typeof a === 'string' ? a : bad('fix.authors')), 'fix.authors'), 'fix.authors'), bundle: match(f.bundle, /^[A-Za-z0-9+/]+=*$/, 'fix.bundle'),
  };
};

const spend = (v: unknown): Spend => {
  const s = object(v, 'spent');
  return { usd: amount(s.usd, 'spent.usd'), runs: amount(s.runs, 'spent.runs'), unknown: amount(s.unknown, 'spent.unknown') };
};

const keyMark = (v: unknown) => {
  const k = object(v, 'outcome.needsKey');
  return { salt: text(k.salt, 'outcome.needsKey.salt'), hash: match(k.hash, /^[0-9a-f]{64}$/, 'outcome.needsKey.hash'), opened: maybe(k.opened, text, 'outcome.needsKey.opened') };
};

const keysFor = (v: unknown) => {
  const k = object(v, 'keysFor');
  return { stops: list(k.stops, (j) => text(j, 'keysFor.stops'), 'keysFor.stops'), opened: text(k.opened, 'keysFor.opened') };
};

const newJob = (v: unknown): NewJob => {
  const j = object(v, 'job');
  const issue = match(j.issue, /^\d+$/, 'job.issue');
  return {
    repo: match(j.repo, REPO, 'job.repo'), platforms: platforms(j.platforms), agent: oneOf(j.agent, ['claude', 'codex'], 'job.agent'),
    task: { id: `github-${issue}`, source: 'github', ref: issue, title: text(j.title, 'job.title'), body: '' },
  };
};

function apply(jobs: JobList, from: string, type: unknown, b: Fields): unknown {
  const claim = (): Claim => ({ machine: from, job: text(b.job, 'job'), attempt: amount(b.attempt, 'attempt') });
  switch (type) {
    case 'ask':
      return jobs.ask({
        name: from,
        platforms: platforms(b.platforms),
        agents: list(b.agents, (a): AgentProvider => oneOf(a, ['claude', 'codex'], 'agents'), 'agents'),
        repos: list(b.repos, (r) => text(r, 'repos'), 'repos'),
        freeMemoryGb: maybe(b.freeMemoryGb, amount, 'freeMemoryGb'),
        freeDiskGb: maybe(b.freeDiskGb, amount, 'freeDiskGb'),
        month: match(b.month, /^\d{4}-\d{2}$/, 'month'),
        spent: spend(b.spent),
        keysFor: maybe(b.keysFor, keysFor, 'keysFor'),
      }, { look: maybe(b.look, flag, 'look'), job: maybe(b.job, newJob, 'job') });
    case 'renew':
      return jobs.renew(claim(), spend(b.spent), b.fix === undefined ? undefined : fixOf(b.fix));
    case 'ready': {
      const pr = object(b.pr, 'pr');
      return jobs.ready(claim(), spend(b.spent), fixOf(b.fix), {
        title: text(pr.title, 'pr.title'), body: text(pr.body, 'pr.body'), draft: flag(pr.draft, 'pr.draft'),
        labels: list(pr.labels, (l) => text(l, 'pr.labels'), 'pr.labels'),
      });
    }
    case 'end': {
      const o = object(b.outcome, 'outcome');
      return jobs.end(claim(), spend(b.spent), {
        state: oneOf(o.state, ['waiting', 'failed', 'blocked'], 'outcome.state'),
        reason: o.reason === undefined ? undefined : text(o.reason, 'outcome.reason'),
        needsKey: maybe(o.needsKey, keyMark, 'outcome.needsKey'),
      });
    }
    case 'resume': return jobs.resume(claim(), spend(b.spent));
    case 'assign': return jobs.assign(text(b.job, 'job'), text(b.to, 'to'));
    case 'unassign': return jobs.unassign(text(b.job, 'job'));
    case 'stop': return jobs.stop(text(b.job, 'job'));
    case 'status': return jobs.status();
    default: return bad(`type ${JSON.stringify(type)}`);
  }
}

/**
 * On the machine in charge: answers one message. `from` is the sender's name, from the command its
 * SSH key is allowed to run, and never from the message, so a machine can't speak for another.
 */
export function answer(jobs: JobList, from: string, message: string): string {
  const reply = (r: Fields) => `${MARK}${JSON.stringify({ v: VERSION, ...r })}\n`;
  try {
    if (!MACHINE.test(from)) bad('the machine name');
    let parsed: unknown;
    try { parsed = JSON.parse(message); } catch { bad('not JSON'); }
    const m = object(parsed, 'not an object');
    if (m.v !== VERSION) throw new GridError('This machine and the one in charge run different versions of Gridbuild. Update both.');
    return reply({ ok: true, value: apply(jobs, from, m.type, object(m.body, 'body')) });
  } catch (err) {
    // Anything but a refusal, such as a full disk, may pass: the sender tries again.
    return reply({ ok: false, error: (err as Error).message, refused: err instanceof GridError });
  }
}

const pack = (type: Type, body: unknown) => JSON.stringify({ v: VERSION, type, body });

function unpack(output: string, otherwise: string): unknown {
  const line = output.split('\n').findLast((l) => l.startsWith(MARK));
  let r: { v?: unknown; ok?: unknown; value?: unknown; error?: unknown; refused?: unknown };
  try {
    r = JSON.parse(line!.slice(MARK.length));
  } catch {
    throw new Unreachable(otherwise);
  }
  if (r.v !== VERSION) throw new GridError('This machine and the one in charge run different versions of Gridbuild. Update both.');
  if (r.ok) return r.value;
  throw r.refused ? new GridError(String(r.error)) : new Unreachable(`The machine in charge had a problem: ${r.error}`);
}

/** The machine in charge talking to its own list. The same path as SSH, so both behave the same. */
export function localGrid(jobs: JobList, name: string): Grid {
  return (async (type: Type, body: unknown) => unpack(answer(jobs, name, pack(type, body)), 'No answer')) as Grid;
}

/**
 * Another machine, over SSH. `to` is from `sshToMachineInCharge`: Gridbuild's own key, a checked host
 * key, and nothing of this machine shared. That key runs one command there, whatever is asked for.
 */
export function sshGrid(exec: Exec, to: { host: string; args: string[] }): Grid {
  const args = [...to.args, '--', to.host, 'grid'];
  return (async (type: Type, body: unknown) => {
    const r = await exec('ssh', args, { input: pack(type, body), timeoutMs: 120_000 });
    const why = r.timedOut ? 'it took too long to answer' : firstLine(r.stderr) || (r.code ? `ssh stopped with code ${r.code}` : 'it sent no reply');
    return unpack(r.stdout, `Can't reach the machine in charge (${to.host}): ${why}`);
  }) as Grid;
}

/**
 * Renews a claim while the work goes on. `lost` aborts when the job is no longer this machine's, or
 * when renewing is refused for good (another version of Gridbuild), so the work stops. Being out of reach is no reason to stop: the claim may well be good when the
 * machine in charge is back, and until it answers nothing can be published anyway.
 */
export function keepClaim(grid: Grid, claim: ClaimRef, spent: () => Spend | Promise<Spend>, everyMs = 60_000): { lost: AbortSignal; stop(): void } {
  const lost = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const next = () => { if (!stopped) timer = setTimeout(() => void renew(), everyMs); };
  const renew = async () => {
    let held = true;
    try {
      // Only these fields: `claim` may be the whole job, with a fix older than the one just saved.
      held = await grid('renew', { job: claim.job, attempt: claim.attempt, spent: await spent() });
    } catch (err) {
      // Out of reach: try again.
      if (err instanceof GridError) held = false;
    }
    if (!held && !stopped) {
      stopped = true;
      lost.abort();
    }
    next();
  };
  next();
  return { lost: lost.signal, stop() { stopped = true; clearTimeout(timer); } };
}
