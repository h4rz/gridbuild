#!/usr/bin/env node
// The `gridbuild` command: init, doctor, once <task>, check <change>, watch, approve <task>, status, and assign, unassign and stop for a team.
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileActivity, formatEvent } from './activity.ts';
import { agentProblems } from './agent/account.ts';
import { claudeAgent } from './agent/claude.ts';
import { codexAgent } from './agent/codex.ts';
import { fenced, fenceProblems, keysAreKept } from './agent/fence.ts';
import { dropAllKeys, dropKeys, hideAllKeys, keepKeys, keysRepo, keyStamp, knowAllKeys, MAC_ONLY, NOT_SHOWN, notTried, readiness, savedKeys, UNREADABLE } from './app-keys.ts';
import { KEY_NAME, sendAppKeys } from './machines/app-keys.ts';
import { openLink } from './needs/alert.ts';
import { keyMessage, resumeJobs, type Need } from './needs/jobs.ts';
import { needsActions } from './needs/needs.ts';
import { serveNeeds } from './needs/server.ts';
import { isMac } from './platform.ts';
import { makeReady, missingFromJobs } from './trial.ts';
import { approve, isWaiting, requestApproval } from './approval.ts';
import { checkChange, checkErrorJson, checkExitCode, checkJson, findTarget, formatCheck } from './check.ts';
import { CONFIG_FILE, ConfigError, gridbuildHome, loadConfig, type Config } from './config.ts';
import { androidEmulator } from './devices/android.ts';
import { deviceChecks } from './devices/checks.ts';
import { describeDeviceTools, endDeviceDaemons, endOpenDeviceSessions, findDeviceTools } from './devices/tools.ts';
import { iosSimulator } from './devices/ios.ts';
import { appFinder } from './find-app.ts';
import { doctor, doctorJson, formatDoctor } from './doctor.ts';
import { run, runInTerminal, shutdown, startNothingNew, type Exec } from './exec.ts';
import { devicesInUse, JobCantStart, shutDown, startJob, type Job } from './job.ts';
import { adoptProjectLessons, fileLessons } from './lessons.ts';
import { formatTeam } from './grid/show.ts';
import { answer } from './grid/messages.ts';
import { onceInTeam } from './grid/once.ts';
import { findTeam, openJobs, type Team } from './grid/team.ts';
import { everyProject, monthLine, rememberProject } from './limits.ts';
import { dryRunHost } from './pr/dryrun.ts';
import { githubHost } from './pr/host.ts';
import { hideKeys, hideKeysIn, redact } from './redact.ts';
import { openPrLine, withPublicRepoDefaults } from './public-repo.ts';
import { fileQueue, LockError, lockStateDir, workedBy } from './queue.ts';
import { checkRepo, githubSource, resolveRepo } from './github.ts';
import { resolveTask, runOnce, type RunnerDeps } from './runner.ts';
import { watch } from './watch.ts';
import { readFleet, withFleetSettings } from './fleet.ts';
import { answerHelper, answerHere, thisMachine } from './machines/here.ts';
import { firstBug } from './machines/first-bug.ts';
import { quietScreen, terminalScreen } from './machines/screen.ts';
import { addMachines, listMachines, MACHINE_OPTIONS, readMachineAnswers, removeMachine } from './machines/setup.ts';
import { ANSWER_OPTIONS, defaultAsk, missingAnswers, readAnswers, settleUsageCounts, setup, terminalAsk, type Answers } from './setup.ts';
import { sendUsage, telemetryEnabled, type UsageEvent } from './telemetry.ts';
import type { ActivityEvent, Agent } from './types.ts';

