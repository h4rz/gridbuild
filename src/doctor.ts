// `gridbuild doctor`: checks everything the runner needs, in parallel, each with a timeout,
// and says plainly what to fix. It never calls the AI provider. From GitHub it only reads, to
// warn when Gridbuild's account could merge into the base branch.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentProblems, describeAgent } from './agent/account.ts';
import { keysRepo, savedKeys } from './app-keys.ts';
import { gridbuildHome, loadConfig, PUBLIC_REPO_DEFAULTS, type Config } from './config.ts';
import { firstLine, run, type Exec } from './exec.ts';
import { androidEmulator, androidSdkDir, buildToolsProblem } from './devices/android.ts';
import { iosSimulator } from './devices/ios.ts';
import { describeDeviceTools, findDeviceTools, MIN_AGENT_DEVICE } from './devices/tools.ts';
import { LEGACY_LESSONS_PATH } from './lessons.ts';
import { IOS_NEEDS_MAC, isLinux, isMac } from './platform.ts';
import { redact } from './redact.ts';
import type { DeviceProvider } from './types.ts';
import { checkRepo, resolveRepo } from './github.ts';

import { readRepoPrivacy } from './public-repo.ts';

export type CheckStatus = 'ok' | 'problem' | 'warn' | 'skip';

export interface Finding {
  status: CheckStatus;
  /** What was found. */
  detail: string;
  /** What to do about it, in full sentences. Always there for a problem or a warning. */
  fix?: string;
}

export interface CheckResult extends Finding {
  /** Stays the same between versions, for programs that read `doctor --json`. */
  id: string;
  name: string;
}

const CHECK_LIMIT_MS = 45_000;

/** An MCP server that looks like a simulator or mobile tap tool, by its name or command. */
const TAP_MCP = /ios|simulator|xcode|mobile|idb|maestro|appium|device/i;

/** The ways the AI engineer can tap and type on the iOS Simulator: idb, Maestro, or an MCP server in the coding agent. */
export async function iosTapTools(exec: Exec, agentCommand: string): Promise<string[]> {
  const found: string[] = [];
  if ((await exec('idb', ['--help'], { timeoutMs: 15_000 })).code === 0) found.push('idb');
  if ((await exec('maestro', ['--version'], { timeoutMs: 15_000 })).code === 0) found.push('Maestro');
  // Both Claude Code and Codex list their MCP servers with `mcp list`.
  const mcp = await exec(agentCommand, ['mcp', 'list'], { timeoutMs: 30_000 });
  if (mcp.code === 0) {
    for (const line of mcp.stdout.split('\n')) {
      const name = line.trim().split(/[:\s]/)[0];
      if (name && TAP_MCP.test(line) && !/^(name|no)$/i.test(name)) found.push(`MCP server "${name}"`);
    }
  }
  return found;
}

/**
 * Whether Gridbuild's GitHub account could merge into the base branch without anyone else: it is
 * an admin, or the branch needs no review. Reads the repo, the branch and its rules with `gh api`.
 */
