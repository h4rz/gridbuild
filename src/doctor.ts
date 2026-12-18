// `gridbuild doctor`: checks everything the runner needs, in parallel, each with a timeout,
// and says plainly what to fix. It never calls the AI provider. From GitHub it only reads, to
// warn when Gridbuild's account could merge into the base branch.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentProblems, describeAgent } from './agent/account.ts';
import { loadConfig, PUBLIC_REPO_DEFAULTS, type Config } from './config.ts';
import { firstLine, run, type Exec } from './exec.ts';
import { androidEmulator, androidSdkDir, buildToolsProblem } from './devices/android.ts';
import { iosSimulator } from './devices/ios.ts';
import { describeDeviceTools, findDeviceTools } from './devices/tools.ts';
import { fileLessons, LEGACY_LESSONS_PATH } from './lessons.ts';
import { IOS_NEEDS_MAC, isLinux, isMac } from './platform.ts';
import type { DeviceProvider } from './types.ts';
import { checkRepo, resolveRepo } from './github.ts';

import { readRepoPrivacy } from './public-repo.ts';

export type CheckStatus = 'ok' | 'problem' | 'warn' | 'skip';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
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
export async function mergeCheck(exec: Exec, repo: string, base: string): Promise<CheckResult> {
  const name = 'Merge access';
  const api = async (path: string): Promise<any> => {
    const r = await exec('gh', ['api', path], { timeoutMs: 20_000 });
    if (r.code !== 0) return undefined;
    try { return JSON.parse(r.stdout); } catch { return undefined; }
  };
  const info = await api(`repos/${repo}`);
  const perms = info?.permissions;
  if (!perms) return { name, status: 'warn', detail: `could not read your access to ${repo} with \`gh api\`` };
  if (!perms.push && !perms.maintain && !perms.admin) return { name, status: 'warn', detail: `this GitHub account can't push to ${repo}, so Gridbuild can't push its branches. Give it write access.` };
  const fix = `Protect ${base} with a required review in Settings > Branches, and give Gridbuild an account with write access only.`;
  if (perms.admin) return { name, status: 'warn', detail: `this GitHub account is an admin of ${repo}, so it can merge into ${base} even past branch protection. ${fix}` };
  const branch = await api(`repos/${repo}/branches/${encodeURIComponent(base)}`);
  const rules = await api(`repos/${repo}/rules/branches/${encodeURIComponent(base)}`);
  const reviewRule = Array.isArray(rules) && rules.some((r: any) => r?.type === 'pull_request' && (r.parameters?.required_approving_review_count ?? 0) > 0);
  if (reviewRule) return { name, status: 'ok', detail: `${base} needs an approving review before this account can merge` };
  if (!branch?.protected) return { name, status: 'warn', detail: `this GitHub account can merge into ${base} without a review: ${base} is not protected. ${fix}` };
  // Classic protection: only admins can read its review settings.
  const protection = await api(`repos/${repo}/branches/${encodeURIComponent(base)}/protection`);
  if (protection && !(protection.required_pull_request_reviews?.required_approving_review_count > 0)) {
    return { name, status: 'warn', detail: `${base} is protected but needs no review, so this GitHub account can merge into it. ${fix}` };
  }
  return { name, status: 'ok', detail: protection ? `${base} needs an approving review before this account can merge` : `${base} is protected (this account can't see whether it needs a review)` };
}

