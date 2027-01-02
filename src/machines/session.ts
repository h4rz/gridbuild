// Over SSH a Mac's Keychain is locked, so Claude Code and gh look signed out, and there is no screen for a simulator.
// This runs one command in the login session of the person using that Mac instead, as a launchd job that is
// removed when the command ends.
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { ConfigError, gridbuildHome } from '../config.ts';
import { atStop, firstLine, type Exec, type RunResult } from '../exec.ts';

/** launchd starts jobs without the PATH of your shell. */
const KEEP = ['PATH', 'LANG', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'JAVA_HOME', 'DEVELOPER_DIR'];

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const string = (text: string) => `<string>${xml(text)}</string>`;

/** Hands over the input through a named pipe: there may be keys in it, and a pipe never puts them on the disk. */
function feed(pipe: string, input: string) {
  let left = Buffer.from(input);
  let fd: number | undefined;
  let done = false;
  const close = () => { done = true; if (fd !== undefined) closeSync(fd); fd = undefined; };
  return {
    /** As much as the other side takes now. Never waits. */
    more() {
      if (done) return;
      try {
        // Fails until the other side has opened it.
        fd ??= openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
        while (left.length) left = left.subarray(writeSync(fd, left));
        close();
      } catch (err) {
        if (!['ENXIO', 'EAGAIN'].includes((err as NodeJS.ErrnoException).code ?? '')) close();
      }
    },
    close,
  };
}

export async function inLoginSession(exec: Exec, command: string[], input: string, o: { timeoutMs: number; env?: NodeJS.ProcessEnv; pollMs?: number }): Promise<RunResult> {
  const env = o.env ?? process.env;
  const domain = `gui/${process.getuid!()}`;
  if ((await exec('launchctl', ['print', domain], { timeoutMs: 15_000 })).code !== 0) {
    throw new ConfigError('No one is logged in on its screen, so its Keychain is locked. Log in there, then try again.');
  }
  mkdirSync(gridbuildHome(), { recursive: true });
  const dir = mkdtempSync(join(gridbuildHome(), 'session-')); // only this user can open it
  const label = `com.gridbuild.${basename(dir)}`;
  const file = (name: string) => join(dir, name);
  const read = (name: string) => { try { return readFileSync(file(name), 'utf8'); } catch { return ''; } };
  const parent = process.ppid;
  const end = atStop(async () => {
    await exec('launchctl', ['bootout', `${domain}/${label}`], { timeoutMs: 30_000, whileStopping: true });
    rmSync(dir, { recursive: true, force: true });
  });
  if ((await exec('mkfifo', ['-m', '600', file('in')], { timeoutMs: 15_000 })).code !== 0) { await end(); throw new Error('The question for your login session couldn\'t be passed on.'); }
  const question = feed(file('in'), input);
  writeFileSync(file('job.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(label)}
<key>ProgramArguments</key><array>${['/bin/sh', '-c', '"$@" < "$0/in" > "$0/out" 2> "$0/err"; echo $? > "$0/ended"; mv "$0/ended" "$0/code"', dir, ...command].map(string).join('')}</array>
<key>EnvironmentVariables</key><dict>${KEEP.filter((k) => env[k]).map((k) => `<key>${k}</key>${string(env[k]!)}`).join('')}</dict>
<key>WorkingDirectory</key>${string(homedir())}
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>
`);
  try {
    const started = await exec('launchctl', ['bootstrap', domain, file('job.plist')], { timeoutMs: 30_000 });
    if (started.code !== 0) throw new Error(`macOS didn't start the check in your login session: ${firstLine(started.stderr)}`);
    const deadline = Date.now() + o.timeoutMs;
    for (let polls = 1; !existsSync(file('code')); polls++) {
      question.more();
      if (Date.now() > deadline) return { code: 124, stdout: read('out'), stderr: read('err'), timedOut: true };
      // Whoever asked over SSH is gone, such as after Ctrl-C there.
      if (process.ppid !== parent) break;
      // Gone without ending, such as after a logout.
      if (polls % 40 === 0 && (await exec('launchctl', ['print', `${domain}/${label}`], { timeoutMs: 15_000 })).code !== 0 && !existsSync(file('code'))) break;
      await new Promise((r) => setTimeout(r, o.pollMs ?? 250));
    }
    return { code: Number(read('code') || 1), stdout: read('out'), stderr: read('err'), timedOut: false };
  } finally {
    question.close();
    await end();
  }
}
