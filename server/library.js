// The music library: one for the whole house. The stations of all people play from it.
import path from 'path';

const LOSSLESS_EXTS = new Set(['.flac', '.wav', '.alac', '.ape']);
export const isHd = song => !!song && (!!song.lossless || LOSSLESS_EXTS.has(path.extname(song.path || '').toLowerCase()));

// Higher is better: lossless before anything lossy, then the bitrate.
const quality = song => (isHd(song) ? 1e9 : 0) + (song.bitrate || 0);

// The same for all files of one track (same artist and title). Null when one of the two is not known.
export function songKey(song) {
  const artist = String(song?.artist || '').trim().toLowerCase(), title = String(song?.title || '').trim().toLowerCase();
  return artist && title ? `${artist}\u0000${title}` : null;
}

export default class Library {
  constructor() { this.set([]); }

  set(songs) {
    this.songs = songs;
    this.byPath = new Map(songs.map(s => [s.path, s]));
    this.best = new Map();
    for (const s of songs) { const k = songKey(s), now = k && this.best.get(k); if (k && (!now || quality(s) > quality(now))) this.best.set(k, s); }
  }

  // The best file of the same track.
  resolve = song => (song && this.best.get(songKey(song))) || song;
  // The song to play for a line of a liked or banned list: the best file of the track, or else the same file.
  find(entry) { return this.best.get(songKey(entry)) || this.byPath.get(entry.path) || null; }

  stats(songs = this.songs) {
    const artists = new Set(), albums = new Set(); let totalSize = 0;
    for (const s of songs) { artists.add(s.artist); albums.add(`${s.artist}\0${s.album}`); totalSize += s.size || 0; }
    return { songs: songs.length, artists: artists.size, albums: albums.size, totalSize };
  }
}
