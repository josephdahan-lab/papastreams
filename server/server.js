import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs/promises';
import dotenv from 'dotenv';
import { scanMusic, seedScan, getArtwork } from './musicScanner.js';
import StreamManager from './streamManager.js';
import AuthStore, { parseCookies } from './auth.js';
import PasswordResetManager from './passwordReset.js';

// Load environment variables
dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3000;
const CACHE_FILE = path.join(__dirname, 'songs.cache.json');
const BANNED_FILE = path.join(__dirname, 'banned.json');
const LIKES_FILE = path.join(__dirname, 'likes.json');
const PLAYCOUNTS_FILE = path.join(__dirname, 'playcounts.json');
const USERS_FILE = path.join(__dirname, 'users.json');
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const RESET_TOKENS_FILE = path.join(__dirname, 'reset-tokens.json');

const LOSSLESS_EXTS = new Set(['.flac', '.wav', '.alac', '.ape']);

function isHdSong(song) {
  if (!song) return false;
  if (song.lossless) return true;
  const ext = path.extname(song.path || '').toLowerCase();
  return LOSSLESS_EXTS.has(ext);
}

// Higher score = higher quality. Lossless outranks anything lossy; within a
// tier, higher bitrate wins.
function qualityScore(song) {
  if (!song) return -1;
  const losslessBoost = isHdSong(song) ? 1_000_000_000 : 0;
  return losslessBoost + (song.bitrate || 0);
}

// Normalised key that groups variants of the same track (same artist + title).
// Songs without both fields are left unresolvable — they play as-is.
function songKey(song) {
  if (!song) return null;
  const artist = String(song.artist || '').trim().toLowerCase();
  const title = String(song.title || '').trim().toLowerCase();
  if (!artist || !title) return null;
  return `${artist}\u0000${title}`;
}

// Map from songKey → best-quality variant in the current library.
// Rebuilt in applySongs() whenever the library changes.
let bestByKey = new Map();

function rebuildBestVariantIndex(songs) {
  const m = new Map();
  for (const s of songs) {
    const k = songKey(s);
    if (!k) continue;
    const cur = m.get(k);
    if (!cur || qualityScore(s) > qualityScore(cur)) m.set(k, s);
  }
  bestByKey = m;
}

function resolveBestVariant(song) {
  if (!song) return song;
  const k = songKey(song);
  if (!k) return song;
  const best = bestByKey.get(k);
  return best || song;
}

let musicDirs = [];

async function loadSettings() {
  try {
    const d = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
    if (Array.isArray(d.musicDirs) && d.musicDirs.length) {
      musicDirs = d.musicDirs.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
    }
  } catch {}
  if (!musicDirs.length) {
    musicDirs = [process.env.MUSIC_DIR || '/mnt/plex/Music'];
  }
}

async function saveSettings() {
  await fs.writeFile(SETTINGS_FILE, JSON.stringify({ musicDirs }, null, 2));
}

await loadSettings();

const auth = new AuthStore(USERS_FILE, SESSIONS_FILE);
await auth.load();

const passwordReset = new PasswordResetManager(RESET_TOKENS_FILE);
await passwordReset.load();

// Initialize email transporter from environment variables
if (process.env.EMAIL_USER && process.env.EMAIL_PASSWORD) {
  passwordReset.initializeTransporter({
    type: process.env.EMAIL_TYPE || 'gmail', // 'gmail' or 'smtp'
    email: process.env.EMAIL_USER,
    password: process.env.EMAIL_PASSWORD,
    // For custom SMTP:
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT,
    secure: process.env.SMTP_SECURE === 'true',
  });
}

const stream = new StreamManager(s => resolveBestVariant(s));
const metaClients = new Set();

// Per-user banned-song playback state. A new StreamManager + SSE client set is
// created on demand the first time a given user's banned playlist is requested.
const userBannedStreams = new Map();     // userId -> StreamManager
const userBannedMetaClients = new Map(); // userId -> Set<res>

function getUserBannedStream(userId) {
  let sm = userBannedStreams.get(userId);
  if (sm) return sm;

  sm = new StreamManager(s => resolveBestVariant(s));
  userBannedStreams.set(userId, sm);
  const clients = new Set();
  userBannedMetaClients.set(userId, clients);

  sm.on('songChange', song => {
    const payload = `data: ${JSON.stringify(toInfo(song, sm.getNextSong()))}\n\n`;
    for (const client of clients) {
      try { client.write(payload); }
      catch { clients.delete(client); }
    }
  });
  sm.on('songFinished', song => {
    incrementPlayCount(song.path).catch(e => console.error('Failed to increment play count:', e));
  });

  const userSongs = (bannedByUser[userId] || [])
    .map(b => pickBannedPlayable(b))
    .filter(Boolean);
  sm.loadSongs(userSongs);
  return sm;
}

