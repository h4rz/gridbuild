// Removes secrets from anything Gridbuild publishes (PR bodies, notes on issues)
// or keeps in its activity log: the values of secret-looking environment variables, and
// well-known token formats.
import { chmod, writeFile } from 'node:fs/promises';

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|KEY/i;
const MIN_SECRET_LENGTH = 8;
const HIDDEN = '[redacted]';

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, HIDDEN],
  [/\b(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, HIDDEN],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/g, HIDDEN],
  [/https:\/\/hooks\.slack\.com\/[A-Za-z0-9/_-]+/g, HIDDEN],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, HIDDEN],
  [/\bya29\.[A-Za-z0-9_-]{20,}/g, HIDDEN],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${HIDDEN}`],
  // user:password@ in URLs. Starts at :// because looking for the scheme first is quadratic on long text without spaces.
  [/:\/\/[^\s/:@"]+:[^\s/@"]+@/g, `://${HIDDEN}@`],
];

/** The app's own keys, in every form they may turn up in. Kept for as long as this process runs. */
const hidden = new Set<string>();

/** Whether there is anything to hide. */
export const hidesKeys = (): boolean => hidden.size > 0;

/** What base64 makes of it, also in the middle of something longer: there it starts at any of three places. */
function packed(value: string): string[] {
  return [0, 1, 2].map((before) => {
    const all = Buffer.concat([Buffer.alloc(before), Buffer.from(value)]);
    return all.toString('base64').slice(before && before + 1, Math.floor((all.length * 8) / 6));
  });
}

/** "github", "android", "production": a setting, not a key. Hiding one would take the same word out of everything Gridbuild writes. */
const ONE_WORD = /^([A-Z][a-z]{1,11}|[a-z]{1,12})$/;

/** From now on these values are left out of all that Gridbuild publishes, logs, or tells the AI engineer. One that is part of the repo's own name is no secret: every link has it. */
export function hideValues(values: string[], repo = ''): void {
  for (const value of values.map((v) => v.trim()).filter((v) => v && !ONE_WORD.test(v) && !repo.toLowerCase().includes(v.toLowerCase()))) {
    const hex = Buffer.from(value).toString('hex');
    for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), hex, hex.toUpperCase(), ...packed(value).flatMap((p) => [p, p.replaceAll('+', '-').replaceAll('/', '_')])]) {
      if (form.length >= 6) hidden.add(form);
    }
  }
}

/** Takes out only the app's keys, so a log stays as it was otherwise. */
export function hideKeys(text: string): string {
  // The longest first: one key can be the start of another.
  const forms = [...hidden].sort((a, b) => b.length - a.length);
  for (const form of forms) text = text.split(form).join(HIDDEN);
  return forms.length && text.includes('\n') ? hideBroken(text, forms) : text;
}

/** Shortens text. The keys go first: half of one that was cut would no longer be recognised. */
export const cut = (text: string, length: number, end = ''): string => {
  const safe = hideKeys(text);
  return safe.length > length ? safe.slice(0, length) + end : safe;
};

/** A tool may have broken one over lines, so this looks in the text without its line breaks. */
function hideBroken(text: string, forms: string[]): string {
  let joined = '';
  /** Where each line starts: in `joined`, and in `text`. */
  const lines: [number, number][] = [[0, 0]];
  for (const m of text.matchAll(/\r?\n[ \t]*/g)) {
    joined += text.slice(lines.at(-1)![1], m.index);
    lines.push([joined.length, m.index + m[0].length]);
  }
  joined += text.slice(lines.at(-1)![1]);
  const found: [number, number][] = [];
  for (const form of forms) for (let i = joined.indexOf(form); i >= 0; i = joined.indexOf(form, i + 1)) found.push([i, i + form.length]);
  if (!found.length) return text;
  found.sort((a, b) => a[0] - b[0]);
  const inText = (i: number) => {
    let low = 0;
    for (let high = lines.length; high - low > 1;) { const mid = (low + high) >> 1; if (lines[mid][0] <= i) low = mid; else high = mid; }
    return lines[low][1] + i - lines[low][0];
  };
  let out = '', done = 0;
  for (const [start, end] of found) {
    const [from, to] = [inText(start), inText(end - 1) + 1];
    if (to <= done) continue;
    if (from >= done) out += text.slice(done, from) + HIDDEN;
    done = to;
  }
  return out + text.slice(done);
}

/** The same, in every string of a value. The fields in `keep` stay as they are. */
export function hideKeysIn<T>(value: T, keep?: Set<string>): T {
  if (typeof value === 'string') return hideKeys(value) as T;
  if (Array.isArray(value)) return value.map((v) => hideKeysIn(v, keep)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => (keep ? [k, keep.has(k) ? v : hideKeysIn(v, keep)] : [hideKeys(k), hideKeysIn(v)]))) as T;
  return value;
}

/** What Gridbuild finds its own things by. A setting may have the same value as one of these, such as "github" or the name of a folder. */
const OURS = new Set(['id', 'source', 'ref', 'url', 'authors', 'repoDir', 'repo', 'state', 'phase', 'platform', 'result', 'name', 'file', 'files', 'video', 'links', 'command', 'base', 'fix', 'skippedKeys']);

/** For what Gridbuild saves and reads back: the keys go out of the text in it, and it still finds everything. */
export const hideKeysInState = <T>(value: T): T => hideKeysIn(value, OURS);

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = hideKeys(text);
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value && value.length >= MIN_SECRET_LENGTH)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join(HIDDEN);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Writes a local log only the user can read (mode 600). Logs keep full output: only the app's keys are taken out. */
export async function writePrivate(file: string, text: string): Promise<void> {
  await writeFile(file, hideKeys(text), { mode: 0o600 });
  await chmod(file, 0o600);
}
