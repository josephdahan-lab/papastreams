import { parseFile } from 'music-metadata';
import fs from 'fs';
import { readdir } from 'fs/promises';
import path from 'path';

const SUPPORTED = new Set(['.mp3', '.flac', '.ogg', '.aac', '.m4a', '.opus', '.wav', '.wma']);

export async function scanMusic(dir) {
  const songs = [];
  await walk(dir, songs);
  return songs;
}

async function walk(dir, songs) {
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
      await walk(fullPath, songs);
    } else if (entry.isFile() && SUPPORTED.has(path.extname(entry.name).toLowerCase())) {
      songs.push(await parseSong(fullPath));
    }
  }
}

async function parseSong(filePath) {
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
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