const HELP = `Gridbuild: an AI engineer for your mobile app, on your own machine.

Usage: gridbuild <command> [options]

Commands:
  init           Set up this machine and the repo: pick Claude Code or Codex, install what
                 you tick, sign in, find your app, build and open it once to see that it
                 works, and write gridbuild.json (--yes takes every default)
  machines       List the machines in your team
  machines add [address...]  Build your team: find your other machines, check what each can do,
                 pick the one in charge, the repos and the model, open your app on each, and
                 pick a first bug to fix
  machines remove <name>     Take one out
  doctor         Check git, gh, the coding agent (Claude Code or Codex), the iOS Simulator,
                 the Android Emulator, the device tools, and who can merge to the base branch
                 (--json: for programs)
  once <task>    Fix one task now: a GitHub issue number (42), or a Markdown file
                 describing the task
  check <change> Check a pull request (42, or its link) or a branch Gridbuild didn't write:
                 run and film the app before and after it, and run your tests. Posts nothing.
                 Exit code: 0 PASS, 1 FAIL, 2 the check couldn't run, 3 NOT CHECKED
                 (--json: for programs)
  watch          Keep working the repo's issues labelled "gridbuild", oldest first, while
                 this machine is free, and update its pull requests when a review asks
                 for changes. In a team, run it on each machine: they share one list of jobs,
                 and if one stops, another takes over its job (--once: look one time and stop)
  assign <n> <machine>  Give an issue's job to one machine in your team, taking it from another
  unassign <n>   Put it back in the list, for any free machine
  stop <n>       Stop it. Nobody picks it up again until you assign or unassign it
  approve <id>   Let a bigger task's plan go ahead
  needs-you      Open the page with everything that waits for you: keys, plans and sign-ins
  secret         List the names of the keys this app's builds get (Macs only). Never a value
  secret add [name...]  Save keys: paste each one without it showing, or --keys-file <file>
  secret remove <name>  Delete one (--all: every key Gridbuild keeps on this machine)
  status         Show your machines and their jobs, tasks, pull requests, AI spend
                 and recent activity

Options:
  --repo <dir>   The app's repo (default: the current folder)
  --dry-run      Don't push, open pull requests or post comments. Write the branch
                 name, PR body and proof to a local folder instead
  --no-telemetry Don't send anonymous usage counts for this run (or set GRIDBUILD_TELEMETRY=0).
                 With init, never send them from this machine
  -h, --help     Show this help

Options for check:
  --test-name <name>   The test that should fail before the change and pass after it, as your
                       test command prints it. Without one, the result is never PASS
  --test-file <path>   A file that test needs on the old code (repeat for more; default: every
                       test file the change adds or edits)
  --allow-fork         Check a pull request from a fork. This runs its code on this machine

Answers for machines add, which with --yes asks nothing:
  --in-charge <name>       The machine that keeps the job list. Pick one that stays on
  --repos <list>           The repos to work on: owner/name, separated by commas
  --model <name>           opus, sonnet, fable, gpt-6.3-astra or gpt-6.2-sol
  --trust <code>           For a machine this one hasn't seen before: the SHA256:... code that
                           \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` prints on it
  --try-build, --no-try-build  Build and open this folder's app on each machine, or don't
  --first-bug <n>          An issue of this folder's repo to fix now, on this machine, or none.
                           --yes alone never starts one
  --watch                  Then keep working this repo's issues, like gridbuild watch
  --keys-file <file>       The app's settings file, such as .env: sends the keys its builds miss,
                           and nothing else from it, to this machine and the ones you
                           name. Also for secret add

