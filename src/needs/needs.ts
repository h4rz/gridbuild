// What the "Gridbuild needs you" page shows and does, and who opens it: `gridbuild watch`, through its alert, and
// `gridbuild needs-you`.
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { hideAllKeys, keepKeys, keylessConfig, NOT_SHOWN, readiness, savedAt } from '../app-keys.ts';
import { requestApproval } from '../approval.ts';
import { CONFIG_FILE, type Config } from '../config.ts';
import type { Exec } from '../exec.ts';
import { readFleet, type Machine } from '../fleet.ts';
import { keyProblem } from '../machines/app-keys.ts';
import { overSsh } from '../machines/here.ts';
import { addressOf, sameMachine } from '../machines/setup.ts';
import { connect, lookUp, plain } from '../machines/ssh.ts';
import { projectFolders } from '../limits.ts';
import { fileQueue, watched, workedBy } from '../queue.ts';
import { hideKeys, hideKeysInState, hideValues } from '../redact.ts';
import { dueAlerts, openLink, showAlert } from './alert.ts';
import { endedSignIn, jobNeeds, notedSignIn, noteSignIn, requestSkip, runningJobs, signInNeed, stateFolders, type Need } from './jobs.ts';
import { Say, serveNeeds, type Actions, type NeedsPage } from './server.ts';

interface Step { state: 'ok' | 'no' | 'wait'; text: string; note?: string }

export interface NeedsOptions {
  exec: Exec;
  /** The project this was started for. */
  config?: Config;
  /** A key was saved, a plan approved or a job told to go on: look for work now. Settles once a saved key was tried, or can't be. */
  poke: (need: Need) => Promise<void> | void;
}

const minutes = (since: string) => { const m = Math.floor((Date.now() - Date.parse(since)) / 60_000); return m < 1 ? 'just started' : `${m} min so far`; };
/** Another Gridbuild works there: this one can't. */
const busy = (stateDir: string) => ![undefined, process.pid].includes(workedBy(stateDir));
const text = (err: unknown) => hideKeys(plain(err instanceof Error ? err.message : String(err)));

