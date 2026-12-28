// Reads gridbuild.json from the target repo. Secrets never go in that file:
// they come from environment variables (see `envSecrets`).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { run, type Exec } from './exec.ts';
import type { Fork } from './github.ts';
import { DEFAULT_MAX_LESSONS } from './lessons.ts';

export const CONFIG_FILE = 'gridbuild.json';

export interface PlatformProof {
  /** Shell command that builds, installs and launches the app, then exits. */
  run: string;
  /** Simulator name or UDID (iOS), or AVD name (Android). */
  device?: string;
}

/** One more device to film the after-state on: a size, a look or an older OS. */
export interface DeviceCheckConfig {
  name: string;
  platform: 'ios' | 'android';
  /** Simulator name (iOS) or AVD name (Android). Defaults to the platform's proof device. */
  device?: string;
  /** iOS only: the iOS version of the simulator, like "17.5". */
  os?: string;
  appearance?: 'light' | 'dark';
  textSize?: 'default' | 'large';
}

/** Guard rails for a public repo. Present when `publicRepo` is set in gridbuild.json. */
export interface PublicRepoConfig {
  /** Open pull requests as drafts, so a maintainer decides when they are ready for review. */
  draft: boolean;
  /** Most pull requests Gridbuild keeps open at once. At the cap, no new work starts. */
  maxOpenPrs?: number;
  /** Most minutes one run of a task may take, checked between steps. */
  taskMinutes: number;
}

export interface Config {
  repoDir: string;
  /** Task list, activity log, worktrees and run folders. Defaults to ~/.gridbuild/<repo name>-<hash of the origin URL or path>. */
  stateDir: string;
  baseBranch: string;
  test?: string;
  testMinutes: number;
  github: {
    /** "owner/name". Defaults to the repo behind `origin`. */
    repo?: string;
    /** Found at start, never read from the file: origin is your fork of `repo`. */
    fork?: Fork;
  };
  agent: {
    /** The coding agent: Claude Code (`claude`) or OpenAI's Codex CLI (`codex`). */
    provider: AgentProvider;
    command: string;
    args: string[];
    model?: string;
    /** The model for the plan step and for everything else (fix, film). Each defaults to `model`. */
    models: { plan?: string; write?: string };
    /** When not empty, Gridbuild refuses to start with a model outside this list. */
    allowedModels: string[];
    /** Refuse to run on a personal subscription or OpenRouter: require a company API key or gateway. */
    companyAccountOnly: boolean;
    minutes: number;
    /** Extra environment variable names the AI engineer, builds and tests may see. */
    env: string[];
  };
  pr: {
    /** A "Opened by Gridbuild" line in each pull request and commit. Set false to leave Gridbuild's name out. */
    attribution: boolean;
  };
  approval: {
    /** The GitHub label a person with write access adds to approve a waiting plan. */
    label: string;
    /** People who may approve a plan on GitHub, besides those with write access. */
    allowedUsers: string[];
  };
  plan: {
    /** Before fixing, ask the AI engineer for a plan and a size estimate. Set false to skip that step. */
    check: boolean;
    /** Estimated lines changed above which the plan is posted on the issue and waits for approval. */
    threshold: number;
  };
  lessons: {
    /** Most lessons about Gridbuild's own process kept in its lessons.md; the oldest are dropped. */
    max: number;
  };
  proof: {
    seconds: number;
    buildMinutes: number;
    /** When the after video shows the fix not working, how many more times the AI engineer tries before the PR opens. */
    retries: number;
    deepLink?: string;
    ios?: PlatformProof;
    android?: PlatformProof;
    /** More devices to film the after-state on. */
    devices: DeviceCheckConfig[];
  };
  /** Explicit public-repo settings. When omitted, GitHub visibility determines the defaults. */
  publicRepo?: PublicRepoConfig;
  /** `gridbuild watch`: works open issues with this label, one at a time. */
  watch: {
    label: string;
    /** How often to look for work, in minutes. */
    minutes: number;
    /** More processes that mean this Mac is busy with its own work (regular expressions matched against the command line). */
    busy: string[];
    /** Most times Gridbuild updates one pull request after a review asks for changes. */
    reviewRounds: number;
  };
  limits: {
    /** Most AI spend on one task, in US dollars. The task stops there and waits for you. */
    perTaskUsd?: number;
    /** Most AI spend in a calendar month. Once reached, no new task starts until next month. */
    perMonthUsd?: number;
  };
}

export type AgentProvider = 'claude' | 'codex';

