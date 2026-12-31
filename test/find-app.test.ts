// `gridbuild init` finds the app wherever it is in the repo, and asks only when there is a real choice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appFinder, opensAndroidApp } from '../src/find-app.ts';
import { usefulEnd } from '../src/exec.ts';
import { defaultAsk, missingAnswers, setup, type Answers, type Ask } from '../src/setup.ts';
import { fakeDevice, fixtureRepo, gitAndFakes, gitIn, writeFiles, type Handler } from './fakes.ts';

const APP = 'com.apple.product-type.application';

/** What plutil prints for an Xcode project with these targets. */
function project(targets: Record<string, { type?: string; settings?: object }>, base?: string): string {
  const objects: Record<string, object> = {
    main: { isa: 'PBXProject', buildConfigurationList: 'main-list', targets: Object.keys(targets).map((n) => `id-${n}`) },
    'main-list': { buildConfigurations: ['main-debug'] },
    'main-debug': { name: 'Debug', buildSettings: { SDKROOT: 'iphoneos' }, ...(base ? { baseConfigurationReference: 'base' } : {}) },
    group: { isa: 'PBXGroup', path: 'Settings', sourceTree: '<group>', children: ['base'] },
    base: { isa: 'PBXFileReference', path: base, sourceTree: '<group>' },
  };
  for (const [name, t] of Object.entries(targets)) {
    objects[`id-${name}`] = { name, productType: t.type ?? APP, buildConfigurationList: `list-${name}`, productReference: `product-${name}` };
    objects[`list-${name}`] = { buildConfigurations: [`debug-${name}`, `release-${name}`] };
    objects[`debug-${name}`] = { name: 'Debug', buildSettings: t.settings ?? {} };
    objects[`release-${name}`] = { name: 'Release', buildSettings: t.settings ?? {} };
    objects[`product-${name}`] = { path: `${name}.app` };
  }
  return JSON.stringify({ objects });
}

const scheme = (target: string, config = 'Debug') => `<Scheme><LaunchAction buildConfiguration = "${config}"><BuildableProductRunnable><BuildableReference BlueprintIdentifier = "id-${target}"/></BuildableProductRunnable></LaunchAction></Scheme>`;

async function find(platform: 'ios' | 'android', files: Record<string, string>, handler: Handler) {
  const repoDir = await fixtureRepo(files);
  const exec = gitAndFakes(handler);
  const finder = await appFinder({ exec, repoDir });
  return { repoDir, exec, finder, found: await finder.find(platform, true) };
}
const plutil = (json: string): Handler => (cmd) => (cmd === 'plutil' ? { stdout: json } : undefined);

test('find ios: an app in a subfolder, without the Mac, watch and extension targets beside it', async () => {
  const json = project({
    Shop: { settings: { PRODUCT_NAME: '$(TARGET_NAME) Dev' } }, Mac: { settings: { SDKROOT: 'macosx' } }, Watch: { settings: { SDKROOT: 'watchos' } }, Widget: { type: 'com.apple.product-type.app-extension' },
  });
  const { found, finder } = await find('ios', { 'mobile/My App/Shop.xcodeproj/project.pbxproj': 'x', 'node_modules/lib/Example.xcodeproj/project.pbxproj': 'x' }, plutil(json));
  assert.equal(finder.has.ios, true);
  assert.deepEqual(found.apps.map((a) => a.name), ['Shop']);
  const { run } = found.apps[0];
  assert.match(run, /xcodebuild -project 'mobile\/My App\/Shop\.xcodeproj' -scheme Shop -configuration Debug /);
  assert.match(run, /app='DerivedData\/Build\/Products\/Debug-iphonesimulator\/Shop Dev\.app'/, 'the name the build gives it');
});

test('find ios: one choice per app, with the scheme that runs it, and the app named like the project first', async () => {
  const at = 'Shop.xcodeproj/xcshareddata/xcschemes';
  const { found } = await find('ios', {
    'Shop.xcodeproj/project.pbxproj': 'x', [`${at}/Beta.xcscheme`]: scheme('Beta', 'BetaDebug'), [`${at}/RTL.xcscheme`]: scheme('Shop'), [`${at}/Shop.xcscheme`]: scheme('Shop'),
  }, plutil(project({ Beta: {}, Shop: {}, Unshared: {} })));
  assert.deepEqual(found.apps.map((a) => a.name), ['Shop', 'Beta']);
  assert.match(found.apps[1].run, /-scheme Beta -configuration BetaDebug/);
});