export async function publicRepoCheck(exec: Exec, repo: string, config: Config): Promise<CheckResult> {
  const name = 'Public repo';
  const privateRepo = await readRepoPrivacy(exec, repo);
  const p = config.publicRepo ?? (privateRepo === false ? PUBLIC_REPO_DEFAULTS : undefined);
  if (p) {
    const cap = p.maxOpenPrs === undefined ? 'no cap on open pull requests' : `at most ${p.maxOpenPrs} open pull requests`;
    return { name, status: 'ok', detail: `on${privateRepo ? ' (the repo is private)' : ''}: ${p.draft ? 'draft pull requests, ' : ''}the "ai-assisted" label, ${cap}, ${p.taskMinutes} minutes per task` };
  }
  if (privateRepo) return { name, status: 'skip', detail: `${repo} is private` };
  return { name, status: 'warn', detail: `Could not read GitHub visibility for ${repo}. Check gh access or set "publicRepo": {}.` };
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

  const checks: Promise<CheckResult>[] = [
    (async () => {
      const major = Number(process.versions.node.split('.')[0]);
      return { name: 'Node.js', status: major >= 24 ? 'ok' : 'problem', detail: major >= 24 ? process.versions.node : `${process.versions.node}; Gridbuild needs Node 24 or newer` };
    })(),

    (async () => {
      const v = await version('git');
      return { name: 'git', status: v ? 'ok' : 'problem', detail: v ?? (isMac(platform) ? 'not found. Install the Xcode command line tools: `xcode-select --install`.' : 'not found. Install it with your package manager, for example `sudo apt install git`.') };
    })(),

    (async () => {
      const v = await version('gh');
      if (!v) return { name: 'GitHub CLI', status: 'problem', detail: 'not found. Install it from https://cli.github.com, then run `gh auth login`.' };
      // `gh auth token` reads the local keychain only; the token is never printed.
      const auth = await exec('gh', ['auth', 'token'], { timeoutMs: 15_000 });
      // `--attach`, which puts the GIFs on pull requests in your own repo, came in gh 2.99.
      const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
      const attaches = major > 2 || (major === 2 && minor >= 99);
      if (auth.code === 0 && !attaches) return { name: 'GitHub CLI', status: 'warn', detail: `${v}, signed in, but too old to attach the GIFs to pull requests in your own repo. Update it to 2.99 or newer (\`brew upgrade gh\`).` };
      return auth.code === 0
        ? { name: 'GitHub CLI', status: 'ok', detail: `${v}, signed in` }
        : { name: 'GitHub CLI', status: 'problem', detail: `${v}, but not signed in. Run \`gh auth login\`.` };
    })(),

    (async () => {
      const cmd = config?.agent.command ?? 'claude';
      if (config?.agent.provider === 'codex') {
        const v = await version(cmd);
        if (!v) return { name: 'Codex', status: 'problem', detail: `\`${cmd}\` not found. Install the Codex CLI (https://developers.openai.com/codex) and sign in with your own account.` };
        if (config.agent.companyAccountOnly) return { name: 'Codex', status: 'ok', detail: `${v}, using the API key or gateway (see AI account)` };
        // `codex login status` reads the local login only.
        const login = await exec(cmd, ['login', 'status'], { timeoutMs: 15_000 });
        return login.code === 0
          ? { name: 'Codex', status: 'ok', detail: `${v}, ${firstLine(login.stdout || login.stderr) || 'signed in'}` }
          : { name: 'Codex', status: 'problem', detail: `${v}, but not signed in. Run \`codex login\`.` };
      }
      const v = await version(cmd);
      return v
        ? { name: 'Claude Code', status: 'ok', detail: v }
        : { name: 'Claude Code', status: 'problem', detail: `\`${cmd}\` not found. Install Claude Code (https://code.claude.com/docs) and sign in with your own account.` };
    })(),

    (async () => {
      if (!config) return { name: 'AI account', status: 'skip', detail: 'no gridbuild.json' };
      const problems = agentProblems(config.agent);
      return problems.length
        ? { name: 'AI account', status: 'problem', detail: problems.join('; ') }
        : { name: 'AI account', status: 'ok', detail: describeAgent(config.agent) };
    })(),

    (async () => {
      if (!config) return { name: 'gridbuild.json', status: 'problem', detail: configError };
      const proof = (['ios', 'android'] as const).filter((p) => config!.proof[p]).join(', ') || 'none';
      return { name: 'gridbuild.json', status: 'ok', detail: `videos: ${proof}; state in ${config.stateDir}` };
    })(),

    (async () => {
      const top = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: o.repoDir, timeoutMs: 15_000 });
      if (top.code !== 0) return { name: 'Repo', status: 'problem', detail: `${o.repoDir} is not a git repository` };
      const notes: string[] = [];
      if (config) {
        const base = config.baseBranch;
        const local = await exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`], { cwd: o.repoDir, timeoutMs: 15_000 });
        const remote = await exec('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], { cwd: o.repoDir, timeoutMs: 15_000 });
        if (local.code !== 0 && remote.code !== 0) notes.push(`base branch "${base}" not found; set "baseBranch" in gridbuild.json`);
      }
      const email = await exec('git', ['config', 'user.email'], { cwd: o.repoDir, timeoutMs: 15_000 });
      if (!email.stdout.trim()) notes.push('no git identity for commits; run `git config user.name` and `git config user.email`');
      return notes.length ? { name: 'Repo', status: 'problem', detail: notes.join('; ') } : { name: 'Repo', status: 'ok', detail: top.stdout.trim() };
    })(),

    (async () => {
      const old = (await readFile(join(o.repoDir, LEGACY_LESSONS_PATH), 'utf8').catch(() => '')).trim();
      if (!old) return { name: 'Old lessons', status: 'skip', detail: `no ${LEGACY_LESSONS_PATH}` };
      const n = old.split('\n').filter((l) => l.startsWith('- ')).length;
      return {
        name: 'Old lessons',
        status: 'warn',
        detail: `${LEGACY_LESSONS_PATH} is no longer written${n ? ` (${n} lesson${n > 1 ? 's' : ''})` : ''}. Move its app lessons into AGENTS.md or CLAUDE.md, then delete it. Until then Gridbuild still shows it to the AI engineer.`,
      };
    })(),

    (async () => {
      if (!config) return { name: 'Pending lessons', status: 'skip', detail: 'no gridbuild.json' };
      const n = (await fileLessons(config.stateDir).pending()).length;
      if (!n) return { name: 'Pending lessons', status: 'ok', detail: 'none waiting for review' };
      return { name: 'Pending lessons', status: 'warn', detail: `${n} lesson${n === 1 ? '' : 's'} from filming waiting for review. Run \`gridbuild lessons\` to read them, then approve or drop them.` };
    })(),

    (async () => {
      const repo = config?.github.repo;
      if (!repo) return { name: 'GitHub repo', status: 'skip', detail: 'pull requests go to the repo behind origin' };
      const { problem, fork } = await checkRepo(exec, o.repoDir, repo);
      if (problem) return { name: 'GitHub repo', status: 'problem', detail: problem };
      return { name: 'GitHub repo', status: 'ok', detail: fork ? `${repo}, through your fork ${fork.fork}: draft pull requests, with the GIFs on your fork's gridbuild-proof branch` : `${repo}, the same as origin` };
    })(),

    (async () => {
      const name = 'Device tools';
      if (!config || (!config.proof.ios && !config.proof.android)) return { name, status: 'skip', detail: 'no proof.ios or proof.android in gridbuild.json' };
      const ios = !!config.proof.ios && isMac(platform);
      const android = !!config.proof.android;
      if (!ios && !android) return { name, status: 'skip', detail: `NOT CHECKED: ${IOS_NEEDS_MAC}` };
      const tools = await findDeviceTools(exec);
      if (tools.agentDevice) {
        return { name, status: 'ok', detail: tools.argent ? describeDeviceTools(tools) : `${describeDeviceTools(tools)}. For a React Native app, add Argent (\`npx argent@latest init\`) to also see its components, console logs and requests.` };
      }
      const install = 'Install agent-device (`npm install -g agent-device`) so the AI engineer taps and types by what is on screen';
      if (tools.argent) return { name, status: 'ok', detail: describeDeviceTools(tools) };
      if (ios) {
        const found = await iosTapTools(exec, config.agent.command);
        if (found.length) return { name, status: 'ok', detail: `${found.join(', ')} on iOS. ${install}.` };
        return { name, status: 'warn', detail: `none found, so on iOS the AI engineer can open links and take screenshots but not tap or type. ${install}.` };
      }
      return { name, status: 'warn', detail: `none found, so on Android the AI engineer taps at screen positions with adb. ${install}.` };
    })(),

    (async () => {
      const name = 'ffmpeg';
      if (!config || (!config.proof.ios && !config.proof.android)) return { name, status: 'skip', detail: 'no proof.ios or proof.android in gridbuild.json' };
      const v = await version('ffmpeg', ['-version']);
      return v
        ? { name, status: 'ok', detail: `${v.replace(/ Copyright.*/, '')}, turns each video into the GIF shown in the pull request` }
        : { name, status: 'problem', detail: `not found, so pull requests can't show the videos. Install it: ${isMac(platform) ? '`brew install ffmpeg`' : '`sudo apt install ffmpeg`'}.` };
    })(),

    (async () => {
      if (!config) return { name: 'Merge access', status: 'skip', detail: 'no gridbuild.json' };
      const repo = await resolveRepo(exec, o.repoDir, config.github.repo);
      if (!repo) return { name: 'Merge access', status: 'skip', detail: 'origin is not a GitHub repo' };
      if ((await exec('gh', ['auth', 'token'], { timeoutMs: 15_000 })).code !== 0) return { name: 'Merge access', status: 'skip', detail: 'gh is not signed in' };
      return mergeCheck(exec, repo, config.baseBranch);
    })(),

    (async () => {
      if (!config) return { name: 'Public repo', status: 'skip', detail: 'no gridbuild.json' };
      const repo = await resolveRepo(exec, o.repoDir, config.github.repo);
      if (!repo) return { name: 'Public repo', status: 'skip', detail: 'origin is not a GitHub repo' };
      if ((await exec('gh', ['auth', 'token'], { timeoutMs: 15_000 })).code !== 0) return { name: 'Public repo', status: 'skip', detail: 'gh is not signed in' };
      return publicRepoCheck(exec, repo, config);
    })(),

    ...(isLinux(platform) ? [
      (async (): Promise<CheckResult> => {
        const wanted = !config || !!config.proof.android;
        const v = await exec('java', ['-version'], { timeoutMs: 15_000 });
        // `java -version` prints to stderr.
        return v.code === 0
          ? { name: 'Java', status: 'ok', detail: firstLine(v.stderr || v.stdout) }
          : { name: 'Java', status: wanted ? 'problem' : 'warn', detail: 'not found. Android builds need a JDK 17 or newer, for example `sudo apt install openjdk-17-jdk`.' };
      })(),
      (async (): Promise<CheckResult> => {
        const wanted = !config || !!config.proof.android;
        const problem = buildToolsProblem(androidSdkDir(platform));
        return problem ? { name: 'Android build tools', status: wanted ? 'problem' : 'warn', detail: problem } : { name: 'Android build tools', status: 'ok', detail: 'installed' };
      })(),
    ] : []),

    ...devices.map(async (device): Promise<CheckResult> => {
      const wanted = !config || !!config.proof[device.platform];
      if (device.unsupported) return { name: device.name, status: wanted && config ? 'warn' : 'skip', detail: `NOT CHECKED: ${device.unsupported}${wanted && config ? `, so proof.${device.platform} is not filmed on this machine` : ''}` };
      const problems = await device.check();
      if (!problems.length) return { name: device.name, status: wanted ? 'ok' : 'skip', detail: wanted ? 'ready' : `ready, but no proof.${device.platform} in gridbuild.json` };
      return { name: device.name, status: wanted ? 'problem' : 'warn', detail: problems.join(' ') };
    }),
  ];

  return Promise.all(checks.map((check, i) => Promise.race([
    check.catch((err): CheckResult => ({ name: `check ${i + 1}`, status: 'problem', detail: (err as Error).message })),
    new Promise<CheckResult>((r) => setTimeout(() => r({ name: `check ${i + 1}`, status: 'problem', detail: 'did not finish in time' }), CHECK_LIMIT_MS).unref()),
  ])));
}

const MARK: Record<CheckStatus, string> = { ok: '✓', problem: '✗', warn: '!', skip: '-' };

export function formatDoctor(results: CheckResult[]): string {
  const lines = results.map((r) => `  ${MARK[r.status]} ${r.name}: ${r.detail}`);
  const problems = results.filter((r) => r.status === 'problem').length;
  lines.push('', problems ? `${problems} problem${problems > 1 ? 's' : ''} to fix.` : 'Ready.');
  return lines.join('\n');
}
