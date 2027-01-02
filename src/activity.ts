// Append-only activity log, one JSON event per line, with secrets redacted. The team dashboard reads this later.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { redact } from './redact.ts';
import type { Activity, ActivityEvent } from './types.ts';

const OWN_WORDS = new Set(['task', 'step', 'platform', 'agent']);

function redactAll(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactAll);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactAll(v)]));
  return value;
}

/** Without any text but Gridbuild's own words, and with the numbers: the limits count on them. */
const noText = (data: object) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'number' || typeof v === 'boolean' || OWN_WORDS.has(k) ? v : v === undefined ? v : '(not shown)']));

/** `know` learns of app keys saved since the last event, so they are left out too. When it can't, it says false, and the event keeps no text. */
export function fileActivity(stateDir: string, echo?: (line: string) => void, know?: () => Promise<boolean>): Activity {
  const file = join(stateDir, 'activity.jsonl');
  return {
    async log(type, data = {}) {
      const known = !know || await know();
      const event = redactAll({ ts: new Date().toISOString(), type, ...(known ? data : noText(data)) }) as ActivityEvent;
      await mkdir(dirname(file), { recursive: true });
      await appendFile(file, JSON.stringify(event) + '\n', { mode: 0o600 });
      echo?.(formatEvent(event));
    },
    async read() {
      const text = await readFile(file, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line) as ActivityEvent]; } catch { return []; }
      });
    },
  };
}

export function formatEvent(e: ActivityEvent): string {
  const { ts, type, task, ...rest } = e;
  const extras = Object.entries(rest)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ');
  return [ts.slice(11, 19), type, task, extras].filter(Boolean).join('  ');
}