Answers for init, so it doesn't have to ask (a coding agent can pass yours on):
  --agent <name>           claude or codex
  --platforms <list>       What to film on: ios,android or one of them
  --ios-app <name>         Which app, when the repo has more than one: an Xcode scheme, or an
                           Expo app's folder. init lists the names
  --android-app <name>     The same for Android: a Gradle module and variant, like app:debug
  --ios-run <command>      Your own command, when init can't find the app or it builds another
                           way: it builds, installs and opens the app on the simulator, then exits
  --android-run <command>  The same for the emulator
  --try-build              Build the app now and see it open. It takes minutes and starts a
                           simulator or emulator. If it fails, gridbuild.json isn't written.
                           Also tries the commands in a gridbuild.json that is already there,
                           and lets Gradle run the project's build files to list Android apps
  --no-try-build           Don't
  --test <command>         Runs your tests (default: npm test, if there is a test script)
  --base-branch <name>     Where pull requests go (default: the repo's own)
  --deep-link <url>        Opens the app on the right screen
  --retries <n>            Tries again when the fix doesn't work on the device (default: 3)
  --install <list>         What it may install: gh, claude, codex, agent-device, argent,
                           ios-simulator, or none
  --no-telemetry           Never send anonymous usage counts from this machine; --telemetry turns them back on
  -y, --yes                Ask nothing: take the default for the rest, installs, running Gradle
                           and the trial build included
`;

const out = (text: string) => process.stdout.write(hideKeys(text) + '\n');
const err = (text: string) => process.stderr.write(hideKeys(text) + '\n');

/** Aborted on Ctrl-C. */
const stop = new AbortController();
/** Run on Ctrl-C once every child process has stopped: give back the claim, then the lock. */
const cleanups: (() => Promise<void> | void)[] = [];

/** The coding agent. Everything but the plan step runs on the write model; the plan step asks for its own. */
export function buildAgent(config: Config, exec: Exec = run): Agent {
  const a = config.agent;
  const opts = { command: a.command, args: a.args, model: a.models.write, env: a.env, stateDir: config.stateDir };
  const agent = (keyedApp = false) => {
    // Once this Mac keeps keys, it works where it can't open them. macOS allows no second sandbox in there.
    const args = keysAreKept() && a.provider === 'claude' && !a.args.includes('--settings') ? [...a.args, '--settings', '{"sandbox":{"enabled":false}}'] : a.args;
    const closed = fenced(exec, keyedApp);
    return a.provider === 'codex' ? codexAgent({ ...opts, args, companyAccountOnly: a.companyAccountOnly }, closed) : claudeAgent({ ...opts, args }, closed);
  };
  // The app's keys stay out of what it is asked, and out of all that is made from its answer.
  return {
    name: agent().name,
    async run(job) {
      await knowAllKeys(exec);
      const result = await agent(job.keyedApp).run({ ...job, prompt: hideKeys(job.prompt) });
      if (await hideAllKeys(exec)) return hideKeysIn(result);
      // What it cost still counts.
      const { costUsd, durationMs, turns, models } = result;
      return { ok: false, text: '', error: UNREADABLE, unread: true, costUsd, durationMs, turns, models };
    },
  };
}

export function buildDeps(config: Config, dryRun: boolean): RunnerDeps {
  return {
    config,
    exec: run,
    queue: fileQueue(config.stateDir),
    activity: fileActivity(config.stateDir, (line) => err(line), () => hideAllKeys(run)),
    lessons: fileLessons(undefined, () => hideAllKeys(run)),
    agent: buildAgent(config),
    devices: [iosSimulator({ device: config.proof.ios?.device }), androidEmulator({ avd: config.proof.android?.device })],
    deviceChecks: deviceChecks(config),
    host: dryRun
      ? dryRunHost({ stateDir: config.stateDir, baseBranch: config.baseBranch })
      : githubHost({ repoDir: config.repoDir, baseBranch: config.baseBranch, stateDir: config.stateDir, repo: config.github.repo, publicRepo: !!config.publicRepo, fork: config.github.fork }),
    sources: [githubSource({ repoDir: config.repoDir, repo: config.github.repo, allowedUsers: config.approval.allowedUsers, approvalLabel: config.approval.label })],
    dryRun,
    signal: stop.signal,
  };
}

/**
 * For `once`, `check` and `watch`: checks where PRs go, takes the state folder's lock, and gives it back after.
 * `once` and `check` take the machine for the whole run too; `watch` takes it itself, only while it has work.
 */
async function work<T>(config: Config, dryRun: boolean, command: string, fn: (deps: RunnerDeps) => Promise<T>): Promise<T> {
  const { problem, fork } = await checkRepo(run, config.repoDir, config.github.repo);
  if (problem) throw new ConfigError(problem);
  if (fork) config = { ...config, github: { ...config.github, fork } };
  const problems = [...agentProblems(config.agent), ...fenceProblems(config.agent)];
  if (problems.length) throw new ConfigError(`Gridbuild won't start: ${problems.join('. ')}`);
  const lock = lockStateDir(config.stateDir);
  try {
    if (!dryRun && !config.publicRepo) config = await withPublicRepoDefaults(config, run, await resolveRepo(run, config.repoDir, config.github.repo));
    rememberProject(config);
    const deps = buildDeps(config, dryRun);
    deps.startJob = () => startJob({ job: `\`gridbuild ${command}\` in ${config.repoDir}`, config, devices: deps.devices, signal: stop.signal });
    try {
      // Not while a key in one couldn't be seen: the next start moves them.
      const moved = (await hideAllKeys(run)) ? await adoptProjectLessons(config.stateDir) : 0;
      if (moved) await deps.activity.log('lessons.moved', { count: moved, to: join(gridbuildHome(), 'lessons.md') });
    } catch (e) {
      await deps.activity.log('lessons.move-failed', { error: (e as Error).message });
    }
    deps.deviceTools = await findDeviceTools(run);
    await deps.activity.log('device.tools', { use: describeDeviceTools(deps.deviceTools) });
    cleanups.push(async () => {
      for (const i of await deps.queue.list()) {
        if (i.state === 'claimed' && i.pid === process.pid) await deps.queue.release(i.task.id);
      }
    }, () => lock.release());
    for (const device of deps.deviceChecks ?? []) devicesInUse.add(device);
    const job = command === 'watch' ? undefined : await deps.startJob();
    try {
      return await fn(deps);
    } finally {
      await job?.release();
    }
  } finally {
    lock.release();
  }
}

/**
 * `gridbuild init`: sets up this machine (see setup.ts), then runs doctor. It asks only a person at
 * a terminal. With no one there it needs its answers as flags, or `--yes` to take every default.
 */
async function init(repoDir: string, yes: boolean, answers: Answers, telemetry: boolean | undefined): Promise<number> {
  if ((await run('git', ['rev-parse', '--show-toplevel'], { cwd: repoDir, timeoutMs: 15_000 })).code !== 0) {
    err(`${repoDir} is not a git repository. Run init in your app's repo.`);
    return 1;
  }
  const finder = await appFinder({ exec: run, repoDir, write: err });
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY && !yes;
  if (!interactive && !yes) {
    const missing = await missingAnswers(finder, repoDir, answers);
    if (missing.length) {
      err(`No one is at the terminal to ask, so init needs these too:\n${missing.map((m) => `  ${m}`).join('\n')}\n\nNothing was changed. \`gridbuild --help\` lists every option.`);
      return 2;
    }
    // Installs only what was named.
    answers = { ...answers, install: answers.install ?? [] };
  }
  const ask = interactive ? terminalAsk(out) : defaultAsk;
  const ready = await setup({ repoDir, exec: run, terminal: runInTerminal, ask, interactive, answers, write: out, finder, signal: stop.signal });
  settleUsageCounts({ answer: telemetry, write: out });
  out(`\nWhere things stand (gridbuild doctor):\n`);
  const results = await doctor({ repoDir });
  out(formatDoctor(results));
  return ready ? 0 : 1;
}

