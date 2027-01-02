// The trial build of `gridbuild init`: builds, installs and opens the app the way a real run does, in a fresh
// checkout of the base branch, and says whether the app was seen open on the device.
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileActivity } from './activity.ts';
import { hideAllKeys, isReady, keyInCommand, keysRepo, keyTimes, notTried, readiness, readKeys, savedKeys, startedTrying, tried as triedWith, UNREADABLE, type JobKeys } from './app-keys.ts';
import type { Config } from './config.ts';
import { missingAppSettings } from './doctor.ts';
import { firstLine, usefulEnd, type Exec } from './exec.ts';
import { opensAndroidApp } from './find-app.ts';
import { checkRepo } from './github.ts';
import { startJob, type Job } from './job.ts';
import { installPackages } from './packages.ts';
import { BuildFailed, buildAndOpen } from './proof/proof.ts';
import { dropKeyed, hasKeys, keyedCheckout, keyItNames } from './proof/keyed.ts';
import { lockStateDir } from './queue.ts';
import { hideKeys, redact } from './redact.ts';
import type { Activity, DeviceProvider } from './types.ts';
import { baseCommit, createDetachedWorktree, discardChanges, removeDetachedWorktree, withoutHooks } from './worktree.ts';

const TASK = 'setup';

export interface Tried {
  platform: 'ios' | 'android';
  /** `opened`: seen open on the device. `not tried`: something other than the app stopped it, such as no device. */
  result: 'opened' | 'failed' | 'not tried';
  detail: string;
  /** The key its build stopped for. */
  needs?: { name: string; wrong: boolean };
}

/** What a task starts from. Offline, the copy of it that is here. */
async function startCommit(exec: Exec, config: Config, fork?: { remote: string }): Promise<string> {
  const remote = fork?.remote ?? 'origin';
  return baseCommit(exec, config.repoDir, config.baseBranch, true, remote)
    .catch(() => baseCommit(exec, config.repoDir, `${remote}/${config.baseBranch}`, false))
    .catch((err) => {
      if (fork) throw err; // the local branch is the fork's, not what a task builds
      return baseCommit(exec, config.repoDir, config.baseBranch, false);
    });
}

/** The settings a new task's builds won't have: what is checked out here may be older, or someone's own work. */
export async function missingFromJobs(exec: Exec, config: Config): Promise<string[]> {
  const { fork } = await checkRepo(exec, config.repoDir, config.github.repo);
  return missingAppSettings(exec, config.repoDir, config, await startCommit(exec, config, fork));
}

