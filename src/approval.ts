// Plan approvals: a bigger task waits as `plan-proposed`, with its plan on the issue, until a
// person approves it with `gridbuild approve <task id>` on this machine, or on GitHub (the
// approval label or an `approve` reply from someone with write access).
//
// While another `gridbuild once` holds the state folder's lock, `gridbuild approve` must not
// rewrite the task list, so it leaves a file in <stateDir>/approvals/ that the next `once` applies.
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerDeps } from './runner.ts';
import { readState, writeState } from './state-file.ts';
import type { Activity, Queue, QueueItem } from './types.ts';

export const isWaiting = (item: QueueItem) => item.state === 'plan-proposed';

export function waitingMessage(item: QueueItem): string {
  return `Task ${item.task.id} has a plan waiting for approval before any code is written. Run \`gridbuild approve ${item.task.id}\` to go ahead.`;
}

const dir = (stateDir: string) => join(stateDir, 'approvals');
const fileFor = (stateDir: string, id: string) => join(dir(stateDir), `${encodeURIComponent(id)}.json`);

/** Leaves an approval for the next `gridbuild once` to apply. */
export async function requestApproval(stateDir: string, id: string, by: string): Promise<void> {
  await writeState(fileFor(stateDir, id), { by, at: new Date().toISOString() });
}

/** Queues a waiting task again and logs who approved its plan. */
export async function approve(queue: Queue, activity: Activity, item: QueueItem, by: string): Promise<void> {
  await queue.approve(item.task.id, by);
  await activity.log('task.approved', { task: item.task.id, what: 'plan', by });
}

/** Applies approvals left by `gridbuild approve` and approvals given in each task's source. */
export async function checkApprovals(d: RunnerDeps): Promise<void> {
  const stateDir = d.config.stateDir;
  const files = new Map<string, string>();
  for (const name of await readdir(dir(stateDir)).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue;
    const id = decodeURIComponent(name.slice(0, -5));
    // The file is the approval; a damaged one only loses who gave it.
    let saved: { by?: unknown } | undefined;
    try {
      saved = (await readState(join(dir(stateDir), name))) as { by?: unknown } | undefined;
    } catch (err) {
      await d.activity.log('approval.failed', { task: id, error: (err as Error).message });
    }
    files.set(id, typeof saved?.by === 'string' && saved.by ? saved.by : 'gridbuild approve');
  }
  for (const item of await d.queue.list()) {
    if (!isWaiting(item)) continue;
    let by = files.get(item.task.id);
    const source = d.sources.find((s) => s.name === item.task.source);
    if (!by && source?.approval && item.waitingSince) {
      try {
        by = await source.approval(item.task, item.waitingSince);
      } catch (err) {
        await d.activity.log('approval.failed', { task: item.task.id, error: (err as Error).message });
      }
    }
    if (by) await approve(d.queue, d.activity, item, by);
  }
  // Applied, or for a task that is no longer waiting.
  for (const id of files.keys()) await rm(fileFor(stateDir, id), { force: true });
}
