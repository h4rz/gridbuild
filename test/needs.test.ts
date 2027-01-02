// "Gridbuild needs you": the page on this Mac, its link, and its alert. Every key is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { dropKeys, keepKeys, keyTimes, notTried, readiness, savedKeys, tried } from '../src/app-keys.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { defaultStateDir } from '../src/config.ts';
import { readFleet, writeFleet } from '../src/fleet.ts';
import { status, tryKeyOf } from '../src/cli.ts';
import { dueAlerts, openLink, showAlert } from '../src/needs/alert.ts';
import { rememberProject } from '../src/limits.ts';
import { endedSignIn, jobNeeds, resumeJobs, type Need } from '../src/needs/jobs.ts';
import { needsActions, watchNeeds } from '../src/needs/needs.ts';
import { PAGE } from '../src/needs/page.ts';
import { serveNeeds } from '../src/needs/server.ts';
import { fileActivity } from '../src/activity.ts';
import { fileQueue } from '../src/queue.ts';
import { writeState } from '../src/state-file.ts';
import { fakeExec, gitIn, tempDir } from './fakes.ts';
import { pretendMac } from './pretend-mac.ts';

Object.defineProperty(process, 'platform', { value: 'darwin' });
const KEY = 'EXPO_PUBLIC_PURCHASES_KEY';
const GOOD = 'made-up-page-key';

/** As any program can, with any headers: a browser wouldn't let a page set Host or Origin. */
function call(link: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ code: number; text: string; headers: Record<string, unknown> }> {
  const url = new URL(path, link);
  return new Promise((done, fail) => {
    const r = request({ host: url.hostname, port: url.port, path, method: o.method ?? 'POST', headers: { host: url.host, origin: url.origin, 'content-type': 'application/json', ...o.headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c) => { text += c; }).on('end', () => done({ code: res.statusCode!, text, headers: res.headers }));
    });
    r.on('error', fail);
    r.end(o.body ?? '{}');
  });
}
const tokenOf = (link: string) => new URL(link).hash.slice(1);
const open = async (link: string) => JSON.parse((await call(link, '/api/open', { body: JSON.stringify({ token: tokenOf(link) }) })).text).session as string;

test('needs you: a link works once and runs out, and only this page\'s own requests are answered', async () => {
  let now = Date.now();
  const done: string[] = [];
  const page = await serveNeeds({ list: async () => ({ ok: 1 }), skip: async () => { done.push('skip'); } }, { now: () => now });
  try {
    const link = page.link();
    assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/#[\w-]{43}$/);
    const html = await call(link, '/', { method: 'GET' });
    assert.equal(html.code, 200);
    assert.match(String(html.headers['content-security-policy']), /default-src 'none'; script-src 'sha256-[^']+'; .*frame-ancestors 'none'/);
    assert.equal(html.headers['set-cookie'], undefined);

    const session = await open(link);
    assert.match(session, /^[\w-]{43}$/);
    assert.equal(await open(link), undefined, 'a used link is over');
    const late = page.link();
    now += 11 * 60_000;
    assert.equal(await open(late), undefined, 'and so is an old one');

    const mine = { 'x-gridbuild': session };
    assert.equal((await call(link, '/api/list', { headers: mine })).code, 200);
    const host = new URL(link).host;
    const refused: [string, Parameters<typeof call>[2]][] = [
      ['no session', {}], ['a made-up session', { headers: { 'x-gridbuild': 'x'.repeat(43) } }],
      ['another website', { headers: { ...mine, origin: 'https://evil.example' } }], ['a page of no site', { headers: { ...mine, origin: 'null' } }],
      ['another program\'s page on this Mac', { headers: { ...mine, origin: 'http://127.0.0.1:3000' } }],
      ['a name pointed at this Mac', { headers: { ...mine, host: `evil.example:${host.split(':')[1]}`, origin: `http://evil.example:${host.split(':')[1]}` } }],
      ['localhost', { headers: { ...mine, host: `localhost:${host.split(':')[1]}` } }],
      ['what the browser calls another site', { headers: { ...mine, 'sec-fetch-site': 'cross-site' } }],
      ['a form', { headers: { ...mine, 'content-type': 'application/x-www-form-urlencoded' } }], ['a link', { method: 'GET', headers: mine }],
      ['too much', { headers: mine, body: JSON.stringify({ x: 'x'.repeat(70_000) }) }],
    ];
    for (const [who, o] of refused) assert.ok([400, 401, 403].includes((await call(link, '/api/skip', o)).code), who);
    for (const path of ['/api/constructor', '/api/toString', '/api/nope', '/../etc', '/x']) assert.equal((await call(link, path, { headers: mine })).code, 404, path);
    assert.deepEqual(done, []);
    now += 13 * 3600_000;
    assert.equal((await call(link, '/api/list', { headers: mine })).code, 401, 'a session ends too');
  } finally { await page.close(); }
});