export class ConfigError extends Error {}

const SECRET_KEY = /token|secret|password|api[_-]?key/i;

function findSecrets(value: unknown, path: string[] = []): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) => {
    const here = [...path, key];
    if (SECRET_KEY.test(key) && typeof v === 'string' && v) return [here.join('.')];
    return findSecrets(v, here);
  });
}

function obj(value: unknown, name: string): Record<string, any> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`"${name}" must be an object`);
  return value as Record<string, any>;
}

function bool(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ConfigError(`"${name}" must be true or false`);
  return value;
}

function positiveInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new ConfigError(`"${name}" must be a whole number, 1 or more`);
  return value;
}

function positiveNumber(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new ConfigError(`"${name}" must be a number of US dollars, more than 0`);
  return value;
}

export const PUBLIC_REPO_DEFAULTS: Readonly<Required<PublicRepoConfig>> = { draft: true, maxOpenPrs: 3, taskMinutes: 90 };

function publicRepo(value: unknown): PublicRepoConfig | undefined {
  if (value === false) return { draft: false, taskMinutes: PUBLIC_REPO_DEFAULTS.taskMinutes };
  if (value === undefined || value === null) return undefined;
  const p = obj(value, 'publicRepo');
  return {
    draft: bool(p.draft, 'publicRepo.draft') ?? PUBLIC_REPO_DEFAULTS.draft,
    maxOpenPrs: positiveInt(p.maxOpenPrs, 'publicRepo.maxOpenPrs') ?? PUBLIC_REPO_DEFAULTS.maxOpenPrs,
    taskMinutes: positiveInt(p.taskMinutes, 'publicRepo.taskMinutes') ?? PUBLIC_REPO_DEFAULTS.taskMinutes,
  };
}

function strings(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new ConfigError(`"${name}" must be a list of strings`);
  return value;
}

/** What the AI engineer's environment always holds. Everything else is left out unless listed in `agent.env`. */
const AGENT_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'TERM', 'DEVELOPER_DIR', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'JAVA_HOME'];
/** GitHub, Google and AWS credentials, and the SSH agent. Never passed to the AI engineer, even when listed. */
const NEVER_AGENT_ENV = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GOOGLE_.*|AWS_.*|SSH_AUTH_SOCK)$/;

/**
 * Points the AI engineer's tools away from the logins on this Mac: `gh` and `gcloud` see empty
 * config folders in the state folder, git has no credential helper and never prompts. This cuts
 * what it reaches by accident; it is not a security boundary, since anything running as your
 * macOS user can still read your files (see the README's Security section).
 */
export function isolatedEnv(stateDir: string): Record<string, string> {
  const dir = join(stateDir, 'isolated');
  const gh = join(dir, 'gh');
  const gcloud = join(dir, 'gcloud');
  for (const d of [gh, gcloud]) mkdirSync(d, { recursive: true, mode: 0o700 });
  return {
    GH_CONFIG_DIR: gh,
    CLOUDSDK_CONFIG: gcloud,
    GIT_CONFIG_NOSYSTEM: '1',
    // An empty credential.helper clears every helper set in git's other config files.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * The environment for the AI engineer and the build and test commands it can change. With
 * `stateDir`, also `isolatedEnv`. Gridbuild's own git and gh calls keep the full environment.
 */
export function agentEnv(extra: string[], env: NodeJS.ProcessEnv = process.env, stateDir?: string): Record<string, string> {
  const keep = (name: string) => !NEVER_AGENT_ENV.test(name) && (AGENT_ENV.includes(name) || name.startsWith('LC_') || extra.includes(name));
  const kept = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && keep(e[0])));
  return stateDir ? { ...kept, ...isolatedEnv(stateDir) } : kept;
}

/** "github.com/owner/repo" from any form of remote URL (SSH, HTTPS, with or without .git). */
export function normalizeRemote(url: string, repoDir?: string): string {
  const u = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(u);
  let id: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    const parsed = new URL(u);
    id = parsed.protocol === 'file:' ? parsed.pathname : `${parsed.hostname}${parsed.pathname}`;
  } else if (scp && !u.startsWith('/')) {
    id = `${scp[1]}/${scp[2]}`;
  } else {
    id = repoDir ? resolve(repoDir, u) : u;
  }
  return id.replace(/\.git\/?$/, '').replace(/\/+$/, '').toLowerCase();
}

