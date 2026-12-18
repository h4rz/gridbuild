// Is this Mac busy with its own work? `gridbuild watch` starts nothing while a build, a CI job or
// a process the user named is running, so the AI engineer never slows down the person or CI it shares the Mac with.
import type { Exec } from './exec.ts';

interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

/** Device tools that keep a test runner going between taps: agent-device's iOS runner is an `xcodebuild test` that stays up. */
const DEVICE_TOOLS = /AgentDeviceRunner/;

/** Work that means the Mac is in use. Gradle daemons and simulators stay running between builds, so they don't count. */
const BUILDS: [RegExp, string][] = [
  [/(^|\/)xcodebuild(\s|$)/, 'an Xcode build'],
  [/org\.gradle\.(wrapper\.GradleWrapperMain|launcher\.GradleMain)/, 'a Gradle build'],
  [/(^|\/)Runner\.Worker(\s|$)/, 'a GitHub Actions job'],
];

export function parsePs(text: string): Proc[] {
  return text.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }] : [];
  });
}

/** What keeps the Mac busy, or undefined when it's free. Gridbuild's own processes (its builds included) never count. */
export function busyReason(procs: Proc[], patterns: string[] = [], self = process.pid): string | undefined {
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]));
  const ours = (pid: number) => {
    for (let p: number | undefined = pid, hops = 0; p && hops < 64; p = parent.get(p), hops++) if (p === self) return true;
    return false;
  };
  // A Jenkins agent is always running; it's busy when it has a job running under it.
  const jenkins = new Set(procs.filter((p) => /remoting\.jar|agent\.jar/.test(p.command)).map((p) => p.pid));
  const own = patterns.map((p) => new RegExp(p));
  for (const p of procs) {
    if (ours(p.pid) || DEVICE_TOOLS.test(p.command)) continue;
    const build = BUILDS.find(([re]) => re.test(p.command));
    if (build) return `${build[1]} is running (pid ${p.pid})`;
    if (jenkins.has(p.ppid)) return `a Jenkins job is running (pid ${p.pid})`;
    const named = own.find((re) => re.test(p.command));
    if (named) return `a process matching "${named.source}" in watch.busy is running (pid ${p.pid})`;
  }
  return undefined;
}

export async function checkBusy(exec: Exec, patterns: string[]): Promise<string | undefined> {
  const r = await exec('ps', ['-Ao', 'pid=,ppid=,command='], { timeoutMs: 15_000 });
  // Can't tell: treat the Mac as busy rather than start work on top of someone's build.
  if (r.code !== 0) return `couldn't list processes (${r.stderr.trim() || `ps exited with ${r.code}`})`;
  return busyReason(parsePs(r.stdout), patterns);
}
