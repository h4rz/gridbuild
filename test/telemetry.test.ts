import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main, type Usage } from '../src/cli.ts';
import { machineId, NOTICE, payload, saveAnswer, savedAnswer, sendUsage, TELEMETRY_URL, telemetryEnabled } from '../src/telemetry.ts';

async function until(done: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    assert.ok(Date.now() < deadline, 'timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Runs the real `gridbuild` on a machine whose saved answer is `answer`, against a local server. A preload in every Node process
 * sends the real address to that server, refuses any other, and logs what each process was given.
 */
async function gridbuild(args: string[], env: Record<string, string>, onRequest: (body: string, res: ServerResponse) => void, answer = '') {
  const dir = mkdtempSync(join(tmpdir(), 'gb-tel-'));
  mkdirSync(join(dir, 'gridbuild'));
  if (answer) writeFileSync(join(dir, 'gridbuild', 'telemetry'), answer);
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => onRequest(data, res));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const preload = join(dir, 'preload.mjs');
  const log = join(dir, 'log.jsonl');
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
const log = (e) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, ...e }) + '\\n');
log({ started: process.argv.slice(1), env: Object.keys(process.env) });
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (url !== ${JSON.stringify(TELEMETRY_URL)}) throw new Error('not the usage address');
  try { await real('http://127.0.0.1:${(server.address() as { port: number }).port}/', init); log({ sent: true }); }
  catch (e) { log({ sent: false }); throw e; }
};
`);
  const { NODE_TEST_CONTEXT: _, GRIDBUILD_TELEMETRY: _g, DO_NOT_TRACK: _d, ...clean } = process.env;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args], {
    env: { ...clean, NODE_OPTIONS: `--import=${pathToFileURL(preload)}`, XDG_CONFIG_HOME: dir, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const code = await new Promise<number | null>((r) => child.on('close', r));
  const events = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { pid: number; started?: string[]; env?: string[]; sent?: boolean });
  return { code, stderr, events, hasId: existsSync(join(dir, 'gridbuild', 'telemetry-id')), close: () => { server.closeAllConnections(); server.close(); } };
}

test('usage counts are on until someone says no, and the flag, GRIDBUILD_TELEMETRY=0, DO_NOT_TRACK and node --test still win', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'gb-tel-')), 'gridbuild');
  assert.deepEqual([savedAnswer(dir), telemetryEnabled(false, {}, dir)], [undefined, true]);
  saveAnswer(false, dir);
  assert.equal(telemetryEnabled(false, { GRIDBUILD_TELEMETRY: '1' }, dir), false, 'a saved no wins');
  assert.deepEqual([savedAnswer(dir), telemetryEnabled(false, {}, dir)], [false, false]);
  saveAnswer(true, dir);
  assert.deepEqual([savedAnswer(dir), telemetryEnabled(false, {}, dir)], [true, true]);
  assert.equal(telemetryEnabled(true, {}, dir), false);
  for (const v of ['0', 'false', 'off', 'NO']) assert.equal(telemetryEnabled(false, { GRIDBUILD_TELEMETRY: v }, dir), false);
  assert.equal(telemetryEnabled(false, { DO_NOT_TRACK: '1' }, dir), false);
  assert.equal(telemetryEnabled(false, { DO_NOT_TRACK: '0' }, dir), true);
  assert.equal(telemetryEnabled(false, { NODE_TEST_CONTEXT: 'child-v8' }, dir), false);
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
    sendUsage({ command: 'doctor', exitCode: 1 }, '0.1.0', (t) => notices.push(t), url);
    await until(() => bodies.length === 1);
    sendUsage({ command: 'doctor', exitCode: 0 }, '0.1.0', (t) => notices.push(t), url);
    await until(() => bodies.length === 2);
    assert.deepEqual(notices, [NOTICE]);
    assert.equal((bodies[0] as Record<string, unknown>).command, 'doctor');
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    server.close();
  }
});

test('sendUsage never throws when the endpoint is unreachable', async () => {
  sendUsage({ command: 'help', exitCode: 0 }, '0.1.0', () => {}, 'http://127.0.0.1:1/api/t');
});

test('main reports the command, never what the user typed', async () => {
  const usage: Usage = {};
  await main(['--help', '--no-telemetry'], usage);
  assert.deepEqual({ command: usage.command, off: usage.off }, { command: 'help', off: true });
  const typed: Usage = {};
  await main(['my-secret-repo-name'], typed);
  assert.equal(typed.command, 'unknown');
});

test('a command ends before the server answers, and the count still arrives', async () => {
  const held: ServerResponse[] = [];
  const bodies: string[] = [];
  const r = await gridbuild(['--help'], { ANTHROPIC_API_KEY: 'sk-ant-secret' }, (body, res) => { bodies.push(body); held.push(res); });
  try {
    // The server answers only now, after the command has ended.
    await until(() => held.length === 1);
    held[0].end();
    await until(() => r.events().some((e) => e.sent !== undefined));
    assert.equal(r.events().find((e) => e.sent !== undefined)?.sent, true);
    assert.equal(r.code, 0);
    assert.equal(r.stderr.trim(), NOTICE);
    const body = JSON.parse(bodies[0]);
    assert.deepEqual(Object.keys(body).sort(), ['arch', 'command', 'dryRun', 'exitCode', 'id', 'node', 'os', 'version']);
    assert.deepEqual([body.command, body.exitCode], ['help', 0]);
    // The sender's arguments hold only the address, and it gets none of the machine's credentials.
    const sender = r.events().filter((e) => e.started)[1];
    assert.deepEqual(sender.started?.slice(1), [TELEMETRY_URL]);
    assert.ok(!sender.env?.includes('ANTHROPIC_API_KEY'));
  } finally {
    r.close();
  }
});

test('the sender stops by itself when the server never answers', async () => {
  const r = await gridbuild(['--help'], {}, () => {});
  try {
    await until(() => r.events().filter((e) => e.started).length === 2);
    const { pid } = r.events().filter((e) => e.started)[1];
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  } finally {
    r.close();
  }
});

test('with telemetry off, nothing is started, sent or kept', async () => {
  for (const [args, env, answer] of [[['--help'], {}, 'no'], [['--help', '--no-telemetry'], {}], [['--help'], { GRIDBUILD_TELEMETRY: '0' }], [['--help'], { DO_NOT_TRACK: '1' }], [['--help'], { NODE_TEST_CONTEXT: 'child-v8' }]] as [string[], Record<string, string>, string?][]) {
    let requests = 0;
    const r = await gridbuild(args, env, () => { requests++; }, answer);
    r.close();
    assert.equal(r.events().length, 1);
    assert.deepEqual([requests, r.hasId, r.stderr], [0, false, '']);
  }
});
