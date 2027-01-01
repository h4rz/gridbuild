// One Gridbuild job at a time on a machine, whatever project it is for, and only with room for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../src/config.ts';
import { androidEmulator } from '../src/devices/android.ts';
import { run, type Proc } from '../src/exec.ts';
import { devicesInUse, freeRoom, JobCantStart, lockMachine, roomProblem, startJob, type JobOptions } from '../src/job.ts';
import { fakeDevice, fakeExec, fixtureRepo, tempDir } from './fakes.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const GB = 1024 ** 3;
const plenty = async () => ({ memory: 100 * GB, disks: [{ path: '/', free: 500 * GB }] });

/** Another process, holding the machine until it is killed. */
async function holder(dir: string, job: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { lockMachine } = await import(${JSON.stringify(new URL('../src/job.ts', import.meta.url).href)});
    await lockMachine(${JSON.stringify(job)}, { dir: ${JSON.stringify(dir)} });
    console.log('ready');
    setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = new Promise((r) => child.once('exit', r));
  await new Promise((r) => child.stdout.once('data', r));
  return { pid: child.pid!, async kill() { child.kill('SIGKILL'); await gone; } };
}

test('one job: a second project is refused with what holds the machine, and gets it once that process is killed', async () => {
  const dir = join(homedir(), '.gridbuild', 'running');
  const state = tempDir();
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ stateDir: state, agent: { command: '/usr/bin/false', args: [] } }) });
  writeFileSync(join(state, 'task.md'), '# Task\n');
  const once = () => run(process.execPath, [CLI, 'once', join(state, 'task.md'), '--dry-run', '--repo', repo], { timeoutMs: 60_000 });
  const other = await holder(dir, '`gridbuild once 42` in /code/other-app');
  try {
    const refused = await once();
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, new RegExp(`already running a Gridbuild job: \`gridbuild once 42\` in /code/other-app \\(PID ${other.pid}, since `));
    assert.doesNotMatch(refused.stderr, /task\.claimed/);
    const check = await run(process.execPath, [CLI, 'check', 'main', '--json', '--repo', repo], { timeoutMs: 60_000 });
    assert.equal(check.code, 2);
    assert.match(JSON.parse(check.stdout).reason, /gridbuild once 42/);
  } finally {
    await other.kill();
  }
  assert.match((await once()).stderr, /task\.claimed/, 'nobody had to clean up');
  assert.deepEqual(readdirSync(dir), []);
});

test('one job: of many that start at once, never two run', async () => {
  const dir = tempDir();
  let running = 0;
  let ran = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    try {
      const lock = await lockMachine('x', { dir, exec: fakeExec(() => ({ code: 1 })) });
      assert.equal(++running, 1);
      ran++;
      await new Promise((r) => setTimeout(r, 20));
      running--;
      lock.release();
    } catch (err) {
      assert.ok(err instanceof JobCantStart, String(err));
    }
  }));
  assert.ok(ran >= 1);
  assert.deepEqual(readdirSync(dir), []);
});

test('one job: a lock is stale when its PID now belongs to another program, or its file is damaged', async () => {
  const dir = tempDir();
  const left = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const h = { job: 'old', pid: process.ppid, since: new Date().toISOString() };
  left('1-a.json', JSON.stringify({ ...h, command: 'node gridbuild watch, before the restart' }));
  left('2-b.json', '');
  left('3-c.json', JSON.stringify({ ...h, pid: process.pid }));
  (await lockMachine('new', { dir })).release();
  assert.deepEqual(readdirSync(dir), []);
  // When `ps` can't tell, a running process keeps it.
  left('1-a.json', JSON.stringify({ ...h, command: 'node gridbuild watch' }));
  await assert.rejects(lockMachine('new', { dir, exec: fakeExec(() => ({ code: 1 })) }), JobCantStart);
});

test('room: says what is missing for the platforms it films, and nothing when the machine can\'t tell', () => {
  const room = (memory: number, disk: number) => ({ memory: memory * GB, disks: [{ path: '/state', free: 900 * GB }, { path: '/home', free: disk * GB }] });
  assert.equal(roomProblem(room(4, 12), 2), undefined);
  assert.equal(roomProblem(room(1, 2), 0), undefined);
  assert.equal(roomProblem(room(3.9, 12), 2), 'Not enough room to start a job: 3 GB of memory is free and it needs 4 GB (close some apps).');
  assert.equal(roomProblem(room(0.5, 6), 1), 'Not enough room to start a job: less than 1 GB of memory is free and it needs 2 GB (close some apps), and 6 GB of disk space is free for /home and it needs 7 GB (delete something).');
  assert.equal(roomProblem({ disks: [] }, 2), undefined);
});

test('room: reads this machine, on a Mac and on Linux', async () => {
  const mac = await freeRoom([tempDir(), '/no/such/folder'], fakeExec((cmd) => (cmd === 'sysctl' ? { stdout: '50\n' } : undefined)), 'darwin');
  assert.ok(mac.memory! > 0);
  assert.equal(mac.disks.length, 1);
  assert.ok(mac.disks[0].free > 0);
  assert.equal((await freeRoom([], fakeExec(() => ({ code: 1 })), 'darwin')).memory, undefined);
  const linuxExec = fakeExec(() => undefined);
  assert.ok((await freeRoom([], linuxExec, 'linux')).memory! > 0);
  assert.equal(linuxExec.calls.length, 0);
});

