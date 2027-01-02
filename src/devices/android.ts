// Android Emulator through `adb` and `emulator` from the Android SDK. Every call has a timeout.
import { existsSync, readdirSync } from 'node:fs';
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstLine, oneRun, run, start, type Exec, type Proc, type Start } from '../exec.ts';
import { isLinux } from '../platform.ts';
import type { DeviceProvider } from '../types.ts';

const RECORD_LIMIT_SECONDS = 180; // screenrecord's own maximum

/** Serials of running emulators that are ready, from `adb devices`. */
export function parseAdbDevices(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([serial, state]) => serial?.startsWith('emulator-') && state === 'device')
    .map(([serial]) => serial);
}

/** The Android SDK folder: ANDROID_HOME or ANDROID_SDK_ROOT, else Android Studio's default folder on Linux. */
export function androidSdkDir(platform: NodeJS.Platform = process.platform): string | undefined {
  const fromEnv = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (fromEnv) return fromEnv;
  const studio = join(homedir(), 'Android', 'Sdk');
  return isLinux(platform) && existsSync(studio) ? studio : undefined;
}

/** A problem with the SDK's build tools (what Gradle builds an .apk with), or undefined when one is installed. */
export function buildToolsProblem(sdk: string | undefined): string | undefined {
  if (!sdk) return 'The Android SDK was not found. Set ANDROID_HOME to it (Android Studio puts it in ~/Android/Sdk).';
  let versions: string[] = [];
  try { versions = readdirSync(join(sdk, 'build-tools')); } catch { /* not installed */ }
  return versions.length ? undefined : `No Android build tools in ${sdk}. Install them: \`sdkmanager "build-tools;35.0.0"\` (or Android Studio > SDK Manager).`;
}

/** Where a project says which CPU types it builds: Gradle's own setting, or Expo's `buildArchs`, which becomes it. */
const CPU_TYPES_SETTING = '^[[:space:]]*reactNativeArchitectures[[:space:]]*[=:]|buildArchs';

export interface AndroidOptions {
  avd?: string;
  sdkDir?: string;
  appearance?: 'light' | 'dark';
  textSize?: 'default' | 'large';
  /** The name shown in notes and the pull request. */
  name?: string;
  exec?: Exec;
  start?: Start;
  /** Defaults to this machine's. Linux needs KVM and, with no display, a window-less emulator. */
  platform?: NodeJS.Platform;
  /** Linux only: the KVM device the emulator needs to run at a usable speed. */
  kvmPath?: string;
  /** Start the emulator with no window or sound. Defaults to Linux with no display. */
  headless?: boolean;
  /** How often to check that a started emulator has booted. */
  bootPollMs?: number;
  /** How long a started emulator gets to boot. A second go, after a restart, gets twice as long. Defaults to 5 minutes. */
  bootWaitMs?: number;
}

/** The font scale for "large" text. */
const LARGE_FONT_SCALE = '1.3';

