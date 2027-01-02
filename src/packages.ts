// Installs the app's packages in a checkout: a new git worktree has none, so nothing would build or test there.
// The lockfile decides the package manager, and is never changed. Each one reuses its own cache on this machine.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentEnv, type Config } from './config.ts';
import type { Exec } from './exec.ts';
import { writeLog } from './app-keys.ts';
import type { Activity } from './types.ts';
import { git, hasChanges } from './worktree.ts';

/** When a folder has more than one, the package manager package.json names wins, then the first here. */
const LOCKFILES: [file: string, command: string, args: string[]][] = [
  ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile', '--prefer-offline']],
  ['yarn.lock', 'yarn', ['install', '--frozen-lockfile', '--prefer-offline']],
  ['bun.lock', 'bun', ['install', '--frozen-lockfile']],
  ['bun.lockb', 'bun', ['install', '--frozen-lockfile']],
  ['package-lock.json', 'npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund']],
  ['npm-shrinkwrap.json', 'npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund']],
];

/** Settings that change what an install does. */
const SETTINGS = ['package.json', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', 'pnpm-workspace.yaml', 'bunfig.toml', 'patches/**', '.yarn/patches/**'];

/** A script an install runs that may make code from the app's own, unlike these two. */
const GENERATES = /"(preinstall|install|postinstall|prepare)"\s*:\s*"(?!(husky|patch-package)[^&|;"]*")/;

/** Where pnpm, Yarn 1 and Yarn 2+ note that nothing changed. With these gone they run install scripts again, and leave the packages alone. */
const UP_TO_DATE = ['node_modules/.pnpm-workspace-state-v1.json', 'node_modules/.yarn-integrity', '.yarn/install-state.gz'];

/** In node_modules, once an install finished: what it was made from. */
const STAMP = '.gridbuild-installed';

/**
 * Installs what the lockfiles in `dir` say: the one at the root (a monorepo's covers all its apps), and any
 * beside or above a React Native app. Does nothing when that was done and nothing it depends on changed since:
 * lockfiles, settings and patches, or any file at all when an install script may make code from it.
 * Call it on a checkout with no uncommitted work. Returns what went wrong, if anything.
 */
export async function installPackages(
  d: { config: Pick<Config, 'stateDir'> & { agent: Pick<Config['agent'], 'env'>; proof: Pick<Config['proof'], 'buildMinutes'> }; exec: Exec; activity: Activity },
  o: { task: string; dir: string },
): Promise<string | undefined> {
  const listed = await d.exec('git', ['ls-files', '-s', '-z', '--', ...[...LOCKFILES.map(([f]) => f), ...SETTINGS].map((f) => `:(glob)**/${f}`)], { cwd: o.dir, timeoutMs: 60_000 });
  if (listed.code !== 0) return undefined;
  const files = new Set(listed.stdout.split('\0').map((l) => l.slice(l.indexOf('\t') + 1)));
  const inManifests = (args: string[]) => d.exec('git', ['grep', ...args, '--', ':(glob)**/package.json'], { cwd: o.dir, timeoutMs: 60_000 });
  const scripts = await inManifests(['-hE', '"(preinstall|install|postinstall|prepare)"']);
  const code = GENERATES.test(scripts.stdout) ? await git(d.exec, o.dir, ['write-tree']) : '';
  const stamp = createHash('sha256').update(listed.stdout + code).digest('hex');
  const mobile = (await inManifests(['-lF', '"react-native"'])).stdout.split('\n');
  const problems: string[] = [];
  // The root first: an app inside may use what it installs.
  for (const folder of [...new Set([...files].map(dirname))].sort((a, b) => a.length - b.length)) {
    const found = LOCKFILES.filter(([f]) => files.has(join(folder, f)));
    if (!found.length || !['package.json', 'pnpm-workspace.yaml'].some((f) => files.has(join(folder, f)))) continue;
    const cwd = join(o.dir, folder);
    const manifest = await readFile(join(cwd, 'package.json'), 'utf8').catch(() => '');
    if (folder !== '.' && !mobile.some((f) => f.startsWith(`${folder}/`))) continue;
    const marker = join(cwd, 'node_modules', STAMP);
    if ((await readFile(marker, 'utf8').catch(() => '')) === stamp) continue;

    const named = /"packageManager"\s*:\s*"(\w+)@/.exec(manifest)?.[1];
    const [lockfile, command, defaults] = found.find(([, c]) => c === named) ?? found[0];
    // Yarn 2 and later name the same option differently, and have no --prefer-offline.
    const args = command === 'yarn' && (await readFile(join(cwd, lockfile), 'utf8')).includes('__metadata:') ? ['install', '--immutable'] : defaults;
    // The stamp too: an install that stops halfway, or is made for other code, must not pass for a finished one.
    for (const f of [...UP_TO_DATE, `node_modules/${STAMP}`]) await rm(join(cwd, f), { force: true });
    const started = Date.now();
    const r = await d.exec(command, args, {
      cwd,
      timeoutMs: d.config.proof.buildMinutes * 60_000,
      // Packages run code too, so they see what a build sees. HUSKY: leave the repo's git hooks alone.
      // Never CI: some apps then skip generating files their build needs.
      env: { HUSKY: '0', ...agentEnv(d.config.agent.env, process.env, d.config.stateDir) },
      cleanEnv: true,
    });
    const event = { task: o.task, command: `${command} ${args.join(' ')}`, folder, durationMs: Date.now() - started };
    if (r.code === 0) {
      await d.activity.log('packages.installed', event);
      // What it left outside ignored folders is thrown away later, so then the next build needs it again.
      if (existsSync(dirname(marker)) && !(await hasChanges(d.exec, o.dir))) await writeFile(marker, stamp);
      continue;
    }
    const runDir = join(d.config.stateDir, 'runs', o.task);
    await mkdir(runDir, { recursive: true });
    await writeLog(d.exec, join(runDir, 'packages.log'), `$ ${event.command}\n${r.stdout}${r.stderr}`);
    const why = r.code === 127 ? `${command} is not installed` : r.timedOut ? 'it timed out' : `exit code ${r.code}`;
    const problem = `installing the app's packages failed: \`${event.command}\`${folder === '.' ? '' : ` in ${folder}`}: ${why}; see packages.log`;
    await d.activity.log('packages.failed', { ...event, problem });
    problems.push(problem);
  }
  return problems.join('; ') || undefined;
}