/** `gridbuild machines`: list, add and remove, and what the machines say to each other (`here`, `answer`). */
async function machines(repoDir: string, [action, ...args]: string[], yes: boolean, values: Parameters<typeof readMachineAnswers>[0], dryRun: boolean, usage: Usage): Promise<number> {
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY && !yes;
  const here = thisMachine({ exec: run, signal: stop.signal });
  const o = { exec: run, terminal: runInTerminal, interactive, here, write: out };
  switch (action) {
    case undefined:
    case 'list':
      out(listMachines(await readFleet()));
      return 0;
    case 'add': {
      const answers = readMachineAnswers(values);
      if (dryRun && answers.watch) {
        err('`gridbuild watch` claims issues on GitHub, so it has no dry run. Leave out --watch or --dry-run. Nothing was changed.');
        return 2;
      }
      if (!interactive && (!yes || !args.length)) {
        err(`No one is at the terminal to ask, so \`machines add\` needs:
  <name=address>...: each machine's SSH address, like studio=me@studio.local
  --yes: install Gridbuild on the machines that don't have it, let their own Gridbuild keys in on the machine in charge, and take the default for each of these you leave out:
    --in-charge <name>          (one that stays on)
    --repos <owner/name,...>    (this folder's)
    --model <name>              (the best one you are signed in to)
    --no-try-build              (builds your app on each machine)
    --first-bug <n>, --watch    (starts no work)
  --trust <code>: for a machine this one hasn't seen before. It has no default: read the code on that machine itself.

Nothing was changed.`);
        return 2;
      }
      const screen = interactive ? terminalScreen(out) : quietScreen(defaultAsk, out);
      const ready = await addMachines({ ...o, screen, machines: args, answers, repoDir });
      const config = existsSync(join(repoDir, CONFIG_FILE)) ? await loadConfig(repoDir) : undefined;
      const repo = config && await resolveRepo(run, repoDir, config.github.repo);
      const origin = await resolveRepo(run, repoDir);
      const code = await firstBug({
        exec: run, screen, interactive, write: out, firstBug: answers.firstBug, watch: answers.watch,
        repo: (await readFleet()).repos.some((r) => r.toLowerCase() === repo?.toLowerCase()) ? repo : undefined,
        watchLabel: !dryRun && origin?.toLowerCase() === repo?.toLowerCase() ? config?.watch.label : undefined,
        once: (issue) => fixOne(repoDir, dryRun, issue, usage), keepWatching: () => keepWatching(repoDir, dryRun, usage),
      });
      return code || (ready ? 0 : 1);
    }
    case 'remove':
      if (args.length !== 1) {
        err('Which machine? For example: gridbuild machines remove studio');
        return 2;
      }
      return (await removeMachine(o, args[0])) ? 0 : 1;
    case 'here': {
      let input = '';
      for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
      out(await answerHere(here, args[0] ?? '', input));
      return 0;
    }
    case 'answer': {
      const name = args[0] ?? '';
      const hello = await answerHelper(name);
      let input = '';
      for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
      // Waits until all of it is out: a fix is megabytes long, and the process ends right after.
      const reply = input.trim() ? answer(openJobs(), name, input) : `${hello}\n`;
      await new Promise<void>((done) => { process.stdout.write(reply, () => done()); });
      return 0;
    }
    default:
      err(`Unknown machines command "${action}". Use \`gridbuild machines\`, \`gridbuild machines add\` or \`gridbuild machines remove <name>\`.`);
      return 2;
  }
}

/** The repo's settings for `once`, `check` and `watch`, with the model and limits set for all machines where it names none. */
const jobConfig = async (repoDir: string) => withFleetSettings(await loadConfig(repoDir), await readFleet());

/** The team, when this repo's jobs go through its shared list. */
const teamFor = async (d: RunnerDeps): Promise<Team | undefined> => {
  const repo = d.dryRun || d.config.github.fork ? undefined : await resolveRepo(run, d.config.repoDir, d.config.github.repo);
  return repo ? findTeam(run, await readFleet(), repo) : undefined;
};

/** `gridbuild once <task>`. */
async function fixOne(repoDir: string, dryRun: boolean, task: string, usage: Usage): Promise<number> {
  return await work(await jobConfig(repoDir), dryRun, `once ${task}`, async (deps) => {
    usage.provider = deps.config.agent.provider;
    const team = await teamFor(deps);
    const found = team && await resolveTask(deps, task);
    // A task file is only on this machine, so it stays here.
    const pr = team && found?.source === 'github' ? await onceInTeam(deps, team, found) : await runOnce(deps, task);
    usage.pr = !!pr;
    if (stop.signal.aborted) return 130;
    if (!pr) {
      const waits = (await deps.queue.list()).find((i) => i.state === 'needs-key' && (i.task.id === task || i.task.ref === task || i.task.ref === resolve(task)));
      if (waits) { err(`\n${keyMessage(waits)} Its work is saved.`); return 1; }
      err(`\nThe task did not finish. See \`gridbuild status\` and ${join(deps.config.stateDir, 'runs')}.`);
      return 1;
    }
    out(dryRun ? `\nDry run done. PR body, branch and proof: ${join(deps.config.stateDir, 'runs')}` : `\nPull request: ${pr.url}`);
    return 0;
  });
}

