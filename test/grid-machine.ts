// One pretend machine of a team, as a real process, so a test can kill it, freeze it and start it again.
// The machines share a folder that stands in for the outside world: `origin.git` is GitHub's copy of the
// repo, `prs` and `labels` are the rest of GitHub, and "SSH" runs this file as the machine in charge.
//
//   node test/grid-machine.ts watch <world> <name> [no-work]
//   node test/grid-machine.ts key <world> <name>     saves the app's key on that machine
//
// While the file `needs-key` is there, the fixed app builds only with a key. Each machine has a pretend Keychain.
// While the file `hold-<name>-<step>` is there, that machine hangs in that step: `fix`, `test` or `open-pr`.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA } from '../src/agent/prompt.ts';
import { keepKeys } from '../src/app-keys.ts';
import { connect } from '../src/backlog.ts';
import { parseConfig } from '../src/config.ts';
import { run, type Exec, type RunResult } from '../src/exec.ts';
import { githubSource } from '../src/github.ts';
import { takeCharge } from '../src/grid/charge.ts';
import { jobList } from '../src/grid/jobs.ts';
import { answer, localGrid, sshGrid } from '../src/grid/messages.ts';
import type { Team } from '../src/grid/team.ts';
import { fileLessons } from '../src/lessons.ts';
import { githubHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import type { RunnerDeps } from '../src/runner.ts';
import type { Agent } from '../src/types.ts';
import { watch } from '../src/watch.ts';
import { fakeDevice, fakeFfmpeg, startFilming } from './fakes.ts';
import { pretendMac } from './pretend-mac.ts';

export const IN_CHARGE = 'desk';
export const KEY = 'EXPO_PUBLIC_MAPS_KEY';
export const VALUE = 'made-up-good-key';
/** Long enough for a slow test machine to renew in time. */
const LEASE_MS = 6_000;
const SELF = import.meta.filename;

export interface Pr { number: number; url: string; headRefName: string; title: string; body: string; state: string; isCrossRepository: boolean; commit: string }

/** Other processes read these files at any moment, and must never see half of one. */
const writeWhole = (path: string, text: string) => { const part = join(tmpdir(), `gridbuild-team-${process.pid}.part`); writeFileSync(part, text); renameSync(part, path); };
export const readPrs = (world: string): Pr[] => readdirSync(join(world, 'prs')).sort().map((f) => JSON.parse(readFileSync(join(world, 'prs', f), 'utf8')) as Pr);
export const readLabels = (world: string): string[] => JSON.parse(readFileSync(join(world, 'labels'), 'utf8')) as string[];
export const openList = (world: string) => jobList(join(world, 'grid.db'), { leaseMs: LEASE_MS });

const waitWhile = (file: string) => `while [ -e '${file}' ]; do sleep 0.1; done`;

/** `gh` for one repo with one issue, number 7. */
async function gh(world: string, me: string, args: string[], origin: string): Promise<Partial<RunResult>> {
  const [a, b] = args;
  if (a === 'api' && b.endsWith('/permission')) return { stdout: 'write\n' };
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  const issue = { number: 7, title: 'Greeting is wrong', body: 'Helo should be Hello', url: 'https://github.com/acme/app/issues/7', createdAt: '2026-12-01T00:00:00Z', author: { login: 'maya' }, comments: [], labels: readLabels(world).map((name) => ({ name })) };
  if (a === 'issue' && b === 'list') return { stdout: JSON.stringify([issue]) };
  if (a === 'issue' && b === 'view') return { stdout: JSON.stringify(issue) };
  if (a === 'issue' && b === 'edit') {
    const has = new Set(readLabels(world));
    args.forEach((x, i) => { if (x === '--add-label') has.add(args[i + 1]); if (x === '--remove-label') has.delete(args[i + 1]); });
    writeWhole(join(world, 'labels'), JSON.stringify([...has]));
    return {};
  }
  if (a === 'pr' && b === 'list') return { stdout: JSON.stringify(readPrs(world).filter((p) => !args.includes('--head') || p.headRefName === after('--head'))) };
  if (a === 'pr' && b === 'create') {
    await run('/bin/sh', ['-c', waitWhile(join(world, `hold-${me}-open-pr`))]);
    const number = readPrs(world).length + 1;
    const commit = (await run('git', ['ls-remote', origin, `refs/heads/${after('--head')}`])).stdout.split(/\s/)[0];
    const pr: Pr = { number, url: `https://github.com/acme/app/pull/${number}`, headRefName: after('--head'), title: after('--title'), body: readFileSync(after('--body-file'), 'utf8'), state: 'OPEN', isCrossRepository: false, commit };
    writeWhole(join(world, 'prs', `${number}.json`), JSON.stringify(pr));
    appendFileSync(join(world, 'opened'), `${me}\n`);
    return { stdout: `${pr.url}\n` };
  }
  return {};
}

async function main([command, world, name, noWork]: string[]): Promise<void> {
  if (command === 'answer') {
    let input = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
    process.stdout.write(answer(openList(world), name, input));
    return;
  }
  const home = join(world, name);
  // The fakes set another one when they are loaded.
  process.env.HOME = join(home, 'home');
  const keyed = existsSync(join(world, 'needs-key'));
  // Only Macs keep keys.
  if (keyed) Object.defineProperty(process, 'platform', { value: 'darwin' });
  const mac = pretendMac();
  const keychain = join(home, 'keychain.json');
  const repoDir = join(home, 'app');
  const origin = join(world, 'origin.git');
  const exec: Exec = async (cmd, args, o) => {
    const reply = (r: Partial<RunResult>) => ({ code: 0, stdout: '', stderr: '', timedOut: false, ...r });
    if (cmd === 'gh') return reply(await gh(world, name, args, origin));
    if (cmd === 'ps' && args.includes('pid=,ppid=,command=')) return reply({ stdout: '1 0 /sbin/launchd\n' });
    if (cmd === 'ssh') {
      const r = await run(process.execPath, [SELF, 'answer', world, name], { input: o?.input, timeoutMs: o?.timeoutMs });
      appendFileSync(join(world, 'messages'), `${o?.input}\n${r.stdout}\n`);
      return r;
    }
    if (keyed) {
      if (existsSync(keychain)) for (const [k, v] of JSON.parse(readFileSync(keychain, 'utf8')) as [string, string][]) mac.items.set(k, v);
      const r = mac.handle(cmd, args, o?.input) ?? fakeFfmpeg(cmd, args);
      if (cmd === 'security') writeWhole(keychain, JSON.stringify([...mac.items]));
      if (r) return reply(r);
      // An app's keys belong to the repo on GitHub it came from.
      if (cmd === 'git' && args.join(' ').endsWith('remote get-url origin')) return reply({ stdout: 'https://github.com/acme/app.git\n' });
    }
    return run(cmd, args, o);
  };
  if (command === 'key') return keepKeys(exec, 'acme/app', { [KEY]: VALUE });
  const config = parseConfig({
    stateDir: join(home, 'state'), github: { repo: 'acme/app' }, agent: { command: 'pretend' }, plan: { check: false },
    test: `echo ${name} >> '${world}/tested'; ${waitWhile(join(world, `hold-${name}-test`))}; grep -q Hello a.txt`,
    ...(keyed ? { proof: { android: { run: `if grep -q Hello a.txt && [ -z "$${KEY}" ]; then echo '${KEY} is missing'; exit 1; fi` } } } : {}),
  }, repoDir);
  const agent: Agent = {
    name: 'claude',
    async run(job) {
      if (job.schema === DRIVE_SCHEMA) {
        await startFilming(job.prompt);
        return { ok: true, text: '', costUsd: 0, data: { shown: true, reproduced: true, note: 'Shows it.' } };
      }
      if (job.schema !== FIX_SCHEMA) return { ok: false, text: '', error: 'not in this test', costUsd: 0.5 };
      appendFileSync(join(world, 'fixing'), `${name}\n`);
      const r = await run('/bin/sh', ['-c', `echo half > a.txt; ${waitWhile(join(world, `hold-${name}-fix`))}; echo Hello from ${name} > a.txt`], { cwd: job.cwd, signal: job.signal, onStart: job.onStart });
      return { ok: r.code === 0, text: 'Fixed it.', costUsd: 1, data: { wrong: 'A typo.', changed: `Fixed on ${name}.`, tested: 'Read it.', notChecked: [] } };
    },
  };
  const d: RunnerDeps = {
    config, exec, agent, devices: keyed ? [{ ...fakeDevice('android'), frontApp: async () => 'com.acme.app' }] : [], dryRun: false,
    queue: fileQueue(config.stateDir), activity: fileActivity(config.stateDir), lessons: fileLessons(join(home, 'lessons')),
    host: { ...githubHost({ repoDir, baseBranch: 'main', stateDir: config.stateDir, repo: 'acme/app', exec }), ...(keyed ? { publishProof: async () => ({}) } : {}) },
    sources: [githubSource({ repoDir, repo: 'acme/app', exec })],
  };
  const jobs = name === IN_CHARGE ? openList(world) : undefined;
  const team: Team = { me: name, inCharge: IN_CHARGE, jobs, grid: jobs ? localGrid(jobs, name) : sshGrid(exec, { host: IN_CHARGE, args: [] }), pace: { renew: 500, retry: 200, tend: 300 } };
  if (noWork) {
    takeCharge(d, { ...team, jobs: jobs! }, await connect(d));
    return;
  }
  await watch(d, { team, sleep: () => new Promise((r) => setTimeout(r, 300)) });
}

// `node --test` runs every file here, without arguments.
if (import.meta.main && process.argv.length > 2) {
  mkdirSync(process.env.HOME!, { recursive: true });
  await main(process.argv.slice(2));
}