export function androidEmulator(opts: AndroidOptions = {}): DeviceProvider {
  const exec = opts.exec ?? run;
  /** What to put back in `release`. */
  const changed = new Map<string, { started?: Proc; night?: string; fontScale?: string }>();
  const startProc = opts.start ?? start;
  const sdk = opts.sdkDir ?? androidSdkDir(opts.platform);
  const linux = isLinux(opts.platform);
  const headless = opts.headless ?? (linux && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  const adb = sdk ? join(sdk, 'platform-tools', 'adb') : 'adb';
  const emulator = sdk ? join(sdk, 'emulator', 'emulator') : 'emulator';

  async function adbRun(args: string[], timeoutMs = 30_000): Promise<string> {
    const r = await exec(adb, args, { timeoutMs });
    if (r.code !== 0) throw new Error(`\`adb ${args.join(' ')}\` failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr || r.stdout)}`);
    return r.stdout;
  }

  async function avds(): Promise<string[]> {
    const r = await exec(emulator, ['-list-avds'], { timeoutMs: 15_000 });
    if (r.code === 127) {
      throw new Error('The Android emulator is not installed. Install it in Android Studio > SDK Manager > SDK Tools, then set ANDROID_HOME.');
    }
    if (r.code !== 0) throw new Error(`\`emulator -list-avds\` failed${r.timedOut ? ' (timed out)' : ''}: ${firstLine(r.stderr)}`);
    return r.stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('INFO'));
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** The AVD name of a running emulator, from its console. */
  async function avdName(serial: string): Promise<string | undefined> {
    const r = await exec(adb, ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 15_000 });
    return r.code === 0 ? firstLine(r.stdout) || undefined : undefined;
  }

  /** A running emulator for `avd`, or with no AVD configured, any running emulator. */
  async function running(avd: string | undefined): Promise<string | undefined> {
    for (const serial of parseAdbDevices(await adbRun(['devices'], 15_000))) {
      if (!avd || (await avdName(serial)) === avd) return serial;
    }
    return undefined;
  }

  /** Starts the emulator and waits until it has booted. One that hangs is stopped and started once more, without its saved state. */
  async function boot(): Promise<{ serial: string; started?: Proc }> {
    const avd = opts.avd ?? (await avds())[0];
    if (!avd) throw new Error('No Android virtual device to start');
    const wait = opts.bootWaitMs ?? 5 * 60_000;
    const booted = (await bootOnce(avd, wait)) ?? (await bootOnce(avd, wait * 2, ['-no-snapshot-load']));
    if (!booted) throw new Error(`The Android emulator "${avd}" did not finish booting within ${Math.round((wait * 3) / 60_000)} minutes, even after a restart`);
    return booted;
  }

  async function bootOnce(avd: string, waitMs: number, extra: string[] = []): Promise<{ serial: string; started?: Proc } | undefined> {
    // Runs until `release`, or until Gridbuild ends.
    const args = ['-avd', avd, '-no-snapshot-save', '-no-boot-anim', ...extra, ...(headless ? ['-no-window', '-no-audio', '-gpu', 'swiftshader_indirect'] : [])];
    const proc = startProc(emulator, args, { timeoutMs: 24 * 3600_000 });
    let ended = false;
    void proc.done.then(() => { ended = true; });
    const poll = opts.bootPollMs ?? 5000;
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await sleep(poll);
      // On a busy machine adb itself can time out: ask again.
      const serial = await running(avd).catch(() => undefined);
      if (!serial) continue;
      const booted = await exec(adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], { timeoutMs: 15_000 });
      if (booted.stdout.trim() !== '1') continue;
      // Storage mounts a little after boot; recordings and test files go to /sdcard.
      if ((await exec(adb, ['-s', serial, 'shell', 'ls', '/sdcard/'], { timeoutMs: 15_000 })).code === 0) {
        // Ours quit, so this is one that was already open and slow to answer: not ours to stop.
        return ended ? { serial } : { serial, started: proc };
      }
    }
    // Left hanging, it would keep the next one from starting: a virtual device runs only once.
    await proc.stop();
    return undefined;
  }

  return {
    platform: 'android',
    name: opts.name ?? 'Android Emulator',

    async check() {
      const problems: string[] = [];
      const version = await exec(adb, ['version'], { timeoutMs: 10_000 });
      if (version.code === 127) {
        problems.push('adb is not installed. Install Android Studio (or the SDK platform-tools), then set ANDROID_HOME or add platform-tools to your PATH.');
      } else if (version.code !== 0) {
        problems.push(`\`adb version\` failed${version.timedOut ? ' (timed out)' : ''}: ${firstLine(version.stderr)}`);
      }
      if (linux) {
        const kvm = opts.kvmPath ?? '/dev/kvm';
        try {
          await access(kvm, constants.R_OK | constants.W_OK);
        } catch {
          problems.push(`${kvm} is missing or not usable by this user, so the emulator would be far too slow. Turn on virtualization (VT-x/AMD-V, or nested virtualization on a cloud machine), then run \`sudo usermod -aG kvm $USER\` and log in again.`);
        }
      }
      try {
        const names = await avds();
        if (!names.length) problems.push('No Android virtual devices. Create one in Android Studio > Device Manager.');
        else if (opts.avd && !names.includes(opts.avd)) problems.push(`No Android virtual device named "${opts.avd}". You have: ${names.join(', ')}.`);
      } catch (err) {
        problems.push((err as Error).message);
      }
      return problems;
    },

    async prepare() {
      const found = await running(opts.avd);
      const { serial, started } = found ? { serial: found } : await boot();
      // Every step prepares one again. Without a name in gridbuild.json that can be another one than before.
      const mine = changed.get(serial) ?? {};
      changed.set(serial, mine);
      if (started) {
        mine.started = started;
        // Once it is gone, another emulator can get its serial, and that one isn't ours to stop or change.
        void started.done.then(() => { if (changed.get(serial) === mine) changed.delete(serial); });
      }
      // An app someone left open must not pass for the one `run` opens.
      await adbRun(['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_HOME']);
      if (opts.appearance) {
        // "Night mode: yes" or "Night mode: no".
        const was = /:\s*(\w+)/.exec(await adbRun(['-s', serial, 'shell', 'cmd', 'uimode', 'night']))?.[1];
        const want = opts.appearance === 'dark' ? 'yes' : 'no';
        if (was !== want) {
          await adbRun(['-s', serial, 'shell', 'cmd', 'uimode', 'night', want]);
          mine.night = was ?? 'no';
        }
      }
      if (opts.textSize) {
        const raw = (await adbRun(['-s', serial, 'shell', 'settings', 'get', 'system', 'font_scale'])).trim();
        const was = raw && raw !== 'null' ? raw : '1.0';
        const want = opts.textSize === 'large' ? LARGE_FONT_SCALE : '1.0';
        if (Number(was) !== Number(want)) {
          await adbRun(['-s', serial, 'shell', 'settings', 'put', 'system', 'font_scale', want]);
          mine.fontScale = was;
        }
      }
      return serial;
    },

    // Ctrl-C and the end of a job can both ask: neither may go on before the device is gone.
    release: oneRun(async () => {
      const all = [...changed];
      changed.clear();
      for (const [serial, c] of all) {
        if (c.night) await exec(adb, ['-s', serial, 'shell', 'cmd', 'uimode', 'night', c.night], { timeoutMs: 30_000, whileStopping: true });
        if (c.fontScale) await exec(adb, ['-s', serial, 'shell', 'settings', 'put', 'system', 'font_scale', c.fontScale], { timeoutMs: 30_000, whileStopping: true });
        // An emulator Gridbuild started is stopped again, and is gone when this returns: the next job could be another project's, and must not pick it.
        // By its process, not its serial: another emulator may have that by now.
        await c.started?.stop();
      }
    }),

    /**
     * React Native compiles its native code for four CPU types unless told otherwise, and the emulator runs one.
     * A project that lists its own CPU types without the emulator's keeps its list: it relies on translation.
     */
    async buildEnv(deviceId, worktree) {
      const cpu = (await exec(adb, ['-s', deviceId, 'shell', 'getprop', 'ro.product.cpu.abi'], { timeoutMs: 15_000 })).stdout.trim();
      if (!['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64'].includes(cpu)) return {};
      const listed = await exec('git', ['grep', '-hE', CPU_TYPES_SETTING], { cwd: worktree, timeoutMs: 30_000 });
      if (listed.code > 1) return {}; // 1: the project doesn't say
      const lines = listed.stdout.split('\n').filter((l) => l.trim());
      if (lines.some((l) => !l.split(/[^\w-]+/).includes(cpu))) return {};
      return { ORG_GRADLE_PROJECT_reactNativeArchitectures: cpu };
    },

    async openUrl(deviceId, url) {
      await adbRun(['-s', deviceId, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]);
    },

    /** Another app's screen, such as a permission question or a sign-in, sits on top of the app that asked for it, in the same task: the one at the bottom counts as open. */
    async frontApp(deviceId) {
      const activities = await adbRun(['-s', deviceId, 'shell', 'dumpsys', 'activity', 'activities']);
      // Older versions of Android name it differently.
      const top = /(?:topResumedActivity=|ResumedActivity: )ActivityRecord\{\S+ u\d+ ([^/\s]+)\/\S+ (t\d+)/.exec(activities);
      if (!top) return undefined;
      const [, front, task] = top;
      // Listed from the top of each task down.
      const app = [...activities.matchAll(/Hist\s+#\d+: ActivityRecord\{\S+ u\d+ ([^/\s]+)\/\S+ (t\d+)/g)].findLast((m) => m[2] === task)?.[1] ?? front;
      const home = await adbRun(['-s', deviceId, 'shell', 'cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME']);
      return home.includes(`${app}/`) ? undefined : app;
    },

    async record(deviceId, file) {
      const remote = `/sdcard/gridbuild-${Date.now()}.mp4`;
      // The shell prints its PID, then becomes screenrecord, so stop() ends only this recording.
      const proc = startProc(adb, ['-s', deviceId, 'shell', `echo $$; exec screenrecord --time-limit ${RECORD_LIMIT_SECONDS} ${remote}`], {
        timeoutMs: (RECORD_LIMIT_SECONDS + 30) * 1000,
      });
      let ended = false;
      void proc.done.then(() => { ended = true; });
      let pid: string | undefined;
      for (let waited = 0; waited < 5000 && !pid; waited += 250) {
        pid = /^\s*(\d+)\s*$/m.exec(proc.output())?.[1];
        if (!pid) await sleep(250);
      }
      await sleep(1000);
      if (ended) throw new Error(`Android recording failed: ${proc.output().split('\n').map((l) => l.trim()).filter((l) => l && l !== pid).pop() ?? 'screenrecord stopped at once'}`);
      return {
        async stop() {
          const early = ended;
          if (pid) await exec(adb, ['-s', deviceId, 'shell', 'kill', '-INT', pid], { timeoutMs: 10_000 });
          await Promise.race([proc.done, sleep(10_000)]);
          await proc.stop('SIGINT', 5000);
          await sleep(1000); // let the device finish writing the file
          const problem = await adbRun(['-s', deviceId, 'pull', remote, file], 120_000).then(() => undefined, (err: Error) => err);
          // Also when it couldn't be copied: it may show a key.
          const gone = await exec(adb, ['-s', deviceId, 'shell', 'rm', '-f', remote], { timeoutMs: 10_000, whileStopping: true });
          if (gone.code !== 0) throw new Error(`${problem ? `${problem.message}. ` : ''}The recording couldn't be deleted from the device: ${remote}`);
          if (problem) throw problem;
          if (early) throw new Error(`Android stopped recording before the filming was done (it never records longer than ${RECORD_LIMIT_SECONDS / 60} minutes)`);
        },
      };
    },
  };
}