/** `gridbuild watch`. */
async function keepWatching(repoDir: string, dryRun: boolean, usage: Usage, once = false): Promise<number> {
  return await work(await jobConfig(repoDir), dryRun, 'watch', async (deps) => {
    usage.provider = deps.config.agent.provider;
    out(`Watching for issues labelled "${deps.config.watch.label}". Ctrl-C stops; the task in progress resumes on the next start.`);
    const team = await teamFor(deps);
    if (team) out(`Sharing the jobs with your team: ${team.jobs ? 'this machine keeps the list' : `${team.inCharge} keeps the list`}.`);
    await watch(deps, { once, team, elsewhere: tryKeyOf });
    return stop.signal.aborted ? 130 : 0;
  });
}

/** `gridbuild secret`: the keys this app's builds get on this machine. */
async function secret(repoDir: string, [action = 'list', ...names]: string[], o: { file?: string; all: boolean; yes: boolean }): Promise<number> {
  // Said without repeating it: what was typed may be the key itself.
  if (!['add', 'list', 'remove'].includes(action)) { err('Use `gridbuild secret add`, `gridbuild secret list` or `gridbuild secret remove <name>`.'); return 2; }
  if (names.some((n) => !KEY_NAME.test(n))) {
    err('Give only the names of keys, like EXPO_PUBLIC_MAPS_KEY. Never put a value in a command: other programs and your shell\'s history can see it. If you just did, replace that key. Nothing was changed.');
    return 2;
  }
  if (action === 'remove' && o.all) {
    if (names.length) { err('Give names or --all, not both. Nothing was changed.'); return 2; }
    out(`Deleted ${await dropAllKeys(run)} keys from this machine.`);
    return 0;
  }
  const repo = await keysRepo(run, repoDir);
  if (!repo) { err('This folder has no GitHub address (`origin`), so Gridbuild can\'t tell which app the keys are for.'); return 1; }
  if (action === 'list') {
    const saved = savedKeys(repo);
    const state = readiness(repo);
    out(saved.length ? `${repo} has these keys on this machine:\n${saved.map((n) => `  ${n}`).join('\n')}\n${state.state === 'ready' ? 'The app opened here with them.' : state.state === 'failed' ? `The app didn't open with them: ${state.why}` : 'The app wasn\'t opened with them yet. Gridbuild does that before its next job.'}` : `${repo} has no keys on this machine.`);
    return 0;
  }
  if (action === 'remove') {
    if (!names.length) { err('Which one? For example: gridbuild secret remove EXPO_PUBLIC_MAPS_KEY'); return 2; }
    const gone = await dropKeys(run, repo, names);
    const not = names.filter((n) => !gone.includes(n));
    if (gone.length) out(`Deleted ${gone.join(', ')} from this machine.`);
    if (not.length) err(`${repo} has no ${not.join(', ')} here.`);
    return not.length ? 1 : 0;
  }
  if (!isMac()) { err(MAC_ONLY); return 1; }
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY && !o.yes;
  if (!interactive && !o.file) { err('No one is at the terminal to paste a key. Give a settings file: --keys-file <file>. Nothing was changed.'); return 2; }
  const config = names.length ? undefined : await loadConfig(repoDir);
  const wanted = config ? (await missingFromJobs(run, config)).filter((n) => KEY_NAME.test(n) && !savedKeys(repo).includes(n)) : names;
  if (!wanted.length) { out('This app\'s builds miss no key Gridbuild can tell of. To add or change one, name it: gridbuild secret add EXPO_PUBLIC_MAPS_KEY'); return 0; }
  const left = await sendAppKeys({
    screen: interactive ? terminalScreen(out) : quietScreen(defaultAsk, out), interactive, write: out, repo, file: o.file, dir: process.cwd(),
    machines: [{ name: 'this machine', missing: wanted, here: async (_action: string, body: any) => { await keepKeys(run, body.repo, body.keys); return true as any; } }],
  });
  if (left.length) err(left.join('\n'));
  if (savedKeys(repo).length) out('Before its next job, Gridbuild opens the app once with its keys.');
  return left.length ? 1 : 0;
}

/** When `gridbuild watch` runs for that project, it sees to this itself. If not, a new key is tried here, so you know whether it works. */
export async function tryKeyOf(need: Need): Promise<void> {
  if (!need.key || workedBy(need.at!.stateDir)) return;
  try {
    const c = await loadConfig(need.key.repoDir);
    const deps = buildDeps(c, true);
    const lock = lockStateDir(c.stateDir);
    let job: Job | undefined;
    const start = async () => { job = await startJob({ job: `opening ${need.key!.repo} with its keys`, config: c, devices: deps.devices, signal: stop.signal }); };
    try {
      // Told to go on without the key, its job needs no try.
      await resumeJobs(deps);
      if (!(await deps.queue.list()).some((i) => i.task.id === need.at!.task && i.state === 'needs-key')) return;
      await makeReady({ config: c, exec: run, devices: deps.devices.filter((x) => !x.unsupported), locked: true, now: true, signal: stop.signal, start });
      await resumeJobs(deps);
    } catch (e) {
      // The page then says so, and when its job goes on.
      if (!(e instanceof JobCantStart)) throw e;
      await notTried(need.key.repo, e.message);
    } finally {
      await job?.release();
      lock.release();
    }
  } catch (e) { err(redact((e as Error).message)); }
}

/** `gridbuild needs-you`: opens the page, and stays until Ctrl-C. */
async function needsYou(repoDir: string): Promise<number> {
  const config = existsSync(join(repoDir, CONFIG_FILE)) ? await jobConfig(repoDir) : undefined;
  // One after the other: two apps would use the same simulator, and a second key for an app is tried after the first.
  let last = Promise.resolve();
  const page = await serveNeeds(needsActions({
    exec: run, config,
    poke: (need) => (last = last.then(() => tryKeyOf(need))),
  }));
  const link = page.link();
  out(await openLink(run, link) ? 'The page is open in your browser. Keep this running while you use it. Ctrl-C stops it.' : `Open this on this machine. It works once, for ten minutes:\n${link}\nCtrl-C stops it.`);
  await new Promise<void>((done) => { if (stop.signal.aborted) done(); stop.signal.addEventListener('abort', () => done(), { once: true }); });
  await page.close();
  return 130;
}

/** `gridbuild assign`, `unassign` and `stop`. */
async function moveJob(repoDir: string, command: 'assign' | 'unassign' | 'stop', [ref, to, ...more]: string[]): Promise<number> {
  if (!ref || more.length || (command === 'assign') !== !!to) {
    err(`Which ${command === 'assign' ? 'job, and which machine' : 'job'}? For example: gridbuild ${command} 42${command === 'assign' ? ' studio' : ''}`);
    return 2;
  }
  const fleet = await readFleet();
  const team = findTeam(run, fleet);
  if (!team) {
    err(`\`gridbuild ${command}\` is for a team of machines. Run \`gridbuild machines add\` to set one up.`);
    return 1;
  }
  const here = await resolveRepo(run, repoDir, existsSync(join(repoDir, CONFIG_FILE)) ? (await loadConfig(repoDir)).github.repo : undefined);
  const mine = fleet.repos.some((r) => r.toLowerCase() === here?.toLowerCase());
  const job = /^#?\d+$/.test(ref) && mine ? `${here}#${ref.replace('#', '')}` : ref;
  if (command === 'assign') {
    const j = await team.grid('assign', { job, to });
    out(j.state === 'working' ? `${j.only} is working on ${j.id} already.` : `${j.id} goes to ${j.only} when it is free next. Until then it waits.`);
  } else {
    const j = await team.grid(command, { job });
    out(command === 'stop' ? `Stopped ${j.id}. Nobody picks it up until you assign or unassign it. A machine working on it stops within about a minute.` : `${j.id} is back in the list for any free machine.`);
  }
  return 0;
}

