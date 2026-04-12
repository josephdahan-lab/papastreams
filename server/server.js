import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs/promises';
import { scanMusic, getArtwork } from './musicScanner.js';
import StreamManager from './streamManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3000;
const MUSIC_DIR = process.env.MUSIC_DIR || '/mnt/plex/Music';
const HD_DIR = path.join(MUSIC_DIR, 'FLAC');
const CACHE_FILE = path.join(__dirname, 'songs.cache.json');
const BANNED_FILE = path.join(__dirname, 'banned.json');

const stream = new StreamManager();
const bannedStream = new StreamManager();
const metaClients = new Set();
const bannedMetaClients = new Set();

let bannedList = [];
let currentMode = 'all'; // 'all' or 'hd'
let allSongs = [];       // full unfiltered song list (minus banned)

app.use(express.json());

// Allow all origins (local network radio)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

// Web client
app.use(express.static(path.join(__dirname, 'public')));

// ── Banned songs persistence ──────────────────────────────────────────────────
async function loadBanned() {
  try {
    const data = await fs.readFile(BANNED_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return [];
  }
}

async function saveBanned(list) {
  await fs.writeFile(BANNED_FILE, JSON.stringify(list, null, 2));
}

// ── Audio stream ──────────────────────────────────────────────────────────────
app.get('/stream', (req, res) => {
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.flushHeaders();

  stream.addClient(res);
  req.on('close', () => stream.removeClient(res));
});

// ── Server-Sent Events (metadata) ─────────────────────────────────────────────
app.get('/api/events', (req, res) => {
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
app.get('/api/status', (req, res) => {
  const song = stream.getCurrentSong();
  res.json(song ? toInfo(song, stream.getNextSong()) : {
    title: 'PapaStreams', artist: 'Starting up…', album: '', nextSong: null,
  });
});

// ── Library stats ─────────────────────────────────────────────────────────────
app.get('/api/stats', (req, res) => {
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

// ── Artwork (current song or specific) ────────────────────────────────────────
app.get('/api/artwork', async (req, res) => {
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
app.post('/api/skip', (req, res) => {
  stream.skip();
  res.json({ ok: true });
});

app.post('/api/ban', async (req, res) => {
  const song = stream.getCurrentSong();
  if (!song) return res.status(400).json({ error: 'No song playing' });

  const bannedSong = {
    path: song.path,
    title: song.title,
    artist: song.artist,
    album: song.album,
    bannedAt: Date.now(),
  };

  bannedList.push(bannedSong);
  await saveBanned(bannedList);

  stream.removeByPath(song.path);
  bannedStream.addSong(song);

  const newCurrent = stream.getCurrentSong();
  const payload = `data: ${JSON.stringify(toInfo(newCurrent, stream.getNextSong()))}\n\n`;
  for (const client of metaClients) {
    try { client.write(payload); }
    catch { metaClients.delete(client); }
  }

  res.json({ ok: true, song: bannedSong });
});

app.get('/api/banned', (req, res) => {
  res.json(bannedList);
});

app.post('/api/unban', async (req, res) => {
  const { path } = req.body;
  if (!path) return res.status(400).json({ error: 'Path required' });

  bannedList = bannedList.filter(song => song.path !== path);
  await saveBanned(bannedList);

  const song = bannedList.find(s => s.path === path);
  if (song) {
    bannedStream.removeByPath(path);
  }

  res.json({ ok: true });
});

// ── Music mode (All / HD) ─────────────────────────────────────────────────
app.get('/api/mode', (req, res) => {
  res.json({ mode: currentMode });
});

app.post('/api/mode', (req, res) => {
  const { mode } = req.body;
  if (mode !== 'all' && mode !== 'hd') {
    return res.status(400).json({ error: 'Mode must be "all" or "hd"' });
  }
  if (mode === currentMode) return res.json({ mode: currentMode });

  currentMode = mode;
  const filtered = currentMode === 'hd'
    ? allSongs.filter(s => s.path.startsWith(HD_DIR))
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

// ── Banned stream ─────────────────────────────────────────────────────────────
app.get('/stream/banned', (req, res) => {
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.flushHeaders();

  bannedStream.addClient(res);
  req.on('close', () => bannedStream.removeClient(res));
});

app.get('/api/events/banned', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const current = bannedStream.getCurrentSong();
  if (current) {
    res.write(`data: ${JSON.stringify(toInfo(current, bannedStream.getNextSong()))}\n\n`);
  }

  bannedMetaClients.add(res);
  req.on('close', () => bannedMetaClients.delete(res));
});

bannedStream.on('songChange', song => {
  const payload = `data: ${JSON.stringify(toInfo(song, bannedStream.getNextSong()))}\n\n`;
  for (const client of bannedMetaClients) {
    try { client.write(payload); }
    catch { bannedMetaClients.delete(client); }
  }
});

// ── Cache functions ───────────────────────────────────────────────────────────
async function loadSongsFromCache() {
  const data = await fs.readFile(CACHE_FILE, 'utf8');
  return JSON.parse(data);
}

async function saveSongsToCache(songs) {
  await fs.writeFile(CACHE_FILE, JSON.stringify(songs, null, 2));
}

function toInfo(song, nextSong = null) {
  return {
    title: song.title,
    artist: song.artist,
    album: song.album,
    artworkUrl: `/api/artwork?song=${encodeURIComponent(song.path)}`,
    nextSong: nextSong ? {
      title: nextSong.title,
      artist: nextSong.artist,
      album: nextSong.album,
      artworkUrl: `/api/artwork?song=${encodeURIComponent(nextSong.path)}`,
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

// ── Startup ───────────────────────────────────────────────────────────────────
let songs;
try {
  songs = await loadSongsFromCache();
  console.log(`Loaded ${songs.length} songs from cache`);
} catch (e) {
  console.log(`No cache found, scanning ${MUSIC_DIR} …`);
  songs = await scanMusic(MUSIC_DIR);
  if (songs.length === 0) {
    console.error('No audio files found. Exiting.');
    process.exit(1);
  }
  await saveSongsToCache(songs);
}

// Load banned songs and filter them out
bannedList = await loadBanned();
const bannedPaths = new Set(bannedList.map(s => s.path));
const mainSongs = songs.filter(song => !bannedPaths.has(song.path));
const bannedSongs = songs.filter(song => bannedPaths.has(song.path));

if (bannedList.length > 0) {
  console.log(`Loaded ${bannedList.length} banned songs`);
}

allSongs = mainSongs;
stream.loadSongs(mainSongs);
bannedStream.loadSongs(bannedSongs);

const stats = computeStats(mainSongs);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nPapaStreams is live!`);
  console.log(`  Web player  : http://localhost:${PORT}`);
  console.log(`  Audio stream : http://localhost:${PORT}/stream\n`);
  console.log(`  Library:`);
  console.log(`    ${stats.songs} songs`);
  console.log(`    ${stats.artists} artists`);
  console.log(`    ${stats.albums} albums`);
  console.log(`    ${formatBytes(stats.totalSize)} total\n`);
});

// Background refresh
setTimeout(async () => {
  try {
    const newSongs = await scanMusic(MUSIC_DIR);
    await saveSongsToCache(newSongs);
    const newStats = computeStats(newSongs);
    console.log(`Library refreshed: ${newStats.songs} songs, ${newStats.artists} artists, ${newStats.albums} albums, ${formatBytes(newStats.totalSize)}`);
  } catch (e) {
    console.error('Background scan failed:', e);
  }
}, 1000);
