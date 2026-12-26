'use strict';
// PapaLogin client for Node apps (Express or plain http). One file, no packages. The same file is copied into
// every project; change it only in papalogin/client and run papalogin/deploy/sync-clients.sh.
//
//   const papa = require('./papa-auth.cjs').create({ app: 'papabookmarks', version: '2.1.0', manage: [['PUT', '/api/settings']] });
//   app.use(papa.middleware);          // before everything else; then req.papa = { id, user, name, level }
//
// With "people: true" an app keeps things for each person: req.papa.id never changes, papa.place(folder, id) is where they go.
//
// Settings: ~/.config/papalogin/<app>.json, written by "node cli.js add-app" in papalogin. Without that file the
// app answers nobody (PAPA_LOGIN=off in the environment turns the login off on purpose).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const VERSION = '1.2.0';
const HOUR = 3600, DAY = 86400;
const FRESH = 60, STALE = 15 * 60;     // seconds: how long a confirmed session is trusted before asking again
const OFFLINE = 7 * DAY;               // how long sessions stay good when PapaLogin does not answer
const VISIT = 30 * 60;                 // a new visit is counted after this pause
const RANK = { none: 0, view: 1, use: 2, manage: 3 };
const PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^169\.254\./, /^::1$/, /^fd/i, /^fe[89ab]/i];
const now = () => Math.floor(Date.now() / 1000);
const PERSON = /^(p[0-9a-f]{16}|local|emergency)$/; // the number of a person, also the name of their folder
const rnd = (n = 18) => crypto.randomBytes(n).toString('base64url');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const mac = (key, purpose, body) => crypto.createHmac('sha256', key).update(`${purpose}.${body}`).digest('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const sign = (key, purpose, obj) => { const b = Buffer.from(JSON.stringify(obj)).toString('base64url'); return `${b}.${mac(key, purpose, b)}`; };
function verify(key, purpose, text) {
  const [b, s, extra] = String(text || '').split('.');
  if (!b || !s || extra !== undefined || !same(s, mac(key, purpose, b))) return null;
  try { const o = JSON.parse(Buffer.from(b, 'base64url').toString()); return o && typeof o === 'object' && !(o.e && o.e < now() - 60) ? o : null; } catch { return null; }
}
function totpStep(secret, input, last) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', given = String(input || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return 0;
  const key = Buffer.from([...secret].map(c => A.indexOf(c).toString(2).padStart(5, '0')).join('').match(/.{8}/g).map(b => parseInt(b, 2)));
  const step = Math.floor(Date.now() / 30000);
  for (const s of [step - 1, step, step + 1]) {
    const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(s));
    const h = crypto.createHmac('sha1', key).update(m).digest(), o = h[19] & 15;
    if (s > last && same(String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'), given)) return s;
  }
  return 0;
}

const STYLE = 'body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f5f7fb;color:#1d2330}main{max-width:420px;margin:8vh auto;padding:20px 22px;background:#fff;border:1px solid #d8dee9;border-radius:14px}h1{font-size:1.4rem;margin:0 0 .4em}label{display:block;margin:12px 0}input{display:block;box-sizing:border-box;width:100%;padding:10px;margin-top:4px;font:inherit;border:1px solid #b6bfcc;border-radius:9px;background:inherit;color:inherit}button,.b{display:inline-block;padding:10px 18px;font:inherit;font-weight:600;border:0;border-radius:9px;background:#4051b5;color:#fff;text-decoration:none;cursor:pointer}.bad{color:#b3261e}@media(prefers-color-scheme:dark){body{background:#0e1116;color:#e6edf3}main{background:#161b22;border-color:#2a313c}a{color:#9db0ff}.b{color:#fff}.bad{color:#ff8a80}}';
const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><h1>${esc(title)}</h1>${inner}</main></body></html>`;

function create(opt) {
  const dir = process.env.PAPA_LOGIN_DIR || path.join(os.homedir(), '.config/papalogin');
  const off = process.env.PAPA_LOGIN === 'off';
  let cfg = null, problem = '';
  if (!off) { try { cfg = JSON.parse(fs.readFileSync(path.join(dir, `${opt.app}.json`), 'utf8')); if (!cfg.key || !cfg.url) throw new Error('incomplete'); } catch (e) { cfg = null; problem = e.code === 'ENOENT' ? 'no settings file' : e.message; } }
  const mode = off ? 'off' : cfg ? cfg.login || 'all' : 'broken';
  if (mode === 'broken') console.error(`PapaLogin: ${path.join(dir, `${opt.app}.json`)}: ${problem}. Nobody can log in until this is fixed (papalogin/cli.js add-app ${opt.app}).`);
  const id = cfg ? cfg.app : opt.app, COOKIE = `papa_${opt.app.replace(/[^a-z0-9]/g, '_')}`, eFile = path.join(dir, 'emergency.json');
  const eLog = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'papalogin-emergency.log');
  const seen = new Map(), used = new Map(), visits = new Map(), fails = new Map(), tickets = new Map();
  let counts = new Map(), totals = new Map(), events = [], upAt = 0, up = true, lastStep = 0;
  // Web servers also accept /API/Tiles/ or /api//tiles for /api/tiles: what needs "manage" is looked up in both spellings.
  // The same for /x/../admin.html: the part that sends files tidies it up.
  const plain = p => { try { p = decodeURIComponent(p); } catch { /* as it is */ } return path.posix.normalize(p.toLowerCase().replace(/[\\/]+/g, '/')).replace(/(.)\/$/, '$1'); };
  const rule = (list, req, p) => (list || []).some(r => r instanceof RegExp ? r.test(p) : Array.isArray(r) ? (r[0] === '*' || r[0] === req.method) && (r[1] instanceof RegExp ? r[1].test(p) : r[1] === p) : r === p);

  // ---- talking to PapaLogin
  async function call(what, msg, wait = 2500) {
    const q = rnd();
    try {
      const r = await fetch(`${cfg.url}/papa/api/${what}`, { method: 'POST', body: sign(cfg.key, what, { ...msg, q, t: now() }), headers: { 'X-Papa-App': id, 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(wait), redirect: 'error' });
      const a = r.ok ? verify(cfg.key, `${what}-answer`, await r.text()) : null;
      up = true; upAt = Date.now();
      return a && a.q === q ? a : r.status >= 500 ? null : { ok: false, refused: true };
    } catch { up = false; upAt = Date.now(); return null; }
  }
  async function reachable() {
    if (Date.now() - upAt > (up ? 5000 : 1000)) { try { up = (await fetch(`${cfg.url}/papa/api/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { up = false; } upAt = Date.now(); }
    return up;
  }
  // The signed cookie says who it is; PapaLogin is asked now and then whether that is still true.
  async function person(req, res) {
    const s = verify(cfg.key, 'session', cookies(req)[COOKIE]);
    if (!s || s.a !== id) return null;
    if (s.k === 'emergency' && !s.s) return { user: 'emergency', name: 'Emergency administrator', level: 'manage', id: 'emergency', admin: true, welcomed: true, emergency: true };
    let k = seen.get(s.s);
    const age = k ? now() - k.at : Infinity;
    const ask = async () => {
      const a = await call('check', { s: s.s, h: hostname(req) });
      if (a) { k = { at: now(), ok: a.ok, i: a.i, u: a.u, n: a.n, l: a.l, ad: a.ad, f: a.f, w: a.w, st: a.st, apps: a.apps }; seen.set(s.s, k); } else if (k) k.at = now() - FRESH - STALE + 30; // no answer: try again in 30 seconds
      return a;
    };
    if (age > STALE) {
      const a = await ask();
      if (!a) return now() - s.c < OFFLINE ? { id: s.i, user: s.u, name: s.n, level: s.l, admin: !!k?.ad, first: !!k?.f, welcomed: true, offline: true, sid: s.s, apps: k?.apps } : null;
      if (a.ok && (now() - s.c > HOUR || s.i !== a.i)) setCookie(res, COOKIE, sign(cfg.key, 'session', { ...s, i: a.i, u: a.u, n: a.n, l: a.l, c: now(), e: now() + 180 * DAY }), 180 * DAY);
    } else if (age > FRESH && !k.busy) { k.busy = true; ask().finally(() => { const x = seen.get(s.s); if (x) x.busy = false; }); }
    return k.ok ? { id: k.i, user: k.u, name: k.n, level: k.l, admin: !!k.ad, first: !!k.f, welcomed: k.w !== false, start: k.st, sid: s.s, apps: k.apps } : null;
  }

  // ---- counting: only names of features and numbers, sent every minute
  function count(user, feature, n = 1, service) {
    if (!cfg || !user) return;
    const u = typeof user === 'string' ? user : user.user, t = Math.floor(now() / 3600) * 3600, key = JSON.stringify([u, feature, service || '', t]);
    if (counts.size < 5000 || counts.has(key)) counts.set(key, (counts.get(key) || 0) + n);
  }
  const total = (user, name, value) => { if (cfg && user) totals.set(JSON.stringify([user, name]), value); };
  async function send() {
    if (!cfg || (!counts.size && !totals.size && !events.length)) return;
    const c = counts, t = totals, ev = events; counts = new Map(); totals = new Map(); events = [];
    const a = await call('usage', { items: [...c].slice(0, 2000).map(([k, n]) => { const [u, f, s, at] = JSON.parse(k); return { u, f, s, t: at, n }; }), totals: [...t].map(([k, v]) => { const [u, name] = JSON.parse(k); return { u, k: name, v }; }), events: ev }, 5000);
    if (!a) { for (const [k, n] of c) if (counts.size < 5000) counts.set(k, (counts.get(k) || 0) + n); for (const [k, v] of t) if (!totals.has(k)) totals.set(k, v); events = [...ev, ...events].slice(-100); }
  }
  const timer = setInterval(() => {
    send().catch(() => {});
    const t = now();
    for (const [k, v] of seen) if (t - v.at > DAY) seen.delete(k);
    for (const [k, v] of used) if (v < t) used.delete(k);
    for (const [k, v] of visits) if (t - v > VISIT) visits.delete(k);
    for (const [k, v] of fails) if (t - v[v.length - 1] > 900) fails.delete(k);
  }, Number(process.env.PAPA_SEND_MS) || 60000);
  timer.unref();
  function visit(user) { if (now() - (visits.get(user) || 0) > VISIT) count(user, 'Visit'); visits.set(user, now()); }

  // ---- small http helpers
  const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(p => { const i = p.indexOf('='); return i < 0 ? ['', ''] : [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const hostname = req => String(req.headers.host || '').replace(/:\d+$/, '');
  const peer = req => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const proxied = req => ['127.0.0.1', '::1'].includes(peer(req));
  const ip = req => (proxied(req) && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',').pop().trim() : peer(req));
  const https = req => proxied(req) && req.headers['x-forwarded-proto'] === 'https';
  function setCookie(res, name, value, age) { const old = [].concat(res.getHeader('Set-Cookie') || []).filter(c => !c.startsWith(`${name}=`)); res.setHeader('Set-Cookie', [...old, `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${https(res.req) ? '; Secure' : ''}`]); }
  function reply(res, status, body, type = 'text/html; charset=utf-8', headers = {}) { res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...headers }); res.end(res.req.method === 'HEAD' ? undefined : body); }
  const json = (res, status, obj) => reply(res, status, JSON.stringify(obj), 'application/json');
  const goto = (res, url) => reply(res, 302, '', 'text/plain', { Location: url });
  const local = p => (/^\/(?![/\\])[^\\\r\n]*$/.test(String(p || '')) ? String(p) : '/');
  const loginUrl = req => { const h = hostname(req), u = new URL(cfg.url); if ((cfg.same_host || []).includes(h)) u.hostname = h; return u.origin; };
  async function start(req, res, next) {
    if (!await reachable()) return reply(res, 503, page('The login service doesn’t answer', `<p>PapaLogin on ${esc(new URL(cfg.url).hostname)} can’t be reached. People who are already logged in can go on.</p><p><a class="b" href="${esc(local(next))}">Try again</a></p>${fs.existsSync(eFile) ? '<p><a href="/papa-login/emergency">Emergency login for the administrator</a></p>' : ''}`), undefined, { 'Retry-After': '30' });
    const state = rnd();
    setCookie(res, `papa_go_${state.slice(0, 8)}`, `${state}.${Buffer.from(local(next)).toString('base64url')}`, 900);
    return goto(res, `${loginUrl(req)}/papa/go?${new URLSearchParams({ app: id, to: `${https(req) ? 'https' : 'http'}://${req.headers.host}`, state })}`);
  }
  async function form(req) { const parts = []; let n = 0; for await (const b of req) { n += b.length; if (n > 20000) throw new Error('too large'); parts.push(b); } return new URLSearchParams(Buffer.concat(parts).toString()); }
  function note(kind, req) {
    const e = { kind, t: new Date().toISOString(), from: ip(req), agent: String(req.headers['user-agent'] || '').slice(0, 160) };
    events.push(e);
    try { fs.mkdirSync(path.dirname(eLog), { recursive: true }); fs.appendFileSync(eLog, `${e.t} ${opt.app} ${kind} ${e.from} ${JSON.stringify(e.agent)}\n`, { mode: 0o600 }); } catch (x) { console.error('PapaLogin: the emergency log cannot be written:', x.message); }
    console.error(`PapaLogin: ${kind} login from ${e.from}`);
  }
  const record = () => { try { return JSON.parse(fs.readFileSync(eFile, 'utf8')); } catch { return null; } };
  async function emergency(req, res) {
    const r = record();
    if (!r) return reply(res, 404, page('No emergency login', '<p>It has not been set up on this server.</p>'));
    const show = (status, err) => reply(res, status, page('Emergency login', `<p>For the administrator, when the normal login doesn’t work. It lasts one hour and every use is recorded.</p>${err ? `<p class="bad">${esc(err)}</p>` : ''}<form method="post"><label>Emergency password<input type="password" name="password" autocomplete="off" required autofocus></label>${r.totp ? '<label>Code from the authenticator app<input name="code" autocomplete="one-time-code" autocapitalize="none" required></label>' : ''}<button>Log in</button></form><p><a href="/">Back</a></p>`));
    if (req.method !== 'POST') return show(200);
    const recent = k => (fails.get(k) || []).filter(t => now() - t < 900), a = ip(req);
    if (recent(a).length >= 5 || recent('*').length >= 20) return show(429, 'Too many tries. Wait 15 minutes.');
    for (const k of [a, '*']) fails.set(k, [...recent(k), now()]); // counted before the slow check, so tries at the same time count too
    const f = await form(req), [, n, rr, p, salt, hash] = String(r.password).split('$'), want = Buffer.from(hash, 'base64url');
    const got = await scrypt(String(f.get('password')).normalize('NFKC'), Buffer.from(salt, 'base64url'), want.length, { N: +n, r: +rr, p: +p, maxmem: 256 * n * rr });
    let ok = crypto.timingSafeEqual(got, want);
    if (ok && r.totp) {
      const step = totpStep(r.totp, f.get('code'), lastStep), h = crypto.createHash('sha256').update(String(f.get('code') || '').replace(/[\s-]/g, '').toLowerCase()).digest('base64url');
      if (step) lastStep = step;
      else if ((r.recovery || []).includes(h)) { r.recovery = r.recovery.filter(x => x !== h); fs.writeFileSync(`${eFile}.tmp`, JSON.stringify(r, null, 1), { mode: 0o600 }); fs.renameSync(`${eFile}.tmp`, eFile); } else ok = false;
    }
    note(ok ? 'emergency' : 'emergency-failed', req);
    if (!ok) return show(401, 'The password or the code is wrong.');
    fails.delete(a);
    setCookie(res, COOKIE, sign(cfg.key, 'session', { a: id, k: 'emergency', e: now() + HOUR }), HOUR);
    return goto(res, '/');
  }

  // ---- pages of the login itself, the same in every app
  async function own(req, res, p, q) {
    if (mode === 'off' && !/^\/papa-login\/(bar\.(js|css)|me)$/.test(p)) return reply(res, 404, page('Not found', '<p><a class="b" href="/">Back</a></p>'));
    switch (p) {
      case '/papa-login/bar.js': return reply(res, 200, BAR_JS, 'text/javascript; charset=utf-8', { 'Cache-Control': 'max-age=300' });
      case '/papa-login/bar.css': return reply(res, 200, BAR_CSS, 'text/css; charset=utf-8', { 'Cache-Control': 'max-age=300' });
      case '/papa-login/me': {
        const u = mode === 'off' ? null : await person(req, res);
        return json(res, 200, u ? { user: u.user, name: u.name, level: u.level, admin: !!u.admin, offline: !!u.offline, emergency: !!u.emergency, app: id, apps: u.apps || [], home: `${loginUrl(req)}/papa/` } : { user: null, login: mode !== 'off' });
      }
      case '/papa-login/used': { // the page says which of its features was used; only names from opt.clicks count
        const u = req.method === 'POST' && await person(req, res), name = u ? [...(await form(req)).keys()][0] : '';
        if (u && (opt.clicks || []).includes(name)) count(u.user, name);
        return reply(res, 204, '', 'text/plain');
      }
      case '/papa-login/start': return start(req, res, q.get('next'));
      case '/papa-login/return': {
        const t = verify(cfg.key, 'ticket', q.get('ticket')), state = String(q.get('state') || ''), name = `papa_go_${state.slice(0, 8).replace(/[^\w-]/g, '')}`, [st, next] = String(cookies(req)[name] || '').split('.');
        if (!t || t.a !== id || t.st !== state || !same(st || '', state) || used.has(state) || t.o !== `${https(req) ? 'https' : 'http'}://${req.headers.host}`) return reply(res, 400, page('Start again', '<p>This login was too old or was started elsewhere.</p><p><a class="b" href="/">Continue</a></p>'));
        used.set(state, now() + 300);
        setCookie(res, name, '', 0);
        seen.delete(t.s);
        setCookie(res, COOKIE, sign(cfg.key, 'session', { a: id, k: t.k, i: t.i, u: t.u, n: t.n, l: t.l, s: t.s, c: now(), e: now() + (t.k === 'emergency' ? HOUR : 180 * DAY) }), t.k === 'emergency' ? HOUR : 180 * DAY);
        return goto(res, local(Buffer.from(next || '', 'base64url').toString()));
      }
      case '/papa-login/logout': {
        if (req.method !== 'POST') return reply(res, 405, '', 'text/plain');
        const s = verify(cfg.key, 'session', cookies(req)[COOKIE]);
        if (s && s.s) { seen.delete(s.s); await call('check', { s: s.s, logout: true, ip: ip(req) }); }
        // The Papa apps on this server share one host name, so all of them forget this browser at once.
        for (const n of Object.keys(cookies(req))) if (/^papa_[\w-]+$/.test(n)) setCookie(res, n, '', 0);
        return reply(res, 303, '', 'text/plain', { Location: `${loginUrl(req)}/papa/bye` });
      }
      case '/papa-login/emergency': return emergency(req, res);
      default: return reply(res, 404, page('Not found', '<p><a class="b" href="/">Back</a></p>'));
    }
  }

  async function guard(req, res) { // true when the app may go on
    // the address exactly as the app will see it: new URL() would read //api/x as a server called "api", and tidy up /../
    const [whole, search = ''] = (req.url.startsWith('/') ? req.url : req.url.replace(/^[a-z]+:\/\/[^/?#]*/i, '') || '/').split('#')[0].split(/\?([^]*)/), p = whole, u = { searchParams: new URLSearchParams(search) }, safe = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); res.setHeader('Referrer-Policy', 'same-origin');
    if (!PRIVATE.some(r => r.test(ip(req)))) { reply(res, 403, 'Only from the home network.', 'text/plain'); return false; }
    if (p === '/api/health' && !opt.ownHealth && safe) { json(res, 200, { ok: true, app: opt.app, version: opt.version, login: mode }); return false; }
    if (!safe) { // a change must come from the app's own page, not from another website open in the same browser
      const o = req.headers.origin;
      if (o ? o.replace(/^https?:\/\//, '') !== req.headers.host : req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) { json(res, 403, { error: 'refused: not sent by this app' }); return false; }
    }
    if (mode === 'off') { req.papa = { id: 'local', user: 'local', name: 'Local', level: 'manage', admin: true, first: true, welcomed: true }; if (p.startsWith('/papa-login/')) { await own(req, res, p, u.searchParams); return false; } return true; }
    if (rule(opt.open, req, p)) return true;
    if (mode === 'broken') { reply(res, 503, page('PapaLogin isn’t set up for this app', `<p>On the server run <code>node cli.js add-app ${esc(opt.app)}</code> in the papalogin folder, then restart this app.</p>`)); return false; }
    if (p.startsWith('/papa-login/')) { await own(req, res, p, u.searchParams); return false; }
    const bearer = String(req.headers.authorization || '').match(/^Papa (.+)$/);
    if (bearer) { // another Papa app
      const t = verify(cfg.key, 'service', bearer[1]);
      // PapaLogin itself reads what one person has here: for the counts on their profile and for "Download everything".
      if (t && t.a === id && t.f === 'papalogin' && PERSON.test(t.p || '') && opt.people && safe && /^\/api\/mine(\/[a-z]+)?$/.test(p)) { req.papa = { id: t.p, user: t.u, name: t.n, first: !!t.o, level: 'view', service: 'papalogin' }; return true; }
      if (t && t.a === id && rule(opt.services, req, p)) { req.papa = { user: null, service: t.f, level: 'view' }; return true; }
      json(res, 401, { error: 'refused' }); return false;
    }
    if (opt.token && await opt.token(req, p)) { req.papa = { user: null, service: 'token', level: 'use' }; return true; }
    const who = await person(req, res);
    const need = rule(opt.manage, req, p) || rule(opt.manage, req, plain(p)) ? 'manage' : safe || rule(opt.view, req, p) ? 'view' : 'use';
    if (!who) {
      if (mode === 'changes' && need === 'view') { req.papa = { user: null, level: 'view' }; return true; }
      // Programs that check whether the app is alive follow no login: they get a plain redirect, also when PapaLogin is off.
      if (safe && !p.startsWith('/api/')) { if (/text\/html/.test(req.headers.accept || '')) await start(req, res, req.url); else goto(res, `/papa-login/start?next=${encodeURIComponent(local(req.url))}`); } else reply(res, 401, JSON.stringify({ error: 'Log in first.', login: '/papa-login/start' }), 'application/json', { 'X-Papa-Login': 'needed' });
      return false;
    }
    if (RANK[who.level] < RANK[need]) { if (safe && !p.startsWith('/api/')) reply(res, 403, page('Not for your role', '<p>Ask the administrator.</p><p><a class="b" href="/">Back</a></p>')); else json(res, 403, { error: 'Your role can’t do this.' }); return false; }
    if (opt.people && !PERSON.test(who.id || '')) { reply(res, 503, page('PapaLogin has to be updated or can’t be reached', '<p>This app needs it to know whose things to show.</p><p><a class="b" href="/">Try again</a></p>'), undefined, { 'Retry-After': '30' }); return false; }
    req.papa = who;
    visit(who.user);
    const f = (opt.features || []).find(([m, r]) => (m === '*' || m === req.method) && (r instanceof RegExp ? r.test(p) : r === p));
    if (f) res.once('finish', () => { if (res.statusCode < 400) count(who.user, f[2]); });
    return true;
  }
  const middleware = (req, res, next) => { guard(req, res).then(ok => { if (ok) next(); }, e => { console.error('PapaLogin:', e.message); if (res.headersSent) res.destroy(); else reply(res, 500, page('Something went wrong', '<p>Try again in a moment.</p>')); }); };

  // Reads from another Papa app with a ticket from PapaLogin.
  async function fetchFrom(app, url, options = {}) {
    let t = tickets.get(app);
    if (mode !== 'off' && (!t || t.until < now() + 60)) { const a = await call('service', { to: app }); if (a?.ok) { t = a; tickets.set(app, t); } }
    return fetch(url, { ...options, headers: { ...options.headers, ...(t ? { Authorization: `Papa ${t.ticket}` } : {}) } });
  }
  // Where an app keeps the things of one person.
  function place(folder, who) { const i = typeof who === 'string' ? who : who?.id; if (!PERSON.test(i || '')) throw new Error('nobody'); return path.join(folder, 'people', i); }
  // The other people who use this app too: [{ id, name }]. Null when PapaLogin doesn't answer.
  async function others(who) { if (mode === 'off' || !who?.sid) return []; const a = await call('people', { s: who.sid }); return a ? a.people || [] : null; }
  // The folder of a person, made when it is not there yet. Their name goes next to it, for backups: those work without the login.
  const cards = {};
  function home(folder, who) {
    const dir = place(folder, who), card = JSON.stringify({ user: who.user, name: who.name }), file = path.join(dir, 'who.json');
    if (cards[dir] === card && fs.existsSync(file)) return dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(file, card, { mode: 0o600 }); cards[dir] = card;
    return dir;
  }
  // What everybody shared before "people: true" goes to the person who set this server up, one time only: copy(folder)
  // puts it there. What was made while the login was still off comes along too.
  const adopted = {};
  function adopt(folder, who, copy) {
    if (!who?.first || adopted[folder] === who.id) return;
    const mark = path.join(folder, 'adopted.json'); let m = null;
    try { m = JSON.parse(fs.readFileSync(mark, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!m || (m.who === 'local' && who.id !== 'local')) {
      const to = home(folder, who), from = place(folder, 'local');
      if (m && fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, force: false, preserveTimestamps: true }); else copy(to);
      fs.writeFileSync(`${mark}.tmp`, JSON.stringify({ who: who.id, when: new Date().toISOString() }), { mode: 0o600 }); fs.renameSync(`${mark}.tmp`, mark);
    }
    adopted[folder] = who.id;
  }
  return { place, home, adopt, others, loginUrl: req => (cfg ? `${loginUrl(req)}/papa/` : ''), middleware, guard, count, total, send, fetchFrom, mode, version: VERSION };
}

const BAR_CSS = `.papa-top{position:relative;z-index:2147483000;display:flex;align-items:center;gap:6px;box-sizing:border-box;height:48px;padding:0 12px;background:#1f1639;border-bottom:3px solid;border-image:linear-gradient(90deg,#ffc83d,#ff7a4d,#ff4f8b,#a63df5,#3d7bff,#12c2a9) 1;color:#fff;font:14px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:left}
.papa-top *{all:unset;box-sizing:border-box}
.papa-top .papa-logo{display:flex;align-items:center;gap:8px;padding:4px 6px;border-radius:8px;font-weight:700;cursor:pointer}.papa-top .papa-logo img{display:block;width:28px;height:30px}
.papa-top .papa-i{display:flex;align-items:center;gap:7px;height:34px;padding:0 10px;border-radius:9px;color:#fff;white-space:nowrap;cursor:pointer}.papa-top .papa-i:hover,.papa-top .papa-logo:hover{background:rgba(255,255,255,.14)}
.papa-top .papa-me{background:rgba(255,255,255,.12);padding-left:5px;border-radius:17px}.papa-top .papa-face{display:block;width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,#ffc83d,#ff4f8b);color:#2c1550;font-weight:800;line-height:26px;text-align:center}.papa-top .papa-name{max-width:16ch;overflow:hidden;text-overflow:ellipsis}
.papa-top .papa-in{background:#fff;color:#1f1639;font-weight:700}.papa-top .papa-in:hover{background:#ffe9a8}.papa-top .papa-out{border:1px solid rgba(255,255,255,.4)}
.papa-top .papa-gap{flex:1}.papa-top .papa-w{position:relative;display:block}
.papa-top .papa-menu{position:absolute;top:42px;right:0;display:block;width:230px;max-height:min(70vh,560px);overflow:auto;padding:8px;border:1px solid #4b3d78;border-radius:14px;background:#1f1639;box-shadow:0 14px 40px rgba(0,0,0,.45)}.papa-top .papa-left{right:auto;left:0}
.papa-top .papa-menu .papa-i{display:flex;width:100%;height:38px}.papa-top .papa-menu .papa-i[aria-current]{background:rgba(255,255,255,.14);font-weight:700}.papa-top .papa-note{display:block;padding:4px 10px 8px;color:#c9c0e6;white-space:normal}.papa-top .papa-line{display:block;height:1px;margin:6px 4px;background:#4b3d78}
.papa-top :focus-visible{outline:3px solid #ffc83d;outline-offset:1px}.papa-top [hidden]{display:none}
@media (max-width:760px){.papa-top{padding:0 8px;gap:4px}.papa-top .papa-wide{display:none}}
@media (max-width:430px){.papa-top .papa-name{max-width:8ch}.papa-top .papa-i{padding:0 8px}.papa-top .papa-me{padding-left:4px}}
.papa-gone{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483001;padding:10px 16px;border-radius:12px;background:#1f1639;color:#fff;font:15px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4)}.papa-gone a{color:#ffc83d;font-weight:700;margin-left:10px}
@media screen{.papa-top~body{height:auto;min-height:calc(100vh - 48px)}}
@media print{.papa-top,.papa-gone{display:none}}`;
const BAR_JS = `(()=>{'use strict';if(window.papaBar)return;window.papaBar=true;
const el=(t,p,...k)=>{const e=document.createElement(t);Object.assign(e,p);e.append(...k.filter(x=>x!=null));return e};
const LOGO='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 210"><linearGradient id="t" x2="1" y2="1"><stop stop-color="#ffc233"/><stop offset=".48" stop-color="#ff6b5e"/><stop offset="1" stop-color="#8a3df5"/></linearGradient><rect x="6" y="11" width="188" height="188" rx="56" fill="url(#t)"/><g fill="#fff"><path fill-rule="evenodd" d="M70 41h41a37 37 0 0 1 0 74H83v45a11.500 11.500 0 0 1-23 0V51a10 10 0 0 1 10-10zm13 23v28h27a14 14 0 0 0 0-28z"/><rect x="72" y="128" width="34" height="14" rx="6"/><rect x="72" y="152" width="44" height="14" rx="6"/></g></svg>');
document.head.append(el('link',{rel:'stylesheet',href:'/papa-login/bar.css?v=2'}));
// The bar stands before the page itself (not in it), so it never covers a header and no layout of the app can move it.
const bar=el('div',{className:'papa-top'});bar.setAttribute('role','navigation');bar.setAttribute('aria-label','Papa apps and account');
const place=()=>{if(!bar.isConnected)document.documentElement.insertBefore(bar,document.body)};
const here=()=>'/papa-login/start?next='+encodeURIComponent(location.pathname+location.search+location.hash);
const real=window.fetch;let gone=false,open=null;
const logo=(href,title)=>el('a',{className:'papa-logo',href,title},el('img',{src:LOGO,alt:''}),el('span',{className:'papa-wide'},'Papa apps'));
const link=(href,text,cls)=>el('a',{className:'papa-i '+(cls||''),href},text);
const close=()=>{if(open){open.menu.hidden=true;open.b.setAttribute('aria-expanded','false');open=null}};
function drop(b,menu){const w=el('div',{className:'papa-w'},b,menu);b.type='button';menu.hidden=true;b.setAttribute('aria-expanded','false');b.setAttribute('aria-haspopup','true');
 b.onclick=()=>{const was=open&&open.b===b;close();if(!was){menu.hidden=false;b.setAttribute('aria-expanded','true');open={b,menu}}};return w}
function loggedOut(){close();bar.replaceChildren(logo('/','Start page'),el('span',{className:'papa-gap'}),link(here(),'Log in','papa-in'));place()}
function out(){if(gone)return;gone=true;loggedOut();document.body.append(el('div',{className:'papa-gone',role:'alert'},'You are logged out.',el('a',{href:here()},'Log in')))}
function leave(m){real('/papa-login/logout',{method:'POST',redirect:'manual'}).finally(()=>{location.href=m.emergency?'/':m.home+'bye'})}
const quit=(m,cls)=>{const b=el('button',{type:'button',className:'papa-i '+cls,title:'Logs you out of all Papa apps on this device'},'Log out');b.onclick=()=>leave(m);return b};
function loggedIn(m){
 const admin=m.admin?[link(m.home+'admin/activity','Statistics'),link(m.home+'admin/people','People'),link(m.home+'admin/roles','Roles')]:[];
 const apps=m.apps.map(a=>{const l=link(a.url,a.name);if(a.id===m.app)l.setAttribute('aria-current','page');return l});
 const me=el('button',{className:'papa-i papa-me',title:'Your profile'},el('span',{className:'papa-face'},(m.name||'?').trim().charAt(0).toUpperCase()),el('span',{className:'papa-name'},m.name||m.user),'▾');me.setAttribute('aria-label','Profile of '+(m.name||m.user));
 const menu=el('div',{className:'papa-menu'},el('span',{className:'papa-note'},m.offline?'The login service doesn’t answer. You can go on.':m.emergency?'Emergency login, for one hour':'User name: '+m.user),m.emergency?null:link(m.home+'profile','My profile'),...admin,el('span',{className:'papa-line'}),quit(m,''));
 bar.replaceChildren(logo(m.home,'All your Papa apps'),...(apps.length?[drop(el('button',{className:'papa-i'},'Apps ▾'),el('div',{className:'papa-menu papa-left'},...apps))]:[]),el('span',{className:'papa-gap'}),
  ...(m.admin?[link(m.home+'admin/activity','Statistics','papa-wide'),link(m.home+'admin/people','People','papa-wide')]:[]),drop(me,menu),quit(m,'papa-out'));place()}
document.addEventListener('click',e=>{if(open&&!bar.contains(e.target))close()});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&open){const b=open.b;close();b.focus()}});
window.fetch=async(...a)=>{const r=await real(...a);if(r.status===401&&r.headers.get('X-Papa-Login'))out();return r};
window.papaUsed=n=>{real('/papa-login/used',{method:'POST',body:new URLSearchParams([[n,'']])}).catch(()=>{})};
real('/papa-login/me').then(r=>r.json()).then(m=>{window.papaUser=m;document.dispatchEvent(new CustomEvent('papa-user',{detail:m}));if(m.user)loggedIn({...m,apps:m.apps||[]});else if(m.login)loggedOut()}).catch(()=>{})})();`;

module.exports = { create, VERSION, BAR_JS, BAR_CSS, STYLE };