/** `gridbuild approve <task id>`: applied now, or by the next `gridbuild once` if one is running. */
async function approveTask(config: Config, id: string): Promise<number> {
  const queue = fileQueue(config.stateDir);
  const item = (await queue.list()).find((i) => i.task.id === id);
  if (!item) {
    err(`No task ${id}. See \`gridbuild status\` for task ids.`);
    return 1;
  }
  if (!isWaiting(item)) {
    err(`Task ${id} is ${item.state}, not waiting for approval.`);
    return 1;
  }
  const by = `${userInfo().username} (gridbuild approve)`;
  let lock;
  try {
    lock = lockStateDir(config.stateDir);
  } catch (e) {
    if (!(e instanceof LockError)) throw e;
    await requestApproval(config.stateDir, id, by);
    out(`Approved ${id}. Another Gridbuild is running; run \`gridbuild once ${id}\` once it finishes.`);
    return 0;
  }
  try {
    await approve(queue, fileActivity(config.stateDir), item, by);
  } finally {
    lock.release();
  }
  out(`Approved ${id}. Run \`gridbuild once ${id}\` to go on.`);
  return 0;
}

const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** One line per model: cost, runs and tokens, from `agent.finished` events. Older events without `models` count as "unknown model". */
export function spendByModel(runs: ActivityEvent[]): string[] {
  const by = new Map<string, { runs: number; cost: number; costed: boolean; input: number; output: number }>();
  for (const e of runs) {
    const models = Array.isArray(e.models) && e.models.length ? e.models : [{ model: 'unknown model', costUsd: e.costUsd }];
    for (const m of models as Record<string, unknown>[]) {
      const name = typeof m.model === 'string' ? m.model : 'unknown model';
      const t = by.get(name) ?? { runs: 0, cost: 0, costed: false, input: 0, output: 0 };
      t.runs++;
      if (typeof m.costUsd === 'number') { t.cost += m.costUsd; t.costed = true; }
      if (typeof m.inputTokens === 'number') t.input += m.inputTokens;
      if (typeof m.outputTokens === 'number') t.output += m.outputTokens;
      by.set(name, t);
    }
  }
  return [...by].map(([name, t]) => {
    const cost = t.costed ? `$${t.cost.toFixed(2)}` : 'cost not reported';
    const used = t.input || t.output ? `, ${tokens(t.input)} tokens in, ${tokens(t.output)} out` : '';
    return `${name}: ${cost} (${t.runs} run${t.runs === 1 ? '' : 's'}${used})`;
  });
}