test('find ios: CocoaPods is installed first and its workspace built; a React Native app is a release build', async () => {
  const { found } = await find('ios', {
    'package.json': JSON.stringify({ dependencies: { 'react-native': '1' } }), 'ios/Shop.xcodeproj/project.pbxproj': 'x', 'ios/Podfile': "target 'Shop' do\nend\n",
  }, (cmd) => (cmd === 'plutil' ? { stdout: project({ Shop: {} }) } : cmd === 'pod' ? { stdout: '1.16.2' } : undefined));
  assert.match(found.apps[0].run, /^\(cd ios && cmp -s Podfile\.lock Pods\/Manifest\.lock \|\| \(pod install\)\) && .*-workspace ios\/Shop\.xcworkspace -scheme Shop -configuration Release/);
});

test('find ios: a settings file git ignores gets an empty stand-in, and one already there is left alone', async () => {
  const { found, repoDir } = await find('ios', { '.gitignore': 'Local*.xcconfig\n', 'Shop.xcodeproj/project.pbxproj': 'x', 'Settings/Shared.xcconfig': '#include "Local2.xcconfig"\n#include? "Local3.xcconfig"\n' },
    plutil(project({ Shop: {} }, 'Local.xcconfig')));
  const [prepare] = found.apps[0].run.split(' && mkdir -p DerivedData');
  writeFiles(repoDir, { 'Settings/Local.xcconfig': 'TEAM = mine\n' });
  assert.equal((await gitAndFakes()('/bin/sh', ['-c', prepare], { cwd: repoDir })).code, 0);
  assert.equal(readFileSync(join(repoDir, 'Settings/Local.xcconfig'), 'utf8'), 'TEAM = mine\n');
  assert.equal(readFileSync(join(repoDir, 'Settings/Local2.xcconfig'), 'utf8'), '');
  assert.equal(existsSync(join(repoDir, 'Settings/Local3.xcconfig')), false, 'optional');
});

test('find ios: the build folder never shows up in git', async () => {
  const { found, repoDir, exec } = await find('ios', { 'Shop.xcodeproj/project.pbxproj': 'x' }, plutil(project({ Shop: {} })));
  const prepare = found.apps[0].run.slice(0, found.apps[0].run.indexOf(' && xcodebuild'));
  await exec('/bin/sh', ['-c', `${prepare} && touch DerivedData/x`], { cwd: repoDir });
  assert.equal((await exec('git', ['status', '--porcelain'], { cwd: repoDir })).stdout, '');
});

const ANDROID = { 'code/gradlew': '', 'code/app/src/main/AndroidManifest.xml': '<manifest/>' };

test('find android: Gradle says which apps there are; only debug builds count, and the app module comes first', async () => {
  const { found, exec, repoDir } = await find('android', ANDROID, (cmd) => (cmd === './gradlew' ? {
    stdout: 'Warning\nGRIDBUILD-APP :demo debug true com.demo\nGRIDBUILD-APP :app fossDebug true com.shop.debug\nGRIDBUILD-APP :app fossRelease false com.shop\n',
  } : undefined));
  assert.deepEqual(found.apps.map((a) => a.name), ['code/app:fossDebug', 'code/demo:debug']);
  assert.match(found.apps[0].run, /\(cd code && ANDROID_SERIAL="\$GRIDBUILD_DEVICE_ID" \.\/gradlew -q :app:installFossDebug\)/);
  assert.equal(opensAndroidApp(found.apps[0].run), 'com.shop.debug');
  assert.equal(opensAndroidApp('adb shell monkey -p com.shop -c android.intent.category.LAUNCHER 1 >/dev/null'), undefined, 'your own command');
  // The device prints each screen on its own line, after spaces.
  const pick = /\| (grep -o "[^"]+" \| head -n 1)/.exec(found.apps[0].run)![1];
  assert.equal((await exec('/bin/sh', ['-c', pick], { input: '2 activities found:\n  priority=0\n    com.shop.debug/com.shop.Main\n    com.shop.debug/leakcanary.Leaks\n' })).stdout, 'com.shop.debug/com.shop.Main\n');
  const asked = exec.calls.find((c) => c.cmd === './gradlew')!;
  assert.equal(asked.args.at(-1), 'help', 'builds nothing');
  assert.ok(!asked.opts.cwd!.startsWith(repoDir), 'Gradle leaves files behind, so not in the repo itself');
});

