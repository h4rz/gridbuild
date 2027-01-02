// Builds that need the app's keys. Gridbuild does them itself, in a folder the AI engineer's processes can't open
// (see agent/fence.ts), and hands back what the build printed without the keys. The AI engineer's own worktree
// never gets a build with keys in it. Packages are installed and tests run without the keys.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { keyedDir } from '../agent/fence.ts';
import { keyStamp, knowAllKeys, savedKeys, type JobKeys } from '../app-keys.ts';
import type { Config } from '../config.ts';
import { atStop, CUT, type Exec } from '../exec.ts';
import { installPackages } from '../packages.ts';
import { hideKeys, hidesKeys } from '../redact.ts';
import { readState, writeState } from '../state-file.ts';
import type { Activity, DeviceProvider, KeyNeeded } from '../types.ts';
import { createDetachedWorktree, discardChanges, git, hasChanges, head, onlyCodeChanged, removeDetachedWorktree, stopServers } from '../worktree.ts';
import { BuildFailed, buildAndOpen } from './proof.ts';

type Ctx = { config: Config; exec: Exec; activity: Activity; keys?: JobKeys };

/** Whether this job's builds get any keys. */
export const hasKeys = (ctx: { keys?: JobKeys }): boolean => Object.keys(ctx.keys?.values ?? {}).length > 0;

/** The ones that are still saved: a person may remove one while the job runs. */
const stillSaved = (keys: JobKeys): Record<string, string> => { const saved = savedKeys(keys.repo); return Object.fromEntries(Object.entries(keys.values).filter(([n]) => saved.includes(n))); };

/** The job stops here until a person adds a key, or says to go on without it. */
export class NeedsKey extends Error {
  key: KeyNeeded;
  constructor(key: KeyNeeded) {
    super(`it needs the key ${key.name}`);
    this.key = key;
  }
}

/** Whether a person can be asked for this key. If not, `why` is what the pull request says, without naming it. */
export function canAsk(keys: JobKeys, name: string): { ok: boolean; why: string } {
  if (keys.refused) return { ok: false, why: `a key for this screen was missing. ${keys.refused}` };
  return keys.skipped.includes(name) ? { ok: false, why: `a key for this screen ${keys.values[name] ? 'didn\'t work' : 'was missing'}` } :{ ok: true, why: '' };
}

/** By the whole path: two projects can each have a state folder with the same name. */
const folder = (config: Config, task: string) => join(keyedDir(), `${basename(config.stateDir)}-${createHash('sha256').update(config.stateDir).digest('hex').slice(0, 8)}`, task);

/** The task's closed checkout, at `commit`. It is kept between builds, so each one only redoes what changed. */
export async function keyedCheckout(ctx: Pick<Ctx, 'config' | 'exec' | 'keys'>, task: string, commit: string, fresh = false): Promise<string> {
  const { config, exec } = ctx;
  const path = join(folder(config, task), 'app');
  hold(ctx, task);
  // What was built with another value may still have it in a file the next build takes over.
  const [stamp, now] = [join(folder(config, task), 'keys'), createHash('sha256').update(JSON.stringify(ctx.keys ? stillSaved(ctx.keys) : {})).digest('hex')];
  const same = (await readFile(stamp, 'utf8').catch(() => '')) === now;
  if (!fresh && same && existsSync(join(path, '.git'))) {
    await stopServers(exec, path);
    const before = await head(exec, path).catch(() => undefined);
    if (before === commit && !(await hasChanges(exec, path))) return path;
    if (before) {
      await discardChanges(exec, path);
      await git(exec, path, ['checkout', '-q', '--detach', commit], 120_000);
      if (before === commit || await onlyCodeChanged(exec, path, before)) return path;
    }
  }
  await dropKeyed(ctx, task);
  hold(ctx, task);
  await mkdir(folder(config, task), { recursive: true, mode: 0o700 });
  await writeFile(stamp, now, { mode: 0o600 });
  await createDetachedWorktree(exec, { repoDir: config.repoDir, path, commit });
  // The AI engineer can't see this folder, so its own git would take the checkout for a deleted one and forget it.
  await exec('git', ['worktree', 'lock', path], { cwd: config.repoDir, timeoutMs: 30_000 });
  return path;
}

