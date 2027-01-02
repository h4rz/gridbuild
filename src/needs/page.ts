// The page itself: one file with its own style and script, and nothing from anywhere else. Text from a job is put in
// as text, never as HTML: part of it was written by the AI engineer, or by whoever wrote the issue.
export const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gridbuild needs you</title>
<style>
:root{color-scheme:light dark;--fg:light-dark(#18171c,#f1f0f4);--dim:light-dark(#66636d,#a5a2ae);--back:light-dark(#f3f2f5,#121117);--card:light-dark(#fff,#1b1a22);--line:light-dark(#dddbe2,#383541);--ok:light-dark(#17723a,#5ccb85);--bad:light-dark(#b42318,#ff8a7d);--brand:light-dark(#6c3ccb,#b794ff);--on:light-dark(#fff,#1b1530)}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px 16px;background:var(--back);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:420px;min-height:460px;border:1px solid var(--line);border-radius:26px;background:var(--card);padding:26px 22px 20px;display:flex;flex-direction:column;gap:14px}
h1{margin:0;font-size:22px;line-height:1.25;font-weight:650;text-wrap:balance}h1:focus{outline:none}
p{margin:0;overflow-wrap:anywhere}.dim{color:var(--dim);font-size:14px}
code{font:600 14px/1.4 ui-monospace,monospace;overflow-wrap:anywhere}
button{font:inherit;cursor:pointer;border:0;background:none;color:inherit;min-height:44px;border-radius:10px}
button:focus-visible,input:focus-visible,pre:focus-visible{outline:3px solid var(--brand);outline-offset:2px}
button[disabled]{opacity:.55;cursor:default}
.row{display:block;width:100%;text-align:left;border-top:1px solid var(--line);border-radius:0;padding:14px 0 2px}
.row b,.row span{display:block}.row i{font-style:normal;color:var(--brand);font-weight:600;font-size:14px}.row:hover i{text-decoration:underline}
.main{background:var(--brand);color:var(--on);font-weight:600;padding:11px;width:100%}.side{color:var(--dim);font-size:14px;width:100%}
.end{margin-top:auto;display:grid;gap:10px;padding-top:8px}
fieldset{margin:0;border:0;min-width:0}legend{float:left;width:100%;padding:0}legend+*{clear:both}.pick{display:flex;align-items:center;gap:10px;min-height:44px}input[type=checkbox]{margin:0;width:20px;height:20px;flex:none;accent-color:var(--brand)}input:not([type=checkbox]){font:inherit;width:100%;height:46px;border:1.5px solid var(--brand);border-radius:10px;padding:0 12px;background:transparent;color:inherit}.bad input{border-color:var(--bad)}
.box{background:color-mix(in srgb,var(--fg) 8%,transparent);border-radius:10px;padding:12px 14px;font-size:14px}
pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.5 system-ui,sans-serif;max-height:50vh;overflow:auto}
ul{list-style:none;margin:0;padding:0;display:grid;gap:12px}ul:empty{display:none}li{display:grid;grid-template-columns:24px 1fr}li .dim{display:block}
[role=alert]{font-size:14px}[role=alert]:empty{display:none}.ok{color:var(--ok);font-weight:700}.no{color:var(--bad);font-weight:700}.wait{color:var(--brand);font-weight:700}
</style></head>
<body><main id="main" aria-live="polite"><p class="dim">Opening…</p><noscript>This page needs JavaScript.</noscript></main>
<script>
(() => {
  const main = document.getElementById('main');
  let session = null, timer = 0, screen = 0;
  try { session = sessionStorage.getItem('gridbuild'); } catch {}
  const h = (tag, props, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v); }
    e.append(...kids.flat().filter((x) => x !== undefined && x !== null && x !== false));
    return e;
  };
  const show = (title, ...kids) => {
    clearTimeout(timer); screen++;
    const head = h('h1', { tabindex: '-1' }, title);
    main.replaceChildren(head, ...kids.flat().filter(Boolean));
    document.title = title;
    return head;
  };
  const end = (...kids) => h('div', { class: 'end' }, ...kids);
  const go = (text, fn, cls = 'main') => h('button', { type: 'button', class: cls, onclick: fn }, text);
  const back = () => go('Back to the list', list, 'side');
  const ended = () => { show('This page has ended', h('p', {}, 'A link works once, and runs out after ten minutes. Open a new one in Terminal:'), h('p', { class: 'box' }, h('code', {}, 'gridbuild needs-you'))); };
  const ask = async (name, body) => {
    let r;
    try { r = await fetch('/api/' + name, { method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'x-gridbuild': session } : {}) }, body: JSON.stringify(body || {}) }); } catch { ended(); throw null; }
    const reply = await r.json().catch(() => ({}));
    if (r.status === 401) { session = null; try { sessionStorage.removeItem('gridbuild'); } catch {} ended(); throw null; }
    if (!r.ok) throw new Error(reply.error || 'That didn\\'t work.');
    return reply;
  };
  const quiet = (p) => p.catch((err) => { if (err) problem(err.message); });
  const problem = (text) => { show('That didn\\'t work', h('p', {}, text), end(back())); };
  const later = (fn, ms) => { const on = screen; timer = setTimeout(() => { if (on === screen) fn(); }, ms); };

  const list = () => quiet((async () => {
    const on = screen;
    const r = await ask('list');
    if (on !== screen) return;
    const open = { key: 'Add key', plan: 'Read plan', 'sign-in': 'See how' };
    const what = (n) => n.kind === 'key' ? (n.key.saved ? 'Checking a key' : n.key.wrong ? 'A key didn\\'t work' : 'Add a key') : n.kind === 'plan' ? 'Approve a plan' : n.title;
    const app = (n) => r.needs.some((x) => x.at && x.where === n.where && x.at.repo !== n.at.repo) ? n.at.repo : n.where;
    const about = (n) => n.kind === 'key' ? n.job + ', ' + app(n) : n.kind === 'plan' ? n.job + ', ' + app(n) + ', about ' + n.plan.lines + ' lines' : 'On ' + n.where;
    const jobs = r.running === 1 ? '1 other job is' : r.running + ' other jobs are';
    show(r.needs.length ? 'Gridbuild needs you' : 'Nothing needs you now',
      r.needs.map((n) => h('button', { type: 'button', class: 'row', onclick: () => openNeed(n, r.goesTo) }, h('b', {}, what(n)), h('span', { class: 'dim' }, about(n)), h('i', {}, n.kind === 'key' && n.key.saved ? 'See how it goes' : open[n.kind]))),
      end(h('p', { class: 'dim' }, r.running ? jobs + ' waiting or running. Nothing for you to do there.' : r.needs.length ? 'No other jobs are running.' : 'You can close this page.')));
    later(list, 10000);
  })());

  const openNeed = (n, goesTo) => {
    if (n.kind === 'plan') return plan(n);
    if (n.kind === 'sign-in') return show(n.title, h('p', {}, 'On ' + n.where + ', open Terminal and run:'), h('p', { class: 'box' }, h('code', {}, n.signIn.command)), h('p', { class: 'dim' }, 'Gridbuild goes on by itself after that.'), end(back()));
    if (n.key.saved) return live(n, goesTo);
    return n.key.wrong ? wrong(n, goesTo, n.key.why) : key(n, goesTo);
  };
  const marks = { ok: ['ok', '✓'], no: ['no', '✕'], wait: ['wait', '•'] };
  const lines = (steps) => steps.map((s) => h('li', {}, h('span', { class: marks[s.state][0], 'aria-hidden': 'true' }, marks[s.state][1]), h('span', {}, s.text, s.note && h('span', { class: 'dim' }, s.note))));
  const form = (n, goesTo, label) => {
    // How it goes on the other machines, which don't wait for this one.
    const there = h('ul', {});
    const look = () => { const on = screen; ask('job', { id: n.id }).then((r) => {
      if (on !== screen || !r.there) return;
      there.replaceChildren(...lines(r.there));
      if (r.there.some((s) => s.state === 'wait')) later(look, 3000);
    }, () => {}); };
    setTimeout(look);
    const said = h('p', { class: 'no', role: 'alert' });
    const input = h('input', { type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': n.key.name, placeholder: 'Paste it here', required: true });
    const save = h('button', { class: 'main' }, label);
    const field = h('div', {}, input);
    const [self, ...others] = goesTo[n.id] || ['this Mac'];
    const picks = others.map((name) => h('input', { type: 'checkbox', value: name }));
    const where = h('fieldset', { class: 'box' }, h('legend', { class: 'dim' }, 'Goes to'), h('p', {}, self), picks.map((p) => h('label', { class: 'pick' }, p, 'Also to ' + p.value)), h('p', {}, h('b', {}, 'Stored '), 'encrypted, hidden from logs'));
    return h('form', { class: 'end', onsubmit: (e) => {
      e.preventDefault();
      const value = input.value;
      if (!value.trim()) return;
      save.disabled = true; save.textContent = 'Saving…'; said.textContent = '';
      ask('save', { id: n.id, value, machines: picks.filter((p) => p.checked).map((p) => p.value) }).then(() => { input.value = ''; live(n, goesTo); }, (err) => { if (!err) return; input.value = ''; save.disabled = false; save.textContent = label; field.className = 'bad'; said.textContent = err.message; input.focus(); });
    } }, there, where, h('p', { class: 'dim' }, 'Use a test key. The app\\'s code can read it.'), field, said, save, go('Skip this', () => skip(n, goesTo), 'side'), back());
  };
  const key = (n, goesTo) => {
    show(n.where + ' needs a key', h('code', {}, n.key.name), h('p', { class: 'dim' }, n.key.why + ' ' + n.job + ' in ' + n.key.repo + ' waits for it.'), form(n, goesTo, 'Save and check'));
    main.querySelector('input[type=password]').focus();
  };
  const wrong = (n, goesTo, why) => {
    show('That key didn\\'t work', h('code', {}, n.key.name), h('p', {}, h('span', { class: 'no', 'aria-hidden': 'true' }, '✕ '), why),
      h('p', { class: 'dim' }, 'Check that you copied the whole key, and that it belongs to ' + n.key.repo + '.'), form(n, goesTo, 'Try again'));
    main.querySelector('input[type=password]').focus();
  };
  // Nothing else says so once it has left the list.
  const settled = (n, r) => r.next ? show(n.job + ' can go on', h('p', { class: 'box' }, r.next), end(back())).focus() : list();
  const skip = (n, goesTo) => {
    show(n.job + ' will go on without it', h('p', {}, 'Gridbuild will finish the job, and the pull request will say:'),
      h('p', { class: 'box' }, h('b', {}, 'Video '), 'NOT CHECKED', h('br'), h('span', { class: 'dim' }, 'A key for this screen was missing.')),
      h('p', { class: 'dim' }, 'A key you already saved stays on this Mac. To delete it: ', h('code', {}, 'gridbuild secret remove ' + n.key.name), ' in ' + n.key.repoDir),
      end(go('Continue without it', (e) => { e.target.disabled = true; quiet(ask('skip', { id: n.id }).then((r) => settled(n, r))); }), go('Add the key instead', () => key(n, goesTo), 'side'))).focus();
  };
  const plan = (n) => {
    show('Plan for ' + n.job, h('p', { class: 'dim' }, n.at.repo + ', about ' + n.plan.lines + ' lines changed'), h('pre', { class: 'box', tabindex: '0' }, n.plan.text || 'The plan is on the issue.'),
      end(go('Approve', (e) => { e.target.disabled = true; quiet(ask('approve', { id: n.id }).then((r) => settled(n, r))); }), back())).focus();
  };
  const live = (n, goesTo) => {
    const rows = h('ul', {}), note = h('p', { class: 'box' }), skips = go('Skip this', () => skip(n, goesTo), 'side');
    skips.hidden = true;
    show('Checking your key', rows, end(note, skips, back())).focus();
    const look = () => quiet((async () => {
      const on = screen;
      const r = await ask('job', { id: n.id });
      if (on !== screen) return;
      // It needs another key too, or the same one again.
      if (r.need && r.need.id !== n.id) { const all = await ask('list'); if (on !== screen) return; const next = all.needs.find((x) => x.id === r.need.id); if (next) return openNeed(next, all.goesTo); }
      if (r.missing) return key(r.need, goesTo);
      if (r.wrong) return wrong(r.need || n, goesTo, r.wrong);
      rows.replaceChildren(...lines(r.steps));
      note.replaceChildren(h('b', {}, r.job), h('br'), r.next);
      skips.hidden = !r.stuck;
      later(look, 2000);
    })());
    look();
  };

  const start = async () => {
    const token = location.hash.slice(1);
    if (token) {
      history.replaceState(null, '', '/');
      session = null;
      const r = await ask('open', { token });
      session = r.session;
      try { sessionStorage.setItem('gridbuild', session); } catch {}
    }
    if (!session) return ended();
    await list();
  };
  addEventListener('hashchange', () => quiet(start()));
  quiet(start());
})();
</script></body></html>
`;
