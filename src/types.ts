// The plug points: Source, Queue, DeviceProvider, Agent, Lessons, Activity. Keep them small
// and stable.

/** One unit of work: a GitHub issue, or a Markdown file describing the task. */
export interface Task {
  /** Unique and stable across restarts, safe for branch names: "github-42", "file-fix-greeting". */
  id: string;
  /** Where it came from: "github", or "file" for `once <file>`. */
  source: string;
  /** Its id in the source: the issue number or the file path. */
  ref: string;
  title: string;
  /** Plain text or Markdown the AI engineer reads. */
  body: string;
  url?: string;
  /** Everyone who wrote part of a GitHub issue or its comments. '' for an account GitHub doesn't name. */
  authors?: string[];
  /** For `gridbuild check`: the change is already written, and goes from one commit to the other. */
  change?: { before: string; after: string };
}

/** Where a task comes from (a GitHub issue), for `gridbuild once`. */
export interface Source {
  name: string;
  /** One item by its id in the source. */
  get(ref: string): Promise<Task | undefined>;
  /** Post a note a person needs to read: a plan waiting for approval, or a bug Gridbuild could not reproduce. */
  report?(task: Task, message: string): Promise<void>;
  /** Other open pull requests that already fix this task, by URL. */
  openPullRequests?(task: Task): Promise<string[]>;
  /** Who approved a waiting plan in the source since `since` (an ISO time), or undefined. Only people with write access count. */
  approval?(task: Task, since: string): Promise<string | undefined>;
  /** True only when everyone who wrote part of the task has write access now. Throws when it can't find out. */
  onlyWriters?(task: Task): Promise<boolean>;
}

/**
 * `needs-attention`: stopped so a person can look, such as a fix interrupted with uncommitted changes.
 * `plan-proposed`: a bigger task whose plan is posted on the issue, waiting for approval before any code is written.
 * `not-reproduced`: the AI engineer could not make the bug happen, so it stopped without a fix.
 * `needs-key`: stopped until a person adds a key the app needs, or says to go on without it.
 */
export type TaskState = 'queued' | 'claimed' | 'done' | 'failed' | 'needs-attention' | 'plan-proposed' | 'not-reproduced' | 'needs-key';

/** The key a task stopped for. */
export interface KeyNeeded {
  /** "owner/name" of the app, and its folder on this machine. */
  repo: string;
  repoDir: string;
  name: string;
  /** What the AI engineer saw, in its words. */
  why: string;
  /** The app had this key, and it didn't work. */
  wrong: boolean;
}

/** Who approved a waiting plan, and when. */
export interface Approval {
  by: string;
  at: string;
}

export interface PullRequest {
  url: string;
  number?: number;
  branch: string;
  worktree: string;
}

export interface QueueItem {
  task: Task;
  state: TaskState;
  addedAt: string;
  attempts: number;
  claimedAt?: string;
  finishedAt?: string;
  pid?: number;
  pr?: PullRequest;
  error?: string;
  /** When it started waiting for its plan to be approved. */
  waitingSince?: string;
  /** The approval of a bigger task's plan. */
  planApproved?: Approval;
  /** With `needs-key`: which one, since `waitingSince`. */
  needsKey?: KeyNeeded;
  /** The others it waited for, once they were given or its app stopped for another one: one may be taken away again. */
  givenKeys?: KeyNeeded[];
  /** Keys a person said to go on without. */
  skippedKeys?: string[];
  /** Last worked on with `--dry-run`, so `watch` leaves it alone: it would open a real pull request. */
  dryRun?: true;
}

/** The tasks on this machine and where each one stands. */
export interface Queue {
  /** Returns false if the task was seen before. */
  add(task: Task, dryRun?: boolean): Promise<boolean>;
  /** Claims the given task. Never a task waiting for approval, or one another running Gridbuild holds. */
  claim(id: string, dryRun?: boolean): Promise<QueueItem | undefined>;
  done(id: string, pr: PullRequest): Promise<void>;
  fail(id: string, error: string): Promise<void>;
  /** Parks the task until a person runs it again with `gridbuild once`. */
  needsAttention(id: string, reason: string): Promise<void>;
  /** Gives a claim back unfinished, for a clean stop. The attempt does not count. */
  release(id: string): Promise<void>;
  /** Parks a claimed task until its plan is approved. The attempt does not count. */
  awaitPlanApproval(id: string, reason: string): Promise<void>;
  /** Queues a `plan-proposed` task again, recording who approved it. */
  approve(id: string, by: string): Promise<QueueItem>;
  /** Parks a claimed task until the key is there. The attempt does not count. */
  /** `since`: a key given after that counts. */
  awaitKey(id: string, key: KeyNeeded, since?: string): Promise<void>;
  /** Queues a `needs-key` task again: the key is there, or `skip` says to go on without it. */
  keySettled(id: string, skip: boolean): Promise<void>;
  /** Ends the task: the bug could not be reproduced. `gridbuild once` tries again. */
  notReproduced(id: string, reason: string): Promise<void>;
  list(): Promise<QueueItem[]>;
}

