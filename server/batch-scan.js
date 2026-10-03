import { parseFile } from 'music-metadata';
import { readdir, writeFile, stat } from 'fs/promises';
import path from 'path';
import os from 'os';

const SUPPORTED = new Set(['.mp3', '.flac', '.ogg', '.aac', '.m4a', '.opus', '.wav', '.wma']);
const CACHE_FILE = path.join(import.meta.dirname, 'songs.cache.json');
const MUSIC_DIR = process.argv[2] || '/nas/Music';
const CONCURRENCY = Math.min(os.cpus().length, 8);
const BATCH_SIZE = 200;

async function findAllFiles(dir) {
  const files = [];
  async function walk(d) {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && SUPPORTED.has(path.extname(entry.name).toLowerCase())) {
        files.push(full);
      }
    }
  }
  await walk(dir);
  return files;
}

async function parseSong(filePath) {
  let size = 0;
  try { size = (await stat(filePath)).size; } catch {}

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
      bitrate: null,
      lossless: false,
      codec: null,
    };
  }
}

async function processBatch(files) {
  return Promise.all(files.map(f => parseSong(f)));
}

async function main() {
  console.log(`Scanning ${MUSIC_DIR} ...`);
  const files = await findAllFiles(MUSIC_DIR);
  console.log(`Found ${files.length} audio files. Parsing metadata (${CONCURRENCY} workers, batches of ${BATCH_SIZE}) ...`);

  const songs = [];
  let done = 0;

  for (let i = 0; i < files.length; i += BATCH_SIZE * CONCURRENCY) {
    const superBatch = files.slice(i, i + BATCH_SIZE * CONCURRENCY);
    const chunks = [];
    for (let j = 0; j < superBatch.length; j += BATCH_SIZE) {
      chunks.push(superBatch.slice(j, j + BATCH_SIZE));
    }
    const results = await Promise.all(chunks.map(c => processBatch(c)));
    for (const batch of results) songs.push(...batch);
    done += superBatch.length;
    const pct = ((done / files.length) * 100).toFixed(1);
    const artists = new Set(songs.map(s => s.artist)).size;
    process.stdout.write(`\r  ${done}/${files.length} (${pct}%) — ${artists} artists so far`);
  }

  console.log(`\nWriting ${songs.length} songs to cache ...`);
  await writeFile(CACHE_FILE, JSON.stringify(songs, null, 2));

  const artists = new Set(songs.map(s => s.artist)).size;
  const albums = new Set(songs.map(s => `${s.artist}\0${s.album}`)).size;
  console.log(`Done! ${songs.length} songs, ${artists} artists, ${albums} albums.`);
}

main().catch(e => { console.error(e); process.exit(1); });