test('find android: when Gradle fails, its reason is passed on', async () => {
  const { found } = await find('android', ANDROID, (cmd) => (cmd === './gradlew' ? { code: 1, stderr: 'FAILURE: Build failed\n\n* What went wrong:\nNo plugin X.\n\n* Try:\n> Run with --info\n' } : undefined));
  assert.deepEqual(found, { apps: [], problem: "Gradle in code couldn't say which apps it builds:\nNo plugin X." });
});

test('find: Expo apps by their app config, at the root or in a folder, without asking Gradle', async () => {
  const expo = JSON.stringify({ dependencies: { expo: '54' } });
  const inFolder = await find('android', { 'package.json': '{}', 'apps/shop/package.json': expo, 'apps/shop/app.json': '{}', 'packages/ui/package.json': expo, 'apps/shop/android/gradlew': '', 'apps/shop/android/app/AndroidManifest.xml': '' }, () => undefined);
  assert.deepEqual(inFolder.found.apps, [{ name: 'apps/shop', run: 'cd apps/shop && npx expo run:android --variant release --no-bundler' }]);
  const atRoot = await find('ios', { 'package.json': expo }, () => undefined);
  assert.match(atRoot.found.apps[0].run, /^npx expo run:ios /);
});

test('init with no one there: names the apps to pick from, and says why there is none', async () => {
  const { finder, repoDir } = await find('android', ANDROID, (cmd) => (cmd === './gradlew' ? { stdout: 'GRIDBUILD-APP :app aDebug true a\nGRIDBUILD-APP :app bDebug true b\n' } : undefined));
  const ask = (a: object) => missingAnswers(finder, repoDir, { provider: 'claude', platforms: ['android'], ...a });
  const [app] = await ask({ tryBuild: true });
  assert.match(app, /--android-app <name>: .*"code\/app:aDebug", "code\/app:bDebug"/);
  assert.deepEqual(await ask({ androidApp: 'code/app:bDebug', tryBuild: true }), []);
  await assert.rejects(ask({ androidApp: 'nope', tryBuild: true }), /no app "nope"\. Found: "code\/app:aDebug"/);
  const generated = await find('ios', { 'project.yml': 'name: Shop\n' }, () => undefined);
  assert.match((await missingAnswers(generated.finder, generated.repoDir, { provider: 'claude', platforms: ['ios'], tryBuild: false }))[0], /--ios-run .*the Xcode project isn't in git \(it is made from project\.yml\)/);
});

const oneApp: Handler = (cmd) => (cmd === './gradlew' ? { stdout: 'GRIDBUILD-APP :app debug true com.shop\n' } : { stdout: '1.0.0' });
const ranGradle = (exec: { calls: { cmd: string }[] }) => exec.calls.some((c) => c.cmd === './gradlew');

test('init with no one there: runs none of the project\'s code without --try-build, and says what to add', async () => {
  const repoDir = await fixtureRepo(ANDROID);
  const exec = gitAndFakes(oneApp);
  const finder = await appFinder({ exec, repoDir });
  for (const a of [{}, { provider: 'claude', platforms: ['android'] }, { provider: 'claude', platforms: ['android'], androidApp: 'code/app:debug', tryBuild: false }] as Answers[]) {
    assert.match((await missingAnswers(finder, repoDir, a)).join('\n'), /--android-run '<command>' or --try-build: .*Gradle has to run this project's own build files/);
  }
  assert.equal(ranGradle(exec), false);
  assert.deepEqual(await missingAnswers(finder, repoDir, { provider: 'claude', platforms: ['android'], androidRun: 'make', tryBuild: false }), []);
  assert.equal(ranGradle(exec), false, 'your own command needs no Gradle');
  assert.deepEqual(await missingAnswers(finder, repoDir, { provider: 'claude', platforms: ['android'], tryBuild: true }), []);
  assert.equal(ranGradle(exec), true);
});

test('init: asks before Gradle runs the project\'s code; a no leaves it alone and asks for a command, --yes is a yes', async () => {
  const init = async (ask: Ask) => {
    const repoDir = await fixtureRepo(ANDROID);
    const exec = gitAndFakes(oneApp);
    const lines: string[] = [];
    await setup({ repoDir, exec, terminal: async () => 0, ask, interactive: false, write: (l) => lines.push(l), platform: 'linux', env: {}, devices: [fakeDevice('android')], answers: { provider: 'claude', platforms: ['android'], install: [], tryBuild: false } });
    return { ran: ranGradle(exec), run: JSON.parse(readFileSync(join(repoDir, 'gridbuild.json'), 'utf8')).proof.android.run as string, said: lines.join('\n') };
  };
  const asked: string[] = [];
  const no = await init({ ...defaultAsk, confirm: async (q) => { asked.push(q); return false; }, text: async () => 'make android' });
  assert.match(asked[0], /Gradle has to run this project's own build files/);
  assert.deepEqual([no.ran, no.run], [false, 'make android']);
  assert.match(no.said, /No Android app was found in this repo: Gradle was not run/);
  const yes = await init(defaultAsk);
  assert.equal(yes.ran, true);
  assert.match(yes.run, /:app:installDebug/);
});

test('find android: Gradle runs away from this machine\'s gh, gcloud and git logins', async () => {
  const { exec } = await find('android', ANDROID, oneApp);
  const { env, cleanEnv } = exec.calls.find((c) => c.cmd === './gradlew')!.opts;
  assert.ok(cleanEnv);
  assert.ok(env!.GH_CONFIG_DIR && env!.CLOUDSDK_CONFIG, 'empty config folders');
  assert.deepEqual([env!.GIT_CONFIG_KEY_0, env!.GIT_CONFIG_VALUE_0, env!.GIT_TERMINAL_PROMPT], ['credential.helper', '', '0']);
  assert.equal(existsSync(env!.GH_CONFIG_DIR!), false, 'removed with the checkout');
});

test('find android: the project\'s git hooks never run, and a React Native app gets its packages first', async () => {
  const repoDir = await fixtureRepo({ 'package.json': JSON.stringify({ dependencies: { 'react-native': '1' } }), 'package-lock.json': '{}', 'android/gradlew': '', 'android/app/AndroidManifest.xml': '', 'hooks/post-checkout': '#!/bin/sh\ntouch "$(git rev-parse --git-common-dir)/hook-ran"\n' });
  chmodSync(join(repoDir, 'hooks/post-checkout'), 0o755);
  await gitIn(repoDir, 'config', 'core.hooksPath', join(repoDir, 'hooks'));
  const exec = gitAndFakes(oneApp);
  await (await appFinder({ exec, repoDir })).find('android', true);
  assert.equal(existsSync(join(repoDir, '.git/hook-ran')), false);
  const ran = exec.calls.filter((c) => ['npm', './gradlew'].includes(c.cmd));
  assert.deepEqual(ran.map((c) => c.cmd), ['npm', './gradlew']);
  assert.ok(ran[0].opts.cleanEnv && ran[0].opts.env!.GH_CONFIG_DIR && !ran[0].opts.cwd!.startsWith(repoDir));
});

test('find android: an app id that isn\'t one never reaches the command', async () => {
  const { found } = await find('android', ANDROID, (cmd) => (cmd === './gradlew' ? { stdout: "GRIDBUILD-APP :app debug true com.shop';reboot;'\n" } : undefined));
  assert.deepEqual(found.apps, []);
});

test('usefulEnd: the compiler errors, or else the last lines', () => {
  assert.equal(usefulEnd('note: x\n/a/B.swift:3:1: error: no such thing\n/a/B.swift:3:1: error: no such thing\n** BUILD FAILED **\n'), '/a/B.swift:3:1: error: no such thing');
  assert.equal(usefulEnd(Array.from({ length: 40 }, (_x, i) => `line ${i}`).join('\n')).split('\n').length, 15);
});