// Per-user liked-song playback state. Same lazy pattern as banned streams.
const userLikedStreams = new Map();     // userId -> StreamManager
const userLikedMetaClients = new Map(); // userId -> Set<res>

function getUserLikedStream(userId) {
  let sm = userLikedStreams.get(userId);
  if (sm) return sm;

  sm = new StreamManager(s => resolveBestVariant(s));
  userLikedStreams.set(userId, sm);
  const clients = new Set();
  userLikedMetaClients.set(userId, clients);

  sm.on('songChange', song => {
    const payload = `data: ${JSON.stringify(toInfo(song, sm.getNextSong()))}\n\n`;
    for (const client of clients) {
      try { client.write(payload); }
      catch { clients.delete(client); }
    }
  });
  sm.on('songFinished', song => {
    incrementPlayCount(song.path).catch(e => console.error('Failed to increment play count:', e));
  });

  const userSongs = (likedByUser[userId] || [])
    .map(l => pickLikedPlayable(l))
    .filter(Boolean);
  sm.loadSongs(userSongs);
  return sm;
}

// Given a stored liked entry, pick the playable library song: best variant by
// key, else exact path match.
function pickLikedPlayable(likedEntry) {
  const k = songKey(likedEntry);
  if (k && bestByKey.has(k)) return bestByKey.get(k);
  return fullLibrary.find(s => s.path === likedEntry.path) || null;
}

function isValidLikeOwner(id) {
  return !!auth.findById(id);
}

// Given a stored banned entry, pick the playable library song to put in the
// banned playlist: the best-quality variant by key, falling back to an exact
// path match if the key isn't in the current library.
function pickBannedPlayable(bannedEntry) {
  const k = songKey(bannedEntry);
  if (k && bestByKey.has(k)) return bestByKey.get(k);
  return fullLibrary.find(s => s.path === bannedEntry.path) || null;
}

function isValidBannedOwner(id) {
  if (id === '_legacy') return true;
  return !!auth.findById(id);
}

let bannedByUser = {};   // { [userId]: Song[] }  (special key "_legacy" for pre-migration)
let likedByUser  = {};   // { [userId]: Song[] }
let playCounts = {};  // In-memory play counts cache
let currentMode = 'all'; // 'all' or 'hd'
let allSongs = [];       // full unfiltered song list (minus banned)
let fullLibrary = [];    // full library incl. banned — used to restore songs on unban

app.use(express.json());

// Allow all origins (local network radio)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

// Attach req.user from the ps_session cookie
app.use((req, res, next) => {
  const cookies = parseCookies(req.headers.cookie);
  req.sessionToken = cookies.ps_session || null;
  req.user = auth.userFromToken(req.sessionToken);
  next();
});

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Forbidden' });
  next();
}

function blockAdminListening(req, res, next) {
  // Only the built-in "admin" account is locked out of listening.
  // Other admin-role users can still use the player.
  if (req.user && req.user.username.toLowerCase() === 'admin') {
    return res.status(403).json({ error: 'The built-in admin account cannot listen to music' });
  }
  next();
}

function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `ps_session=${token}; Path=/; HttpOnly; Max-Age=31536000; SameSite=Lax`);
}

// ── Auth endpoints ────────────────────────────────────────────────────────────
app.post('/api/register', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const user = await auth.register(username, password);
    const { token } = await auth.login(username, password);
    setSessionCookie(res, token);
    res.json({ user: auth.publicUser(user) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const { token, user } = await auth.login(username, password);
    setSessionCookie(res, token);
    res.json({ user: auth.publicUser(user) });
  } catch (e) {
    res.status(401).json({ error: e.message });
  }
});