/** The checkouts in use, each with what deletes it. */
const held = new Map<string, () => Promise<void>>();
/** Ctrl-C waits until it is gone. */
function hold(ctx: Pick<Ctx, 'config' | 'exec'>, task: string): void {
  const dir = folder(ctx.config, task);
  if (!held.has(dir)) held.set(dir, atStop(() => remove(ctx, task).finally(() => { held.delete(dir); })));
}

/** Deletes everything built with keys for this task. */
export const dropKeyed = (ctx: Pick<Ctx, 'config' | 'exec'>, task: string): Promise<void> => (held.get(folder(ctx.config, task)) ?? (() => remove(ctx, task)))();

async function remove(ctx: Pick<Ctx, 'config' | 'exec'>, task: string): Promise<void> {
  const dir = folder(ctx.config, task);
  if (!existsSync(keyedDir())) return;
  // Also on Ctrl-C: a checkout whose folder goes while git has it locked stays in git's list, and can't be made again.
  const exec: Exec = (cmd, args, o) => ctx.exec(cmd, args, { ...o, whileStopping: true });
  // And when the folder is gone already, for one that was left like that.
  await exec('git', ['worktree', 'unlock', join(dir, 'app')], { cwd: ctx.config.repoDir, timeoutMs: 30_000 });
  await removeDetachedWorktree(exec, ctx.config.repoDir, join(dir, 'app')).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

/** Xcode keeps what it builds in a folder every program can read, unless it is told otherwise. */
const XCODEBUILD = `#!/bin/sh
scheme=
for a in "$@"; do
  case "$a" in
    -derivedDataPath) exec /usr/bin/xcodebuild "$@" ;;
    -scheme) scheme=yes ;;
  esac
done
[ -n "$scheme" ] && exec /usr/bin/xcodebuild -derivedDataPath "$(dirname "$0")/../derived" "$@"
# By its full path: npx and others put their own folders in front, so a search could find this script again.
exec /usr/bin/xcodebuild "$@"
`;

/** What a build with keys gets on top of its usual environment: the keys, and its own places for what tools keep between builds. */
export async function keyedEnv(worktree: string, keys: JobKeys, env: Record<string, string>): Promise<Record<string, string>> {
  // Anywhere else the AI engineer could read the app that comes out.
  if (!worktree.startsWith(keyedDir() + sep)) throw new Error('a build with keys was started outside its closed folder');
  const dir = join(worktree, '..');
  const [bin, tmp] = [join(dir, 'bin'), join(dir, 'tmp')];
  for (const d of [bin, tmp]) await mkdir(d, { recursive: true, mode: 0o700 });
  await writeFile(join(bin, 'xcodebuild'), XCODEBUILD);
  await chmod(join(bin, 'xcodebuild'), 0o700);
  return {
    ...stillSaved(keys),
    PATH: `${bin}:${env.PATH ?? '/usr/bin:/bin'}`,
    // Metro keeps the app's code here, with the keys filled in.
    TMPDIR: tmp,
    // A Gradle that stays running, or its shared cache, would outlive the build.
    GRADLE_OPTS: `${env.GRADLE_OPTS ?? ''} -Dorg.gradle.daemon=false -Dorg.gradle.caching=false`.trim(),
  };
}

/** The AI engineer's worktree as it is now, uncommitted work included, as a commit no branch has. */
async function snapshot(exec: Exec, worktree: string, index: string): Promise<string> {
  const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'gridbuild', GIT_AUTHOR_EMAIL: 'gridbuild@localhost', GIT_COMMITTER_NAME: 'gridbuild', GIT_COMMITTER_EMAIL: 'gridbuild@localhost' };
  const run = async (args: string[]) => {
    const r = await exec('git', args, { cwd: worktree, timeoutMs: 120_000, env });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed`);
    return r.stdout.trim();
  };
  try {
    await run(['read-tree', 'HEAD']);
    await run(['add', '-A']);
    return await run(['commit-tree', await run(['write-tree']), '-p', 'HEAD', '-m', 'A build to try']);
  } finally { await rm(index, { force: true }); }
}

/** Shorter than the 10 minutes a coding agent lets one command take. */
const WAIT_SECONDS = 540;

/** What the AI engineer runs to ask for a build. It only leaves a note and waits for the answer. */
const ASK = `#!/bin/sh
# Asks Gridbuild to build the app as it is now, and open it. Usage: build ios, or build android
cd "$(dirname "$0")" || exit 1
case "$1" in ios|android) ;; *) echo "Say what to build for: ios or android" >&2; exit 2 ;; esac
[ -e "$1.asked" ] || { rm -f "$1.code" "$1.log"; : > "$1.asked"; }
i=0
while [ ! -e "$1.code" ]; do
  i=$((i + 1))
  [ "$i" -gt ${WAIT_SECONDS} ] && { echo "Still building. Run this command again to wait for it."; exit 75; }
  sleep 1
