// Reads the tags of the whole music library into songs.cache.json: node batch-scan.js [folder]
// Restart PapaStreams afterwards.
import path from 'path';
import { scanMusic } from './musicScanner.js';
import { writeJson } from './people.js';

const dir = process.argv[2] || '/nas/Music';
console.log(`Scanning ${dir} ...`);
const songs = await scanMusic(dir, (done, all) => { if (done % 200 === 0 || done === all) process.stdout.write(`\r  ${done}/${all} (${((done / all) * 100).toFixed(1)}%)`); });
if (!songs.length) { console.error('No audio files found; the old list is kept.'); process.exit(1); }
await writeJson(path.join(import.meta.dirname, 'songs.cache.json'), songs, 0);
console.log(`\nDone! ${songs.length} songs, ${new Set(songs.map(s => s.artist)).size} artists, ${new Set(songs.map(s => `${s.artist}\0${s.album}`)).size} albums.`);