export async function mergeCheck(exec: Exec, repo: string, base: string): Promise<Finding> {
  const api = async (path: string): Promise<any> => {
    const r = await exec('gh', ['api', path], { timeoutMs: 20_000 });
    if (r.code !== 0) return undefined;
    try { return JSON.parse(r.stdout); } catch { return undefined; }
  };
  const info = await api(`repos/${repo}`);
  const perms = info?.permissions;
  if (!perms) return { status: 'warn', detail: `could not read your access to ${repo}`, fix: `Check that \`gh api repos/${repo}\` works.` };
  if (!perms.push && !perms.maintain && !perms.admin) return { status: 'warn', detail: `this GitHub account can't push to ${repo}, so Gridbuild can't push its branches`, fix: 'Give it write access.' };
  const fix = `Protect ${base} with a required review in Settings > Branches, and give Gridbuild an account with write access only.`;
  if (perms.admin) return { status: 'warn', detail: `this GitHub account is an admin of ${repo}, so it can merge into ${base} even past branch protection`, fix };
  const branch = await api(`repos/${repo}/branches/${encodeURIComponent(base)}`);
  const rules = await api(`repos/${repo}/rules/branches/${encodeURIComponent(base)}`);
  const reviewRule = Array.isArray(rules) && rules.some((r: any) => r?.type === 'pull_request' && (r.parameters?.required_approving_review_count ?? 0) > 0);
  if (reviewRule) return { status: 'ok', detail: `${base} needs an approving review before this account can merge` };
  if (!branch?.protected) return { status: 'warn', detail: `this GitHub account can merge into ${base} without a review: ${base} is not protected`, fix };
  // Classic protection: only admins can read its review settings.
  const protection = await api(`repos/${repo}/branches/${encodeURIComponent(base)}/protection`);
  if (protection && !(protection.required_pull_request_reviews?.required_approving_review_count > 0)) {
    return { status: 'warn', detail: `${base} is protected but needs no review, so this GitHub account can merge into it`, fix };
  }
  return { status: 'ok', detail: protection ? `${base} needs an approving review before this account can merge` : `${base} is protected (this account can't see whether it needs a review)` };
}

export async function publicRepoCheck(exec: Exec, repo: string, config: Config): Promise<Finding> {
  const privateRepo = await readRepoPrivacy(exec, repo);
  const p = config.publicRepo ?? (privateRepo === false ? PUBLIC_REPO_DEFAULTS : undefined);
  if (p) {
    const cap = p.maxOpenPrs === undefined ? 'no cap on open pull requests' : `at most ${p.maxOpenPrs} open pull requests`;
    return { status: 'ok', detail: `on${privateRepo ? ' (the repo is private)' : ''}: ${p.draft ? 'draft pull requests, ' : ''}the "ai-assisted" label, ${cap}, ${p.taskMinutes} minutes per task` };
  }
  if (privateRepo) return { status: 'skip', detail: `${repo} is private` };
  return { status: 'warn', detail: `could not read GitHub visibility for ${repo}`, fix: 'Check gh access or set "publicRepo": {} in gridbuild.json.' };
}

/**
 * The EXPO_PUBLIC_ settings the app's code reads that its build here won't have, by name only. Expo puts them in the app
 * when it builds, so one that is missing can leave the app stuck on its first screen. Gridbuild builds in a fresh
 * checkout: a .env file that git ignores isn't there, and a variable gets through only when `agent.env` lists it.
 */