export async function status(config: Config, exec: Exec = run): Promise<number> {
  const known = await hideAllKeys(exec);
  /** Before it is cut short: half a key wouldn't be found. */
  const shown = (text: string, length: number) => (known ? hideKeys(text).slice(0, length) : NOT_SHOWN);
  const items = await fileQueue(config.stateDir).list();
  const events = await fileActivity(config.stateDir).read();
  const fleet = await readFleet();
  const repo = await resolveRepo(run, config.repoDir, config.github.repo);
  const team = repo ? findTeam(run, fleet, repo) : undefined;
  if (team) {
    try {
      // Only here can the text be searched for this machine's keys.
      const stamp = keyStamp();
      if (await hideAllKeys(exec)) team.jobs?.hide(hideKeys, stamp);
      const jobs = await team.grid('status', {});
      // Before it is cut short, as above.
      out(known ? formatTeam(hideKeysIn(jobs), { machines: fleet.machines.map((m) => m.name), inCharge: team.inCharge }) : NOT_SHOWN);
    } catch (e) {
      out(`Couldn't read the job list on ${team.inCharge}: ${shown((e as Error).message, 1000)}`);
    }
    out('\nOn this machine:');
  }
  const count = (state: string) => items.filter((i) => i.state === state).length;
  out(`Tasks (${join(config.stateDir, 'queue.json')}): ${count('queued')} queued, ${count('claimed')} working, ${count('done')} done, ${count('failed')} failed, ${count('needs-attention')} need attention, ${count('not-reproduced')} not reproduced, ${count('plan-proposed')} waiting for approval, ${count('needs-key')} waiting for a key`);
  const waiting = items.filter(isWaiting);
  if (waiting.length) {
    out('\nWaiting for approval (run `gridbuild approve <id>`):');
    for (const i of waiting) out(`  ${'plan'.padEnd(15)} ${i.task.id.padEnd(24)} ${shown(i.task.title, 50)}${i.task.url ? `  ${i.task.url}` : ''}`);
    out('');
  }
  for (const i of items.filter((x) => x.state === 'needs-key')) out(keyMessage(i));
  for (const i of items.slice(-20)) {
    const detail = i.pr?.url ?? (i.error ? shown(i.error, 120) : '');
    out(`  ${i.state.padEnd(15)} ${i.task.id.padEnd(24)} ${shown(i.task.title, 50)}${detail ? `  ${detail.slice(0, 120)}` : ''}`);
  }
  const runs = events.filter((e) => e.type === 'agent.finished');
  const spend = runs.reduce((sum, e) => sum + (typeof e.costUsd === 'number' ? e.costUsd : 0), 0);
  out(`\nAI spend: $${spend.toFixed(2)} over ${runs.length} AI engineer runs`);
  for (const line of spendByModel(runs)) out(`  ${line}`);
  out(monthLine(config, await everyProject(config, events)));
  const cap = await openPrLine(config, githubHost({ repoDir: config.repoDir, baseBranch: config.baseBranch, stateDir: config.stateDir, repo: config.github.repo }));
  if (cap) out(cap);
  out(`\nRecent activity (${join(config.stateDir, 'activity.jsonl')}):`);
  if (!known) out(`  ${NOT_SHOWN}`);
  else for (const e of events.slice(-15)) out(`  ${shown(formatEvent(e), 200)}`);
  return 0;
}

/** Options only `check` takes. */
const CHECK_OPTIONS = {
  'test-name': { type: 'string' },
  'test-file': { type: 'string', multiple: true },
  'allow-fork': { type: 'boolean' },
} as const;

const COMMANDS = ['init', 'machines', 'doctor', 'once', 'check', 'watch', 'approve', 'status', 'assign', 'unassign', 'stop', 'secret', 'needs-you', 'help'];

/** What this run reports to anonymous usage counts; `main` fills it in. */
export type Usage = Partial<UsageEvent> & { off?: boolean };