test('a job: no room gives the machine back; a Mac stays awake until the job ends, then the devices go before the lock', async () => {
  const dir = tempDir();
  const stateDir = tempDir();
  const config = parseConfig({ stateDir, proof: { ios: { run: 'true' }, android: { run: 'true' } } }, '/repo');
  const events: string[] = [];
  const device = { ...fakeDevice('ios'), async release() { events.push(`device released, ${readdirSync(dir).length} lock`); } };
  const start = (cmd: string, args: string[]): Proc => {
    events.push([cmd, ...args].join(' '));
    const result = { code: 0, stdout: '', stderr: '', timedOut: false };
    return { output: () => '', done: Promise.resolve(result), stop: async () => { events.push('sleep allowed'); return result; } };
  };
  const o: JobOptions = { job: 'x', config, devices: [device, { ...fakeDevice('android'), unsupported: 'no' }], dir, exec: fakeExec(() => ({ code: 1 })), start, room: plenty };

  // Only iOS is filmed here, so it needs 2 GB.
  await assert.rejects(startJob({ ...o, room: async () => ({ memory: GB, disks: [] }) }), /1 GB of memory is free and it needs 2 GB/);
  assert.deepEqual([events, readdirSync(dir)], [[], []]);

  await (await startJob({ ...o, platform: 'darwin' })).release();
  assert.ok(devicesInUse.has(device), 'Ctrl-C shuts it down too');
  assert.deepEqual(events.splice(0), [`caffeinate -i -s -w ${process.pid}`, 'device released, 1 lock', 'sleep allowed']);
  assert.deepEqual(readdirSync(dir), []);
  await (await startJob({ ...o, platform: 'linux' })).release();
  assert.deepEqual(events.splice(0), ['device released, 1 lock']);

  // Ctrl-C: builds are still being stopped, so the machine is kept until the process is gone.
  const stop = new AbortController();
  const job = await startJob({ ...o, platform: 'linux', signal: stop.signal });
  stop.abort();
  await job.release();
  assert.equal(readdirSync(dir).length, 1);
});

test('android: an emulator Gridbuild started is stopped also when a later step used another one', async () => {
  let up: string[] = [];
  let quit!: () => void;
  const killed: string[] = [];
  const exec = fakeExec((_cmd, args) => {
    if (args[0] === '-list-avds') return { stdout: 'Pixel_9\n' };
    if (args[0] === 'devices') return { stdout: `List of devices attached\n${up.map((s) => `${s}\tdevice\n`).join('')}` };
    if (args.slice(2).join(' ') === 'emu avd name') return { stdout: 'Pixel_9\r\nOK\r\n' };
    if (args.includes('getprop')) return { stdout: '1\n' };
    if (args.includes('kill')) killed.push(args[1]);
    return {};
  });
  const start = (): Proc => {
    up = ['emulator-5556'];
    const result = { code: 0, stdout: '', stderr: '', timedOut: false };
    return { output: () => '', done: new Promise((r) => { quit = () => r(result); }), stop: async () => result };
  };
  const android = androidEmulator({ platform: 'darwin', sdkDir: '/sdk', bootPollMs: 1, exec, start });
  assert.equal(await android.prepare(), 'emulator-5556');
  up = ['emulator-5554', 'emulator-5556'];
  assert.equal(await android.prepare(), 'emulator-5554');
  await android.release!();
  assert.deepEqual(killed, ['emulator-5556']);

  // It quit, and someone else's emulator got its serial.
  up = [];
  killed.length = 0;
  await android.prepare();
  quit();
  await new Promise((r) => setTimeout(r, 1));
  await android.release!();
  assert.deepEqual(killed, []);
});

test('android: an emulator Gridbuild started is stopped when the job ends, and one that was running is not', async () => {
  // `quits`: one was open but slow to answer, so the one Gridbuild started gave up at once.
  for (const o of [{ already: false }, { already: true }, { already: false, quits: true }]) {
    let up = o.already;
    const events: string[] = [];
    const exec = fakeExec((_cmd, args) => {
      if (args[0] === '-list-avds') return { stdout: 'Pixel_9\n' };
      if (args[0] === 'devices') return { stdout: `List of devices attached\n${up ? 'emulator-5554\tdevice\n' : ''}` };
      if (args.slice(2).join(' ') === 'emu avd name') return { stdout: 'Pixel_9\r\nOK\r\n' };
      if (args.includes('getprop')) return { stdout: '1\n' };
      if (args.includes('kill')) events.push('asked to quit');
      return {};
    });
    const start = (): Proc => {
      up = true;
      const result = { code: 0, stdout: '', stderr: '', timedOut: false };
      return { output: () => '', done: o.quits ? Promise.resolve(result) : new Promise(() => {}), stop: async () => { events.push('gone'); return result; } };
    };
    const android = androidEmulator({ platform: 'darwin', sdkDir: '/sdk', bootPollMs: 1, exec, start });
    await android.prepare();
    await android.prepare(); // each step prepares it again
    await android.release!();
    await android.release!();
    assert.deepEqual(events, o.already || o.quits ? [] : ['asked to quit', 'gone']);
  }
});