export async function missingAppSettings(exec: Exec, repoDir: string, config: Pick<Config, 'agent' | 'proof'>, commit = 'HEAD'): Promise<string[]> {
  const names = async (pattern: string, files: string[]) => {
    const r = await exec('git', ['grep', '-hoE', pattern, commit, '--', ...files], { cwd: repoDir, timeoutMs: 60_000 });
    // 1: nothing found. Anything else isn't an answer.
    if (r.code !== 0 && r.code !== 1 || r.timedOut) throw new Error(`The app's code couldn't be searched for the settings it reads${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr)}`);
    return new Set(r.stdout.match(/EXPO_PUBLIC_\w+/g) ?? []);
  };
  const read = await names('process\\.env\\.EXPO_PUBLIC_[A-Za-z0-9_]+', ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs', ':!*.test.*', ':!*.spec.*']);
  // Expo's own config runs in Node, so it may read them in any way, such as `const { EXPO_PUBLIC_KEY } = process.env`.
  for (const n of await names('EXPO_PUBLIC_[A-Za-z0-9_]+', ['js', 'ts', 'mjs', 'cjs'].map((x) => `:(glob)**/app.config.${x}`))) read.add(n);
  if (!read.size) return [];
  const committed = await names('^[[:space:]]*(export[[:space:]]+)?EXPO_PUBLIC_[A-Za-z0-9_]+[[:space:]]*=[[:space:]]*["\']?[^[:space:]"\'#]', [':(glob)**/.env', ':(glob)**/.env.production']);
  const runs = [config.proof.ios?.run, config.proof.android?.run].filter((c) => c !== undefined);
  return [...read].filter((n) => !committed.has(n) && !(process.env[n] && config.agent.env.includes(n)) && runs.some((c) => !c.includes(`${n}=`))).sort();
}

/** Defaults to this machine's platform; tests pass `linux` to see what a Linux box reports. */
export async function doctor(o: { repoDir: string; exec?: Exec; devices?: DeviceProvider[]; platform?: NodeJS.Platform }): Promise<CheckResult[]> {
  const exec = o.exec ?? run;
  const platform = o.platform ?? process.platform;
  let config: Config | undefined;
  let configError = '';
  try {
    config = await loadConfig(o.repoDir, exec);
  } catch (err) {
    configError = (err as Error).message;
  }
  const devices = o.devices ?? [
    iosSimulator({ device: config?.proof.ios?.device, exec, platform }),
    androidEmulator({ avd: config?.proof.android?.device, exec, platform }),
  ];
  const version = async (cmd: string, args = ['--version']) => {
    const r = await exec(cmd, args, { timeoutMs: 15_000 });
    return r.code === 0 ? firstLine(r.stdout || r.stderr) : undefined;
  };

  const checks: { id: string; name: string; check: () => Promise<Finding> }[] = [
    { id: 'node', name: 'Node.js', check: async () => {
      const major = Number(process.versions.node.split('.')[0]);
      return major >= 24 ? { status: 'ok', detail: process.versions.node } : { status: 'problem', detail: `${process.versions.node} is too old`, fix: 'Install Node 24.2 or newer.' };
    } },

    { id: 'git', name: 'git', check: async () => {
      const v = await version('git');
      return v ? { status: 'ok', detail: v } : { status: 'problem', detail: 'not found', fix: isMac(platform) ? 'Install the Xcode command line tools: `xcode-select --install`.' : 'Install it with your package manager, for example `sudo apt install git`.' };
    } },

    { id: 'github-cli', name: 'GitHub CLI', check: async () => {
      const v = await version('gh');
      if (!v) return { status: 'problem', detail: 'not found', fix: 'Install it from https://cli.github.com, then run `gh auth login`.' };
      // `gh auth token` reads the local keychain only; the token is never printed.
      const auth = await exec('gh', ['auth', 'token'], { timeoutMs: 15_000 });
      return auth.code === 0 ? { status: 'ok', detail: `${v}, signed in` } : { status: 'problem', detail: `${v}, but not signed in`, fix: 'Run `gh auth login`.' };
    } },

    { id: 'coding-agent', name: config?.agent.provider === 'codex' ? 'Codex' : 'Claude Code', check: async () => {
      const cmd = config?.agent.command ?? 'claude';
      const v = await version(cmd);
      if (config?.agent.provider === 'codex') {
        if (!v) return { status: 'problem', detail: `\`${cmd}\` not found`, fix: 'Install the Codex CLI (https://developers.openai.com/codex) and sign in with your own account.' };
        if (config.agent.companyAccountOnly) return { status: 'ok', detail: `${v}, using the API key or gateway (see AI account)` };
        // `codex login status` reads the local login only. With an API key it prints part of the key after " - ".
        const login = await exec(cmd, ['login', 'status'], { timeoutMs: 15_000 });
        return login.code === 0
          ? { status: 'ok', detail: `${v}, ${firstLine(login.stdout || login.stderr).replace(/ - .*/, '') || 'signed in'}` }
          : { status: 'problem', detail: `${v}, but not signed in`, fix: 'Run `codex login`.' };
      }
      return v ? { status: 'ok', detail: v } : { status: 'problem', detail: `\`${cmd}\` not found`, fix: 'Install Claude Code (https://code.claude.com/docs) and sign in with your own account.' };
    } },

    { id: 'ai-account', name: 'AI account', check: async () => {
      if (!config) return { status: 'skip', detail: 'no gridbuild.json' };
      const problems = agentProblems(config.agent);
      return problems.length ? { status: 'problem', detail: 'not allowed by your "agent" settings', fix: problems.join('; ') } : { status: 'ok', detail: describeAgent(config.agent) };
    } },

    { id: 'config', name: 'gridbuild.json', check: async () => {
      if (!config) return { status: 'problem', detail: 'missing or not valid', fix: configError };
      const proof = (['ios', 'android'] as const).filter((p) => config!.proof[p]).join(', ') || 'none';
      return { status: 'ok', detail: `videos: ${proof}; state in ${config.stateDir}` };
    } },

    { id: 'repo', name: 'Repo', check: async () => {
      const top = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: o.repoDir, timeoutMs: 15_000 });
      if (top.code !== 0) return { status: 'problem', detail: `${o.repoDir} is not a git repository`, fix: "Run Gridbuild in your app's repo, or pass `--repo <dir>`." };
      const notes: string[] = [];
      const fixes: string[] = [];
      if (config) {
        const base = config.baseBranch;
        const local = await exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`], { cwd: o.repoDir, timeoutMs: 15_000 });
        const remote = await exec('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], { cwd: o.repoDir, timeoutMs: 15_000 });
        if (local.code !== 0 && remote.code !== 0) {
          notes.push(`base branch "${base}" not found`);
          fixes.push('Set "baseBranch" in gridbuild.json.');
        }
      }
      const email = await exec('git', ['config', 'user.email'], { cwd: o.repoDir, timeoutMs: 15_000 });
      if (!email.stdout.trim()) {
        notes.push('no git identity for commits');
        fixes.push('Run `git config user.name` and `git config user.email`.');
      }
      return notes.length ? { status: 'problem', detail: notes.join('; '), fix: fixes.join(' ') } : { status: 'ok', detail: top.stdout.trim() };
    } },

    { id: 'old-lessons', name: 'Old lessons', check: async () => {
      const old = (await readFile(join(o.repoDir, LEGACY_LESSONS_PATH), 'utf8').catch(() => '')).trim();
      if (!old) return { status: 'skip', detail: `no ${LEGACY_LESSONS_PATH}` };
      const n = old.split('\n').filter((l) => l.startsWith('- ')).length;
      return {
        status: 'warn',
        detail: `${LEGACY_LESSONS_PATH} is no longer written${n ? ` (${n} lesson${n > 1 ? 's' : ''})` : ''}`,
        fix: 'Move its app lessons into AGENTS.md or CLAUDE.md, then delete it. Until then Gridbuild still shows it to the AI engineer.',
      };
    } },

    { id: 'pending-lessons', name: 'Pending lessons', check: async () => {
      if (!config) return { status: 'skip', detail: 'no gridbuild.json' };
      const file = join(config.stateDir, 'lessons-pending.md');
      const n = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter((l) => l.startsWith('- ')).length;
      if (!n) return { status: 'ok', detail: 'none left from an earlier version' };
      return { status: 'warn', detail: `${n} lesson${n === 1 ? '' : 's'} from an earlier version, never approved and not used`, fix: `Read ${file}. Copy any worth keeping into ${join(gridbuildHome(), 'lessons.md')}, then delete it.` };
    } },

    { id: 'github-repo', name: 'GitHub repo', check: async () => {
      const repo = config?.github.repo;
      if (!repo) return { status: 'skip', detail: 'pull requests go to the repo behind origin' };
      const { problem, fork } = await checkRepo(exec, o.repoDir, repo);
      if (problem) return { status: 'problem', detail: `can't open pull requests on ${repo} from here`, fix: problem };
      return { status: 'ok', detail: fork ? `${repo}, through your fork ${fork.fork}: draft pull requests` : `${repo}, the same as origin` };
    } },

    { id: 'device-tools', name: 'Device tools', check: async () => {
      if (!config || (!config.proof.ios && !config.proof.android)) return { status: 'skip', detail: 'no proof.ios or proof.android in gridbuild.json' };
      const ios = !!config.proof.ios && isMac(platform);
      const android = !!config.proof.android;
      if (!ios && !android) return { status: 'skip', detail: `NOT CHECKED: ${IOS_NEEDS_MAC}` };
      const tools = await findDeviceTools(exec);
      if (tools.agentDevice) {
        return { status: 'ok', detail: describeDeviceTools(tools), ...(tools.argent ? {} : { fix: 'For a React Native app, add Argent (`npx argent@latest init`) to also see its components, console logs and requests.' }) };
      }
      if (tools.oldAgentDevice) return { status: 'warn', detail: `agent-device ${tools.oldAgentDevice} is too old to use: Gridbuild needs ${MIN_AGENT_DEVICE} or newer`, fix: 'Update it: `npm install -g agent-device@latest`.' };
      const fix = 'Install agent-device (`npm install -g agent-device`) so the AI engineer taps and types by what is on screen.';
      if (tools.argent) return { status: 'ok', detail: describeDeviceTools(tools) };
      if (ios) {
        const found = await iosTapTools(exec, config.agent.command);
        if (found.length) return { status: 'ok', detail: `${found.join(', ')} on iOS`, fix };
        return { status: 'warn', detail: 'none found, so on iOS the AI engineer can open links and take screenshots but not tap or type', fix };
      }
      return { status: 'warn', detail: 'none found, so on Android the AI engineer taps at screen positions with adb', fix };
    } },

    { id: 'app-settings', name: 'App settings', check: async () => {
      if (!config || (!config.proof.ios && !config.proof.android)) return { status: 'skip', detail: 'no proof.ios or proof.android in gridbuild.json' };
      const repo = isMac(platform) ? await keysRepo(exec, o.repoDir) : undefined;
      const saved = repo ? savedKeys(repo) : [];
      const missing = (await missingAppSettings(exec, o.repoDir, config)).filter((n) => !saved.includes(n));
      return missing.length
        ? { status: 'warn', detail: `the app reads ${missing.join(', ')}, which its build here won't have`, fix: `If the app needs one to start, ${isMac(platform) ? 'save a test key with \`gridbuild secret add\`. Or ' : ''}set it in your environment and list its name in "agent.env" in gridbuild.json; the AI engineer can read that one (a .env file that git ignores is not in the checkout Gridbuild builds). A made-up value may be enough to get past the first screen.` }
        : { status: 'ok', detail: 'no missing EXPO_PUBLIC_ settings' };
    } },

    { id: 'ffmpeg', name: 'ffmpeg', check: async () => {
      if (!config || (!config.proof.ios && !config.proof.android)) return { status: 'skip', detail: 'no proof.ios or proof.android in gridbuild.json' };
      const v = await version('ffmpeg', ['-version']);
      return v
        ? { status: 'ok', detail: `${v.replace(/ Copyright.*/, '')}, shortens each video for the pull request` }
        : { status: 'problem', detail: "not found, so pull requests can't show the videos", fix: `Install it: ${isMac(platform) ? '`brew install ffmpeg`' : '`sudo apt install ffmpeg`'}.` };
    } },

    { id: 'merge-access', name: 'Merge access', check: async () => {
      if (!config) return { status: 'skip', detail: 'no gridbuild.json' };
      const repo = await resolveRepo(exec, o.repoDir, config.github.repo);
      if (!repo) return { status: 'skip', detail: 'origin is not a GitHub repo' };
      if ((await exec('gh', ['auth', 'token'], { timeoutMs: 15_000 })).code !== 0) return { status: 'skip', detail: 'gh is not signed in' };
      return mergeCheck(exec, repo, config.baseBranch);
    } },

    { id: 'public-repo', name: 'Public repo', check: async () => {
      if (!config) return { status: 'skip', detail: 'no gridbuild.json' };
      const repo = await resolveRepo(exec, o.repoDir, config.github.repo);
      if (!repo) return { status: 'skip', detail: 'origin is not a GitHub repo' };
      if ((await exec('gh', ['auth', 'token'], { timeoutMs: 15_000 })).code !== 0) return { status: 'skip', detail: 'gh is not signed in' };
      return publicRepoCheck(exec, repo, config);
    } },

    ...(isLinux(platform) ? [
      { id: 'java', name: 'Java', check: async (): Promise<Finding> => {
        const wanted = !config || !!config.proof.android;
        const v = await exec('java', ['-version'], { timeoutMs: 15_000 });
        // `java -version` prints to stderr, after the JAVA_TOOL_OPTIONS it picked up, which can hold a password.
        return v.code === 0
          ? { status: 'ok', detail: (v.stderr || v.stdout).split('\n').find((l) => / version /.test(l) && !l.startsWith('Picked up ')) ?? 'installed' }
          : { status: wanted ? 'problem' : 'warn', detail: 'not found', fix: 'Android builds need a JDK 17 or newer, for example `sudo apt install openjdk-17-jdk`.' };
      } },
      { id: 'android-build-tools', name: 'Android build tools', check: async (): Promise<Finding> => {
        const wanted = !config || !!config.proof.android;
        const problem = buildToolsProblem(androidSdkDir(platform));
        return problem ? { status: wanted ? 'problem' : 'warn', detail: 'not ready', fix: problem } : { status: 'ok', detail: 'installed' };
      } },
    ] : []),

    ...devices.map((device) => ({ id: device.platform, name: device.name, check: async (): Promise<Finding> => {
      const wanted = !config || !!config.proof[device.platform];
      if (device.unsupported) {
        return wanted && config
          ? { status: 'warn', detail: `NOT CHECKED: ${device.unsupported}, so proof.${device.platform} is not filmed on this machine`, fix: 'Run Gridbuild on a Mac to film it.' }
          : { status: 'skip', detail: `NOT CHECKED: ${device.unsupported}` };
      }
      const problems = await device.check();
      if (!problems.length) return { status: wanted ? 'ok' : 'skip', detail: wanted ? 'ready' : `ready, but no proof.${device.platform} in gridbuild.json` };
      return { status: wanted ? 'problem' : 'warn', detail: 'not ready', fix: problems.join(' ') };
    } })),
  ];

  return Promise.all(checks.map(async ({ id, name, check }) => {
    const failed = (detail: string): Finding => ({ status: 'problem', detail, fix: 'Run `gridbuild doctor` again. If it keeps happening, report it: https://github.com/h4rz/gridbuild/issues' });
    const finding = await Promise.race([
      check().catch((err) => failed((err as Error).message)),
      new Promise<Finding>((r) => setTimeout(() => r(failed('did not finish in time')), CHECK_LIMIT_MS).unref()),
    ]);
    return { id, name, ...finding };
  }));
}

const MARK: Record<CheckStatus, string> = { ok: '✓', problem: '✗', warn: '!', skip: '-' };

export function formatDoctor(results: CheckResult[]): string {
  const lines = results.map((r) => `  ${MARK[r.status]} ${r.name}: ${r.detail}${r.fix ? `. ${r.fix}` : ''}`);
  const problems = results.filter((r) => r.status === 'problem').length;
  lines.push('', problems ? `${problems} problem${problems > 1 ? 's' : ''} to fix.` : 'Ready.');
  return lines.join('\n');
}

/** For `gridbuild doctor --json`. Programs read this, so only add to it. */
export function doctorJson(results: CheckResult[]): string {
  const checks = results.map(({ id, name, status, detail, fix }) => ({ id, name, status, detail: redact(detail), fix: fix ? redact(fix) : null }));
  return JSON.stringify({ ready: !results.some((r) => r.status === 'problem'), checks }, null, 2);
}