/** A project with one job that needs a key and one with a plan. */
async function project(ssh: (args: string[], input: string) => object | Promise<object> = () => ({})) {
  process.env.HOME = tempDir('gridbuild-home-');
  const stateDir = defaultStateDir('github.com/octo/pocket-budget');
  const config = parseConfig({ stateDir }, tempDir());
  const queue = fileQueue(stateDir);
  await queue.add({ id: 'github-42', source: 'github', ref: '42', title: 'Secret title', body: '' });
  await queue.add({ id: 'github-38', source: 'github', ref: '38', title: 'Big', body: '', url: 'https://github.com/octo/pocket-budget/issues/38' });
  await queue.claim('github-42');
  await queue.awaitKey('github-42', { repo: 'octo/pocket-budget', repoDir: config.repoDir, name: KEY, why: 'The upgrade screen can\'t load.', wrong: false });
  await queue.claim('github-38');
  await queue.awaitPlanApproval('github-38', 'a plan');
  await writeState(join(stateDir, 'runs/github-38/progress.json'), { plan: { plan: '1. Do <b>it</b>.', estimatedLines: 340 } });
  const mac = pretendMac();
  const exec = fakeExec((cmd, args, o) => (cmd === 'ssh' ? ssh(args, o.input ?? '') : mac.handle(cmd, args, o.input)));
  const poked: string[] = [];
  const tries: (() => void)[] = [];
  const actions = needsActions({ exec, config, poke: (n) => { poked.push(n.kind); return new Promise<void>((done) => { tries.push(done); }); } });
  const list = async () => (await actions.list({})) as { needs: Need[]; goesTo: Record<string, string[]>; running: number };
  const d = { queue, activity: fileActivity(stateDir), config };
  return { stateDir, queue, exec, actions, list, poked, tries, d, config, mac };
}

