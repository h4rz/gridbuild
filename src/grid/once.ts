// `gridbuild once <issue>` in a team: the job goes through the shared list, so no other machine works the same
// issue, and the machine in charge opens the pull request.
import { hideSavedKeys } from '../app-keys.ts';
import { checkApprovals } from '../approval.ts';
import { connect, createLabels } from '../backlog.ts';
import { everyProject, monthCapMessage } from '../limits.ts';
import { readyFor, refuseDuplicate, type RunnerDeps } from '../runner.ts';
import type { PullRequest, Task } from '../types.ts';
import { takeCharge } from './charge.ts';
import type { Team } from './team.ts';
import { lookForJob, ownTasks, takeJob } from './work.ts';

export async function onceInTeam(d: RunnerDeps, t: Team, task: Task): Promise<PullRequest | undefined> {
  await hideSavedKeys(d.exec, d.config);
  const github = await connect(d);
  const { repo } = github;
  const known = (await t.grid('status', {})).jobs.find((j) => j.id.toLowerCase() === `${repo}#${task.ref}`.toLowerCase());
  if (known?.state === 'done') throw new Error(`Task ${task.id} is already done: ${known.pr}`);
  const look = await lookForJob(d, t, repo);
  await checkApprovals(d);
  const capped = monthCapMessage(d.config, await everyProject(d.config, await d.activity.read()));
  if (capped) throw new Error(capped);
  // First: one that another machine has by now no longer waits for a key here.
  await ownTasks(d, t, repo);
  await readyFor(d, task);
  if (!known) await refuseDuplicate(d, task);
  // Nobody looks after the list while `gridbuild watch` isn't running, so here this command does, for this job only.
  const charge = t.jobs && takeCharge(d, { ...t, jobs: t.jobs }, github, { only: known?.id ?? `${repo}#${task.ref}` });
  try {
    if (charge) await createLabels(github);
    await charge?.ready;
    const did = await takeJob(d, t, { repo, look, own: await ownTasks(d, t, repo), start: async () => {}, issue: task });
    if ('wait' in did) throw new Error(`Can't start ${task.id}: ${did.wait}`);
  } finally {
    await charge?.stop();
  }
  return (await d.queue.list()).find((i) => i.task.id === task.id && i.state === 'done')?.pr;
}
