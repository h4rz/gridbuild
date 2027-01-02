// The tasks on this machine: one JSON file, rewritten atomically, so claim and done state
// survive restarts. A claim held by a process that has died can be taken again.
// `lockStateDir` makes sure only one Gridbuild process works in a state folder.
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hideKeysInState } from './redact.ts';
import type { KeyNeeded, PullRequest, Queue, QueueItem, Task } from './types.ts';

export function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The process working in this state folder now, such as `gridbuild watch`. */
export function workedBy(stateDir: string): number | undefined {
  try { const pid = Number(readFileSync(join(stateDir, 'gridbuild.lock'), 'utf8').trim()); return alive(pid) ? pid : undefined; } catch { return undefined; }
}

const watchFile = (stateDir: string) => join(stateDir, 'watch.pid');
export const noteWatch = (stateDir: string): void => writeFileSync(watchFile(stateDir), String(process.pid));
/** Whether that process is `gridbuild watch`, which goes on with the jobs that wait. `gridbuild once` doesn't. */
export function watched(stateDir: string): boolean {
  const pid = workedBy(stateDir);
  try { return pid !== undefined && Number(readFileSync(watchFile(stateDir), 'utf8')) === pid; } catch { return false; }
}

export class LockError extends Error {}

/**
 * Takes the state folder's lock: a file created atomically, holding this process's PID.
 * A lock left by a process that is no longer running is taken over.
 */
export function lockStateDir(stateDir: string): { release(): void } {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, 'gridbuild.lock');
  const tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(tmp, file); // fails if the lock exists, and never leaves a half-written one
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw err;
        const pid = Number(readFileSync(file, 'utf8').trim());
        if (alive(pid)) {
          throw new LockError(`Another Gridbuild process (PID ${pid}) is already working on this repo, with its state in ${stateDir}. Stop it first, or wait for it to finish.`);
        }
        unlinkSync(file);
      }
    }
  } finally {
    unlinkSync(tmp);
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      try {
        if (readFileSync(file, 'utf8').trim() === String(process.pid)) unlinkSync(file);
      } catch { /* already gone */ }
    },
  };
}

/** In a task's `authors`: someone nobody can name, so they never count as having write access. GitHub's deleted users are this too. */
export const UNKNOWN = '';

const noteGiven = (i: QueueItem) => { if (i.needsKey) i.givenKeys = [...(i.givenKeys ?? []).filter((k) => k.name !== i.needsKey!.name), i.needsKey]; };

export function fileQueue(stateDir: string): Queue {
  const file = join(stateDir, 'queue.json');

  async function load(): Promise<QueueItem[]> {
    const text = await readFile(file, 'utf8').catch(() => '');
    // Saved before a key was added, it may still have that key in it.
    return text ? hideKeysInState(JSON.parse(text).items as QueueItem[]) : [];
  }

  async function save(items: QueueItem[]): Promise<void> {
    await mkdir(stateDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(hideKeysInState({ items }), null, 2) + '\n');
    await rename(tmp, file);
  }

  async function change(id: string, fn: (item: QueueItem) => void): Promise<void> {
    const items = await load();
    const item = items.find((i) => i.task.id === id);
    if (!item) throw new Error(`No task ${id} in the queue`);
    fn(item);
    await save(items);
  }

  return {
    async claim(id: string, dryRun = false) {
      const items = await load();
      const item = items.find((i) => i.task.id === id && i.state !== 'plan-proposed' && i.state !== 'needs-key' && (i.state !== 'claimed' || !alive(i.pid)));
      if (!item) return undefined;
      Object.assign(item, { state: 'claimed', pid: process.pid, claimedAt: new Date().toISOString(), attempts: item.attempts + 1 });
      delete item.error;
      if (dryRun) item.dryRun = true; else delete item.dryRun;
      await save(items);
      return item;
    },

    async add(task: Task, dryRun = false) {
      const items = await load();
      const known = items.find((i) => i.task.id === task.id);
      if (known) {
        // A new writer counts from now on, and one whose comment is gone still does: its work so far came from it.
        const before = known.task.authors ?? [UNKNOWN];
        if (task.authors?.some((a) => !before.includes(a))) {
          known.task.authors = [...new Set([...before, ...task.authors])];
          await save(items);
        }
        return false;
      }
      items.push({ task: task, state: 'queued', addedAt: new Date().toISOString(), attempts: 0, ...(dryRun ? { dryRun } : {}) });
      await save(items);
      return true;
    },

    async done(id: string, pr: PullRequest) {
      await change(id, (i) => Object.assign(i, { state: 'done', pr, finishedAt: new Date().toISOString() }));
    },

    async fail(id: string, error: string) {
      await change(id, (i) => Object.assign(i, { state: 'failed', error, finishedAt: new Date().toISOString() }));
    },

    async needsAttention(id: string, reason: string) {
      await change(id, (i) => Object.assign(i, { state: 'needs-attention', error: reason, finishedAt: new Date().toISOString() }));
    },

    async release(id: string) {
      await change(id, (i) => {
        if (i.state !== 'claimed' || i.pid !== process.pid) return;
        Object.assign(i, { state: 'queued', attempts: Math.max(0, i.attempts - 1) });
        delete i.pid;
        delete i.claimedAt;
      });
    },

    async awaitPlanApproval(id: string, reason: string) {
      await change(id, (i) => {
        Object.assign(i, { state: 'plan-proposed', error: reason, waitingSince: new Date().toISOString(), attempts: Math.max(0, i.attempts - 1) });
        delete i.pid;
        delete i.claimedAt;
        delete i.planApproved;
      });
    },

    async awaitKey(id: string, key: KeyNeeded, since = new Date().toISOString()) {
      await change(id, (i) => {
        noteGiven(i);
        Object.assign(i, { state: 'needs-key', needsKey: key, error: `waiting for a key: ${key.name}`, waitingSince: since, attempts: i.state === 'claimed' ? Math.max(0, i.attempts - 1) : i.attempts });
        delete i.pid;
        delete i.claimedAt;
      });
    },

    async keySettled(id: string, skip: boolean) {
      await change(id, (i) => {
        if (i.state !== 'needs-key' || !i.needsKey) return;
        if (skip) i.skippedKeys = [...new Set([...(i.skippedKeys ?? []), i.needsKey.name])];
        else noteGiven(i);
        i.state = 'queued';
        delete i.needsKey;
        delete i.error;
        delete i.waitingSince;
      });
    },

    async approve(id: string, by: string) {
      let approved: QueueItem | undefined;
      await change(id, (i) => {
        if (i.state !== 'plan-proposed') throw new Error(`Task ${id} is ${i.state}, not waiting for approval`);
        i.planApproved = { by, at: new Date().toISOString() };
        i.state = 'queued';
        delete i.error;
        delete i.waitingSince;
        approved = i;
      });
      return approved!;
    },

    async notReproduced(id: string, reason: string) {
      await change(id, (i) => Object.assign(i, { state: 'not-reproduced', error: reason, finishedAt: new Date().toISOString() }));
    },

    list: load,
  };
}
