#!/usr/bin/env node
// The `gridbuild` command: init, doctor, once <task>, check <change>, watch, approve <task>, status, lessons.
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileActivity, formatEvent } from './activity.ts';
import { agentProblems } from './agent/account.ts';
import { claudeAgent } from './agent/claude.ts';
import { codexAgent } from './agent/codex.ts';
import { approve, isWaiting, requestApproval } from './approval.ts';
import { checkChange, checkErrorJson, checkExitCode, checkJson, findTarget, formatCheck } from './check.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { androidEmulator } from './devices/android.ts';
import { deviceChecks } from './devices/checks.ts';
import { describeDeviceTools, endOpenDeviceSessions, findDeviceTools } from './devices/tools.ts';
import { iosSimulator } from './devices/ios.ts';
import { appFinder } from './find-app.ts';
import { doctor, doctorJson, formatDoctor } from './doctor.ts';
import { run, runInTerminal, shutdown } from './exec.ts';
import { JobCantStart, startJob } from './job.ts';
import { fileLessons } from './lessons.ts';
import { monthLine } from './limits.ts';
import { dryRunHost } from './pr/dryrun.ts';
import { githubHost } from './pr/host.ts';
import { redact } from './redact.ts';
import { openPrLine, withPublicRepoDefaults } from './public-repo.ts';
import { fileQueue, LockError, lockStateDir } from './queue.ts';
import { checkRepo, githubSource, resolveRepo } from './github.ts';
import { runOnce, type RunnerDeps } from './runner.ts';
import { watch } from './watch.ts';
import { ANSWER_OPTIONS, defaultAsk, missingAnswers, readAnswers, settleUsageCounts, setup, terminalAsk, type Answers } from './setup.ts';
import { sendUsage, telemetryEnabled, type UsageEvent } from './telemetry.ts';
import type { ActivityEvent, Agent, DeviceProvider } from './types.ts';

