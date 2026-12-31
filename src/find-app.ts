// Finds the app in a repo for `gridbuild init`, wherever it is, and the command that builds, installs and opens it:
// Expo apps by their package.json, Swift apps by their Xcode project, Kotlin and Java apps by asking Gradle.
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, normalize } from 'node:path';
import { agentEnv } from './config.ts';
import { androidSdkDir } from './devices/android.ts';
import { usefulEnd, type Exec } from './exec.ts';
import { installPackages } from './packages.ts';
import { createDetachedWorktree, removeDetachedWorktree, withoutHooks } from './worktree.ts';

type Platform = 'ios' | 'android';

export interface FoundApp {
  /** What `--ios-app` and `--android-app` call it: a scheme, a Gradle module and variant, or an Expo app's folder. */
  name: string;
  /** Builds, installs and opens it, from the repo's root. */
  run: string;
}

export interface Found {
  /** The likeliest first. */
  apps: FoundApp[];
  /** Why there are none, when that is known. */
  problem?: string;
}

export interface AppFinder {
  /** Whether the repo looks like it has an app for each platform. Reads files only. */
  has: Record<Platform, boolean>;
  reactNative: boolean;
  /** Finding the Android apps runs the project's own code: its Gradle build files. */
  needsGradle: boolean;
  /** Never runs the project's code unless `mayRunGradle`: get a yes first. The answer is kept. */
  find(platform: Platform, mayRunGradle?: boolean): Promise<Found>;
}

/** Folders with other people's projects. */
const NOT_OURS = /(^|\/)(node_modules|Pods|Carthage|vendor|third_party)\//;

const EXPO_RUN: Record<Platform, string> = {
  ios: 'npx expo run:ios --configuration Release --no-bundler --device "$GRIDBUILD_DEVICE_ID"',
  android: 'npx expo run:android --variant release --no-bundler',
};

/** The Android app a command from here opens, so another one on the screen can't pass for it. Unknown for other commands. */
export const opensAndroidApp = (run: string) => /cmd package query-activities --brief -a android\.intent\.action\.MAIN -c android\.intent\.category\.LAUNCHER ([\w.]+) \|/.exec(run)?.[1];

