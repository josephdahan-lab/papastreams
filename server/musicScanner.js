import { parseFile } from 'music-metadata';
import fs from 'fs';
import { readdir, stat } from 'fs/promises';
import path from 'path';

const SUPPORTED = new Set(['.mp3', '.flac', '.ogg', '.aac', '.m4a', '.opus', '.wav', '.wma']);

// Reads the tags of 32 files at a time: one after the other takes many times longer, mostly waiting for the disk.
export async function scanMusic(dirs, progress = () => {}) {
  const files = [];
  for (const d of Array.isArray(dirs) ? dirs : [dirs]) await walk(d, files);
  const songs = new Array(files.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (next < files.length) { const i = next++; songs[i] = await parseSong(files[i]); progress(++done, files.length); }
  }));
  return songs;
}

// Fast seed scan — returns up to `limit` songs with no metadata parsing,
// so the server can start playing immediately while the full scan runs.
export async function seedScan(dirs, limit = 20) {
  const list = Array.isArray(dirs) ? dirs : [dirs];
  const songs = [];
  for (const d of list) {
    if (songs.length >= limit) break;
    await seedWalk(d, songs, limit);
  }
  return songs;
}

async function seedWalk(dir, songs, limit) {
  if (songs.length >= limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (songs.length >= limit) return;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await seedWalk(fullPath, songs, limit);
    } else if (entry.isFile() && SUPPORTED.has(path.extname(entry.name).toLowerCase())) {
      const ext = path.extname(entry.name);
      let size = 0;
      try { size = fs.statSync(fullPath).size; } catch { /* ignore */ }
      songs.push({
        path: fullPath,
        title: path.basename(entry.name, ext),
        artist: 'Unknown Artist',
        album: 'Unknown Album',
        size,
        bitrate: null,
        lossless: false,
        codec: null,
      });
    }
  }
}

async function walk(dir, files) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    console.error(`Cannot read directory ${dir}: ${e.message}`);
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(fullPath, files);
    } else if (entry.isFile() && SUPPORTED.has(path.extname(entry.name).toLowerCase())) {
      files.push(fullPath);
    }
  }
}

async function parseSong(filePath) {
  let size = 0;
  try {
    size = (await stat(filePath)).size;
  } catch { /* ignore */ }

  try {
    const meta = await parseFile(filePath, { skipCovers: true, duration: false });
    const ext = path.extname(filePath);
    return {
      path: filePath,
      title: meta.common.title || path.basename(filePath, ext),
      artist: meta.common.artist || meta.common.albumartist || 'Unknown Artist',
      album: meta.common.album || 'Unknown Album',
      size,
      bitrate: meta.format.bitrate || null,
      lossless: meta.format.lossless || false,
      codec: meta.format.codec || null,
    };
  } catch {
    const ext = path.extname(filePath);
    return {
      path: filePath,
      title: path.basename(filePath, ext),
      artist: 'Unknown Artist',
      album: 'Unknown Album',
      size,
    };
  }
}

// Cache for the most recently requested artwork
let artworkCache = { filePath: null, artwork: null };

export async function getArtwork(filePath) {
  if (artworkCache.filePath === filePath) return artworkCache.artwork;

  let artwork = null;

  // Try embedded artwork first
  try {
    const meta = await parseFile(filePath, { skipCovers: false, duration: false });
    if (meta.common.picture?.length > 0) {
      const pic = meta.common.picture[0];
      artwork = { data: pic.data, mimeType: pic.format };
    }
  } catch { /* ignore */ }

  // Fall back to cover image files next to the audio
  if (!artwork) {
    const dir = path.dirname(filePath);
    for (const name of ['cover.jpg', 'folder.jpg', 'Cover.jpg', 'artwork.jpg', 'cover.png', 'folder.png']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) {
        artwork = { filePath: p };
        break;
      }
    }
  }

  artworkCache = { filePath, artwork };
  return artwork;
}
