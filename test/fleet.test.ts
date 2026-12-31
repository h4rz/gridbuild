// ~/.gridbuild/config.json: what is read back is what was written, and nothing in it can turn into a command's option.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseFleet, readFleet, writeFleet, type Fleet } from '../src/fleet.ts';
import { tempDir } from './fakes.ts';

test('fleet: empty without a file, and read back as written', async () => {
  const file = join(tempDir(), 'new', 'config.json');
  assert.deepEqual((await readFleet(file)).machines, []);
  const fleet: Fleet = {
    machines: [{ name: 'laptop' }, { name: 'studio', ssh: 'ssh://me@studio.example.ts.net:2222' }], thisMachine: 'laptop', inCharge: 'studio', inChargeAt: 'me@studio.example.ts.net', repos: ['octo/shop'], agent: 'claude',
    models: { plan: 'big', write: 'fast' }, limits: { perTaskUsd: 5, perMonthUsd: 100 },
  };
  await writeFleet(fleet, file);
  assert.deepEqual(await readFleet(file), fleet);
});

test('fleet: refuses what is unsafe or unclear, and then writes nothing', async () => {
  const studio = { name: 'studio', ssh: 'studio' };
  for (const [raw, why] of [
    [{ machines: [{ name: 'studio', ssh: '-oProxyCommand=evil' }] }, /"machines\[0\]\.ssh" must be a host/],
    [{ machines: [{ name: 'studio', ssh: 'studio; reboot' }] }, /"machines\[0\]\.ssh" must be a host/],
    [{ machines: [{ name: '../studio', ssh: 'studio' }] }, /"machines\[0\]\.name" must be letters/],
    [{ machines: [studio, { name: 'Studio', ssh: 'other' }] }, /two machines are named "Studio"/],
    [{ machines: [studio], inCharge: 'laptop' }, /"inCharge" must be the name of one of the machines/],
    [{ machines: [{ name: 'studio', ssh: 'ssh://-oProxyCommand=evil' }] }, /"machines\[0\]\.ssh" must be a host/],
    [{ repos: ['shop'] }, /"repos" takes "owner\/name"/],
    [{ machines: [studio], githubToken: 'x' }, /must not hold secrets \(githubToken\)/],
  ] as [object, RegExp][]) assert.throws(() => parseFleet(raw), why);
  const file = join(tempDir(), 'config.json');
  await assert.rejects(writeFleet({ machines: [studio], inCharge: 'laptop', repos: [], models: {}, limits: {} }, file));
  assert.equal(existsSync(file), false);
});