/** Tries `proof.<platform>.run` on each device, one device at a time. */
export async function tryBuilds(o: {
  config: Config; exec: Exec; devices: DeviceProvider[]; write: (line: string) => void;
  /** The app's keys. It is then built where the AI engineer can't look. */
  keys?: JobKeys;
  /** The caller has the state folder's lock, and this machine for its job. */
  locked?: boolean;
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
}): Promise<Tried[]> {
  const { config, write } = o;
  const exec = withoutHooks(o.exec);
  const devices = o.devices.filter((d) => config.proof[d.platform]);
  const none = (detail: string): Tried[] => {
    write(`\nThe build was not tried: ${detail}`);
    return devices.map((d) => ({ platform: d.platform, result: 'not tried', detail }));
  };
  const outDir = join(config.stateDir, 'runs', TASK);
  let worktree = join(config.stateDir, 'worktrees', TASK);
  let lock: { release(): void } | undefined;
  try { if (!o.locked) lock = lockStateDir(config.stateDir); } catch (err) { return none((err as Error).message); }
  let job: Job | undefined;
  try {
    try { if (!o.locked) job = await startJob({ job: `a trial build in ${config.repoDir}`, config, devices, signal: o.signal, exec: o.exec }); } catch (err) { return none((err as Error).message); }
    if (!await hideAllKeys(o.exec, true)) return none(UNREADABLE);
    const inCommand = keyInCommand(config);
    if (inCommand) return none(inCommand);
    await mkdir(outDir, { recursive: true });
    try {
      const { problem, fork } = await checkRepo(exec, config.repoDir, config.github.repo);
      if (problem) return none(problem);
      const commit = await startCommit(exec, config, fork);
      if (hasKeys(o)) worktree = await keyedCheckout({ config, exec }, TASK, commit, true);
      else await createDetachedWorktree(exec, { repoDir: config.repoDir, path: worktree, commit });
    } catch (err) {
      return none(`a fresh checkout of ${config.baseBranch} couldn't be made: ${(err as Error).message}`);
    }
    const tried: Tried[] = [];
    for (const device of devices) {
      if (o.signal?.aborted) break;
      write(`\nBuilding for ${device.name}. This can take many minutes.`);
      const t = await tryOne(device);
      write(t.result === 'opened' ? `${device.name}: works. ${t.detail}` : `${device.name}: ${t.result === 'failed' ? 'the build does not work yet' : 'not tried'}. ${t.detail}`);
      tried.push(t);
      await discardChanges(exec, worktree);
    }
    return tried;
  } finally {
    await (hasKeys(o) ? dropKeyed({ config, exec }, TASK) : removeDetachedWorktree(exec, config.repoDir, worktree)).catch((err: Error) => write(`Could not remove ${worktree}: ${err.message}`));
    await job?.release();
    lock?.release();
  }

  async function tryOne(device: DeviceProvider): Promise<Tried> {
    const { platform } = device;
    const run = config.proof[platform]!.run;
    const log = join(outDir, `build-${platform}.log`);
    const started = Date.now();
    const problems = await device.check();
    if (problems.length) return { platform, result: 'not tried', detail: problems.join(' ') };
    // A `run` command may install them in its own way, so a failure here is told only if the build fails too.
    const noPackages = await installPackages({ config, exec, activity: fileActivity(config.stateDir) }, { task: TASK, dir: worktree });
    try {
      let deviceId: string;
      try { deviceId = await device.prepare(); } catch (err) { return { platform, result: 'not tried', detail: (err as Error).message }; }
      const built = await buildAndOpen({ config, exec, keys: o.keys }, { device, deviceId, run, worktree, outDir, step: platform });
      const { app, problem } = await built.check();
      const id = opensAndroidApp(run);
      if (app && id && app !== id) return { platform, result: 'failed', detail: `The command finished, but ${app} is open, not ${id}. Leave the device alone while it builds, then try again.\nCommand: ${run}` };
      if (app) return { platform, result: 'opened', detail: `It built, installed and opened ${app} in ${Math.max(1, Math.round((Date.now() - started) / 60_000))} min.` };
      return { platform, result: 'failed', detail: `${problem ? `${problem[0].toUpperCase()}${problem.slice(1)}` : 'The command finished, but this device can\'t tell which app is open'}.\nCommand: ${run}` };
    } catch (err) {
      const e = err as Error;
      const output = e instanceof BuildFailed ? e.output : '';
      const hint = await whatToChange(output, platform);
      const key = keyItNames(o.keys, output).key;
      return { platform, result: 'failed', ...(key ? { needs: { name: key.name, wrong: key.wrong } } : {}), detail: redact([`${e.message[0].toUpperCase()}${e.message.slice(1)}`.replace(`build-${platform}.log`, log), noPackages && `Before that, ${noPackages}`, usefulEnd(output), hint, `Command: ${run}`].filter(Boolean).join('\n')) };
    } finally {
      // On Ctrl-C they are released once everything that could start them again is gone.
      if (!o.signal?.aborted) await device.release?.().catch((err: Error) => write(`Couldn't shut down ${device.name}, so it may still be running: ${err.message}`));
    }
  }

  /** Plain advice for the errors a first build runs into. */
  async function whatToChange(output: string, platform: string): Promise<string> {
    const advice: string[] = [];
    const ignored = await exec('git', ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'], { cwd: config.repoDir, timeoutMs: 60_000 });
    const error = usefulEnd(output, 50);
    const mentioned = ignored.stdout.split('\0').filter((f) => f && !f.endsWith('/') && basename(f).length > 4 && error.includes(basename(f))).slice(0, 5);
    if (mentioned.length) advice.push(`${mentioned.join(', ')}: on this machine, but git ignores it, so a fresh checkout doesn't have it. Make it in the command before it builds.`);
    if (/Unsupported class file major version|requires (at least )?(Java|JVM)|JVM runtime version|compatible with Java|invalid source release/i.test(output)) advice.push('Gradle needs another Java version: set JAVA_HOME to it.');
    if (/Unable to locate a Java Runtime|JAVA_HOME is (not set|set to an invalid)/.test(output)) advice.push('Set JAVA_HOME to a JDK. Android Studio on a Mac has one in "/Applications/Android Studio.app/Contents/jbr/Contents/Home".');
    if (/SDK location not found/.test(output)) advice.push('Set ANDROID_HOME to your Android SDK folder.');
    if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(output)) advice.push('The device has this app signed with another key: uninstall it there first.');
    if (/\bcommand not found\b|: not found\b/.test(error)) advice.push('Install the missing command, or check that it is on your PATH.');
    advice.push(`If your app builds another way, give your own command with --${platform}-run.`);
    return `What to change: ${advice.join(' ')}`;
  }
}

/** A failed try with the same keys is worth another one after this: the app's code may have changed. */
const TRY_AGAIN_MS = 6 * 3600_000;

/**
 * Sees the app open here with its keys, once for each set of them. Until then this machine takes none of its jobs.
 * Returns why it isn't ready; undefined when it is, or when the app has no keys here. `skipped`: for a job told to go
 * on without these, it is also ready when one of them is all that keeps the app from building.
 */