export interface Recording {
  stop(): Promise<void>;
}

/** A simulator or emulator the AI engineer can run the app on and film. */
export interface DeviceProvider {
  platform: 'ios' | 'android';
  name: string;
  /** Why this device can never work on this machine (such as the iOS Simulator on Linux). Shown as NOT CHECKED. */
  unsupported?: string;
  /** Problems that stop this device from working; empty when ready. Must not hang. */
  check(): Promise<string[]>;
  /** Boots a device if none is running and returns its id. */
  prepare(): Promise<string>;
  /** Variables that let `run` build in `worktree` only what this device needs. */
  buildEnv?(deviceId: string, worktree: string): Promise<Record<string, string>>;
  openUrl(deviceId: string, url: string): Promise<void>;
  /** The id of the app that `run`, started at `since` (in milliseconds), opened; undefined when none is open. */
  frontApp?(deviceId: string, since: number): Promise<string | undefined>;
  record(deviceId: string, file: string): Promise<Recording>;
  /** Puts back what `prepare` changed (dark mode, text size, a device it booted). */
  release?(): Promise<void>;
}

export interface AgentJob {
  prompt: string;
  cwd: string;
  timeoutMs: number;
  /** JSON Schema for a structured answer, returned as `data`. */
  schema?: object;
  /** The model for this job, overriding the agent's own (the plan step can use a stronger one). */
  model?: string;
  /** Extra environment variables, such as the device agent-device is held to. */
  env?: Record<string, string>;
  /** Its app was built with keys: the development server that hands out that app is closed to this run too. */
  keyedApp?: boolean;
  /** Stop the run once it has cost this many US dollars, where the coding agent can (Claude Code can). */
  maxUsd?: number;
  /** Stops the run when aborted. */
  signal?: AbortSignal;
  /** Gets the process group the coding agent runs in. */
  onStart?: (group: number) => void;
}

/** What one model cost in one run, as far as the coding agent reports it. */
export interface ModelUsage {
  model: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface AgentResult {
  ok: boolean;
  text: string;
  data?: unknown;
  costUsd?: number;
  durationMs?: number;
  turns?: number;
  error?: string;
  /** Its answer was thrown away: the saved keys couldn't be read, so one could be in it. */
  unread?: true;
  /** Cost and tokens model by model. */
  models?: ModelUsage[];
}

/** The AI engineer: one coding agent working one task at a time. */
export interface Agent {
  name: string;
  run(job: AgentJob): Promise<AgentResult>;
}

/** Lessons about Gridbuild and its tools: one list for every project on this machine, never in the target repo. */
export interface Lessons {
  /** Gridbuild's own lessons (plus any old `.gridbuild/lessons.md` in the repo), for prompts. */
  read(repoDir: string): Promise<string>;
  /** The old `.gridbuild/lessons.md` in the repo, or '' when there is none. */
  legacy(repoDir: string): Promise<string>;
  /** Gridbuild's own lessons, oldest first. */
  list(): Promise<string[]>;
  /**
   * Saves a lesson for every project's jobs. False when it was already there, or too long. Never pass one the
   * AI engineer wrote without checking who wrote its task: see `saveProcessLesson` in proof/proof.ts.
   */
  addProcess(rule: string): Promise<boolean>;
}

export interface ActivityEvent {
  ts: string;
  type: string;
  task?: string;
  [key: string]: unknown;
}

/** Append-only log of everything the AI engineer does. */
export interface Activity {
  log(type: string, data?: Record<string, unknown>): Promise<void>;
  read(): Promise<ActivityEvent[]>;
}
