// A pretend Mac for the tests of an app's keys: its Keychain, and its sandbox.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFiles } from './fakes.ts';

/** `security -i`, keeping items in memory, and a sandbox that closes what it should. */
export function pretendMac(o: { open?: boolean } = {}) {
  const items = new Map<string, string>();
  const lines: string[] = [];
  /** What the Keychain doesn't answer: a pattern of its commands. */
  const broken: { on?: RegExp } = {};
  const handle = (cmd: string, args: string[], input = '') => {
    if (cmd === '/usr/bin/sandbox-exec') return args.includes('/bin/echo') ? { stdout: 'ok\n' } : o.open ? { stdout: 'the-sandbox-is-open' } : { code: 1, stderr: 'Operation not permitted' };
    if (cmd !== 'security') return undefined;
    assert.deepEqual(args, ['-i'], 'nothing in the arguments');
    if (broken.on?.test(input)) return { code: 1, stderr: 'timed out', timedOut: true };
    let out = '';
    for (const line of input.trim().split('\n')) {
      lines.push(line);
      const words = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
      const at = (flag: string) => words[words.indexOf(flag) + 1];
      const id = `${words.at(-1)} ${at('-a')}`;
      if (words[0] === 'create-keychain') writeFileSync(words.at(-1)!, 'encrypted');
      if (words[0] === 'add-generic-password') items.set(id, Buffer.from(at('-X'), 'hex').toString());
      if (words[0] === 'delete-generic-password') items.delete(id);
      if (words[0] === 'find-generic-password') { if (!items.has(id)) return { code: 44, stderr: 'could not be found' }; out += `${items.get(id)}\n`; }
    }
    return { stdout: out };
  };
  let times = 0;
  /** As if another process replaced a saved key and opened the app with it: nothing in this one knows. */
  const elsewhere = (repo: string, key: string, value: string) => {
    for (const [id] of items) if (id.includes(key)) items.set(id, Buffer.from(value).toString('base64'));
    // Never the same time twice.
    const at = new Date(Date.now() + ++times).toISOString();
    writeFiles(join(process.env.HOME!, '.gridbuild/keys'), { 'apps.json': JSON.stringify({ [repo]: { keys: { [key]: at }, openedAt: at } }) });
  };
  return { items, lines, broken, handle, elsewhere };
}
