// iOS Simulator through `xcrun simctl`. Every call has a timeout: simctl can hang when
// CoreSimulator is stuck, and doctor must say so instead of hanging too.
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstLine, oneRun, run, start, type Exec, type RunOptions, type RunResult, type Start } from '../exec.ts';
import { IOS_NEEDS_MAC, isMac } from '../platform.ts';
import type { DeviceProvider } from '../types.ts';

const LIST_TIMEOUT_MS = 15_000;
const RECORD_LIMIT_MS = 15 * 60_000;

interface SimDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable?: boolean;
  /** Like "com.apple.CoreSimulator.SimRuntime.iOS-17-5". */
  runtime?: string;
}

export function parseSimctlDevices(json: string): SimDevice[] {
  const data = JSON.parse(json) as { devices: Record<string, SimDevice[]> };
  return Object.entries(data.devices)
    .filter(([runtime]) => runtime.includes('iOS'))
    .flatMap(([runtime, list]) => list.map((d) => ({ ...d, runtime })))
    .filter((d) => d.isAvailable !== false);
}

/** True when the simulator's runtime is iOS `os` ("17" matches 17.x, "17.5" only 17.5). */
export function runsIos(device: SimDevice, os: string): boolean {
  const v = `iOS-${os.trim().replace(/\./g, '-')}`;
  return !!device.runtime && (device.runtime.endsWith(v) || device.runtime.includes(`${v}-`));
}

/** The content size for "large" text: the biggest size before the accessibility sizes. */
const LARGE_TEXT = 'extra-extra-extra-large';

export interface IosOptions {
  device?: string;
  /** Only a simulator on this iOS version, like "17.5". */
  os?: string;
  appearance?: 'light' | 'dark';
  textSize?: 'default' | 'large';
  /** The name shown in notes and the pull request. */
  name?: string;
  exec?: Exec;
  start?: Start;
  /** Defaults to this machine's; only a Mac can run the iOS Simulator. */
  platform?: NodeJS.Platform;
}

