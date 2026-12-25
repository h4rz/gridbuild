import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { androidEmulator } from '../src/devices/android.ts';
import { fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

/** An emulator whose CPU is `cpu`, and a repo to build on it. */
async function buildEnvFor(cpu: string, files: Record<string, string>) {
  const repo = await fixtureRepo({ 'package.json': '{}', ...files });
  const exec = gitAndFakes((_cmd, args) => (args.includes('ro.product.cpu.abi') ? { stdout: `${cpu}\r\n` } : undefined));
  return androidEmulator({ sdkDir: '/sdk', exec }).buildEnv!('emulator-5554', repo);
}
const only = (cpu: string) => ({ ORG_GRADLE_PROJECT_reactNativeArchitectures: cpu });
const FOUR = 'reactNativeArchitectures=armeabi-v7a,arm64-v8a,x86,x86_64\n';

test('android: a build makes native code only for the CPU type the emulator reports, on any machine', async () => {
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'android/gradle.properties': FOUR }), only('arm64-v8a'));
  assert.deepEqual(await buildEnvFor('x86_64', { 'apps/mobile/android/gradle.properties': FOUR }), only('x86_64'), 'an Intel or AMD Linux box, app in a subfolder');
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'app.json': '{"expo":{}}' }), only('arm64-v8a'), 'Expo writes android/ during the build');
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'build.sh': './gradlew assembleRelease -PreactNativeArchitectures=x86_64\n' }), only('arm64-v8a'), 'a script\'s own -P wins in Gradle, so it says nothing here');
  assert.deepEqual(await buildEnvFor('', {}), {}, 'an emulator that does not answer changes nothing');
  assert.deepEqual(await buildEnvFor('riscv64', {}), {}, 'nor does a CPU type React Native does not build');
  assert.deepEqual(await androidEmulator({ sdkDir: '/sdk', exec: gitAndFakes(() => ({ stdout: 'arm64-v8a\n' })) }).buildEnv!('emulator-5554', join(tempDir(), 'gone')), {}, 'nor a repo git can\'t read');
});

test('android: a project that leaves out the emulator\'s CPU type on purpose keeps its own list', async () => {
  assert.deepEqual(await buildEnvFor('x86_64', { 'android/gradle.properties': 'reactNativeArchitectures = armeabi-v7a,arm64-v8a\n' }), {});
  assert.deepEqual(await buildEnvFor('x86', { 'android/gradle.properties': 'reactNativeArchitectures=x86_64\n' }), {}, 'x86_64 is not x86');
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'app.json': '{"android":{"buildArchs":["armeabi-v7a"]}}' }), {}, 'Expo\'s own setting');
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'app.config.ts': 'buildArchs: [\n  "armeabi-v7a",\n],\n' }), {});
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'app.json': '{"android":{"buildArchs":["armeabi-v7a","arm64-v8a"]}}' }), only('arm64-v8a'));
  assert.deepEqual(await buildEnvFor('arm64-v8a', { 'android/gradle.properties': `# ${FOUR}` }), only('arm64-v8a'), 'a commented-out line');
});