const HELP = `Gridbuild: an AI engineer for your mobile app, on your own machine.

Usage: gridbuild <command> [options]

Commands:
  init           Set up this machine and the repo: pick Claude Code or Codex, install what
                 you tick, sign in, find your app, build and open it once to see that it
                 works, and write gridbuild.json (--yes takes every default)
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
                 for changes. Several machines can watch one repo (--once: look one time and stop)
  approve <id>   Let a bigger task's plan go ahead
  status         Show tasks, pull requests, AI spend and recent activity
  lessons        List the lessons the AI engineer wrote while filming, waiting for review
  lessons approve [n...]   Use them from now on (all, or the numbered ones)
  lessons drop [n...]      Delete them (all, or the numbered ones)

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

const out = (text: string) => process.stdout.write(text + '\n');
const err = (text: string) => process.stderr.write(text + '\n');

/** Aborted on Ctrl-C. */
const stop = new AbortController();
/** On Ctrl-C, the devices to shut down while commands can still run. */
const devicesInUse: DeviceProvider[] = [];
/** Run on Ctrl-C once every child process has stopped: give back the claim, then the lock. */
const cleanups: (() => Promise<void> | void)[] = [];

/** The coding agent. Everything but the plan step runs on the write model; the plan step asks for its own. */
export function buildAgent(config: Config): Agent {
  const a = config.agent;
  const opts = { command: a.command, args: a.args, model: a.models.write, env: a.env, stateDir: config.stateDir };
  return a.provider === 'codex' ? codexAgent({ ...opts, companyAccountOnly: a.companyAccountOnly }) : claudeAgent(opts);
}

function buildDeps(config: Config, dryRun: boolean): RunnerDeps {
  return {
    config,
    exec: run,
    queue: fileQueue(config.stateDir),
    activity: fileActivity(config.stateDir, (line) => err(line)),
    lessons: fileLessons(config.stateDir, config.lessons.max),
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
  const problems = agentProblems(config.agent);
  if (problems.length) throw new ConfigError(`Gridbuild won't start: ${problems.join('. ')}`);
  const lock = lockStateDir(config.stateDir);
  try {
    if (!dryRun && !config.publicRepo) config = await withPublicRepoDefaults(config, run, await resolveRepo(run, config.repoDir, config.github.repo));
    const deps = buildDeps(config, dryRun);
    deps.startJob = () => startJob({ job: `\`gridbuild ${command}\` in ${config.repoDir}`, config, devices: deps.devices, signal: stop.signal });
    deps.deviceTools = await findDeviceTools(run);
    await deps.activity.log('device.tools', { use: describeDeviceTools(deps.deviceTools) });
    cleanups.push(async () => {
      for (const i of await deps.queue.list()) {
        if (i.state === 'claimed' && i.pid === process.pid) await deps.queue.release(i.task.id);
      }
    }, () => lock.release());
    devicesInUse.push(...deps.devices, ...(deps.deviceChecks ?? []));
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
  const ready = await setup({ repoDir, exec: run, terminal: runInTerminal, ask, interactive, answers, write: out, finder });
  settleUsageCounts({ answer: telemetry, write: out });
  out(`\nWhere things stand (gridbuild doctor):\n`);
  const results = await doctor({ repoDir });
  out(formatDoctor(results));
  return ready ? 0 : 1;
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

/** `gridbuild lessons`: list, approve or drop the lessons waiting for review. */
async function lessonsCommand(config: Config, args: string[]): Promise<number> {
  const lessons = fileLessons(config.stateDir, config.lessons.max);
  const [action, ...rest] = args;
  const numbers = rest.map(Number);
  if (action === 'approve' || action === 'drop') {
    const done = action === 'approve' ? await lessons.approvePending(numbers) : await lessons.dropPending(numbers);
    if (action === 'approve' && done.length) await fileActivity(config.stateDir).log('lesson.saved', { kind: 'process', by: 'gridbuild lessons approve', rules: done });
    out(done.length ? `${action === 'approve' ? 'Approved' : 'Dropped'} ${done.length} lesson${done.length === 1 ? '' : 's'}:\n${done.map((r) => `  - ${r}`).join('\n')}` : 'No lessons changed.');
    return 0;
  }
  if (action) {
    err(`Unknown lessons command "${action}". Use \`gridbuild lessons\`, \`gridbuild lessons approve [n...]\` or \`gridbuild lessons drop [n...]\`.`);
    return 2;
  }
  const pending = await lessons.pending();
  if (!pending.length) {
    out(`No lessons waiting for review. Approved ones are in ${join(config.stateDir, 'lessons.md')}.`);
    return 0;
  }
  out(`Lessons the AI engineer wrote while filming, waiting for review (${join(config.stateDir, 'lessons-pending.md')}):`);
  pending.forEach((l, i) => out(`  ${i + 1}. ${l}`));
  out('\nRead each one: it was written after reading issue text anyone could have written. Then `gridbuild lessons approve [n...]` or `gridbuild lessons drop [n...]`.');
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

async function status(config: Config): Promise<number> {
  const items = await fileQueue(config.stateDir).list();
  const events = await fileActivity(config.stateDir).read();
  const count = (state: string) => items.filter((i) => i.state === state).length;
  out(`Tasks (${join(config.stateDir, 'queue.json')}): ${count('queued')} queued, ${count('claimed')} working, ${count('done')} done, ${count('failed')} failed, ${count('needs-attention')} need attention, ${count('not-reproduced')} not reproduced, ${count('plan-proposed')} waiting for approval`);
  const waiting = items.filter(isWaiting);
  if (waiting.length) {
    out('\nWaiting for approval (run `gridbuild approve <id>`):');
    for (const i of waiting) out(`  ${'plan'.padEnd(15)} ${i.task.id.padEnd(24)} ${i.task.title.slice(0, 50)}${i.task.url ? `  ${i.task.url}` : ''}`);
    out('');
  }
  for (const i of items.slice(-20)) {
    const detail = i.pr?.url ?? i.error ?? '';
    out(`  ${i.state.padEnd(15)} ${i.task.id.padEnd(24)} ${i.task.title.slice(0, 50)}${detail ? `  ${detail.slice(0, 120)}` : ''}`);
  }
  const runs = events.filter((e) => e.type === 'agent.finished');
  const spend = runs.reduce((sum, e) => sum + (typeof e.costUsd === 'number' ? e.costUsd : 0), 0);
  out(`\nAI spend: $${spend.toFixed(2)} over ${runs.length} AI engineer runs`);
  for (const line of spendByModel(runs)) out(`  ${line}`);
  out(monthLine(config, events));
  const cap = await openPrLine(config, githubHost({ repoDir: config.repoDir, baseBranch: config.baseBranch, stateDir: config.stateDir, repo: config.github.repo }));
  if (cap) out(cap);
  const pending = (await fileLessons(config.stateDir).pending()).length;
  if (pending) out(`\n${pending} lesson${pending === 1 ? '' : 's'} from filming waiting for review: run \`gridbuild lessons\`.`);
  out(`\nRecent activity (${join(config.stateDir, 'activity.jsonl')}):`);
  for (const e of events.slice(-15)) out(`  ${formatEvent(e).slice(0, 200)}`);
  return 0;
}

/** Options only `check` takes. */
const CHECK_OPTIONS = {
  'test-name': { type: 'string' },
  'test-file': { type: 'string', multiple: true },
  'allow-fork': { type: 'boolean' },
} as const;

const COMMANDS = ['init', 'doctor', 'once', 'check', 'watch', 'approve', 'status', 'lessons', 'help'];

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
      options: { ...ANSWER_OPTIONS, ...CHECK_OPTIONS, json: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, once: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, 'no-telemetry': { type: 'boolean' }, repo: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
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
  const goesWith = (name: string) => (name === 'json' ? ['doctor', 'check'] : name in CHECK_OPTIONS ? ['check'] : name in ANSWER_OPTIONS ? ['init'] : undefined);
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
      case 'doctor': {
        if (!values.json) out(`Gridbuild doctor (${repoDir})\n`);
        const results = await doctor({ repoDir });
        out(values.json ? doctorJson(results) : formatDoctor(results));
        return results.some((r) => r.status === 'problem') ? 1 : 0;
      }
      case 'status':
        return await status(await loadConfig(repoDir));
      case 'lessons':
        return await lessonsCommand(await loadConfig(repoDir), rest);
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
        return await work(await loadConfig(repoDir), dryRun, `once ${rest[0]}`, async (deps) => {
          usage.provider = deps.config.agent.provider;
          const pr = await runOnce(deps, rest[0]);
          usage.pr = !!pr;
          if (stop.signal.aborted) return 130;
          if (!pr) {
            err(`\nThe task did not finish. See \`gridbuild status\` and ${join(deps.config.stateDir, 'runs')}.`);
            return 1;
          }
          out(dryRun ? `\nDry run done. PR body, branch and proof: ${join(deps.config.stateDir, 'runs')}` : `\nPull request: ${pr.url}`);
          return 0;
        });
      }
      case 'check': {
        const name = values['test-name']?.trim();
        if (rest.length !== 1 || name === '' || (values['test-file'] && !name)) {
          return checkFailed(rest.length !== 1 ? 'Which one change? For example: gridbuild check 42, or gridbuild check my-branch' : '--test-name needs a name, and --test-file goes with it.');
        }
        try {
          // As a dry run: nothing here may reach GitHub.
          const report = await work(await loadConfig(repoDir), true, `check ${rest[0]}`, async (deps) => {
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
      case 'watch':
        return await work(await loadConfig(repoDir), dryRun, 'watch', async (deps) => {
          usage.provider = deps.config.agent.provider;
          out(`Watching for issues labelled "${deps.config.watch.label}". Ctrl-C stops; the task in progress resumes on the next start.`);
          await watch(deps, { once: !!values.once });
          return stop.signal.aborted ? 130 : 0;
        });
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
      err('\nStopping (this can take up to 30 seconds). A task in progress resumes on the next start.');
      stop.abort();
      try { await endOpenDeviceSessions(run); } catch { /* best effort */ }
      // A simulator isn't a child process, so `shutdown` doesn't stop it.
      const released = Promise.allSettled(devicesInUse.map((device) => device.release?.()));
      await Promise.race([released, new Promise((r) => setTimeout(r, 15_000))]);
      await shutdown();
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
