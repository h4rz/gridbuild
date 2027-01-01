// The "Gridbuild needs you" page, for a browser on this Mac. It listens on this machine only (127.0.0.1). A link
// opens it once and runs out; the browser then holds a secret of its own, sent as a header, so another website can
// neither read the page nor press its buttons. What you paste goes straight to the Keychain and never comes back.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hideKeys } from '../redact.ts';
import { PAGE } from './page.ts';

const LINK_MS = 10 * 60_000;
const SESSION_MS = 12 * 3600_000;
const LARGEST = 64 * 1024;

/** What the page can do, by name. Each gets what the page sent, and returns what to show. */
export type Actions = Record<string, (body: Record<string, unknown>) => Promise<unknown>>;

/** Something to tell the person as it is. */
export class Say extends Error {}

export interface NeedsPage {
  /** A new link. It works once, for ten minutes. */
  link(): string;
  close(): Promise<void>;
}

const hash = (tag: string) => `'sha256-${createHash('sha256').update(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(PAGE)![1]).digest('base64')}'`;
const HEADERS = {
  'content-security-policy': `default-src 'none'; script-src ${hash('script')}; style-src ${hash('style')}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

/** Secrets that are good until a time. Compared in a way that takes as long for a near miss. */
function secrets(ms: number, now: () => number) {
  const all: { digest: Buffer; until: number }[] = [];
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const find = (s: unknown) => (typeof s === 'string' ? all.findIndex((x) => x.until > now() && timingSafeEqual(x.digest, digest(s))) : -1);
  return {
    make() { const s = randomBytes(32).toString('base64url'); all.push({ digest: digest(s), until: now() + ms }); return s; },
    good: (s: unknown) => find(s) >= 0,
    /** True once. */
    use(s: unknown) { const i = find(s); if (i < 0) return false; all.splice(i, 1); return true; },
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > LARGEST) return undefined;
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export async function serveNeeds(actions: Actions, o: { now?: () => number } = {}): Promise<NeedsPage> {
  const now = o.now ?? Date.now;
  const links = secrets(LINK_MS, now);
  const sessions = secrets(SESSION_MS, now);
  let own = '';

  const answer = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { ...HEADERS, 'content-type': 'application/json' });
    res.end(JSON.stringify(body, (_key, v) => (typeof v === 'string' ? hideKeys(v) : v)));
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A website can point its own name at this machine. Its requests then carry that name.
    if (req.headers.host !== own) return answer(res, 403, { error: 'Not this page.' });
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    const name = /^\/api\/([a-z]+)$/.exec(req.url ?? '')?.[1];
    if (!name) return answer(res, 404, { error: 'Nothing here.' });
    const site = req.headers['sec-fetch-site'];
    if (req.method !== 'POST' || req.headers.origin !== `http://${own}` || (site !== undefined && site !== 'same-origin') || req.headers['content-type'] !== 'application/json') return answer(res, 403, { error: 'Not this page.' });
    const body = await readBody(req);
    if (!body) return answer(res, 400, { error: 'That makes no sense.' });
    if (name === 'open') return links.use(body.token) ? answer(res, 200, { session: sessions.make() }) : answer(res, 401, { error: 'ended' });
    if (!sessions.good(req.headers['x-gridbuild'])) return answer(res, 401, { error: 'ended' });
    const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
    if (!action) return answer(res, 404, { error: 'Nothing here.' });
    try { answer(res, 200, (await action(body)) ?? {}); } catch (err) {
      answer(res, err instanceof Say ? 400 : 500, { error: err instanceof Error ? err.message : 'That didn\'t work.' });
    }
  };

  const server: Server = createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) answer(res, 500, { error: 'That didn\'t work.' }); else res.end(); }); });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  own = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    // After the #: a browser never sends that part anywhere.
    link: () => `http://${own}/#${links.make()}`,
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
