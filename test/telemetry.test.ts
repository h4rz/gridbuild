import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main, type Usage } from '../src/cli.ts';
import { machineId, NOTICE, payload, sendUsage, telemetryEnabled } from '../src/telemetry.ts';

test('telemetry is on by default and off with the flag, GRIDBUILD_TELEMETRY=0, DO_NOT_TRACK or under node --test', () => {
  assert.equal(telemetryEnabled(false, {}), true);
  assert.equal(telemetryEnabled(true, {}), false);
  for (const v of ['0', 'false', 'off', 'NO']) assert.equal(telemetryEnabled(false, { GRIDBUILD_TELEMETRY: v }), false);
  assert.equal(telemetryEnabled(false, { GRIDBUILD_TELEMETRY: '1' }), true);
  assert.equal(telemetryEnabled(false, { DO_NOT_TRACK: '1' }), false);
  assert.equal(telemetryEnabled(false, { DO_NOT_TRACK: '0' }), true);
  assert.equal(telemetryEnabled(false, { NODE_TEST_CONTEXT: 'child-v8' }), false);
});

test('the machine id is random, kept, and made only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-tel-'));
  const first = machineId(dir);
  assert.equal(first.isNew, true);
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(machineId(dir), { id: first.id, isNew: false });
  assert.equal(readFileSync(join(dir, 'telemetry-id'), 'utf8').trim(), first.id);
});

test('the payload holds only fixed fields', () => {
  const p = payload({ command: 'once', exitCode: 0, dryRun: true, provider: 'codex', pr: true }, 'abc', '0.1.0');
  assert.deepEqual(Object.keys(p).sort(), ['arch', 'command', 'dryRun', 'exitCode', 'id', 'node', 'os', 'pr', 'provider', 'version']);
});

test('sendUsage posts the event and shows the notice the first time only', async () => {
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => { bodies.push(JSON.parse(data)); res.end(); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/t`;
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'gb-tel-'));
  try {
    const notices: string[] = [];
    await sendUsage({ command: 'doctor', exitCode: 1 }, '0.1.0', (t) => notices.push(t), url);
    await sendUsage({ command: 'doctor', exitCode: 0 }, '0.1.0', (t) => notices.push(t), url);
    assert.deepEqual(notices, [NOTICE]);
    assert.equal(bodies.length, 2);
    assert.equal((bodies[0] as Record<string, unknown>).command, 'doctor');
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    server.close();
  }
});

test('sendUsage never throws when the endpoint is unreachable', async () => {
  await sendUsage({ command: 'help', exitCode: 0 }, '0.1.0', () => {}, 'http://127.0.0.1:1/api/t');
});

test('main reports the command, never what the user typed', async () => {
  const usage: Usage = {};
  await main(['--help', '--no-telemetry'], usage);
  assert.deepEqual({ command: usage.command, off: usage.off }, { command: 'help', off: true });
  const typed: Usage = {};
  await main(['my-secret-repo-name'], typed);
  assert.equal(typed.command, 'unknown');
});