/** What identifies the repo across moves and re-clones: its origin URL, else its real path. */
export async function repoIdentity(repoDir: string, exec: Exec = run): Promise<string> {
  const r = await exec('git', ['config', '--get', 'remote.origin.url'], { cwd: repoDir, timeoutMs: 15_000 });
  if (r.code === 0 && r.stdout.trim()) return normalizeRemote(r.stdout, repoDir);
  try { return realpathSync(repoDir); } catch { return resolve(repoDir); }
}

export function defaultStateDir(identity: string): string {
  const name = (basename(identity) || 'repo').replace(/[^A-Za-z0-9._-]+/g, '-');
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 8);
  return join(homedir(), '.gridbuild', `${name}-${hash}`);
}

function platform(value: unknown, name: string): PlatformProof | undefined {
  if (value === undefined || value === null) return undefined;
  const p = obj(value, name);
  if (typeof p.run !== 'string' || !p.run) throw new ConfigError(`"${name}.run" must be a shell command`);
  return { run: p.run, device: p.device };
}

function deviceChecks(value: unknown): DeviceCheckConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ConfigError('"proof.devices" must be a list of devices');
  const names = new Set<string>();
  return value.map((raw, i) => {
    const at = `proof.devices[${i}]`;
    const d = obj(raw, at);
    if (typeof d.name !== 'string' || !d.name.trim()) throw new ConfigError(`"${at}.name" must name the device check, like "iPad" or "Dark mode"`);
    if (names.has(d.name)) throw new ConfigError(`"proof.devices" has two checks named "${d.name}"`);
    names.add(d.name);
    if (d.platform !== 'ios' && d.platform !== 'android') throw new ConfigError(`"${at}.platform" must be "ios" or "android"`);
    for (const key of ['device', 'os']) {
      if (d[key] !== undefined && (typeof d[key] !== 'string' || !d[key])) throw new ConfigError(`"${at}.${key}" must be a string`);
    }
    if (d.os !== undefined && d.platform === 'android') {
      throw new ConfigError(`"${at}.os" works on iOS only. On Android, name an AVD made with the older system image in "device".`);
    }
    if (d.appearance !== undefined && d.appearance !== 'light' && d.appearance !== 'dark') throw new ConfigError(`"${at}.appearance" must be "light" or "dark"`);
    if (d.textSize !== undefined && d.textSize !== 'default' && d.textSize !== 'large') throw new ConfigError(`"${at}.textSize" must be "default" or "large"`);
    return { name: d.name.trim(), platform: d.platform, device: d.device, os: d.os, appearance: d.appearance, textSize: d.textSize };
  });
}

/** `identity` comes from `repoIdentity`; without it the repo path stands in. */
function busyPatterns(v: unknown): string[] {
  const list = strings(v, 'watch.busy');
  for (const pattern of list) {
    try {
      new RegExp(pattern);
    } catch {
      throw new ConfigError(`"watch.busy" has a pattern that isn't a valid regular expression: ${pattern}`);
    }
  }
  return list;
}