export async function main(argv: string[], usage: Usage = {}): Promise<number> {
  /** Why `check` couldn't run. A program that asked for JSON gets it there too. */
  const checkFailed = (why: string) => {
    err(redact(why));
    if (argv.includes('--json')) out(checkErrorJson(why));
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { ...ANSWER_OPTIONS, ...MACHINE_OPTIONS, ...CHECK_OPTIONS, 'keys-file': { type: 'string' }, all: { type: 'boolean' }, json: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, once: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, 'no-telemetry': { type: 'boolean' }, repo: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (e) {
    if (argv.includes('check')) return checkFailed((e as Error).message);
    err(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  usage.off = !!values['no-telemetry'];
  usage.command = values.help || !command ? 'help' : COMMANDS.includes(command) ? command : 'unknown';
  usage.dryRun = !!values['dry-run'];
  if (values.help || !command || command === 'help') {
    out(HELP);
    return 0;
  }
  const goesWith = (name: string) => (name === 'json' ? ['doctor', 'check'] : name === 'keys-file' ? ['machines', 'secret'] : name === 'all' ? ['secret'] : name in CHECK_OPTIONS ? ['check'] : /^(no-)?try-build$/.test(name) ? ['init', 'machines'] : name in MACHINE_OPTIONS ? ['machines'] : name in ANSWER_OPTIONS ? ['init'] : undefined);
  const misplaced = Object.keys(values).find((name) => goesWith(name)?.includes(command) === false);
  if (misplaced && COMMANDS.includes(command)) {
    const why = `--${misplaced} only works with ${goesWith(misplaced)!.map((c) => `\`gridbuild ${c}\``).join(' and ')}.`;
    if (command === 'check') return checkFailed(why);
    err(why);
    return 2;
  }
  const repoDir = resolve(values.repo ?? process.cwd());
  const dryRun = !!values['dry-run'];

  try {
    switch (command) {
      case 'init':
        if (rest.length) {
          err(`init takes no "${rest[0]}". Nothing was changed. If it is part of an answer with spaces, put quotes around the answer.`);
          return 2;
        }
        return await init(repoDir, !!values.yes, readAnswers(values), usage.off ? false : values.telemetry);
      case 'machines':
        // What another machine sent, not a person: nothing to count.
        if (['here', 'answer'].includes(rest[0])) usage.command = undefined;
        return await machines(repoDir, rest, !!values.yes, values, dryRun, usage);
      case 'doctor': {
        if (!values.json) out(`Gridbuild doctor (${repoDir})\n`);
        const results = await doctor({ repoDir });
        out(values.json ? doctorJson(results) : formatDoctor(results));
        return results.some((r) => r.status === 'problem') ? 1 : 0;
      }
      case 'status':
        return await status(await jobConfig(repoDir));
      case 'assign':
      case 'unassign':
      case 'stop':
        return await moveJob(repoDir, command, rest);
      case 'approve':
        if (!rest[0]) {
          err('Which task? For example: gridbuild approve github-42');
          return 2;
        }
        return await approveTask(await loadConfig(repoDir), rest[0]);
      case 'once': {
        if (!rest[0]) {
          err('Which task? For example: gridbuild once 42');
          return 2;
        }
        return await fixOne(repoDir, dryRun, rest[0], usage);
      }
      case 'check': {
        const name = values['test-name']?.trim();
        if (rest.length !== 1 || name === '' || (values['test-file'] && !name)) {
          return checkFailed(rest.length !== 1 ? 'Which one change? For example: gridbuild check 42, or gridbuild check my-branch' : '--test-name needs a name, and --test-file goes with it.');
        }
        try {
          // As a dry run: nothing here may reach GitHub.
          const report = await work(await jobConfig(repoDir), true, `check ${rest[0]}`, async (deps) => {
            usage.provider = deps.config.agent.provider;
            const target = await findTarget(deps.exec, deps.config, rest[0], values['allow-fork']);
            return checkChange(deps, target, { testName: name, testFiles: values['test-file'] });
          });
          out(values.json ? checkJson(report) : formatCheck(report));
          return checkExitCode(report);
        } catch (e) {
          if (stop.signal.aborted) return 130;
          return checkFailed((e as Error).message);
        }
      }
      case 'secret':
        return await secret(repoDir, rest, { file: values['keys-file'], all: !!values.all, yes: !!values.yes });
      case 'needs-you':
        return await needsYou(repoDir);
      case 'watch':
        return await keepWatching(repoDir, dryRun, usage, !!values.once);
      default:
        err(`Unknown command "${command}".\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    err(e instanceof ConfigError || e instanceof LockError || e instanceof JobCantStart ? e.message : `Error: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  // Ctrl-C: stop every running command (SIGTERM, then SIGKILL after 10 seconds), give back the
  // claim and the lock, then exit. The task in progress resumes on the next start.
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      err('\nStopping (this can take a minute). A task in progress resumes on the next start.');
      stop.abort();
      startNothingNew();
      const late: typeof run = (cmd, args, o) => run(cmd, args, { ...o, whileStopping: true });
      try { await endOpenDeviceSessions(late); } catch { /* best effort */ }
      // An emulator ends with its command, so what was changed on it is put back first. A simulator outlives every
      // command, and a build or agent-device still running could boot it again, so it goes last. Each step has its own time limit.
      const [simulators, emulators] = [true, false].map((ios) => [...devicesInUse].filter((x) => (x.platform === 'ios') === ios));
      await Promise.all(emulators.map(shutDown));
      await shutdown();
      await endDeviceDaemons(late);
      await Promise.all(simulators.map(shutDown));
      for (const cleanup of cleanups) {
        try { await cleanup(); } catch (e) { err(`Cleanup failed: ${(e as Error).message}`); }
      }
      process.exit(130);
    });
  }
  const usage: Usage = {};
  process.exitCode = await main(process.argv.slice(2), usage);
  if (usage.command && telemetryEnabled(!!usage.off)) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    sendUsage({ command: usage.command, exitCode: process.exitCode, dryRun: usage.dryRun, provider: usage.provider, pr: usage.pr }, version, err);
  }
  // Stop what Gridbuild started and still runs, such as an emulator it booted; else Node waits on it forever.
  // On Ctrl-C the signal handler above does this and exits once the claim is given back.
  if (!stopping) {
    await shutdown();
    process.exit();
  }
}
