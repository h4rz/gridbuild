// How `gridbuild status` shows the team: each machine, what it is doing, and the jobs.
import { usd } from '../limits.ts';
import { teamSpend, thisMonth, type GridStatus, type Job } from './jobs.ts';

/** Finished jobs shown, newest last. */
const ENDED = 10;

const ago = (ms: number) => (ms < 90_000 ? 'just now' : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} minutes ago` : ms < 36 * 3600_000 ? `${Math.round(ms / 3600_000)} hours ago` : `${Math.round(ms / 86_400_000)} days ago`);

export function formatTeam(s: GridStatus, team: { machines: string[]; inCharge: string }, now = Date.now()): string {
  const on = (j: Job) => j.attempts.at(-1)?.machine;
  const width = Math.max(...team.machines.map((m) => m.length));
  const machines = team.machines.map((name) => {
    const seen = s.machines.find((m) => m.name === name);
    const job = s.jobs.find((j) => j.state === 'working' && on(j) === name);
    const quiet = job && job.leaseUntil! < now ? ', but it stopped answering: another machine can take the job' : '';
    const room = seen?.freeMemoryGb === undefined ? '' : `, ${seen.freeMemoryGb} GB of memory and ${seen.freeDiskGb ?? '?'} GB of disk free`;
    const what = job ? `working on ${job.id}${quiet}` : seen ? `free${room}` : 'has not asked for work yet: run `gridbuild watch` on it';
    return `  ${name.padEnd(width)}  ${what}${seen ? ` (last heard ${ago(now - seen.seenAt)})` : ''}${name === team.inCharge ? ' [in charge]' : ''}`;
  });
  const ended = s.jobs.filter((j) => j.state === 'done' || j.state === 'stopped').slice(-ENDED);
  const jobs = [...s.jobs.filter((j) => j.state !== 'done' && j.state !== 'stopped'), ...ended].map((j) => {
    const where = j.state === 'waiting' ? (j.only ? `for ${j.only}` : '') : j.state === 'stopped' ? '' : `on ${on(j)}`;
    const attempt = j.attempts.length > 1 ? `attempt ${j.attempts.length}` : '';
    return `  ${j.state.padEnd(10)}  ${j.id}  ${j.task.title.slice(0, 50)}${[where, attempt, j.pr ?? j.reason?.slice(0, 160)].filter(Boolean).map((x) => `  ${x}`).join('')}`;
  });
  const spent = teamSpend(s.machines, thisMonth());
  return [
    'Machines:', ...machines,
    jobs.length ? '\nJobs:' : '\nNo jobs in the list yet.', ...jobs,
    `\nAI spend this month, all machines: ${usd(spent.usd)} over ${spent.runs} run${spent.runs === 1 ? '' : 's'}`,
  ].join('\n');
}
