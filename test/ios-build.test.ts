import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { iosSimulator } from '../src/devices/ios.ts';
import { fixtureRepo, gitAndFakes } from './fakes.ts';

test('ios: a build is only for the simulator\'s CPU type, unless the project asks for every one', async () => {
  const envFor = async (files: Record<string, string>) => iosSimulator({ exec: gitAndFakes() }).buildEnv!('UDID', await fixtureRepo({ 'package.json': '{}', ...files }));
  const file = (await envFor({ 'ios/App.xcodeproj/project.pbxproj': 'ONLY_ACTIVE_ARCH = YES;\n' })).XCODE_XCCONFIG_FILE;
  assert.match(readFileSync(file, 'utf8'), /^ONLY_ACTIVE_ARCH = YES$/m);
  assert.deepEqual(await envFor({ 'ios/App.xcodeproj/project.pbxproj': 'ONLY_ACTIVE_ARCH = NO;\n' }), {});
  assert.deepEqual(await envFor({ 'ios/Podfile': "config.build_settings['ONLY_ACTIVE_ARCH'] = 'NO'\n" }), {});
});
