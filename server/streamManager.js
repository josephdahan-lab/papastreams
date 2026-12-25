import { EventEmitter } from 'events';
import { spawn } from 'child_process';

export default class StreamManager extends EventEmitter {
  constructor(resolver) {
    super();
    this.songs = [];
    this.currentIndex = 0;
    this.seekToSec = 0;
    this.resumeWallTime = 0;
    this.isPlaying = false;
    this.ffmpeg = null;
    this.clients = new Map(); // response -> 'mp3' or 'aac'
    // Optional: called right before a song is played. Lets callers swap in a
    // higher-quality variant of the same track at play time. Must be pure and
    // safe to call repeatedly (we call it on every playback event).
    this.resolve = typeof resolver === 'function' ? resolver : (s => s);
  }

  loadSongs(songs) {
    this.songs = [...songs];
    this._shuffle();
    this.currentIndex = 0;
    this.seekToSec = 0;
    console.log(`Loaded ${this.songs.length} songs (shuffled)`);
  }

  _shuffle() {
    for (let i = this.songs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.songs[i], this.songs[j]] = [this.songs[j], this.songs[i]];
    }
  }

  getCurrentSong() {
    return this.resolve(this.songs[this.currentIndex] ?? null);
  }

  getNextSong() {
    if (this.songs.length <= 1) return null;
    return this.resolve(this.songs[(this.currentIndex + 1) % this.songs.length]);
  }

  // Raw entry at currentIndex (pre-resolution) — used when callers need the
  // exact object living in this.songs, e.g. to remove it from the list.
  getRawCurrentSong() {
    return this.songs[this.currentIndex] ?? null;
  }

  addClient(res, format = 'mp3') {
    this.clients.set(res, format);
    if (!this.isPlaying) this._play();
  }

  removeClient(res) {
    this.clients.delete(res);
    if (this.clients.size === 0 && this.isPlaying) this._pause();
  }

  _play() {
    this.ffmpeg?.kill('SIGKILL'); // never two at once
    this.ffmpeg = null;
    this.isPlaying = false;
    if (this.songs.length === 0 || this.clients.size === 0) return;
    // Resolve at play time so higher-quality variants get picked up when the
    // library changes without reshuffling the playlist.
    const song = this.resolve(this.songs[this.currentIndex]);

    this.resumeWallTime = Date.now();
    const startTime = Date.now();
    this.isPlaying = true;

    const args = [
      '-re',
      '-ss', this.seekToSec.toString(),
      '-i', song.path,
      '-vn', '-acodec', 'libmp3lame', '-ab', '128k', '-ar', '44100', '-f', 'mp3', 'pipe:1',
      // The same music as AAC for the web player: Chrome plays a live MP3 only after a minute of it.
      '-vn', '-acodec', 'aac', '-ab', '160k', '-ar', '44100', '-ac', '2', '-f', 'adts', 'pipe:3',
    ];

    const ffmpeg = this.ffmpeg = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });

    let metadataEmitted = false;

    const send = format => chunk => {
      if (this.ffmpeg !== ffmpeg) return; // the rest of a song that was stopped
      // Emit metadata only once, when audio starts streaming
      if (!metadataEmitted && this.seekToSec === 0) {
        console.log(`▶ Now playing: ${song.artist} – ${song.title}`);
        this.emit('songChange', song);
        metadataEmitted = true;
      }

      for (const [client, wants] of this.clients) {
        if (wants !== format) continue;
        try {
          client.write(chunk);
          // Somebody who takes no music for about a minute has gone or paused: end it, a player that still listens connects again.
          if (client.writableLength > 1024 * 1024) client.destroy();
        } catch {
          this.clients.delete(client);
        }
      }
    };
    ffmpeg.stdout.on('data', send('mp3'));
    ffmpeg.stdio[3].on('data', send('aac'));

    ffmpeg.stderr.on('data', data => {
      const msg = data.toString().trim();
      // Suppress non-critical MP3 decoding warnings
      const ignoredPatterns = [
        'frame=',
        'Header missing',
        'Error submitting packet to decoder',
        'overread',
        'enddists',
        'Invalid data found when processing input',
      ];
      const shouldIgnore = ignoredPatterns.some(pattern => msg.includes(pattern));
      if (msg && !shouldIgnore) {
        console.error(`ffmpeg: ${msg}`);
      }
    });

    ffmpeg.on('close', () => {
      const duration = (Date.now() - startTime) / 1000;
      console.log(`⏹ ffmpeg closed after ${duration.toFixed(1)}s`);
      if (this.ffmpeg === ffmpeg) this._advance();
    });
    ffmpeg.on('error', e => console.error('ffmpeg could not start:', e.message));
  }

  _pause() {
    const elapsed = (Date.now() - this.resumeWallTime) / 1000;
    this.seekToSec = this.seekToSec + elapsed;
    this.isPlaying = false;
    this.ffmpeg?.kill('SIGKILL');
    this.ffmpeg = null;
    console.log(`⏸ Paused at ${this.seekToSec.toFixed(1)}s (no listeners)`);
  }

  _advance() {
    if (this.songs.length === 0) return;
    const finishedSong = this.resolve(this.songs[this.currentIndex]);
    this.ffmpeg?.kill('SIGKILL');
    this.ffmpeg = null;
    this.isPlaying = false;
    this.currentIndex = (this.currentIndex + 1) % this.songs.length;
    this.seekToSec = 0;
    // Emit event when a song finishes (for tracking play counts)
    if (finishedSong) {
      this.emit('songFinished', finishedSong);
    }
    if (this.clients.size > 0) {
      setTimeout(() => { if (!this.isPlaying) this._play(); }, 300);
    }
  }

  skip() {
    this._advance();
  }

  removeByPath(path) {
    const index = this.songs.findIndex(song => song.path === path);
    if (index !== -1) {
      this.songs.splice(index, 1);
      if (index === this.currentIndex && this.songs.length > 0) {
        this.skip();
      } else if (index < this.currentIndex) {
        this.currentIndex = Math.max(0, this.currentIndex - 1);
      }
    }
  }

  // Remove all entries whose path is in `paths`. Safe against multiple matches:
  // only triggers one skip/restart if the currently-playing song is removed.
  removeByPaths(paths) {
    const set = new Set(paths);
    if (set.size === 0) return;
    const indices = [];
    for (let i = 0; i < this.songs.length; i++) {
      if (set.has(this.songs[i].path)) indices.push(i);
    }
    if (indices.length === 0) return;
    const currentWasRemoved = indices.includes(this.currentIndex);
    for (let j = indices.length - 1; j >= 0; j--) {
      const i = indices[j];
      this.songs.splice(i, 1);
      if (i < this.currentIndex) this.currentIndex--;
    }
    if (this.songs.length === 0) {
      this.ffmpeg?.kill('SIGKILL');
      this.ffmpeg = null;
      this.isPlaying = false;
      this.currentIndex = 0;
      return;
    }
    if (currentWasRemoved) {
      if (this.currentIndex >= this.songs.length) this.currentIndex = 0;
      this.seekToSec = 0;
      this.ffmpeg?.kill('SIGKILL');
      this.ffmpeg = null;
      this.isPlaying = false;
      if (this.clients.size > 0) setTimeout(() => { if (!this.isPlaying) this._play(); }, 300);
    }
  }

  addSong(song) {
    this.songs.push(song);
  }
}