/** For a shell command: quoted only when it needs to be. */
const quote = (text: string) => (/^[\w./:@%+=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);
const inside = (file: string, dir: string) => dir === '.' || file === dir || file.startsWith(`${dir}/`);

export async function appFinder(o: { exec: Exec; repoDir: string; write?: (line: string) => void; platform?: NodeJS.Platform }): Promise<AppFinder> {
  const { repoDir } = o;
  const exec = withoutHooks(o.exec);
  const listed = await exec('git', ['ls-files', '-z'], { cwd: repoDir, timeoutMs: 60_000 });
  const files = listed.code === 0 ? listed.stdout.split('\0').filter((f) => f && !NOT_OURS.test(f)) : [];
  const tracked = new Set(files);
  const read = (file: string) => { try { return readFileSync(join(repoDir, file), 'utf8'); } catch { return ''; } };

  const manifests = new Map<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>();
  for (const f of new Set(['package.json', ...files.filter((x) => basename(x) === 'package.json')])) {
    try { manifests.set(dirname(f), JSON.parse(read(f)) ?? {}); } catch { /* none, or damaged */ }
  }
  const root = manifests.get('.');
  // An app at the root is the one. Elsewhere, only a package with an app config is an app and not a library.
  const expo = root?.dependencies?.expo || root?.devDependencies?.expo ? ['.']
    : [...manifests].filter(([dir, m]) => m.dependencies?.expo && ['app.json', 'app.config.js', 'app.config.ts'].some((f) => tracked.has(join(dir, f)))).map(([dir]) => dir);
  const flutter = files.filter((f) => basename(f) === 'pubspec.yaml' && /^\s*sdk:\s*flutter/m.test(read(f))).map(dirname);
  const native = (f: string) => ![...expo, ...flutter].some((dir) => inside(f, dir));
  const isReactNative = (dir: string): boolean => {
    const m = manifests.get(dir);
    return !!(m?.dependencies?.['react-native'] ?? m?.devDependencies?.['react-native']) || (dir !== '.' && isReactNative(dirname(dir)));
  };

  const projects = files.filter((f) => f.endsWith('.xcodeproj/project.pbxproj') && native(f)).map(dirname);
  const gradle = files.filter((f) => basename(f) === 'gradlew' && native(f)).map(dirname)
    .filter((dir) => files.some((f) => basename(f) === 'AndroidManifest.xml' && inside(f, dir)));

  async function xcodeApps(): Promise<Found> {
    if (!projects.length) {
      const generated = files.find((f) => ['project.yml', 'Project.swift'].includes(basename(f)));
      return { apps: [], problem: generated ? `the Xcode project isn't in git (it is made from ${generated})` : undefined };
    }
    const apps: (FoundApp & { likely: boolean; project: string })[] = [];
    const problems: string[] = [];
    for (const project of projects) {
      const r = await exec('plutil', ['-convert', 'json', '-o', '-', join(project, 'project.pbxproj')], { cwd: repoDir, timeoutMs: 60_000 });
      let objects: Record<string, any>;
      try { objects = JSON.parse(r.stdout).objects; } catch { problems.push(`${project} can't be read`); continue; }
      apps.push(...(await appsIn(project, objects)));
    }
    // The same name twice, such as an example app: say which project.
    const named = apps.map((a) => ({ ...a, name: apps.filter((b) => b.name === a.name).length > 1 ? `${a.project}:${a.name}` : a.name }));
    named.sort((a, b) => Number(b.likely) - Number(a.likely) || a.project.split('/').length - b.project.split('/').length);
    return { apps: named.map(({ name, run }) => ({ name, run })), problem: problems.join('; ') || undefined };
  }

  /** The iOS apps in one Xcode project, each with the scheme that runs it. */
  async function appsIn(project: string, objects: Record<string, any>) {
    const dir = dirname(project);
    const rn = isReactNative(dir);
    const main = Object.values(objects).find((x) => x.isa === 'PBXProject');
    const configs = (owner: any): any[] => (objects[owner?.buildConfigurationList]?.buildConfigurations ?? []).map((id: string) => objects[id]);
    const setting = (target: any, config: string, name: string): string | undefined =>
      [target, main].map((owner) => configs(owner).find((c) => c.name === config)?.buildSettings?.[name]).find((v) => typeof v === 'string');
    const forIos = (target: any) => {
      const config = configs(target)[0]?.name;
      const sdk = setting(target, config, 'SDKROOT') ?? '';
      return sdk === 'auto' ? /iphone|^$/.test(setting(target, config, 'SUPPORTED_PLATFORMS') ?? '') : !/^(macosx|watch|appletv|xr)/.test(sdk);
    };
    const targets = ((main?.targets ?? []) as string[]).filter((id) => objects[id]?.productType === 'com.apple.product-type.application' && forIos(objects[id]));
    if (!targets.length) return [];

    const podfile = tracked.has(join(dir, 'Podfile')) ? read(join(dir, 'Podfile')) : undefined;
    const workspace = podfile !== undefined
      ? join(dir, `${/^\s*workspace\s*\(?\s*['"](.+?)(?:\.xcworkspace)?['"]/m.exec(podfile)?.[1] ?? basename(project, '.xcodeproj')}.xcworkspace`)
      : files.filter((f) => f.endsWith('.xcworkspace/contents.xcworkspacedata') && !f.includes('.xcodeproj/'))
        .filter((f) => [...read(f).matchAll(/location\s*=\s*"(?:group|container):([^"]+)"/g)].some((m) => normalize(join(dirname(dirname(f)), m[1])) === project)).map(dirname)[0];

    const schemes = files.filter((f) => f.endsWith('.xcscheme') && [project, workspace].some((c) => c && f.startsWith(`${c}/xcshareddata/`))).map((f) => {
      const launch = /<LaunchAction[\s\S]*?<\/LaunchAction>/.exec(read(f))?.[0] ?? '';
      // Only what it runs itself: an extension's scheme names the app too, further down.
      return { name: basename(f, '.xcscheme'), config: /buildConfiguration\s*=\s*"([^"]+)"/.exec(launch)?.[1], target: /<BuildableProductRunnable[\s\S]*?BlueprintIdentifier\s*=\s*"([^"]+)"/.exec(launch)?.[1] };
    });
    const launched = targets.filter((id) => schemes.some((s) => s.target === id));
    const before = [await missingSettings(dir, objects, main, targets), podfile !== undefined && !tracked.has(join(dir, 'Pods/Manifest.lock')) ? await podInstall(dir) : ''];

    // With no shared scheme, Xcode makes one for each target, under the target's name.
    return (launched.length ? launched : targets).map((id) => {
      const target = objects[id];
      const own = schemes.filter((s) => s.target === id);
      const scheme = own.find((s) => s.name === target.name) ?? own[0];
      const names = configs(target).map((c) => c.name);
      // A React Native debug build shows nothing without a server.
      const config = rn && names.includes('Release') ? 'Release' : scheme?.config ?? (names.includes('Debug') ? 'Debug' : names[0] ?? 'Debug');
      const product = setting(target, config, 'PRODUCT_NAME')?.replace(/\$[({](TARGET_NAME|TARGETNAME)(:[^)}]*)?[)}]/g, target.name);
      const app = product && !product.includes('$') ? `${product}.app` : objects[target.productReference]?.path ?? `${target.name}.app`;
      const name = scheme?.name ?? target.name;
      return {
        name,
        project,
        likely: target.name === basename(project, '.xcodeproj'),
        run: [
          ...before,
          // It hides itself from git, so a build never ends up in a commit.
          `mkdir -p DerivedData && echo '*' > DerivedData/.gitignore`,
          `xcodebuild ${workspace ? `-workspace ${quote(workspace)}` : `-project ${quote(project)}`} -scheme ${quote(name)} -configuration ${quote(config)} -destination "id=$GRIDBUILD_DEVICE_ID" -derivedDataPath DerivedData`
            + ' -skipPackagePluginValidation -skipMacroValidation CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO AD_HOC_CODE_SIGNING_ALLOWED=YES -quiet build',
          `app=${quote(`DerivedData/Build/Products/${config}-iphonesimulator/${app}`)}`,
          'xcrun simctl install "$GRIDBUILD_DEVICE_ID" "$app"',
          `xcrun simctl launch --terminate-running-process "$GRIDBUILD_DEVICE_ID" "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Info.plist")"`,
        ].filter(Boolean).join(' && '),
      };
    });
  }

  async function podInstall(dir: string): Promise<string> {
    const pod = (await exec('pod', ['--version'], { timeoutMs: 60_000 })).code === 0 ? 'pod install' : '(bundle check || bundle install) && bundle exec pod install';
    return `(${dir === '.' ? '' : `cd ${quote(dir)} && `}cmp -s Podfile.lock Pods/Manifest.lock || (${pod}))`;
  }

  /**
   * Xcode stops when a settings file its project names is missing. One that git ignores (someone's signing team,
   * say) is never in a fresh checkout, so an empty one is made there. An existing one is never touched.
   */
  async function missingSettings(dir: string, objects: Record<string, any>, main: any, targets: string[]): Promise<string> {
    const parent = new Map<string, string>();
    for (const [id, x] of Object.entries(objects)) for (const child of x.children ?? []) parent.set(child, id);
    const pathOf = (id: string | undefined): string => {
      const x = id === undefined ? undefined : objects[id];
      if (!x) return '';
      return x.sourceTree === '<group>' ? join(pathOf(parent.get(id!)), x.path ?? '') : x.path ?? '';
    };
    const used = [main, ...targets.map((id) => objects[id])].flatMap((owner) => (objects[owner?.buildConfigurationList]?.buildConfigurations ?? []) as string[])
      .map((id) => objects[id].baseConfigurationReference as string | undefined).filter((id) => id !== undefined).map((id) => normalize(join(dir, pathOf(id))));
    const included = files.filter((f) => f.endsWith('.xcconfig') && inside(f, dir))
      .flatMap((f) => [...read(f).matchAll(/^\s*#include\s+"([^"]+)"/gm)].map((m) => normalize(join(dirname(f), m[1]))));
    const missing: string[] = [];
    for (const f of new Set([...used, ...included])) {
      if (tracked.has(f) || !f.endsWith('.xcconfig') || f.startsWith('..') || NOT_OURS.test(f)) continue;
      if ((await exec('git', ['check-ignore', '-q', f], { cwd: repoDir, timeoutMs: 15_000 })).code === 0) missing.push(f);
    }
    return missing.map((f) => `([ -f ${quote(f)} ] || (mkdir -p ${quote(dirname(f))} && touch ${quote(f)}))`).join(' && ');
  }

  async function gradleApps(): Promise<Found> {
    const apps: (FoundApp & { likely: boolean })[] = [];
    const problems: string[] = [];
    for (const dir of gradle) {
      const at = dir === '.' ? '' : ` in ${dir}`;
      o.write?.(`Asking Gradle${at} which Android apps it builds. The first time can take a few minutes.`);
      const { variants, problem } = await askGradle(dir);
      if (problem) problems.push(`Gradle${at} couldn't say which apps it builds:\n${problem}`);
      // A React Native debug build shows nothing without a server.
      const wanted = variants.filter((v) => v.debuggable !== isReactNative(dir));
      for (const v of wanted.length ? wanted : variants) {
        const task = `${v.module === ':' ? '' : v.module}:install${v.variant[0].toUpperCase()}${v.variant.slice(1)}`;
        apps.push({
          name: `${dir === '.' ? '' : `${dir}/`}${v.module.slice(1)}:${v.variant}`,
          likely: basename(v.module.replaceAll(':', '/')) === 'app',
          run: [
            'export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"',
            `(${dir === '.' ? '' : `cd ${quote(dir)} && `}ANDROID_SERIAL="$GRIDBUILD_DEVICE_ID" ./gradlew -q ${quote(task)})`,
            // The first screen it lists: a debugging tool in the app can add its own icon after it.
            `"$ANDROID_HOME/platform-tools/adb" -s "$GRIDBUILD_DEVICE_ID" shell 'am start -W -S -n "$(cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${v.id} | grep -o "[^ ]*/[^ ]*" | head -n 1)"'`,
          ].join(' && '),
        });
      }
    }
    apps.sort((a, b) => Number(b.likely) - Number(a.likely));
    return { apps: apps.map(({ name, run }) => ({ name, run })), problem: problems.join('\n') || undefined };
  }

  /** Only Gradle knows a project's variants: they can come from plugins and other files. It builds nothing, and runs in a checkout of its own because it leaves files behind. */
  async function askGradle(dir: string): Promise<{ variants: { module: string; variant: string; debuggable: boolean; id: string }[]; problem?: string }> {
    const tmp = await mkdtemp(join(tmpdir(), 'gridbuild-gradle-'));
    const checkout = join(tmp, 'app');
    try {
      try { await createDetachedWorktree(exec, { repoDir, path: checkout, commit: 'HEAD' }); } catch (err) { return { variants: [], problem: (err as Error).message }; }
      // A React Native project's Gradle files come partly from its packages.
      const installed = [...manifests.keys()].filter((at) => inside(dir, at) && existsSync(join(repoDir, at, 'node_modules')));
      for (const at of installed) await symlink(join(repoDir, at, 'node_modules'), join(checkout, at, 'node_modules')).catch(() => {});
      // Never through one of those links: that would change the packages in the repo itself.
      const noPackages = isReactNative(dir) && !installed.length
        ? await installPackages({ config: { stateDir: tmp, agent: { env: [] }, proof: { buildMinutes: 15 } }, exec, activity: { log: async () => {} } }, { task: 'setup', dir: checkout })
        : undefined;
      const script = join(tmp, 'apps.gradle');
      await writeFile(script, `allprojects { p ->
  p.pluginManager.withPlugin('com.android.application') {
    def components = p.extensions.getByName('androidComponents')
    components.onVariants(components.selector().all()) { v ->
      println(['GRIDBUILD-APP', p.path, v.name, p.extensions.getByName('android').buildTypes.getByName(v.buildType).debuggable, v.applicationId.get()].join(' '))
    }
  }
}
`);
      const sdk = androidSdkDir(o.platform);
      const r = await exec('./gradlew', ['-q', '-I', script, '-Dorg.gradle.configuration-cache=false', '-Dorg.gradle.unsafe.configuration-cache=false', '-Dorg.gradle.configureondemand=false', 'help'], {
        cwd: join(checkout, dir), timeoutMs: 15 * 60_000, env: { ...agentEnv([], process.env, tmp), ...(sdk ? { ANDROID_HOME: sdk } : {}) }, cleanEnv: true,
      });
      const variants = [...r.stdout.matchAll(/^GRIDBUILD-APP (\S+) (\S+) (true|false) ([\w.]+)$/gm)].map(([, module, variant, debuggable, id]) => ({ module, variant, debuggable: debuggable === 'true', id }));
      const why = r.code === 0 ? '' : r.timedOut ? 'it took more than 15 minutes' : usefulEnd(r.stdout + r.stderr);
      return { variants, problem: variants.length ? undefined : [noPackages?.replace('; see packages.log', ''), why].filter(Boolean).join('\n') || undefined };
    } finally {
      await removeDetachedWorktree(exec, repoDir, checkout).catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  }

  const answers = new Map<string, Promise<Found>>();
  async function find(platform: Platform, mayRunGradle: boolean): Promise<Found> {
    const apps = expo.map((dir) => ({ name: dir === '.' ? 'Expo' : dir, run: `${dir === '.' ? '' : `cd ${quote(dir)} && `}${EXPO_RUN[platform]}` }));
    if (expo[0] === '.') return { apps };
    const other = await (platform === 'ios' ? xcodeApps() : mayRunGradle || !gradle.length ? gradleApps() : { apps: [], problem: 'Gradle was not run' });
    const found = [...apps, ...other.apps];
    return { apps: found, problem: other.problem ?? (!found.length && flutter.length ? 'Gridbuild has no command for Flutter apps yet' : undefined) };
  }
  return {
    has: {
      ios: !!expo.length || !!projects.length || existsSync(join(repoDir, 'ios')),
      android: !!expo.length || !!gradle.length || existsSync(join(repoDir, 'android')),
    },
    reactNative: !!expo.length || [...manifests.keys()].some(isReactNative),
    needsGradle: !!gradle.length,
    find(platform, mayRunGradle = false) {
      const key = platform === 'android' && mayRunGradle ? 'android, with Gradle' : platform;
      if (!answers.has(key)) answers.set(key, find(platform, mayRunGradle));
      return answers.get(key)!;
    },
  };
}
