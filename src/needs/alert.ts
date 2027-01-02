// One alert on this Mac when something waits for you, and one reminder the next day. It says which job, never which key.
import { join } from 'node:path';
import { gridbuildHome } from '../config.ts';
import type { Exec } from '../exec.ts';
import { isMac } from '../platform.ts';
import { readState, writeState } from '../state-file.ts';
import type { Need } from './jobs.ts';

const DAY = 24 * 3600_000;
/** `seen`: for a sign-in, the last look at which it was still ended. */
type Told = Record<string, { first: string; again?: string; seen?: string }>;
const file = () => join(gridbuildHome(), 'alerts.json');

/** The ones to tell about now. Remembers them, so each comes up twice at most, also after a restart. */
export async function dueAlerts(needs: Need[], now = Date.now()): Promise<Need[]> {
  const told = ((await readState(file()).catch(() => undefined)) as Told | undefined) ?? {};
  const signIns = needs.filter((n) => n.kind === 'sign-in');
  // Not seen for two days: you signed in meanwhile, and it ended again. A job's id is new each time, a sign-in's isn't.
  for (const n of signIns) if (told[n.id]?.seen && now - Date.parse(told[n.id].seen!) >= 2 * DAY) delete told[n.id];
  const due = needs.filter((n) => !told[n.id] || (!told[n.id].again && now - Date.parse(told[n.id].first) >= DAY));
  if (!due.length && !signIns.length) return [];
  for (const n of due) told[n.id] = told[n.id] ? { ...told[n.id], again: new Date(now).toISOString() } : { first: new Date(now).toISOString() };
  for (const n of signIns) told[n.id].seen = new Date(now).toISOString();
  const recent = Object.entries(told).filter(([id, t]) => needs.some((n) => n.id === id) || now - Date.parse(t.again ?? t.first) < 30 * DAY);
  await writeState(file(), Object.fromEntries(recent));
  return due;
}

const quoted = (text: string) => `"${text.replace(/[\\"]/g, '\\$&').replace(/[\r\n]+/g, ' ')}"`;

/** Shows one alert for all of them. True when you picked Open. */
export async function showAlert(exec: Exec, due: Need[]): Promise<boolean> {
  if (!isMac() || !due.length) return false;
  const title = due.length === 1 ? due[0].title : `${due.length} things need you`;
  const text = due.some((n) => n.kind === 'key') ? 'Open the page to add it. Other jobs go on.' : 'Open the page to see it.';
  // Through standard input, like the page's link: arguments show in the process list.
  const r = await exec('osascript', ['-'], { input: `display dialog ${quoted(text)} with title ${quoted(title)} buttons {"Later", "Open"} default button "Open" giving up after 3600\n`, timeoutMs: 3700_000 });
  return r.code === 0 && /button returned:Open/.test(r.stdout);
}

/** Opens a link in your browser, without it showing in the process list. */
export async function openLink(exec: Exec, url: string): Promise<boolean> {
  return isMac() && (await exec('osascript', ['-'], { input: `open location ${quoted(url)}\n`, timeoutMs: 30_000 })).code === 0;
}