export function iosSimulator(opts: IosOptions = {}): DeviceProvider {
  const exec = opts.exec ?? run;
  const startProc = opts.start ?? start;
  /** What to put back in `release`. */
  const changed = new Map<string, { booted?: Promise<boolean>; ui: [string, string][] }>();

  async function list(): Promise<SimDevice[]> {
    const r = await exec('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { timeoutMs: LIST_TIMEOUT_MS });
    if (r.code === 127) throw new Error('xcrun not found. Install Xcode, then run `sudo xcode-select -s /Applications/Xcode.app`.');
    if (r.timedOut) {
      throw new Error(
        `\`xcrun simctl\` did not answer within ${LIST_TIMEOUT_MS / 1000} seconds, so CoreSimulator is probably stuck. ` +
          'Quit Simulator and Xcode, run `killall -9 com.apple.CoreSimulator.CoreSimulatorService`, then try again (a restart also fixes it).',
      );
    }
    if (r.code !== 0) throw new Error(`\`xcrun simctl list\` failed: ${firstLine(r.stderr)}`);
    return parseSimctlDevices(r.stdout);
  }

  function pick(all: SimDevice[]): SimDevice | undefined {
    const devices = opts.os ? all.filter((d) => runsIos(d, opts.os!)) : all;
    if (opts.device) return devices.find((d) => d.udid === opts.device || d.name === opts.device);
    return devices.find((d) => d.state === 'Booted') ?? devices.find((d) => d.name.startsWith('iPhone'));
  }

  function missing(): string {
    const what = `${opts.device ? `simulator named "${opts.device}"` : 'iPhone simulator'}${opts.os ? ` on iOS ${opts.os}` : ''}`;
    if (!opts.os) return `No ${what}. Run \`xcrun simctl list devices\` to see the names.`;
    return `No ${what}. Add the iOS ${opts.os} runtime in Xcode > Settings > Components, then add the simulator in Xcode > Window > Devices and Simulators.`;
  }

  async function ui(udid: string, setting: string, value?: string): Promise<string> {
    const r = await exec('xcrun', ['simctl', 'ui', udid, setting, ...(value ? [value] : [])], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`\`xcrun simctl ui ${setting}\` failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr)}`);
    return firstLine(r.stdout);
  }

  async function simctl(args: string[], timeoutMs: number, onStop: Pick<RunOptions, 'whileStopping' | 'letFinish'> = {}): Promise<void> {
    const r = await exec('xcrun', ['simctl', ...args], { timeoutMs, ...onStop });
    if (r.code !== 0) throw new Error(`\`xcrun simctl ${args[0]}\` failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr)}`);
  }

  const unsupported = isMac(opts.platform) ? undefined : IOS_NEEDS_MAC;

  return {
    platform: 'ios',
    name: opts.name ?? 'iOS Simulator',
    unsupported,

    async check() {
      if (unsupported) return [unsupported];
      try {
        const devices = await list();
        if (!devices.length) return ['No iOS simulators are installed. Add one in Xcode > Settings > Components.'];
        if (!pick(devices)) return [missing()];
        return [];
      } catch (err) {
        return [(err as Error).message];
      }
    },

    async prepare() {
      if (unsupported) throw new Error(unsupported);
      const device = pick(await list());
      if (!device) throw new Error(opts.device || opts.os ? missing() : 'No iPhone simulator is installed');
      // Every step prepares one again. Without a name in gridbuild.json that can be another one than before.
      const mine = changed.get(device.udid) ?? { ui: [] };
      changed.set(device.udid, mine);
      if (device.state !== 'Booted') {
        // Cut short, it fails while the simulator still boots, so Ctrl-C waits for its answer.
        const boot = simctl(['boot', device.udid], 120_000, { letFinish: true });
        // Noted before it is done: Ctrl-C can come first, and the wait for it to be ready can fail.
        mine.booted = boot.then(() => true, (err: Error) => err.message.includes('(timed out)'));
        await boot;
        await simctl(['bootstatus', device.udid, '-b'], 300_000);
      }
      const wanted: [string, string | undefined][] = [
        ['appearance', opts.appearance],
        ['content_size', opts.textSize === 'large' ? LARGE_TEXT : opts.textSize === 'default' ? 'large' : undefined],
      ];
      for (const [setting, value] of wanted) {
        if (!value) continue;
        const was = await ui(device.udid, setting);
        if (was !== value) {
          await ui(device.udid, setting, value);
          mine.ui.push([setting, was]);
        }
      }
      return device.udid;
    },

    // Ctrl-C and the end of a job can both ask: neither may go on before the device is gone.
    release: oneRun(async () => {
      const all = [...changed];
      changed.clear();
      let failed: Error | undefined;
      for (const [udid, c] of all) {
        for (const [setting, was] of c.ui) if (was) await exec('xcrun', ['simctl', 'ui', udid, setting, was], { timeoutMs: 30_000, whileStopping: true });
        // A simulator Gridbuild booted is shut down again: it runs on its own, and holds gigabytes of memory until someone does.
        if (!(await c.booted)) continue;
        const shutdown = () => simctl(['shutdown', udid], 60_000, { whileStopping: true }).catch((err: Error) => {
          if (!/current state: Shutdown/.test(err.message)) throw err;
        });
        await shutdown().catch(shutdown).catch((err: Error) => { failed = err; });
      }
      if (failed) throw failed;
    }),

    /**
     * A release build compiles for Apple silicon and Intel unless told otherwise, and the simulator runs one.
     * Only a settings file reaches Xcode through `expo run:ios` and the like without changing the project.
     * It also beats the project's settings, so one that asks for every CPU type is left alone.
     */
    async buildEnv(_deviceId, worktree) {
      const every = await exec('git', ['grep', '-qE', 'ONLY_ACTIVE_ARCH.*(NO|0)'], { cwd: worktree, timeoutMs: 30_000 });
      if (every.code !== 1) return {}; // 1: the project doesn't say
      const file = join(tmpdir(), 'gridbuild-one-cpu.xcconfig');
      await writeFile(file, 'ONLY_ACTIVE_ARCH = YES\n');
      return { XCODE_XCCONFIG_FILE: file };
    },

    async openUrl(deviceId, url) {
      await simctl(['openurl', deviceId, url], 30_000);
    },

    /** Apps on a simulator run as this Mac's own processes. One that ran before the build is some other app, still there in the background. */
    async frontApp(deviceId, since) {
      const r = await exec('xcrun', ['simctl', 'spawn', deviceId, 'launchctl', 'list'], { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(`\`xcrun simctl spawn\` failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr)}`);
      const apps = new Map([...r.stdout.matchAll(/^(\d+)\s+\S+\s+UIKitApplication:([^[\s]+)/gm)]
        .filter(([, , id]) => !id.startsWith('com.apple.') && !id.endsWith('.xctrunner')).map(([, pid, id]) => [pid, id]));
      if (!apps.size) return undefined;
      const ps = await exec('ps', ['-o', 'pid=,lstart=', '-p', [...apps.keys()].join(',')], { timeoutMs: 15_000, env: { LC_ALL: 'C' } });
      const started = ps.stdout.trim().split('\n').map((l) => /^\s*(\d+)\s+(.+)$/.exec(l)).filter((m) => m !== null).map(([, pid, at]) => ({ pid, at: Date.parse(at) }))
        .filter((p) => p.at >= since - 1000); // ps gives whole seconds
      const last = started.sort((a, b) => b.at - a.at)[0];
      return last && apps.get(last.pid);
    },

    async record(deviceId, file) {
      // Only SIGINT ends the recording. After SIGTERM, simctl is gone but the simulator goes on recording, and refuses the next one until it restarts.
      const proc = startProc('xcrun', ['simctl', 'io', deviceId, 'recordVideo', '--codec=h264', '--force', file], { timeoutMs: RECORD_LIMIT_MS, stopSignal: 'SIGINT' });
      // simctl starts with a "Note:" about the display; the line that matters comes after it.
      const failed = (r: RunResult) => {
        const why = (r.stderr + r.stdout).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Note:')).pop();
        return new Error(`iOS recording failed: ${why || `exit code ${r.code}`}`);
      };
      let ended: RunResult | undefined;
      void proc.done.then((r) => { ended = r; });
      // simctl prints "Recording started" once frames are being written.
      for (let waited = 0; waited < 10_000 && !/Recording started/i.test(proc.output()); waited += 250) {
        // It quit without starting, such as when another recording holds the simulator: say so now, before anyone films.
        if (ended) throw failed(ended);
        await new Promise((r) => setTimeout(r, 250));
      }
      return {
        async stop() {
          const r = await proc.stop('SIGINT');
          if (r.code !== 0 && !/Wrote video/i.test(r.stderr + r.stdout)) throw failed(r);
        },
      };
    },
  };
}