test('needs you: paste, save, a live check, and a clear word when the key is wrong', async () => {
  const t = await project();
  const { needs, goesTo } = await t.list();
  assert.deepEqual(needs.map((n) => [n.kind, n.job, n.where]), [['key', 'Job 42', 'Pocket Budget'], ['plan', 'Job 38', 'Pocket Budget']]);
  const { id } = needs[0];
  assert.deepEqual(goesTo[id], ['this Mac']);
  await assert.rejects(async () => t.actions.save({ id, value: 'abc' }), (e: Error) => /too short/.test(e.message) && !e.message.includes('abc'));
  await assert.rejects(async () => t.actions.save({ id, value: '-----BEGIN PRIVATE KEY-----' }), /signing/);
  await assert.rejects(async () => t.actions.save({ id: 'other', value: GOOD }), /settled already/);
  assert.deepEqual(savedKeys('octo/pocket-budget'), []);

  await new Promise((r) => setTimeout(r, 5));
  await t.actions.save({ id, value: ` ${GOOD}\n` });
  assert.deepEqual([savedKeys('octo/pocket-budget'), t.poked], [[KEY], ['key']]);
  const job = async () => (await t.actions.job({ id })) as { steps: { state: string; text: string }[]; job: string; next: string; wrong?: string };
  assert.deepEqual((await job()).steps.map((s) => [s.state, s.text]), [['ok', 'Saved on this Mac'], ['wait', 'Opening app on this Mac']]);
  await resumeJobs(t.d);
  assert.equal((await t.queue.list())[0].state, 'needs-key', 'not before the app was seen open with it');

  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'), 'it closed');
  assert.match((await job()).wrong!, /didn't open with it: it closed/);
  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'));
  assert.equal(readiness('octo/pocket-budget').state, 'ready');
  await resumeJobs(t.d);
  await t.queue.claim('github-42');
  assert.match((await job()).job, /Job 42 is running again/);
  // Going on without another key: the app didn't open, so the page doesn't say it did.
  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'), 'it stopped for another key', { name: 'EXPO_PUBLIC_MAPS_KEY', wrong: false });
  assert.deepEqual((await job()).steps.map((s) => [s.state, s.text]), [['ok', 'Saved on this Mac'], ['no', 'App didn\'t open on this Mac']]);
  await t.queue.awaitKey('github-42', { repo: 'octo/pocket-budget', repoDir: '/', name: KEY, why: 'It says "Invalid API key".', wrong: true });
  assert.equal((await job()).wrong, 'It says "Invalid API key".');
  // Removed while it was tried: then nothing opened with it.
  await t.queue.keySettled('github-42', true);
  await dropKeys(t.exec, 'octo/pocket-budget');
  assert.deepEqual((await job()).steps.map((s) => [s.state, s.text]), [['no', 'Not saved on this Mac'], ['no', 'App wasn\'t opened on this Mac']]);
  const files = ['queue.json', 'activity.jsonl'].map((f) => readFileSync(join(t.stateDir, f), 'utf8')).join();
  assert.ok(!files.includes(GOOD) && !JSON.stringify(await t.list()).includes(GOOD));
});

test('needs you: another machine gets a key only when you ticked it', async () => {
  const t = await project();
  await writeFleet({ machines: [{ name: 'mini', ssh: 'me@mini.example' }, { name: 'studio', ssh: 'me@studio.example' }], thisMachine: 'mini', inCharge: 'mini', repos: ['octo/pocket-budget'], models: {}, limits: {} });
  const { needs, goesTo } = await t.list();
  const { id } = needs[0];
  assert.deepEqual(goesTo[id], ['mini', 'studio']);
  const steps = async () => ((await t.actions.job({ id })) as { steps: { text: string }[] }).steps.map((s) => s.text).join();
  await t.actions.save({ id, value: GOOD });
  assert.doesNotMatch(await steps(), /studio/);
  await t.actions.save({ id, value: GOOD, machines: ['studio', 'nowhere'] });
  assert.match(await steps(), /studio/);
});

test('needs you: a key goes only to the machine your team has, not to another one its address leads to now', async () => {
  const sent: string[] = [];
  let own = 'AAAAother';
  let built: { platform: string; result: string; detail: string }[] = [];
  const t = await project((args, input) => {
    const action = /machines here \W*(\w+)/.exec(args.at(-1)!)?.[1];
    if (args[0] === '-G') return { stdout: 'user me\nhostname studio.example\nport 22\n' };
    if (!action) return {};
    sent.push(action);
    assert.ok(action === 'takeKeys' || !input.includes(GOOD));
    return { stdout: `gridbuild-here ${JSON.stringify({ v: 2, ok: true, value: action === 'keys' ? { own: { type: 'ssh-ed25519', key: own }, host: [], user: 'me' } : action === 'build' ? built : true })}\n` };
  });
  writeFileSync(join(t.config.repoDir, 'gridbuild.json'), '{}');
  const team = (id?: string) => writeFleet({ machines: [{ name: 'mini' }, { name: 'studio', ssh: 'me@studio.example', id }], thisMachine: 'mini', inCharge: 'mini', repos: ['octo/pocket-budget'], models: {}, limits: {} });
  const { id } = (await t.list()).needs[0];
  const step = async () => {
    await t.actions.save({ id, value: GOOD, machines: ['studio'] });
    for (let i = 0; i < 200; i++) {
      const s = ((await t.actions.job({ id })) as { steps: { state: string; text: string; note?: string }[] }).steps.find((x) => / on studio/.test(x.text) && x.text !== 'Saved on studio');
      if (s && s.state !== 'wait') return `${s.text}: ${s.note}`;
      await new Promise((r) => setTimeout(r, 10));
    }
    return 'nothing';
  };
  await team('AAAAstudio');
  assert.match(await step(), /Not saved on studio: its address leads to another machine/);
  await team();
  assert.match(await step(), /Not saved on studio: this machine can't tell/);
  assert.ok(!sent.includes('takeKeys'));
  // Also where you try again, after the app didn't open here.
  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'), 'it closed');
  const again = (await t.actions.job({ id })) as { wrong: string; there: { text: string }[] };
  assert.match(again.wrong, /it closed/);
  assert.deepEqual(again.there.map((s) => s.text), ['Not saved on studio']);
  // And when the key is taken away: the job asks for it again.
  await dropKeys(t.exec, 'octo/pocket-budget');
  assert.partialDeepStrictEqual(await t.actions.job({ id }), { missing: true, need: { id } });
  own = 'AAAAstudio';
  await team(own);
  assert.match(await step(), /App wasn't tried on studio/, 'nothing was built');
  assert.ok(sent.includes('takeKeys'));
  const [opened, failed, not] = ['opened', 'failed', 'not tried'].map((result) => ({ platform: 'ios', result, detail: result }));
  built = [not];
  assert.match(await step(), /App wasn't tried on studio: not tried/);
  built = [not, opened];
  assert.match(await step(), /App opened on studio/, 'one device is enough, as on this Mac');
  built = [opened, failed];
  assert.match(await step(), /App didn't open on studio: failed/);
});

test('needs you: of two keys given one after the other, every machine ends with the last one', async () => {
  const got: string[] = [];
  let first = () => {};
  const t = await project(async (args, input) => {
    const action = /machines here \W*(\w+)/.exec(args.at(-1)!)?.[1];
    if (args[0] === '-G') return { stdout: 'user me\nhostname studio.example\nport 22\n' };
    if (!action) return {};
    if (action === 'takeKeys') {
      if (input.includes('made-up-wrong-key')) await new Promise<void>((done) => { first = done; });
      got.push(input.includes(GOOD) ? 'right' : 'wrong');
    }
    return { stdout: `gridbuild-here ${JSON.stringify({ v: 2, ok: true, value: action === 'keys' ? { own: { type: 'ssh-ed25519', key: 'AAAAstudio' }, host: [], user: 'me' } : action === 'build' ? [{ platform: 'ios', result: 'opened', detail: '' }] : true })}\n` };
  });
  writeFileSync(join(t.config.repoDir, 'gridbuild.json'), '{}');
  await writeFleet({ machines: [{ name: 'mini' }, { name: 'studio', ssh: 'me@studio.example', id: 'AAAAstudio' }], thisMachine: 'mini', inCharge: 'mini', repos: ['octo/pocket-budget'], models: {}, limits: {} });
  const { id } = (await t.list()).needs[0];
  const studio = async () => ((await t.actions.job({ id })) as { there: { text: string }[] }).there.map((s) => s.text).join();
  const until = async (ok: () => Promise<boolean> | boolean) => { for (let i = 0; i < 300 && !await ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(await ok()); };
  const start = first;
  await t.actions.save({ id, value: 'made-up-wrong-key', machines: ['studio'] });
  await until(() => first !== start);
  // Not ticked this time: how the last one goes there still shows.
  await t.actions.save({ id, value: GOOD });
  assert.equal(await studio(), 'Saving on studio');
  await t.actions.save({ id, value: GOOD, machines: ['studio'] });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([got, await studio()], [[], 'Saving on studio']);
  first();
  await until(async () => (await studio()) === 'Saved on studio,App opened on studio');
  assert.deepEqual(got, ['wrong', 'right']);

  // What still waits its turn isn't sent once the key was replaced on another page, or the machine was removed.
  const page = needsActions({ exec: t.exec, config: t.config, poke: () => {} });
  const fleet = await readFleet();
  for (const [then, why] of [
    [() => keepKeys(t.exec, 'octo/pocket-budget', { [KEY]: 'made-up-newer-key' }), /changed or removed here/],
    [() => writeFleet({ ...fleet, machines: fleet.machines.slice(0, 1) }), /studio was removed/],
  ] as const) {
    await writeFleet(fleet);
    got.length = 0;
    const before = first;
    await page.list({});
    await page.save({ id, value: 'made-up-wrong-key', machines: ['studio'] });
    await until(() => first !== before);
    await new Promise((r) => setTimeout(r, 5));
    await page.save({ id, value: GOOD, machines: ['studio'] });
    await new Promise((r) => setTimeout(r, 5));
    await then();
    first();
    const last = async () => ((await page.job({ id })) as { there: { text: string; note?: string }[] }).there.at(-1)!;
    await until(async () => (await last()).text === 'Not saved on studio');
    assert.match((await last()).note!, why);
    assert.deepEqual(got, ['wrong']);
  }
});

test('needs you: going on without a key, and approving a plan, are left for the process that does the work', async () => {
  const t = await project();
  const [key, plan] = (await t.list()).needs;
  assert.equal(plan.plan!.text, '1. Do <b>it</b>.');
  assert.match((await t.actions.skip({ id: key.id }) as { next: string }).next, /isn't running for this app.*gridbuild once 42`/);
  await t.actions.approve({ id: plan.id });
  assert.deepEqual([(await t.list()).needs, t.poked, (await t.queue.list()).map((i) => i.state)], [[], ['key', 'plan'], ['needs-key', 'plan-proposed']]);
  await resumeJobs(t.d);
  assert.deepEqual([(await t.queue.list())[0].state, (await t.queue.list())[0].skippedKeys], ['queued', [KEY]]);

  // The app may have failed for another reason, so going on without a key never deletes it.
  await t.queue.claim('github-42');
  await t.queue.awaitKey('github-42', { repo: 'octo/pocket-budget', repoDir: '/', name: KEY, why: 'x', wrong: false });
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.exec, 'octo/pocket-budget', { [KEY]: GOOD });
  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'), 'it closed');
  await t.actions.skip({ id: (await t.list()).needs[0].id });
  assert.deepEqual(savedKeys('octo/pocket-budget'), [KEY]);
});

test('needs you: going on without a key that didn\'t work never tries it again', async () => {
  const t = await project();
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.exec, 'octo/pocket-budget', { [KEY]: GOOD });
  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'), 'it closed');
  const before = readiness('octo/pocket-budget');
  writeFileSync(join(t.config.repoDir, 'gridbuild.json'), JSON.stringify({ stateDir: t.stateDir }));
  await gitIn(t.config.repoDir, 'init', '-q');
  await gitIn(t.config.repoDir, 'remote', 'add', 'origin', 'https://github.com/octo/pocket-budget.git');
  // Should it try after all, it never gets to the real Keychain.
  const [bin, path] = [tempDir(), process.env.PATH];
  writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  const need = (await t.list()).needs[0];
  await t.actions.skip({ id: need.id });
  try { await tryKeyOf(need); } finally { process.env.PATH = path; }
  assert.deepEqual([(await t.queue.list())[0].state, readiness('octo/pocket-budget')], ['queued', before]);
});

test('needs you: an app that can\'t be tried here says why, and its job may go on without the key', async () => {
  const t = await project();
  const { id } = (await t.list()).needs[0];
  const job = async () => (await t.actions.job({ id })) as { steps: { state: string; note?: string }[]; stuck: boolean; next: string };
  await new Promise((r) => setTimeout(r, 5));
  await t.actions.save({ id, value: GOOD });
  assert.equal((await job()).stuck, false);
  await notTried('octo/pocket-budget', 'No simulator here');
  const { steps, stuck } = await job();
  assert.deepEqual([steps[1].state, steps[1].note, stuck], ['no', 'No simulator here', true]);
  await t.actions.skip({ id });
  await resumeJobs(t.d);
  assert.equal((await t.queue.list())[0].state, 'queued');

  // `watch` leaves a dry run alone, so the page says how it goes on.
  await t.queue.claim('github-42', true);
  await t.queue.release('github-42');
  assert.match((await job()).next, /gridbuild once 42 --dry-run/);
  await t.queue.claim('github-42', true);
  await t.queue.awaitKey('github-42', { repo: 'octo/pocket-budget', repoDir: '/', name: KEY, why: 'x', wrong: false });
  assert.match((await t.actions.skip({ id: (await t.list()).needs[0].id }) as { next: string }).next, /gridbuild once 42 --dry-run/);
});

test('needs you: a task from a file goes on only when you run it, and the page says so', async () => {
  const t = await project();
  await t.queue.add({ id: 'file-blank', source: 'file', ref: '/blank.md', title: 'x', body: '' });
  await t.queue.claim('file-blank');
  await t.queue.awaitKey('file-blank', { repo: 'octo/pocket-budget', repoDir: '/', name: KEY, why: 'x', wrong: false });
  const { id } = (await t.list()).needs.find((n) => n.at?.task === 'file-blank')!;
  // Another process, one that runs for as long as this test.
  writeFileSync(join(t.stateDir, 'gridbuild.lock'), `${process.ppid}\n`);
  const { next } = (await t.actions.skip({ id })) as { next: string };
  assert.match(next, /gridbuild once file-blank`, once the Gridbuild that runs now has stopped/);
});

test('needs you: an issue goes on by itself only where `watch` runs', async () => {
  const t = await project();
  const { id } = (await t.list()).needs[0];
  const next = async () => ((await t.actions.job({ id })) as { next: string }).next;
  await new Promise((r) => setTimeout(r, 5));
  await t.actions.save({ id, value: GOOD });
  writeFileSync(join(t.stateDir, 'gridbuild.lock'), `${process.ppid}\n`);
  assert.match(await next(), /gridbuild once 42`, once the Gridbuild that runs now has stopped/);
  writeFileSync(join(t.stateDir, 'watch.pid'), String(process.ppid));
  assert.equal(await next(), 'You can close this page.');
});

test('needs you: a page opened elsewhere shows every project on this machine, and the sign-ins their `watch` needs', async () => {
  const t = await project();
  const elsewhere = tempDir();
  const other = parseConfig({ stateDir: elsewhere, agent: { provider: 'codex' } }, tempDir());
  rememberProject(other);
  await fileQueue(elsewhere).add({ id: 'github-7', source: 'github', ref: '7', title: 'x', body: '' });
  await fileQueue(elsewhere).awaitKey('github-7', { repo: 'octo/other', repoDir: '/', name: KEY, why: 'x', wrong: false });
  let code = 1;
  const exec = fakeExec((cmd) => (cmd === 'codex' ? { code, stderr: 'Not logged in' } : {}));
  const needs = watchNeeds({ exec, config: other, poke: () => {}, log: async () => {} });
  const titles = async (config?: Config) => ((await needsActions({ exec: t.exec, config, poke: () => {} }).list({})) as { needs: Need[] }).needs.map((n) => n.title).sort();
  const jobs = ['Job 38 has a plan to approve', 'Job 42 needs 1 key', 'Job 7 needs 1 key'];
  await needs.look();
  assert.deepEqual(await titles(), jobs, 'not when its `watch` has stopped');
  for (const f of ['gridbuild.lock', 'watch.pid']) writeFileSync(join(elsewhere, f), `${process.ppid}\n`);
  for (const config of [undefined, t.config]) assert.deepEqual(await titles(config), [...jobs, 'Sign in to Codex again']);
  code = 0;
  await needs.look();
  assert.deepEqual(await titles(), jobs);
});

test('needs you: a key saved in the terminal, with nothing running, says what to do and can still be skipped', async () => {
  const t = await project();
  const { id } = (await t.list()).needs[0];
  await new Promise((r) => setTimeout(r, 5));
  await keepKeys(t.exec, 'octo/pocket-budget', { [KEY]: GOOD });
  const r = (await t.actions.job({ id })) as { steps: { note?: string }[]; next: string; stuck: boolean };
  assert.deepEqual([r.steps[1].note, r.stuck], ['When you start its job again', true]);
  assert.match(r.next, /gridbuild watch/);
});

test('needs you: a saved key that couldn\'t be tried, because another job ran, doesn\'t wait forever', async () => {
  const t = await project();
  const { id } = (await t.list()).needs[0];
  const job = async () => { const r = (await t.actions.job({ id })) as { steps: { note?: string }[]; stuck: boolean }; return [r.steps[1].note, r.stuck]; };
  await new Promise((r) => setTimeout(r, 5));
  await t.actions.save({ id, value: GOOD });
  assert.deepEqual(await job(), ['Starts soon', false]);
  t.tries[0]();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await job(), ['When you start its job again', true]);
});

test('needs you: the commands on the page say which project\'s folder they are for', async () => {
  const t = await project();
  rememberProject(t.config);
  const page = needsActions({ exec: t.exec, poke: () => {} });
  const { needs } = (await page.list({})) as { needs: Need[] };
  for (const [kind, act] of [['key', page.skip], ['plan', page.approve]] as const) {
    const { next } = (await act({ id: needs.find((n) => n.kind === kind)!.id })) as { next: string };
    assert.ok(next.endsWith(` Run it in ${t.config.repoDir}.`), next);
  }
});

test('needs you: where `watch` runs, a dry run or a task file goes on once you stop it', async () => {
  const t = await project();
  await t.queue.add({ id: 'file-blank', source: 'file', ref: '/blank.md', title: 'x', body: '' });
  await t.queue.keySettled('github-42', false);
  for (const [id, dry] of [['github-42', true], ['file-blank', false]] as const) {
    await t.queue.claim(id, dry);
    await t.queue.awaitKey(id, { repo: 'octo/pocket-budget', repoDir: '/app', name: KEY, why: 'x', wrong: false });
  }
  // The page `watch` itself serves.
  for (const f of ['gridbuild.lock', 'watch.pid']) writeFileSync(join(t.stateDir, f), `${process.pid}\n`);
  for (const n of (await t.list()).needs.filter((x) => x.key)) {
    const { next } = (await t.actions.skip({ id: n.id })) as { next: string };
    assert.match(next, n.at!.task === 'file-blank' ? /once file-blank`, after you stop the `gridbuild watch`/ : /once 42 --dry-run`, after you stop the `gridbuild watch`/);
  }
});

test('needs you: a job that waited for the same key can still be followed once both go on', async () => {
  const t = await project();
  await t.queue.add({ id: 'github-43', source: 'github', ref: '43', title: 'x', body: '' });
  await t.queue.claim('github-43');
  await t.queue.awaitKey('github-43', { repo: 'octo/pocket-budget', repoDir: '/app', name: KEY, why: 'x', wrong: false });
  const { needs } = await t.list();
  const id = (task: string) => needs.find((n) => n.at?.task === task)!.id;
  await new Promise((r) => setTimeout(r, 5));
  await t.actions.save({ id: id('github-42'), value: GOOD });
  await tried('octo/pocket-budget', keyTimes('octo/pocket-budget'));
  await resumeJobs(t.d);
  assert.match(((await t.actions.job({ id: id('github-43') })) as { job: string }).job, /Job 43 is next/);
  await assert.rejects(async () => t.actions.skip({ id: id('github-43') }), /settled already/);
});

test('needs you: two apps with the same short name are told apart', async () => {
  const t = await project();
  const other = defaultStateDir('github.com/work/pocket-budget');
  await fileQueue(other).add({ id: 'github-42', source: 'github', ref: '42', title: 'x', body: '' });
  await fileQueue(other).awaitKey('github-42', { repo: 'work/pocket-budget', repoDir: '/', name: KEY, why: 'x', wrong: false });
  // A plan for a task file names no repo.
  for (const name of ['one', 'two']) {
    const config = parseConfig({ stateDir: join(process.env.HOME!, '.gridbuild', name) }, join(tempDir(), 'mobile'));
    rememberProject(config);
    const q = fileQueue(config.stateDir);
    await q.add({ id: 'file-task', source: 'file', ref: '/task.md', title: 'x', body: '' });
    await q.awaitPlanApproval('file-task', 'a plan');
  }
  const plans = (await t.list()).needs.filter((n) => n.where === 'Mobile');
  assert.equal(new Set(plans.map((n) => n.at!.repo)).size, 2);
  assert.ok(plans.every((n) => n.at!.repo.endsWith('/mobile')));
  const keys = (await t.list()).needs.filter((n) => n.key);
  assert.deepEqual([keys.map((n) => n.where), keys.map((n) => n.at!.repo).sort()], [['Pocket Budget', 'Pocket Budget'], ['octo/pocket-budget', 'work/pocket-budget']]);
});

test('needs you: one alert, one reminder the next day, and never the key\'s name', async () => {
  const t = await project();
  const needs = await jobNeeds(t.stateDir);
  const now = Date.now();
  const due = async (h: number) => (await dueAlerts(needs, now + h * 3600_000)).length;
  assert.deepEqual([await due(0), await due(1), await due(25), await due(26), await due(80)], [2, 0, 2, 0, 0]);

  // A sign-in that ends again later is a new one.
  const signIn = [{ id: 'sign-in/mini/Claude', kind: 'sign-in', where: 'mini', title: 'Sign in to Claude again' }] as Need[];
  const again: number[] = [];
  for (const h of [0, 1, 25, 26, 50, 900, 901, 925]) again.push((await dueAlerts(signIn, now + h * 3600_000)).length);
  assert.deepEqual(again, [1, 0, 1, 0, 0, 1, 0, 1]);

  const calls: { args: string[]; input?: string }[] = [];
  const exec = fakeExec((cmd, args, o) => { assert.equal(cmd, 'osascript'); calls.push({ args, input: o.input }); return { stdout: 'button returned:Open, gave up:false\n' }; });
  assert.equal(await showAlert(exec, [needs[0]]), true);
  assert.match(calls[0].input!, /with title "Job 42 needs 1 key"/);
  await openLink(exec, 'http://127.0.0.1:1/#secret');
  assert.ok(calls.every((c) => c.args.join() === '-'), 'nothing in the arguments');
  assert.ok(!JSON.stringify(calls).includes(KEY) && !JSON.stringify(calls).includes('Secret title'));
});

test('needs you: a sign-in counts as ended only when the tool says so', async () => {
  const claude = parseConfig({}, '/x').agent;
  const says = (r: object) => endedSignIn(fakeExec(() => r), claude, {});
  assert.equal((await says({ code: 1, stdout: '{"loggedIn": false}' }))?.command, 'claude auth login');
  for (const r of [{ stdout: '{"loggedIn": true}' }, { code: 127 }, { code: 1, stderr: 'network down' }]) assert.equal(await says(r), undefined);
});

test('needs you: the page puts no text from a job in as HTML, and loads nothing from elsewhere', () => {
  assert.doesNotMatch(PAGE, /innerHTML|outerHTML|insertAdjacent|document\.write|eval\(|https?:\/\/|<link|src=/);
  new Function(/<script>([\s\S]*)<\/script>/.exec(PAGE)![1]); // it parses
});

test('needs you: a key in text saved before the key was never shows, here or in `status`', async () => {
  const t = await project();
  const repo = 'octo/pocket-budget';
  await keepKeys(t.exec, repo, { [KEY]: GOOD });
  // As in a new process: this one has never seen the value.
  const old = 'pk-older-than-this-process';
  for (const id of t.mac.items.keys()) if (id.includes(repo)) t.mac.items.set(id, Buffer.from(old).toString('base64'));
  await new Promise((r) => setTimeout(r, 5));
  await tried(repo, keyTimes(repo));
  await writeState(join(t.stateDir, 'runs/github-38/progress.json'), { plan: { plan: `1. Call https://x.test/?k=${old}`, estimatedLines: 1 } });
  await t.queue.add({ id: 'github-50', source: 'github', ref: '50', title: `It fails with a long enough title ${old}`, body: '' });
  const said = async () => {
    const lines: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((line: string) => lines.push(String(line)) > 0) as typeof write;
    try { await status(t.config, t.exec); } finally { process.stdout.write = write; }
    return lines.join('');
  };
  const plan = async () => (await t.list()).needs.find((n) => n.kind === 'plan')!.plan!.text;

  t.mac.broken.on = /find-generic/;
  assert.match(await plan(), /^\(not shown/);
  const locked = await said();
  assert.ok(locked.includes('github-50') && locked.includes('(not shown') && !locked.includes('pk-older'));
  t.mac.broken.on = undefined;
  const [id, value] = [...t.mac.items].find(([k]) => k.includes(repo))!;
  t.mac.items.delete(id);
  assert.match(await plan(), /^\(not shown/, 'one the Keychain lost is unknown too');
  assert.doesNotMatch(await said(), /pk-older/);
  t.mac.items.set(id, value);
  assert.equal(await plan(), '1. Call https://x.test/?k=[redacted]');
  assert.doesNotMatch(await said(), /pk-older/);
});