export async function makeReady(o: { config: Config; exec: Exec; devices: DeviceProvider[]; activity?: Activity; write?: (line: string) => void; locked?: boolean; now?: boolean; skipped?: string[]; signal?: AbortSignal; start?: () => Promise<void> }): Promise<string | undefined> {
  const repo = await keysRepo(o.exec, o.config.repoDir);
  // A person said to go on without a key: the job shows what it can, and the pull request what it couldn't.
  if (!repo || isReady(repo) || o.skipped?.length) return undefined;
  const { why } = await openWithKeys({ ...o, repo });
  const last = readiness(repo);
  const needs = last.state === 'failed' ? last.needs : undefined;
  if (needs?.wrong) return `${repo} doesn't build here: it says the key ${needs.name} isn't right. Change it with \`gridbuild secret add ${needs.name}\``;
  if (needs) return `${repo} doesn't build here without the key ${needs.name}. Add it with \`gridbuild secret add ${needs.name}\``;
  return why ?? (isReady(repo) ? undefined : `the keys of ${repo} changed while it was opened here, so it has to open again`);
}

/** What a job's builds get, read by `get`. When a key changed while the job ran, the app has to open with it first. */
export async function readyKeys(d: Parameters<typeof makeReady>[0], get: () => Promise<JobKeys | undefined>): Promise<JobKeys | undefined> {
  for (;;) {
    const keys = await get();
    if (!keys || !hasKeys({ keys }) || isReady(keys.repo)) return keys;
    const notReady = await makeReady({ ...d, locked: true, skipped: keys.skipped });
    if (notReady) throw new Error(notReady);
    // Told to go on without the one it needs: that is as ready as it gets.
    if (!isReady(keys.repo)) return keys;
  }
}

/** The trial build a person asks for: with the app's keys when this machine has any. */
export async function tryApp(o: { config: Config; exec: Exec; devices: DeviceProvider[]; write: (line: string) => void; signal?: AbortSignal }): Promise<Tried[]> {
  const repo = await keysRepo(o.exec, o.config.repoDir);
  if (!repo || !savedKeys(repo).length) return tryBuilds(o);
  const { tried, why } = await openWithKeys({ ...o, repo, now: true }).catch((err: Error): { tried?: Tried[]; why?: string } => ({ why: hideKeys(firstLine(err.message)) }));
  if (tried) return tried;
  o.write(`\nThe build was not tried: ${why}`);
  return o.devices.filter((d) => o.config.proof[d.platform]).map((d) => ({ platform: d.platform, result: 'not tried', detail: why! }));
}

/** The same, telling how each device went. `start` takes this machine, only when there is something to build. */
export async function openWithKeys(o: { config: Config; exec: Exec; devices: DeviceProvider[]; repo: string; activity?: Activity; write?: (line: string) => void; locked?: boolean; now?: boolean; signal?: AbortSignal; start?: () => Promise<void> }): Promise<{ why?: string; tried?: Tried[] }> {
  const { repo } = o;
  const last = readiness(repo);
  if (last.state === 'trying') return { why: `another Gridbuild is opening ${repo} with its keys` };
  if (last.state === 'failed' && !o.now && Date.now() - Date.parse(last.at) < TRY_AGAIN_MS) return { why: `${repo} didn't open here with its keys: ${last.why}` };
  await o.start?.();
  const withKeys = keyTimes(repo);
  try {
    const values = await readKeys(o.exec, repo);
    await startedTrying(repo);
    await o.activity?.log('app.opening', { repo, note: 'once with its keys, before its first job. This can take minutes' });
    const all = await tryBuilds({ ...o, write: o.write ?? (() => {}), keys: { repo, repoDir: o.config.repoDir, values, names: await missingFromJobs(o.exec, o.config), skipped: [] } });
    // A build cut short says nothing about the keys.
    if (o.signal?.aborted) throw new Error('it was stopped');
    const failed = all.find((t) => t.result === 'failed');
    if (failed) {
      const why = firstLine(failed.detail);
      await triedWith(repo, withKeys, why, all.find((t) => t.needs)?.needs);
      return { why: `${repo} didn't open here with its keys: ${why}`, tried: all };
    }
    if (all.some((t) => t.result === 'opened')) { await triedWith(repo, withKeys); await o.activity?.log('app.opened', { repo }); return { tried: all }; }
    const why = firstLine(all[0]?.detail ?? 'no proof.ios or proof.android in gridbuild.json');
    await notTried(repo, why);
    return { why: `${repo} couldn't be tried here with its keys: ${why}`, tried: all };
  } catch (err) {
    await notTried(repo, hideKeys(firstLine((err as Error).message)));
    throw err;
  }
}