app.post('/api/logout', async (req, res) => {
  await auth.logout(req.sessionToken);
  res.setHeader('Set-Cookie', 'ps_session=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});

// ── Password Reset endpoints ──────────────────────────────────────────────────
app.post('/api/forgot-password', async (req, res) => {
  try {
    const { username, email } = req.body || {};
    
    if (!username || !email) {
      return res.status(400).json({ error: 'Username and email are required' });
    }

    const user = auth.findByUsername(username);
    if (!user) {
      // Don't reveal whether user exists for security
      return res.json({ message: 'If the account exists, a reset code will be sent to the email' });
    }

    const result = await passwordReset.requestPasswordReset(user, email);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const { token, code, newPassword } = req.body || {};

    if (!token || !code || !newPassword) {
      return res.status(400).json({ error: 'Token, code, and new password are required' });
    }

    if (newPassword.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }

    // Validate token and code
    const userId = await passwordReset.completePasswordReset(token, code);

    // Update user password
    const user = await auth.updateUser(userId, { password: newPassword });

    res.json({
      success: true,
      message: 'Password reset successful',
      user: auth.publicUser(user),
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/validate-reset-token', async (req, res) => {
  try {
    const { token, code } = req.body || {};

    if (!token || !code) {
      return res.status(400).json({ error: 'Token and code are required' });
    }

    const tokenData = passwordReset.validateResetToken(token, code);
    res.json({
      valid: true,
      username: tokenData.username,
      message: 'Reset token is valid',
    });
  } catch (e) {
    res.status(400).json({ error: e.message, valid: false });
  }
});


app.get('/api/me', (req, res) => {
  res.json({ user: req.user ? auth.publicUser(req.user) : null });
});

app.get('/api/leaderboard', requireAuth, (req, res) => {
  res.json({ leaderboard: auth.leaderboard(10) });
});

// Current listener count on the main stream. Drives the play/pause behaviour
// on the client: if this user is the only listener they may actually pause the
// shared ffmpeg process; otherwise pausing only mutes locally.
app.get('/api/listeners', requireAuth, (req, res) => {
  res.json({ count: stream.clients.size });
});

// Admin — users
app.get('/api/admin/users', requireAdmin, (req, res) => {
  res.json({ users: auth.users.map(u => auth.publicUser(u)) });
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const { username, password, isAdmin } = req.body || {};
    const user = await auth.register(username, password);
    if (isAdmin === true) {
      await auth.setAdmin(user.id, true);
    }
    res.json({ user: auth.publicUser(user) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const user = await auth.updateUser(req.params.id, req.body || {});
    res.json({ user: auth.publicUser(user) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/users/:id/delete', requireAdmin, async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: "You can't delete yourself" });
  }
  await auth.deleteUser(req.params.id);
  res.json({ ok: true });
});

// Admin — settings
app.get('/api/admin/settings', requireAdmin, (req, res) => {
  res.json({ musicDirs });
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const { musicDirs: dirs } = req.body || {};
  if (!Array.isArray(dirs) || !dirs.length ||
      dirs.some(d => typeof d !== 'string' || !d.trim())) {
    return res.status(400).json({ error: 'musicDirs must be a non-empty array of folder paths' });
  }
  musicDirs = dirs.map(d => d.trim()).filter(Boolean);
  await saveSettings();
  res.json({ musicDirs });
  // Trigger background rescan
  rescanAndApply().catch(e => console.error('Rescan after settings change failed:', e));
});

// Web client
app.use(express.static(path.join(__dirname, 'public')));

// ── Banned songs persistence ──────────────────────────────────────────────────
// Storage shape: { [userId]: Song[] }. The special key "_legacy" holds songs
// that were banned before the per-user feature existed (nobody can unban them
// through normal user flow — an admin could edit banned.json manually).
async function loadBanned() {
  try {
    const data = await fs.readFile(BANNED_FILE, 'utf8');
    const parsed = JSON.parse(data);
    if (Array.isArray(parsed)) {
      // Legacy flat-array format: migrate under "_legacy" key
      return parsed.length ? { _legacy: parsed } : {};
    }
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function saveBanned() {
  await fs.writeFile(BANNED_FILE, JSON.stringify(bannedByUser, null, 2));
}

function getAllBannedPaths() {
  const paths = new Set();
  for (const songs of Object.values(bannedByUser)) {
    for (const s of songs) paths.add(s.path);
  }
  return paths;
}

function isPathBannedByAnyone(path) {
  for (const songs of Object.values(bannedByUser)) {
    if (songs.some(s => s.path === path)) return true;
  }
  return false;
}

function userBanList(userId) {
  if (!bannedByUser[userId]) bannedByUser[userId] = [];
  return bannedByUser[userId];
}

// ── Liked songs persistence ───────────────────────────────────────────────────
// Storage shape: { [userId]: Song[] }. No legacy bucket — likes were introduced
// after multi-user support, so every entry always has a real owner.
async function loadLikes() {
  try {
    const data = await fs.readFile(LIKES_FILE, 'utf8');
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function saveLikes() {
  await fs.writeFile(LIKES_FILE, JSON.stringify(likedByUser, null, 2));
}

function userLikeList(userId) {
  if (!likedByUser[userId]) likedByUser[userId] = [];
  return likedByUser[userId];
}

// ── Play counts persistence ───────────────────────────────────────────────────
async function loadPlayCounts() {
  try {
    const data = await fs.readFile(PLAYCOUNTS_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return {};
  }
}

async function savePlayCounts(counts) {
  await fs.writeFile(PLAYCOUNTS_FILE, JSON.stringify(counts, null, 2));
}

async function incrementPlayCount(songPath) {
  playCounts[songPath] = (playCounts[songPath] || 0) + 1;
  await savePlayCounts(playCounts);
  return playCounts[songPath];
}

// ── Audio stream ──────────────────────────────────────────────────────────────
app.get('/stream', requireAuth, blockAdminListening, (req, res) => {
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.flushHeaders();

  const userId = req.user.id;
  const startedAt = Date.now();
  stream.addClient(res);
  req.on('close', () => {
    stream.removeClient(res);
    auth.addListenMs(userId, Date.now() - startedAt);
  });
});

// ── Server-Sent Events (metadata) ─────────────────────────────────────────────
app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send current song immediately on connect
  const current = stream.getCurrentSong();
  if (current) {
    res.write(`data: ${JSON.stringify(toInfo(current, stream.getNextSong()))}\n\n`);
  }

  metaClients.add(res);
  req.on('close', () => metaClients.delete(res));
});

// ── Status (polling fallback) ─────────────────────────────────────────────────
app.get('/api/status', requireAuth, (req, res) => {
  const song = stream.getCurrentSong();
  res.json(song ? toInfo(song, stream.getNextSong()) : {
    title: 'PapaStreams', artist: 'Starting up…', album: '', nextSong: null,
  });
});

// ── Library stats ─────────────────────────────────────────────────────────────
app.get('/api/stats', requireAuth, (req, res) => {
  const songs = stream.songs;
  const artists = new Set();
  const albums = new Set();
  let totalSize = 0;

  for (const song of songs) {
    artists.add(song.artist);
    albums.add(`${song.artist}\0${song.album}`);
    totalSize += song.size || 0;
  }

  res.json({
    songs: songs.length,
    artists: artists.size,
    albums: albums.size,
    totalSize,
  });
});

// ── Play counts ───────────────────────────────────────────────────────────────
app.get('/api/playcount/:path', requireAuth, async (req, res) => {
  const counts = await loadPlayCounts();
  const decodedPath = decodeURIComponent(req.params.path);
  const count = counts[decodedPath] || 0;
  res.json({ path: decodedPath, count });
});

app.get('/api/playcounts', requireAuth, async (req, res) => {
  const counts = await loadPlayCounts();
  res.json(counts);
});

// ── Artwork (current song or specific) ────────────────────────────────────────
app.get('/api/artwork', requireAuth, async (req, res) => {
  let songPath = req.query.song;
  if (!songPath) {
    const song = stream.getCurrentSong();
    if (!song) return res.status(404).end();
    songPath = song.path;
  }

  const art = await getArtwork(songPath);
  if (!art) return res.status(404).end();

  res.setHeader('Cache-Control', 'no-cache');
  if (art.filePath) {
    res.sendFile(art.filePath);
  } else {
    res.setHeader('Content-Type', art.mimeType || 'image/jpeg');
    res.end(art.data);
  }
});

// ── Control endpoints ─────────────────────────────────────────────────────────
app.post('/api/skip', requireAuth, (req, res) => {
  stream.skip();
  res.json({ ok: true });
});

app.post('/api/ban', requireAuth, async (req, res) => {
  const song = stream.getCurrentSong();
  if (!song) return res.status(400).json({ error: 'No song playing' });

  const userId = req.user.id;
  const list = userBanList(userId);

  // Already in this user's list? No-op.
  if (list.some(s => s.path === song.path)) {
    return res.json({ ok: true, alreadyBanned: true });
  }

  const wasBannedBefore = isPathBannedByAnyone(song.path);

  const bannedSong = {
    path: song.path,
    title: song.title,
    artist: song.artist,
    album: song.album,
    bannedAt: Date.now(),
  };
  list.push(bannedSong);
  await saveBanned();

  // Add the song to the banner's personal banned playlist (per-user stream).
  const userStream = getUserBannedStream(userId);
  if (!userStream.songs.some(s => s.path === song.path)) {
    userStream.addSong(song);
  }

  // Only remove from the main shared stream the first time the song is banned
  // by anyone — another user banning it shouldn't re-trigger the skip.
  if (!wasBannedBefore) {
    // Remove every list entry that is (or resolves to) the same track so
    // duplicate lower-quality variants don't slip through.
    const key = songKey(song);
    const variantPaths = key
      ? stream.songs.filter(s => songKey(s) === key || s.path === song.path).map(s => s.path)
      : [song.path];
    stream.removeByPaths(variantPaths);

    const newCurrent = stream.getCurrentSong();
    if (newCurrent) {
      const payload = `data: ${JSON.stringify(toInfo(newCurrent, stream.getNextSong()))}\n\n`;
      for (const client of metaClients) {
        try { client.write(payload); }
        catch { metaClients.delete(client); }
      }
    }
  }

  res.json({ ok: true, song: bannedSong });
});

// Current user's personal banned playlist (kept as a flat array for backwards compat)
app.get('/api/banned', requireAuth, (req, res) => {
  res.json(userBanList(req.user.id));
});

// Public view: every user's banned playlist plus any legacy orphans
app.get('/api/banned/all', requireAuth, (req, res) => {
  const playlists = [];
  for (const [key, songs] of Object.entries(bannedByUser)) {
    if (!Array.isArray(songs) || songs.length === 0) continue;
    if (key === '_legacy') {
      playlists.push({
        userId: '_legacy',
        username: 'Legacy',
        isLegacy: true,
        songs,
      });
      continue;
    }
    const user = auth.findById(key);
    if (!user) continue; // user was deleted — skip orphaned list
    playlists.push({
      userId: user.id,
      username: user.username,
      isLegacy: false,
      songs,
    });
  }
  // Stable ordering: legacy last, then alphabetical by username
  playlists.sort((a, b) => {
    if (a.isLegacy !== b.isLegacy) return a.isLegacy ? 1 : -1;
    return a.username.localeCompare(b.username);
  });
  res.json({ playlists });
});

app.post('/api/unban-all', requireAuth, async (req, res) => {
  // The caller can clear their own list, or the legacy (orphan) list.
  const requestedOwner = req.body && req.body.owner;
  const targetId = requestedOwner === '_legacy' ? '_legacy' : req.user.id;
  if (targetId !== '_legacy' && targetId !== req.user.id) {
    return res.status(403).json({ error: "You can't modify another user's playlist" });
  }
  const list = bannedByUser[targetId];
  if (!list || list.length === 0) {
    return res.json({ ok: true, removed: 0 });
  }
  const removedEntries = list.slice();
  bannedByUser[targetId] = [];
  await saveBanned();

  const targetStream = userBannedStreams.get(targetId);
  if (targetStream) {
    for (const entry of removedEntries) targetStream.removeByPath(entry.path);
  }

  // Restore each unbanned song (best variant) to the main stream, unless
  // another user still has it banned.
  for (const entry of removedEntries) {
    const entryKey = songKey(entry);
    const keyStillBanned = entryKey && Object.values(bannedByUser)
      .some(arr => arr.some(s => songKey(s) === entryKey));
    if (isPathBannedByAnyone(entry.path) || keyStillBanned) continue;

    const toRestore = pickBannedPlayable(entry) ||
                      fullLibrary.find(s => s.path === entry.path);
    if (!toRestore) continue;
    const eligibleForCurrentMode = currentMode !== 'hd' || isHdSong(toRestore);
    const alreadyInStream = entryKey
      ? stream.songs.some(s => songKey(s) === entryKey || s.path === toRestore.path)
      : stream.songs.some(s => s.path === toRestore.path);
    if (eligibleForCurrentMode && !alreadyInStream) stream.addSong(toRestore);
    const alreadyInAll = entryKey
      ? allSongs.some(s => songKey(s) === entryKey || s.path === toRestore.path)
      : allSongs.some(s => s.path === toRestore.path);
    if (!alreadyInAll) allSongs.push(toRestore);
  }

  res.json({ ok: true, removed: removedEntries.length });
});

app.post('/api/unban', requireAuth, async (req, res) => {
  const { path: songPath, owner: requestedOwner } = req.body || {};
  if (!songPath) return res.status(400).json({ error: 'Path required' });

  // Default to caller's own list. Legacy (orphan) entries can be unbanned by
  // any authenticated user. Other users' lists are off-limits.
  const targetId = requestedOwner === '_legacy' ? '_legacy' : req.user.id;
  if (targetId !== '_legacy' && targetId !== req.user.id) {
    return res.status(403).json({ error: "You can't modify another user's playlist" });
  }

  const list = bannedByUser[targetId] || [];
  const before = list.length;
  bannedByUser[targetId] = list.filter(s => s.path !== songPath);
  if (bannedByUser[targetId].length === before) {
    return res.status(404).json({ error: 'Song is not in that playlist' });
  }
  await saveBanned();

  // Remove the song from the target playlist's personal banned stream.
  const targetStream = userBannedStreams.get(targetId);
  if (targetStream) targetStream.removeByPath(songPath);

  // If nobody else still has it banned (by path or by track identity), restore
  // the best-quality variant to the main stream.
  const removed = (list.find(s => s.path === songPath)) ||
                  { path: songPath, artist: req.body.artist, title: req.body.title };
  const removedKey = songKey(removed);
  const keyStillBanned = removedKey && Object.values(bannedByUser)
    .some(arr => arr.some(s => songKey(s) === removedKey));
  if (!isPathBannedByAnyone(songPath) && !keyStillBanned) {
    const toRestore = pickBannedPlayable(removed) ||
                      fullLibrary.find(s => s.path === songPath);
    if (toRestore) {
      const eligibleForCurrentMode = currentMode !== 'hd' || isHdSong(toRestore);
      const alreadyInStream = removedKey
        ? stream.songs.some(s => songKey(s) === removedKey || s.path === toRestore.path)
        : stream.songs.some(s => s.path === toRestore.path);
      if (eligibleForCurrentMode && !alreadyInStream) {
        stream.addSong(toRestore);
      }
      const alreadyInAll = removedKey
        ? allSongs.some(s => songKey(s) === removedKey || s.path === toRestore.path)
        : allSongs.some(s => s.path === toRestore.path);
      if (!alreadyInAll) allSongs.push(toRestore);
    }
  }

  res.json({ ok: true });
});

// ── Likes ─────────────────────────────────────────────────────────────────────
app.post('/api/like', requireAuth, async (req, res) => {
  const song = stream.getCurrentSong();
  if (!song) return res.status(400).json({ error: 'No song playing' });

  const userId = req.user.id;
  const list = userLikeList(userId);

  if (list.some(s => s.path === song.path)) {
    return res.json({ ok: true, alreadyLiked: true });
  }

  const likedSong = {
    path: song.path,
    title: song.title,
    artist: song.artist,
    album: song.album,
    likedAt: Date.now(),
  };
  list.push(likedSong);
  await saveLikes();

  // Mirror into the user's personal liked playlist stream (if it's been opened).
  const userStream = userLikedStreams.get(userId);
  if (userStream && !userStream.songs.some(s => s.path === song.path)) {
    userStream.addSong(song);
  }

  res.json({ ok: true, song: likedSong });
});

app.post('/api/unlike', requireAuth, async (req, res) => {
  const { path: songPath } = req.body || {};
  if (!songPath) return res.status(400).json({ error: 'Path required' });

  const userId = req.user.id;
  const list = likedByUser[userId] || [];
  const before = list.length;
  likedByUser[userId] = list.filter(s => s.path !== songPath);
  if (likedByUser[userId].length === before) {
    return res.status(404).json({ error: 'Song is not in your liked playlist' });
  }
  await saveLikes();

  const userStream = userLikedStreams.get(userId);
  if (userStream) userStream.removeByPath(songPath);

  res.json({ ok: true });
});

app.post('/api/unlike-all', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const list = likedByUser[userId];
  if (!list || list.length === 0) {
    return res.json({ ok: true, removed: 0 });
  }
  const removed = list.length;
  likedByUser[userId] = [];
  await saveLikes();

  const userStream = userLikedStreams.get(userId);
  if (userStream) userStream.loadSongs([]);

  res.json({ ok: true, removed });
});

// Current user's liked songs
app.get('/api/liked', requireAuth, (req, res) => {
  res.json(userLikeList(req.user.id));
});

// Public view: every user's liked playlist
app.get('/api/liked/all', requireAuth, (req, res) => {
  const playlists = [];
  for (const [key, songs] of Object.entries(likedByUser)) {
    if (!Array.isArray(songs) || songs.length === 0) continue;
    const user = auth.findById(key);
    if (!user) continue; // orphaned — user was deleted
    playlists.push({
      userId: user.id,
      username: user.username,
      songs,
    });
  }
  playlists.sort((a, b) => a.username.localeCompare(b.username));
  res.json({ playlists });
});

// ── Music mode (All / HD) ─────────────────────────────────────────────────
app.get('/api/mode', requireAuth, (req, res) => {
  res.json({ mode: currentMode });
});

app.post('/api/mode', requireAuth, (req, res) => {
  const { mode } = req.body;
  if (mode !== 'all' && mode !== 'hd') {
    return res.status(400).json({ error: 'Mode must be "all" or "hd"' });
  }
  if (mode === currentMode) return res.json({ mode: currentMode });

  currentMode = mode;
  const filtered = currentMode === 'hd'
    ? allSongs.filter(isHdSong)
    : allSongs;

  console.log(`Mode switched to ${currentMode} (${filtered.length} songs)`);
  stream.loadSongs(filtered);

  // If clients are connected, start playing immediately
  if (stream.clients.size > 0) {
    stream._play();
  }

  // Notify SSE clients of the new song
  const current = stream.getCurrentSong();
  if (current) {
    const payload = `data: ${JSON.stringify(toInfo(current, stream.getNextSong()))}\n\n`;
    for (const client of metaClients) {
      try { client.write(payload); }
      catch { metaClients.delete(client); }
    }
  }

  res.json({ mode: currentMode, songs: filtered.length });
});

// ── Per-user banned streams ───────────────────────────────────────────────────
app.get('/stream/banned/:ownerId', requireAuth, blockAdminListening, (req, res) => {
  const ownerId = req.params.ownerId;
  if (!isValidBannedOwner(ownerId)) {
    return res.status(404).json({ error: 'Unknown banned playlist' });
  }
  if (!(bannedByUser[ownerId] && bannedByUser[ownerId].length)) {
    return res.status(404).json({ error: 'This banned playlist is empty' });
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.flushHeaders();

  const listenerId = req.user.id;
  const startedAt = Date.now();
  const sm = getUserBannedStream(ownerId);
  sm.addClient(res);
  req.on('close', () => {
    sm.removeClient(res);
    auth.addListenMs(listenerId, Date.now() - startedAt);
  });
});

app.get('/api/events/banned/:ownerId', requireAuth, (req, res) => {
  const ownerId = req.params.ownerId;
  if (!isValidBannedOwner(ownerId)) {
    return res.status(404).json({ error: 'Unknown banned playlist' });
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sm = getUserBannedStream(ownerId);
  const clients = userBannedMetaClients.get(ownerId);
  const current = sm.getCurrentSong();
  if (current) {
    res.write(`data: ${JSON.stringify(toInfo(current, sm.getNextSong()))}\n\n`);
  }
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

// ── Per-user liked streams ────────────────────────────────────────────────────
app.get('/stream/liked/:ownerId', requireAuth, blockAdminListening, (req, res) => {
  const ownerId = req.params.ownerId;
  if (!isValidLikeOwner(ownerId)) {
    return res.status(404).json({ error: 'Unknown liked playlist' });
  }
  if (!(likedByUser[ownerId] && likedByUser[ownerId].length)) {
    return res.status(404).json({ error: 'This liked playlist is empty' });
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.flushHeaders();

  const listenerId = req.user.id;
  const startedAt = Date.now();
  const sm = getUserLikedStream(ownerId);
  sm.addClient(res);
  req.on('close', () => {
    sm.removeClient(res);
    auth.addListenMs(listenerId, Date.now() - startedAt);
  });
});

app.get('/api/events/liked/:ownerId', requireAuth, (req, res) => {
  const ownerId = req.params.ownerId;
  if (!isValidLikeOwner(ownerId)) {
    return res.status(404).json({ error: 'Unknown liked playlist' });
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sm = getUserLikedStream(ownerId);
  const clients = userLikedMetaClients.get(ownerId);
  const current = sm.getCurrentSong();
  if (current) {
    res.write(`data: ${JSON.stringify(toInfo(current, sm.getNextSong()))}\n\n`);
  }
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

// ── Cache functions ───────────────────────────────────────────────────────────
async function loadSongsFromCache() {
  const data = await fs.readFile(CACHE_FILE, 'utf8');
  return JSON.parse(data);
}

async function saveSongsToCache(songs) {
  await fs.writeFile(CACHE_FILE, JSON.stringify(songs, null, 2));
}

function getQuality(song) {
  if (isHdSong(song)) return 'HD';
  if (song.bitrate && song.bitrate >= 256000) return 'HD';
  return 'SD';
}

function formatBitrate(song) {
  if (!song.bitrate) return null;
  return `${Math.round(song.bitrate / 1000)} kbps`;
}

function toInfo(song, nextSong = null) {
  return {
    path: song.path,
    title: song.title,
    artist: song.artist,
    album: song.album,
    artworkUrl: `/api/artwork?song=${encodeURIComponent(song.path)}`,
    quality: getQuality(song),
    bitrate: formatBitrate(song),
    playCount: playCounts[song.path] || 0,
    nextSong: nextSong ? {
      path: nextSong.path,
      title: nextSong.title,
      artist: nextSong.artist,
      album: nextSong.album,
      artworkUrl: `/api/artwork?song=${encodeURIComponent(nextSong.path)}`,
      quality: getQuality(nextSong),
      bitrate: formatBitrate(nextSong),
      playCount: playCounts[nextSong.path] || 0,
    } : null,
  };
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function computeStats(songs) {
  const artists = new Set();
  const albums = new Set();
  let totalSize = 0;
  for (const song of songs) {
    artists.add(song.artist);
    albums.add(`${song.artist}\0${song.album}`);
    totalSize += song.size || 0;
  }
  return { songs: songs.length, artists: artists.size, albums: albums.size, totalSize };
}

stream.on('songChange', song => {
  const payload = `data: ${JSON.stringify(toInfo(song, stream.getNextSong()))}\n\n`;
  for (const client of metaClients) {
    try { client.write(payload); }
    catch { metaClients.delete(client); }
  }
});

// Track play counts when songs finish
stream.on('songFinished', song => {
  incrementPlayCount(song.path).catch(e => console.error('Failed to increment play count:', e));
});
// Per-user banned streams wire up their own songFinished handler in getUserBannedStream()

// ── Startup ───────────────────────────────────────────────────────────────────
function applySongs(songs) {
  fullLibrary = songs.slice();
  rebuildBestVariantIndex(fullLibrary);

  const bannedPaths = getAllBannedPaths();
  const bannedKeys = new Set();
  for (const list of Object.values(bannedByUser)) {
    for (const s of list) {
      const k = songKey(s);
      if (k) bannedKeys.add(k);
    }
  }
  const isBanned = song => {
    if (bannedPaths.has(song.path)) return true;
    const k = songKey(song);
    return !!(k && bannedKeys.has(k));
  };

  const mainSongs = songs.filter(s => !isBanned(s));
  const bannedSongs = songs.filter(isBanned);
  allSongs = mainSongs;
  const filtered = currentMode === 'hd'
    ? mainSongs.filter(isHdSong)
    : mainSongs;
  stream.loadSongs(filtered);

  // Refresh each already-initialized per-user banned stream so its song list
  // matches the new library. Streams that haven't been opened yet stay lazy.
  for (const [ownerId, sm] of userBannedStreams) {
    const userSongs = (bannedByUser[ownerId] || [])
      .map(b => pickBannedPlayable(b))
      .filter(Boolean);
    sm.loadSongs(userSongs);
  }
  for (const [ownerId, sm] of userLikedStreams) {
    const userSongs = (likedByUser[ownerId] || [])
      .map(l => pickLikedPlayable(l))
      .filter(Boolean);
    sm.loadSongs(userSongs);
  }

  return { mainSongs, bannedSongs };
}

bannedByUser = await loadBanned();
{
  const totalBanned = Object.values(bannedByUser).reduce((n, arr) => n + arr.length, 0);
  if (totalBanned > 0) {
    const owners = Object.keys(bannedByUser).length;
    console.log(`Loaded ${totalBanned} banned songs across ${owners} playlist(s)`);
  }
}

likedByUser = await loadLikes();
{
  const totalLiked = Object.values(likedByUser).reduce((n, arr) => n + arr.length, 0);
  if (totalLiked > 0) {
    const owners = Object.keys(likedByUser).length;
    console.log(`Loaded ${totalLiked} liked songs across ${owners} playlist(s)`);
  }
}

playCounts = await loadPlayCounts();
console.log(`Loaded play counts for ${Object.keys(playCounts).length} tracks`);

async function rescanAndApply() {
  console.log(`Scanning music dirs: ${musicDirs.join(', ')} …`);
  const newSongs = await scanMusic(musicDirs);
  if (newSongs.length === 0) {
    console.error('Scan found no audio files.');
    applySongs([]);
    return;
  }
  await saveSongsToCache(newSongs);
  applySongs(newSongs);
  const stats = computeStats(newSongs);
  console.log(`Library refreshed: ${stats.songs} songs, ${stats.artists} artists, ${stats.albums} albums, ${formatBytes(stats.totalSize)}`);
}

let cachedSongs = null;
try {
  cachedSongs = await loadSongsFromCache();
  console.log(`Loaded ${cachedSongs.length} songs from cache`);
  applySongs(cachedSongs);
} catch {
  console.log(`No cache found — seeding with a few songs so playback can start …`);
  try {
    const seed = await seedScan(musicDirs, 20);
    if (seed.length > 0) {
      console.log(`Seeded ${seed.length} songs; full scan will run in background.`);
      applySongs(seed);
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
    const stats = computeStats(cachedSongs);
    console.log(`  Library:`);
    console.log(`    ${stats.songs} songs`);
    console.log(`    ${stats.artists} artists`);
    console.log(`    ${stats.albums} albums`);
    console.log(`    ${formatBytes(stats.totalSize)} total\n`);
  }
});

// Background rescan disabled — use the standalone batch scanner instead.
// setTimeout(() => {
//   rescanAndApply().catch(e => console.error('Background scan failed:', e));
// }, 1000);