done
code=$(cat "$1.code")
cat "$1.log"
rm -f "$1.code" "$1.asked"
exit "$code"
`;

/** As much of a build's output as is worth reading. */
const end = (text: string) => hideKeys(text).split('\n').slice(-200).join('\n').slice(-30_000);

/** While `work` runs, builds the app each time the AI engineer asks. `commands` are what it runs, by platform. */
export async function withBuilds<T>(
  ctx: Ctx,
  o: { task: string; worktree: string; runDir: string; devices: { device: DeviceProvider; id: string; run: string }[] },
  work: (commands: Record<string, string>) => Promise<T>,
): Promise<T> {
  const dir = join(o.runDir, 'builds');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const script = join(dir, 'build');
  await writeFile(script, ASK);
  await chmod(script, 0o700);
  let over = false;

  const build = async ({ device, id, run }: (typeof o.devices)[number]): Promise<{ code: number; text: string }> => {
    try {
      const commit = await snapshot(ctx.exec, o.worktree, join(dir, `index-${process.pid}`));
      const worktree = await keyedCheckout(ctx, o.task, commit);
      const noPackages = await installPackages(ctx, { task: o.task, dir: worktree });
      const opened = await buildAndOpen(ctx, { device, deviceId: id, run, worktree, outDir: o.runDir, step: `${device.platform}-try` }).catch((err: Error) => {
        throw noPackages && !(err instanceof BuildFailed) ? new Error(`${noPackages}. Then ${err.message}`) : err;
      });
      const { app, problem } = await opened.check();
      return { code: problem ? 1 : 0, text: problem ? `The app built, but ${problem}.` : `The app is built and open${app ? `: ${app}` : ''}.` };
    } catch (err) {
      const output = err instanceof BuildFailed ? `${end(err.output)}\n` : '';
      return { code: 1, text: `${output}${(err as Error).message}` };
    }
  };

  const answering = (async () => {
    while (!over) {
      for (const d of o.devices) {
        const [asked, code] = ['asked', 'code'].map((x) => join(dir, `${d.device.platform}.${x}`));
        if (over || !existsSync(asked) || existsSync(code)) continue;
        await ctx.activity.log('build.asked', { task: o.task, platform: d.device.platform });
        const r = await build(d);
        await ctx.activity.log('build.answered', { task: o.task, platform: d.device.platform, ok: r.code === 0 });
        if (!existsSync(dir)) return;
        await writeFile(join(dir, `${d.device.platform}.log`), hideKeys(`${r.text}\n`));
        // Whole at once: the script looks for this one.
        await writeFile(`${code}.part`, String(r.code));
        await rename(`${code}.part`, code);
      }
      await sleep(250);
    }
  })();
  try {
    return await work(Object.fromEntries(o.devices.map((d) => [d.device.platform, `'${script.replace(/'/g, `'\\''`)}' ${d.device.platform}`])));
  } finally {
    over = true;
    // A build it no longer waits for still has to end before the device is used again.
    await answering.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

export class KeyInCommit extends Error {}

/** A key in a commit would be published with it. */
export async function refuseKeyInCommits(exec: Exec, o: { worktree: string; base: string; head?: string; runDir: string }): Promise<void> {
  const { worktree, base } = o;
  const stamp = keyStamp();
  await knowAllKeys(exec);
  // Remembered: once the key was changed or removed here, nothing could tell that the old one is in there.
  const file = join(o.runDir, 'commits-with-keys.json');
  const known = ((await readState(file)) as string[] | undefined) ?? [];
  if (!hidesKeys() && !known.length) return;
  const mark = `commit-${randomUUID()} `;
  const r = await exec('git', ['log', '-p', '-U0', '-m', '--no-textconv', '--no-ext-diff', '--text', `--format=${mark}%H%n%w(0,1,1)%B`, `${base}..${o.head ?? 'HEAD'}`], { cwd: worktree, timeoutMs: 120_000 });
  if (r.code !== 0 || r.stdout.includes(CUT)) throw new Error('The commits couldn\'t be searched for the app\'s keys, so nothing was pushed.');
  const commits = r.stdout.split(mark).slice(1).map((text) => ({ id: text.slice(0, text.indexOf('\n')), text }));
  // Without the lines a commit takes out: what was there before is published already, and a key added in between is in its own commit.
  // The message has a space in front of each line, so none of it looks like one.
  const added = (text: string) => text.split('\n').filter((l) => !l.startsWith('-')).map((l) => l.replace(/^\+/, '')).join('\n');
  const found = commits.filter((c) => hideKeys(added(c.text)) !== added(c.text)).map((c) => c.id);
  if (found.some((id) => !known.includes(id))) await writeState(file, [...new Set([...known, ...found])]);
  if (found.length || commits.some((c) => known.includes(c.id))) throw new KeyInCommit(`A commit in ${worktree} has one of the app's keys in it, so nothing was pushed.`);
  // One was saved during the search.
  if (keyStamp() !== stamp) await refuseKeyInCommits(exec, o);
}

/** The lines of a build's output that name this setting, without the ones that only quote code. */
const linesOn = (output: string, name: string) => output.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  .filter((line) => new RegExp(`\\b${name}\\b`).test(line) && !/^\s*>?\s*\d+\s*[|│]|;\s*$/.test(line));
const saysMissing = (output: string, name: string) => linesOn(output, name).some((line) =>
  /\b(missing|undefined|unset|set|required?|requires|needs?|needed|must|provide|not found|not defined|no value|empty|invalid)\b/i.test(line) || new RegExp(`^\\W*(at )?${name}\\W*$`).test(line));
const saysWrong = (output: string, name: string) => linesOn(output, name).some((line) => /\b(invalid|not valid|isn't valid|incorrect|wrong|malformed|rejected|expired|revoked|must|doesn't work)\b/i.test(line));

/** For a build that stopped: the key it says is missing or wrong when a person can still add it, or else why it goes on without. */
export function keyItNames(keys: JobKeys | undefined, output: string): { key?: KeyNeeded; why?: string } {
  const values = keys ? stillSaved(keys) : {};
  const named = keys?.names.filter((n) => (values[n] ? saysWrong : saysMissing)(output, n)) ?? [];
  const name = named.find((n) => canAsk(keys!, n).ok);
  if (name) {
    const wrong = !!values[name];
    return { key: { repo: keys!.repo, repoDir: keys!.repoDir, name, why: wrong ? 'The app\'s build says it isn\'t right.' : 'The app didn\'t build without it.', wrong } };
  }
  return named.length ? { why: canAsk(keys!, named[0]).why } : {};
}
