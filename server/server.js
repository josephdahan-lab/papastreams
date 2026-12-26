import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import crypto from 'crypto';
import { createRequire } from 'module';
import fs from 'fs/promises';
import { existsSync, copyFileSync, readFileSync, writeFileSync } from 'fs';
import dotenv from 'dotenv';
import { scanMusic, seedScan, getArtwork } from './musicScanner.js';
import Library from './library.js';
import Station from './station.js';
import People, { writeJson } from './people.js';

// Load environment variables
dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const require = createRequire(import.meta.url);

// The shared login of all Papa apps (see github papalogin). Everybody has a station of their own. "Look only" people
// may listen; skipping, liking and banning need "use"; the admin page needs "manage".
const papa = require('./papa-auth.cjs').create({
  app: 'papastreams', version: require('./package.json').version, people: true,
  manage: [['*', '/admin.html'], ['*', /^\/api\/admin\//]],
  features: [
    ['POST', '/api/skip', 'Skip a song'], ['POST', '/api/like', 'Like a song'], ['POST', '/api/ban', 'Ban a song'],
    ['POST', '/api/mode', 'Switch All / HD'], ['GET', '/cast.html', 'Cast'],
    ['GET', '/stream/liked', 'Play liked songs'], ['GET', '/stream/banned', 'Play banned songs']
  ],
  token: (req, p) => (req.method === 'GET' || req.method === 'HEAD') && p === '/stream' && !!castPerson(req)
});

const app = express();
const PORT = process.env.PORT || 3000;
const OLD = process.env.PAPASTREAMS_OLD || __dirname;                      // the lists of version 1, only read
const DATA = process.env.PAPASTREAMS_DATA || path.join(__dirname, 'data'); // listeners.json, people/<number>/
const CACHE_FILE = path.join(OLD, 'songs.cache.json');
const SETTINGS_FILE = path.join(OLD, 'settings.json');

let musicDirs = [];

async function loadSettings() {
  try {
    const d = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
    if (Array.isArray(d.musicDirs) && d.musicDirs.length) {
      musicDirs = d.musicDirs.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
    }
  } catch {}
  if (!musicDirs.length) {
    musicDirs = [process.env.MUSIC_DIR || '/nas/Music'];
  }
  for (const d of musicDirs) if (!(await fs.stat(d).catch(() => null))?.isDirectory()) console.error(`The music folder ${d} can't be found. The saved song list is still used.`);
}

async function saveSettings() {
  await writeJson(SETTINGS_FILE, { musicDirs });
}

await loadSettings();
await fs.mkdir(DATA, { recursive: true, mode: 0o700 });

const people = new People(path.join(DATA, 'listeners.json'), path.join(OLD, 'users.json'));
await people.load();

// A Chromecast fetches the music itself and can't log in, so the cast page gives it an address with a signed
// ticket: for /stream only, for one person, 12 hours.
const CAST_KEY = crypto.randomBytes(32);
const castMac = body => crypto.createHmac('sha256', CAST_KEY).update(body).digest('base64url');
const castTicket = person => { const body = `${person.id}.${Date.now() + 12 * 3600000}`; return `${body}.${castMac(body)}`; };
function castPerson(req) {
  const [id, until, mac] = String(new URL(req.url, 'http://x').searchParams.get('cast') || '').split('.');
  if (!mac || mac.length !== 43 || !crypto.timingSafeEqual(Buffer.from(mac.padEnd(43).slice(0, 43)), Buffer.from(castMac(`${id}.${until}`)))) return null;
  return Number(until) > Date.now() ? (id === EMERGENCY.id ? EMERGENCY : people.findById(id)) : null;
}

// ── Stations ──────────────────────────────────────────────────────────────────
const library = new Library();
const stations = new Map(); // number of the person → promise of their station

const oldList = name => { try { const d = JSON.parse(readFileSync(path.join(OLD, name), 'utf8')); return Array.isArray(d) ? { _legacy: d } : d; } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } };
// The lists of version 1 go to the person they belong to, once. The songs that were banned before there were people, and
// the play counts of the one station, go to the person who set the server up.
function moveIn(who, person) {
  const dir = papa.home(DATA, who), put = (name, list) => writeFileSync(path.join(dir, name), JSON.stringify(list, null, 2), { mode: 0o600, flag: 'wx' });
  if (person.old) for (const name of ['likes.json', 'banned.json']) {
    const list = oldList(name)[person.old];
    if (list?.length && !existsSync(path.join(dir, name))) put(name, list);
  }
  papa.adopt(DATA, who, to => {
    const file = path.join(to, 'banned.json'), mine = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [], more = (oldList('banned.json')._legacy || []).filter(s => !mine.some(x => x.path === s.path));
    if (more.length) writeFileSync(file, JSON.stringify([...more, ...mine], null, 2), { mode: 0o600 });
    if (existsSync(path.join(OLD, 'playcounts.json')) && !existsSync(path.join(to, 'playcounts.json'))) copyFileSync(path.join(OLD, 'playcounts.json'), path.join(to, 'playcounts.json'));
  });
  return dir;
}
function stationOf(who, person) {
  if (!stations.has(who.id)) stations.set(who.id, (async () => Station.open(moveIn(who, person), library))().catch(e => { stations.delete(who.id); throw e; }));
  return stations.get(who.id);
}

app.disable('x-powered-by');
app.use(papa.middleware);
app.use(express.json());

// req.user is the listener, req.station their radio. The emergency administrator is one too, but is not kept in the list.
const EMERGENCY = { id: 'emergency', username: 'emergency', totalMs: 0 };
app.use(async (req, res, next) => {
  const cast = req.papa.service === 'token';
  req.user = req.papa.id === EMERGENCY.id ? EMERGENCY : cast ? castPerson(req) : people.of(req.papa);
  if (!req.user) return res.status(403).json({ error: 'Only for people.' });
  try { req.station = await (cast ? stations.get(req.user.id) : stationOf(req.papa, req.user)); } catch (e) { return next(e); }
  if (!req.station) return res.status(404).json({ error: 'Open PapaStreams first.' });
  next();
});
const wrap = f => (req, res, next) => Promise.resolve(f(req, res, next)).catch(next);

// Plays a stream to one listener and counts the time, minute by minute so it shows while somebody listens.
// The web pages ask for ?format=aac; the Android app and cast devices get MP3.
function play(req, res, { manager }) {
  const format = req.query.format === 'aac' ? 'aac' : 'mp3';
  res.setHeader('Content-Type', format === 'aac' ? 'audio/aac' : 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.flushHeaders();
  if (req.method === 'HEAD') return res.end();
  const person = req.user;
  let since = Date.now(), owed = 0;
  const count = () => {
    const ms = Date.now() - since; since += ms; owed += ms;
    people.add(person, ms);
    const minutes = Math.floor(owed / 60000); owed -= minutes * 60000;
    if (minutes) papa.count(person.username, 'Minutes listened', minutes);
    if (person !== EMERGENCY) papa.total(person.username, 'Hours listened', +(person.totalMs / 3600000).toFixed(2));
  };
  const timer = setInterval(count, 60000);
  manager.addClient(res, format);
  res.on('close', () => { clearInterval(timer); manager.removeClient(res); if (owed + Date.now() - since > 30000) owed += 30000; count(); });
}

// Sends the song information as it changes.
function events(req, res, channel) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  const now = req.station.info(channel);
  if (now) res.write(`data: ${JSON.stringify(now)}\n\n`);
  channel.pages.add(res);
  res.on('close', () => channel.pages.delete(res));
}

app.get('/api/me', (req, res) => {
  res.json({ user: { ...people.show(req.user, req.papa.level === 'manage'), name: req.papa.name }, canChange: req.papa.level !== 'view', liked: req.station.liked.length, banned: req.station.banned.length });
});

// What PapaLogin shows on somebody's profile, and their part of "Download everything".
app.get('/api/mine', (req, res) => res.json({ counts: [[req.station.liked.length, 'liked song', 'liked songs'], [req.station.banned.length, 'banned song', 'banned songs']] }));
app.get('/api/mine/export', (req, res) => {
  const { liked, banned, counts } = req.station;
  res.json({ app: 'PapaStreams', hoursListened: people.show(req.user).hours, liked, banned, playCounts: counts });
});

app.get('/api/cast-ticket', (req, res) => res.json({ url: `/stream?cast=${castTicket(req.user)}` }));

// Admin — listening time. People, passwords and roles are in PapaLogin.
app.get('/api/admin/users', (req, res) => {
  res.json({ users: people.users.map(u => people.show(u)) });
});

// Admin — settings
app.get('/api/admin/settings', (req, res) => {
  res.json({ musicDirs });
});

app.post('/api/admin/settings', wrap(async (req, res) => {
  const { musicDirs: dirs } = req.body || {};
  if (!Array.isArray(dirs) || !dirs.length ||
      dirs.some(d => typeof d !== 'string' || !d.trim())) {
    return res.status(400).json({ error: 'musicDirs must be a non-empty array of folder paths' });
  }
  const wanted = [...new Set(dirs.map(d => path.resolve(d.trim())))];
  for (const d of wanted) {
    const st = await fs.stat(d).catch(() => null);
    if (!/^\/(nas|mnt|media|home|srv)\/./.test(d) || !st?.isDirectory()) return res.status(400).json({ error: `${d} isn't a folder under /nas, /mnt, /media, /srv or /home` });
  }
  musicDirs = wanted;
  await saveSettings();
  res.json({ musicDirs });
  // Trigger background rescan
  rescanAndApply().catch(e => console.error('Rescan after settings change failed:', e));
}));

// Pages of version 1, where everybody saw the lists of everybody
app.get(['/liked-user.html', '/banned-user.html'], (req, res) => res.redirect(301, req.path.replace('-user', '')));
// Web client
app.use(express.static(path.join(__dirname, 'public')));

// ── The music, and what plays ─────────────────────────────────────────────────
app.get('/stream', (req, res) => play(req, res, req.station.channel('main')));
app.get('/api/events', (req, res) => events(req, res, req.station.channel('main')));
app.get('/stream/:list(liked|banned)', (req, res) => {
  if (!req.station.songsFor(req.params.list).length) return res.status(404).json({ error: 'This list is empty' });
  play(req, res, req.station.channel(req.params.list));
});
app.get('/api/events/:list(liked|banned)', (req, res) => events(req, res, req.station.channel(req.params.list)));

app.get('/api/status', (req, res) => {
  res.json(req.station.info(req.station.channel('main')) || { title: 'PapaStreams', artist: 'Starting up…', album: '', nextSong: null });
});
app.get('/api/listeners', (req, res) => res.json({ count: req.station.radio.clients.size })); // devices of this person
app.get('/api/stats', (req, res) => res.json(library.stats(req.station.radio.songs)));
app.get('/api/playcounts', (req, res) => res.json(req.station.counts));

// ── Artwork (current song or specific) ────────────────────────────────────────
app.get('/api/artwork', wrap(async (req, res) => {
  let songPath = req.query.song;
  if (!songPath) {
    const song = req.station.radio.getCurrentSong();
    if (!song) return res.status(404).end();
    songPath = song.path;
  } else if (!library.byPath.has(songPath)) return res.status(404).end(); // only files of the music library

  const art = await getArtwork(songPath);
  if (!art) return res.status(404).end();

  res.setHeader('Cache-Control', req.query.song ? 'private, max-age=86400' : 'no-cache');
  if (art.filePath) {
    res.sendFile(art.filePath);
  } else {
    res.setHeader('Content-Type', /^image\/(jpe?g|png|gif|webp|bmp)$/i.test(art.mimeType) ? art.mimeType : 'image/jpeg');
    res.end(art.data);
  }
}));

// ── Buttons ───────────────────────────────────────────────────────────────────
app.post('/api/skip', (req, res) => {
  req.station.radio.skip();
  req.station.tell(req.station.channel('main'));
  res.json({ ok: true });
});

// The page says which song it shows, so a new song that starts at that moment is not liked or banned by accident.
const add = list => wrap(async (req, res) => {
  const song = req.body?.path ? library.byPath.get(String(req.body.path)) : req.station.radio.getCurrentSong();
  if (!song) return res.status(400).json({ error: 'No song playing' });
  res.json({ ok: true, new: await req.station.add(list, song), count: req.station[list].length });
});
const remove = (list, all) => wrap(async (req, res) => {
  if (!all && !req.body?.path) return res.status(400).json({ error: 'Path required' });
  const removed = await req.station.remove(list, all ? null : String(req.body.path));
  if (!all && !removed) return res.status(404).json({ error: 'This song is not in your list' });
  res.json({ ok: true, removed, count: req.station[list].length });
});
app.post('/api/like', add('liked'));
app.post('/api/ban', add('banned'));
app.post('/api/unlike', remove('liked'));
app.post('/api/unban', remove('banned'));
app.post('/api/unlike-all', remove('liked', true));
app.post('/api/unban-all', remove('banned', true));
app.post('/api/undo/:list(liked|banned)', wrap(async (req, res) => res.json({ ok: true, back: await req.station.putBack(req.params.list) })));
app.get('/api/:list(liked|banned)', (req, res) => res.json(req.station[req.params.list]));

// ── Music mode (All / HD) ─────────────────────────────────────────────────
app.get('/api/mode', (req, res) => res.json({ mode: req.station.mode }));
app.post('/api/mode', wrap(async (req, res) => {
  const { mode } = req.body || {};
  if (mode !== 'all' && mode !== 'hd') return res.status(400).json({ error: 'Mode must be "all" or "hd"' });
  await req.station.setMode(mode);
  res.json({ mode, songs: req.station.radio.songs.length });
}));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (!err.status || err.status >= 500) console.error(req.method, req.path, err.message);
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? 'This request can’t be read' : 'Your station can’t be opened right now' });
});