export function parseConfig(raw: unknown, repoDir: string, identity = repoDir): Config {
  const c = obj(raw, CONFIG_FILE);
  const secrets = findSecrets(c);
  if (secrets.length) {
    throw new ConfigError(`${CONFIG_FILE} must not hold secrets (${secrets.join(', ')}). Set them as environment variables instead.`);
  }

  const a = obj(c.agent, 'agent');
  const provider = a.provider ?? 'claude';
  if (provider !== 'claude' && provider !== 'codex') throw new ConfigError('"agent.provider" must be "claude" or "codex"');
  const m = obj(a.models, 'agent.models');
  for (const [key, value] of [['agent.model', a.model], ['agent.models.plan', m.plan], ['agent.models.write', m.write]]) {
    if (value !== undefined && (typeof value !== 'string' || !value)) throw new ConfigError(`"${key}" must be a model name`);
  }
  const p = obj(c.proof, 'proof');
  const stateDir = c.stateDir ? resolve(repoDir, c.stateDir) : defaultStateDir(identity);
  const env = strings(a.env, 'agent.env');
  const forbidden = env.filter((name) => NEVER_AGENT_ENV.test(name));
  if (forbidden.length) throw new ConfigError(`"agent.env" must not list ${forbidden.join(', ')}: Gridbuild keeps GitHub, Google and AWS credentials, and the SSH agent, out of the AI engineer's environment.`);

  return {
    repoDir,
    stateDir,
    baseBranch: c.baseBranch ?? 'main',
    test: c.test || undefined,
    testMinutes: c.testMinutes ?? 20,
    github: { repo: obj(c.github, 'github').repo },
    agent: {
      provider,
      command: a.command ?? provider,
      // Headless runs can't answer permission prompts. The AI engineer works in its own worktree.
      args: a.args ?? (provider === 'codex' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--permission-mode', 'bypassPermissions']),
      model: a.model,
      models: { plan: m.plan ?? a.model, write: m.write ?? a.model },
      allowedModels: strings(a.allowedModels, 'agent.allowedModels'),
      companyAccountOnly: bool(a.companyAccountOnly, 'agent.companyAccountOnly') ?? false,
      minutes: a.minutes ?? 45,
      env,
    },
    pr: { attribution: bool(obj(c.pr, 'pr').attribution, 'pr.attribution') ?? true },
    approval: {
      label: typeof obj(c.approval, 'approval').label === 'string' && c.approval.label ? c.approval.label : 'gridbuild-approved',
      allowedUsers: strings(c.approval?.allowedUsers, 'approval.allowedUsers'),
    },
    plan: {
      check: bool(obj(c.plan, 'plan').check, 'plan.check') ?? true,
      threshold: positiveInt(c.plan?.threshold, 'plan.threshold') ?? 200,
    },
    lessons: { max: positiveInt(obj(c.lessons, 'lessons').max, 'lessons.max') ?? DEFAULT_MAX_LESSONS },
    proof: {
      seconds: p.seconds ?? 90,
      buildMinutes: p.buildMinutes ?? 20,
      retries: p.retries === 0 ? 0 : positiveInt(p.retries, 'proof.retries') ?? 3,
      deepLink: p.deepLink || undefined,
      ios: platform(p.ios, 'proof.ios'),
      android: platform(p.android, 'proof.android'),
      devices: deviceChecks(p.devices),
    },
    publicRepo: publicRepo(c.publicRepo),
    watch: {
      label: typeof obj(c.watch, 'watch').label === 'string' && c.watch.label ? c.watch.label : 'gridbuild',
      minutes: positiveNumber(c.watch?.minutes, 'watch.minutes') ?? 5,
      busy: busyPatterns(c.watch?.busy),
      reviewRounds: positiveInt(c.watch?.reviewRounds, 'watch.reviewRounds') ?? 2,
    },
    limits: {
      perTaskUsd: positiveNumber(obj(c.limits, 'limits').perTaskUsd, 'limits.perTaskUsd'),
      perMonthUsd: positiveNumber(c.limits?.perMonthUsd, 'limits.perMonthUsd'),
    },
  };
}

export async function loadConfig(repoDir: string, exec: Exec = run): Promise<Config> {
  const dir = isAbsolute(repoDir) ? repoDir : resolve(repoDir);
  const file = join(dir, CONFIG_FILE);
  if (!existsSync(file)) throw new ConfigError(`No ${CONFIG_FILE} in ${dir}. Run \`gridbuild init\` there first.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  return parseConfig(raw, dir, await repoIdentity(dir, exec));
}

/** The starter gridbuild.json written by `gridbuild init`. */
export function starterConfig(opts: {
  baseBranch: string;
  hasTestScript: boolean;
  expo: boolean;
  /** False on Linux (iOS needs a Mac), or when you film Android only. */
  ios?: boolean;
  /** False when you film iOS only. */
  android?: boolean;
  /** The coding agent `gridbuild init` set up. */
  provider?: 'claude' | 'codex';
  /** How many times to try the fix again when the after video shows it not working. */
  retries?: number;
  test?: string;
  deepLink?: string;
  /** Run commands to use instead of the ones for Expo. */
  iosRun?: string;
  androidRun?: string;
}): object {
  const iosRun = opts.iosRun ?? (opts.expo ? 'npx expo run:ios --configuration Release --no-bundler --device "$GRIDBUILD_DEVICE_ID"' : undefined);
  const androidRun = opts.androidRun ?? (opts.expo ? 'npx expo run:android --variant release --no-bundler' : undefined);
  const config: Record<string, unknown> = {
    baseBranch: opts.baseBranch,
    test: opts.test ?? (opts.hasTestScript ? 'npm test' : ''),
    ...(opts.provider ? { agent: { provider: opts.provider } } : {}),
    proof: {
      seconds: 90,
      deepLink: opts.deepLink ?? '',
      ...(opts.retries === undefined ? {} : { retries: opts.retries }),
      ...(opts.ios === false || !iosRun ? {} : { ios: { run: iosRun } }),
      ...(opts.android === false || !androidRun ? {} : { android: { run: androidRun } }),
    },
  };
  return config;
}