export function needsActions(o: NeedsOptions): Actions {
  /** Keys saved on this page, so it can show how each goes after the job has left the list. */
  const saved = new Map<string, { need: Need; trying: boolean }>();
  /** Jobs the page has shown, for the same reason: a key saved for one job may be what another waited for. */
  const listed = new Map<string, Need>();
  /** One after the other on each machine, so a key given later is also the one that stays. */
  const sending = new Map<string, Promise<void>>();
  /** How the key given last goes on each other machine. What was given before it is no longer shown, or sent. */
  const sent = new Map<string, { repo: string; name: string; steps: Step[] }>();
  let signIns: { at: number; needs: Promise<Need[]> } | undefined;

  const all = async (): Promise<Need[]> => {
    // A plan or a reason may be older than the key that is in it.
    const known = await hideAllKeys(o.exec);
    const needs = (await Promise.all((await stateFolders(o.config?.stateDir)).map(jobNeeds))).flat();
    return known ? hideKeysInState(needs) : needs.map((n) => ({
      ...n,
      ...(n.plan ? { plan: { ...n.plan, text: NOT_SHOWN } } : {}),
      ...(n.key ? { key: { ...n.key, why: NOT_SHOWN, app: 'why' in n.key.app ? { ...n.key.app, why: NOT_SHOWN } : n.key.app } } : {}),
    }));
  };
  const find = async (id: unknown, kind: Need['kind']) => {
    const need = (await all()).find((n) => n.id === id && n.kind === kind);
    if (!need) throw new Say('That is settled already. Go back to the list.');
    return need;
  };
  /** The other machines that do this app's jobs and that this one has an address for. */
  const others = async (repo: string): Promise<{ self: string; machines: (Machine & { ssh: string })[] }> => {
    const fleet = await readFleet();
    const works = fleet.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
    const machines = works ? fleet.machines.filter((m) => m.name !== fleet.thisMachine).flatMap((m) => { const ssh = addressOf(m, fleet); return ssh ? [{ ...m, ssh }] : []; }) : [];
    return { self: fleet.thisMachine ?? 'this Mac', machines };
  };
  const on = async <T>(m: { ssh: string }, work: (here: ReturnType<typeof overSsh>) => Promise<T>): Promise<T> => {
    const c = await connect(o.exec, await lookUp(o.exec, m.ssh));
    try { return await work(overSsh(c.run)); } finally { await c.close(); }
  };
  const lookAtSignIns = async (): Promise<Need[]> => {
    const fleet = await readFleet();
    const agent = o.config?.agent;
    const provider = agent?.provider ?? fleet.agent;
    const here = agent && await endedSignIn(o.exec, agent);
    if (!provider) return [];
    const there = await Promise.all(fleet.machines.filter((m) => m.name !== fleet.thisMachine).map(async (m) => {
      const ssh = addressOf(m, fleet);
      if (!ssh) return [];
      try {
        const c = await on({ ssh }, (h) => h('check', {}, 180_000));
        return c[provider].text === 'signed out' ? [signInNeed(m.name, provider === 'claude' ? { name: 'Claude', command: 'claude auth login' } : { name: 'Codex', command: 'codex login' })] : [];
      } catch { return []; }
    }));
    return [...(here ? [signInNeed(fleet.thisMachine ?? 'this Mac', here)] : []), ...there.flat()];
  };
  /** What you have to run for its job to go on. Nothing when a running Gridbuild sees to it, or it is done. */
  const startAgain = async (need: Need): Promise<string | undefined> => {
    const { stateDir, task, folder } = need.at!;
    const item = (await fileQueue(stateDir).list()).find((i) => i.task.id === task);
    if (!item || item.state === 'done' || item.state === 'claimed') return undefined;
    // The page shows every project's jobs, and these commands work on the one they are run in.
    const there = folder ? ` Run it in ${folder}.` : '';
    const again = `gridbuild once ${item.task.source === 'github' ? item.task.ref : task}`;
    // `watch` goes on with issues only.
    const issue = item.task.source === 'github' && !item.dryRun;
    const first = watched(stateDir) ? ', after you stop the `gridbuild watch` that runs now' : busy(stateDir) ? ', once the Gridbuild that runs now has stopped' : '';
    if (item.dryRun) return `It was a dry run, so go on with \`${again} --dry-run\`${first}.${there}`;
    if (issue && watched(stateDir)) return undefined;
    if (first) return `Go on with \`${again}\`${first}.${there}`;
    return issue ? `Gridbuild isn't running for this app. Start it with \`gridbuild watch\`, or \`${again}\`.${there}` : `Go on with \`${again}\`.${there}`;
  };
  const soon = <T>(p: Promise<T>, otherwise: T) => Promise.race([p, new Promise<T>((done) => { setTimeout(() => done(otherwise), 1500).unref(); })]);

  return {
    async list() {
      if (!signIns || Date.now() - signIns.at > 5 * 60_000) signIns = { at: Date.now(), needs: lookAtSignIns().catch(() => []) };
      const jobs = await all();
      const folders = await stateFolders(o.config?.stateDir);
      const running = (await Promise.all(folders.map(runningJobs))).reduce((a, b) => a + b, 0);
      const self = (await readFleet()).thisMachine ?? 'this Mac';
      // This project's own is looked at live.
      const noted = (await Promise.all(projectFolders().filter((f) => !o.config || f !== resolve(o.config.stateDir)).map(notedSignIn))).flatMap((s) => (s ? [signInNeed(self, s)] : []));
      const goesTo: Record<string, string[]> = {};
      for (const n of jobs) if (n.key) { listed.set(n.id, n); const t = await others(n.key.repo); goesTo[n.id] = [t.self, ...t.machines.map((m) => m.name)]; }
      // The other machines take a while: they show up at the next look.
      const ended = [...await soon(signIns.needs, []), ...noted];
      return { needs: [...jobs, ...ended.filter((n, i) => ended.findIndex((x) => x.id === n.id) === i)], running, goesTo };
    },

    /** `machines`: the other ones ticked on the page. None gets a key without that. */
    async save({ id, value, machines }) {
      const need = await find(id, 'key');
      const k = need.key!;
      const key = typeof value === 'string' ? value.trim() : '';
      if (key) hideValues([key], k.repo);
      const problem = keyProblem(k.name, key);
      if (problem) throw new Say(problem);
      try { await keepKeys(o.exec, k.repo, { [k.name]: key }); } catch (err) { throw new Say(text(err)); }
      const at = savedAt(k.repo, k.name);
      const now = { need, trying: true };
      saved.set(need.id, now);
      const picked = Array.isArray(machines) ? machines : [];
      for (const m of (await others(k.repo)).machines.filter((x) => picked.includes(x.name))) {
        const which = `${k.repo} ${k.name} ${m.name}`;
        const before = sending.get(m.name);
        const mine = { repo: k.repo, name: k.name, steps: [{ state: 'wait', text: `Saving on ${m.name}`, note: before && `After what ${m.name} does now` }] as Step[] };
        sent.set(which, mine);
        const send = async () => {
          if (sent.get(which) !== mine) return;
          const done: Step[] = [];
          const show = (...now: Step[]) => { mine.steps = [...done, ...now]; };
          /** It may have waited for a long time: another page, or a command, can have changed all of this since. */
          const still = async () => {
            if (savedAt(k.repo, k.name) !== at) throw new Say('The key was changed or removed here since.');
            const is = (await others(k.repo)).machines.find((x) => x.name === m.name && x.ssh === m.ssh && x.id === m.id);
            if (!is) throw new Say(`${m.name} was removed or changed since.`);
          };
          try {
            await still();
            await on(m, async (here) => {
              await sameMachine(m, here);
              await still();
              await here('takeKeys', { repo: k.repo, keys: { [k.name]: key } });
              done.push({ state: 'ok', text: `Saved on ${m.name}` });
              const began = new Date().toISOString();
              const ticking = setInterval(() => show({ state: 'wait', text: `Opening app on ${m.name}`, note: minutes(began) }), 5000);
              show({ state: 'wait', text: `Opening app on ${m.name}`, note: minutes(began) });
              try {
                const config = JSON.parse(await readFile(join(k.repoDir, CONFIG_FILE), 'utf8')) as object;
                const tried = await here('build', { repo: k.repo, config: await keylessConfig(o.exec, config) }, 2 * 3600_000);
                // As on this Mac: it takes jobs once the app opened on one device and failed on none.
                const failed = tried.find((t) => t.result === 'failed');
                show(failed ? { state: 'no', text: `App didn't open on ${m.name}`, note: failed.detail }
                  : tried.some((t) => t.result === 'opened') ? { state: 'ok', text: `App opened on ${m.name}` }
                  : { state: 'no', text: `App wasn't tried on ${m.name}`, note: tried[0]?.detail });
              } finally { clearInterval(ticking); }
            });
          } catch (err) { show({ state: 'no', text: done.length ? `App wasn't tried on ${m.name}` : `Not saved on ${m.name}`, note: text(err) }); }
        };
        const last = (before ?? Promise.resolve()).then(send).finally(() => { if (sending.get(m.name) === last) sending.delete(m.name); });
        sending.set(m.name, last);
      }
      void Promise.resolve(o.poke(need)).catch(() => {}).finally(() => { now.trying = false; });
      return {};
    },

    async job({ id }) {
      const known = typeof id === 'string' ? saved.get(id) : undefined;
      const need = known?.need ?? (await all()).find((n) => n.id === id && n.kind === 'key') ?? listed.get(String(id)) ?? await find(id, 'key');
      const { stateDir, task, since } = need.at!;
      const k = need.key!;
      const item = (await fileQueue(stateDir).list()).find((i) => i.task.id === task);
      const canHide = await hideAllKeys(o.exec);
      const shown = (why: string) => (canHide ? hideKeys(why) : NOT_SHOWN);
      const app = readiness(k.repo);
      if ('why' in app && app.why) app.why = shown(app.why);
      const { self } = await others(k.repo);
      const waits = item?.state === 'needs-key' && item.waitingSince === since;
      // How it goes on the other machines, for each key of this app given on this page.
      const there = [...sent.values()].filter((s) => s.repo === k.repo).flatMap(({ name, steps }) => (name === k.name ? steps : steps.map((x) => ({ ...x, text: `${x.text} (${name})` }))));
      // The job tried again with this key, and stopped for one again.
      if (item?.state === 'needs-key' && !waits) return { need: (await all()).find((n) => n.at?.task === task && n.at.stateDir === stateDir), wrong: shown(item.needsKey!.why), there };
      if (waits && app.state === 'failed' && !(app.needs && app.needs.name !== k.name)) return { need, wrong: `The app didn't open with it: ${app.why}`, there };
      const here = (savedAt(k.repo, k.name) ?? '') > since;
      // Not given yet, or taken away again: the job waits for a person.
      if (waits && !here) return { need, missing: true, there };
      const steps: Step[] = [
        here ? { state: 'ok', text: `Saved on ${self}` } : { state: 'no', text: `Not saved on ${self}` },
        // Without the key it counts as ready as well, when it was removed since.
        app.state === 'ready' ? (savedAt(k.repo, k.name) ? { state: 'ok', text: `App opened on ${self}` } : { state: 'no', text: `App wasn't opened on ${self}` })
          // The job goes on all the same: it was told to, without the key the app stopped for.
          : app.state === 'failed' && !waits ? { state: 'no', text: `App didn't open on ${self}`, note: app.why }
          : app.state === 'trying' ? { state: 'wait', text: `Opening app on ${self}`, note: minutes(app.since) }
          : app.state === 'not tried' && (app.why || !waits) ? { state: 'no', text: `App wasn't opened on ${self}`, note: app.why }
          : { state: 'wait', text: `Opening app on ${self}`, note: watched(stateDir) ? 'After the job that runs now' : known?.trying ? 'Starts soon' : 'When you start its job again' },
        ...there,
      ];
      const job = !item || item.state === 'done' ? `${need.job} is done.` : waits ? `${need.job} goes on after that.` : item.state === 'claimed' ? `${need.job} is running again on ${self}.` : item.state === 'queued' ? `${need.job} is next on ${self}.` : `${need.job} stopped. See \`gridbuild status\`${need.at!.folder ? ` in ${need.at!.folder}` : ''}.`;
      const next = (await startAgain(need)) ?? 'You can close this page.';
      // Nothing moves until a person does something, so the job may also go on without.
      return { steps, there, job, next, stuck: waits && app.state === 'not tried' && (!!app.why || (!known?.trying && !watched(stateDir))) };
    },

    async skip({ id }) {
      const need = await find(id, 'key');
      await requestSkip(need.at!.stateDir, need.at!.task);
      const next = await startAgain(need);
      o.poke(need);
      return { next };
    },

    async approve({ id }) {
      const need = await find(id, 'plan');
      await requestApproval(need.at!.stateDir, need.at!.task, `${userInfo().username} (Gridbuild needs you)`);
      const next = await startAgain(need);
      o.poke(need);
      return { next };
    },
  };
}