// ── Startup ───────────────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

async function applySongs(songs) {
  library.set(songs);
  for (const s of await Promise.allSettled(stations.values())) s.value?.refresh();
}

let scans = 0;
async function rescanAndApply() {
  const scan = ++scans;
  console.log(`Scanning music dirs: ${musicDirs.join(', ')} …`);
  const newSongs = await scanMusic(musicDirs);
  if (scan !== scans) return; // the folders were changed again meanwhile: the later scan counts
  if (newSongs.length === 0) {
    console.error('Scan found no audio files; the old list is kept.');
    return;
  }
  await writeJson(CACHE_FILE, newSongs, 0);
  await applySongs(newSongs);
  const stats = library.stats();
  console.log(`Library refreshed: ${stats.songs} songs, ${stats.artists} artists, ${stats.albums} albums, ${formatBytes(stats.totalSize)}`);
}

let cachedSongs = null;
try {
  cachedSongs = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
  console.log(`Loaded ${cachedSongs.length} songs from cache`);
  await applySongs(cachedSongs);
} catch {
  console.log(`No cache found — seeding with a few songs so playback can start …`);
  try {
    const seed = await seedScan(musicDirs, 20);
    if (seed.length > 0) {
      console.log(`Seeded ${seed.length} songs; full scan will run in background.`);
      await applySongs(seed);
    } else {
      console.error(`No audio files found in ${musicDirs.join(', ')}.`);
    }
  } catch (e) {
    console.error('Seed scan failed:', e);
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nPapaStreams is live!`);
  console.log(`  Web player  : http://localhost:${PORT}`);
  console.log(`  Audio stream : http://localhost:${PORT}/stream\n`);
  if (cachedSongs) {
    const stats = library.stats();
    console.log(`  Library:`);
    console.log(`    ${stats.songs} songs`);
    console.log(`    ${stats.artists} artists`);
    console.log(`    ${stats.albums} albums`);
    console.log(`    ${formatBytes(stats.totalSize)} total\n`);
  }
});

// Saves what is still waiting before the service stops.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    await Promise.allSettled([...(await Promise.allSettled(stations.values())).map(s => s.value?.flush()), people.timer && people.save(), papa.send()]);
    process.exit(0);
  });
}
