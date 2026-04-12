import { EventEmitter } from 'events';
import { spawn } from 'child_process';

export default class StreamManager extends EventEmitter {
  constructor() {
    super();
    this.songs = [];
    this.currentIndex = 0;
    this.seekToSec = 0;
    this.resumeWallTime = 0;
    this.isPlaying = false;
    this.ffmpeg = null;
    this.clients = new Set();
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
    return this.songs[this.currentIndex] ?? null;
  }

  getNextSong() {
    if (this.songs.length <= 1) return null;
    return this.songs[(this.currentIndex + 1) % this.songs.length];
  }

  addClient(res) {
    this.clients.add(res);
    if (!this.isPlaying) this._play();
  }

  removeClient(res) {
    this.clients.delete(res);
    if (this.clients.size === 0 && this.isPlaying) this._pause();
  }

  _play() {
    if (this.songs.length === 0) return;
    const song = this.songs[this.currentIndex];

    this.resumeWallTime = Date.now();
    const startTime = Date.now();
    this.isPlaying = true;

    const args = [
      '-re',
      '-ss', this.seekToSec.toString(),
      '-i', song.path,
      '-vn',
      '-acodec', 'libmp3lame',
      '-ab', '128k',
      '-ar', '44100',
      '-f', 'mp3',
      'pipe:1',
    ];

    this.ffmpeg = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let metadataEmitted = false;

    this.ffmpeg.stdout.on('data', chunk => {
      // Emit metadata only once, when audio starts streaming
      if (!metadataEmitted && this.seekToSec === 0) {
        console.log(`▶ Now playing: ${song.artist} – ${song.title}`);
        this.emit('songChange', song);
        metadataEmitted = true;
      }

      for (const client of this.clients) {
        try {
          client.write(chunk);
        } catch {
          this.clients.delete(client);
        }
      }
    });

    this.ffmpeg.stderr.on('data', data => {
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

    this.ffmpeg.on('close', () => {
      const duration = (Date.now() - startTime) / 1000;
      console.log(`⏹ ffmpeg closed after ${duration.toFixed(1)}s`);
      if (this.isPlaying) this._advance();
    });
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
    this.ffmpeg?.kill('SIGKILL');
    this.ffmpeg = null;
    this.isPlaying = false;
    this.currentIndex = (this.currentIndex + 1) % this.songs.length;
    this.seekToSec = 0;
    if (this.clients.size > 0) {
      setTimeout(() => this._play(), 300);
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

  addSong(song) {
    this.songs.push(song);
  }
}