/** For `gridbuild watch`: tells you once when something waits, and has the page ready when you want it. */
export function watchNeeds(o: NeedsOptions & { config: Config; log: (type: string, data: Record<string, unknown>) => Promise<void> }): { look(): Promise<void>; close(): Promise<void> } {
  let page: Promise<NeedsPage> | undefined;
  let asking = false;
  return {
    /** Never holds up the work: the alert waits for you on its own. */
    async look() {
      const signIn = await endedSignIn(o.exec, o.config.agent);
      await noteSignIn(o.config.stateDir, signIn);
      if (asking) return;
      const needs = [...await jobNeeds(o.config.stateDir), ...(signIn ? [signInNeed((await readFleet()).thisMachine ?? 'this Mac', signIn)] : [])].filter((n) => !n.key?.saved || n.key.app.state === 'failed' || n.key.app.state === 'not tried' && !!n.key.app.why);
      const due = await dueAlerts(needs);
      if (!due.length) return;
      await o.log('needs.alert', { count: due.length });
      asking = true;
      void (async () => {
        if (!await showAlert(o.exec, due)) return;
        page ??= serveNeeds(needsActions(o));
        await openLink(o.exec, (await page).link());
      })().catch((err: Error) => o.log('needs.failed', { error: err.message })).finally(() => { asking = false; });
    },
    async close() { await (await page?.catch(() => undefined))?.close(); },
  };
}
