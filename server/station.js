// One radio station per person: what plays now, All or HD, the liked and banned songs and the play counts. Nothing a
// person does here is heard or seen by anybody else. A station makes music only while its person listens.
import fs from 'fs/promises';
import path from 'path';
import StreamManager from './streamManager.js';
import { isHd, songKey } from './library.js';
import { writeJson } from './people.js';

// Nothing there yet is an empty list. A damaged file is an error: going on without it would overwrite it.
const read = async (file, empty) => { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return empty; throw new Error(`${file} can't be read: ${e.message}`); } };

export default class Station {
  // dir: the folder of the person, or null for somebody who is only looking in.
  static async open(dir, library) {
    const s = new Station(); s.dir = dir; s.library = library;
    s.liked = await read(path.join(dir, 'likes.json'), []);
    s.banned = await read(path.join(dir, 'banned.json'), []);
    s.counts = await read(path.join(dir, 'playcounts.json'), {});
    s.mode = (await read(path.join(dir, 'station.json'), {})).mode === 'hd' ? 'hd' : 'all';
    s.channels = {}; s.gone = {}; s.timer = null;
    return s;
  }

  // The radio itself, and the two lists that can be played. Each starts when it is first needed.
  channel(name) {
    if (this.channels[name]) return this.channels[name];
    const manager = new StreamManager(this.library.resolve), c = this.channels[name] = { name, manager, pages: new Set() };
    manager.on('songChange', () => this.tell(c));
    manager.on('songFinished', song => this.count(song.path));
    manager.loadSongs(this.songsFor(name));
    return c;
  }
  get radio() { return this.channel('main').manager; }

  songsFor(name) {
    if (name !== 'main') return this[name].map(x => this.library.find(x)).filter(Boolean);
    const paths = new Set(this.banned.map(s => s.path)), keys = new Set(this.banned.map(songKey).filter(Boolean));
    return this.library.songs.filter(s => !paths.has(s.path) && !keys.has(songKey(s)) && (this.mode === 'all' || isHd(s)));
  }
  // The library changed.
  refresh() { for (const [name, c] of Object.entries(this.channels)) c.manager.loadSongs(this.songsFor(name)); }

  // ── What the pages show ──
  info({ manager }) {
    const song = manager.getCurrentSong(), next = manager.getNextSong();
    const show = s => ({ path: s.path, title: s.title, artist: s.artist, album: s.album, artworkUrl: `/api/artwork?song=${encodeURIComponent(s.path)}`,
      quality: isHd(s) ? 'HD' : 'SD', bitrate: s.bitrate ? `${Math.round(s.bitrate / 1000)} kbps` : null, playCount: this.counts[s.path] || 0 });
    return song && { ...show(song), nextSong: next && show(next) };
  }
  tell(c) {
    const info = this.info(c); if (!info) return;
    for (const page of c.pages) try { page.write(`data: ${JSON.stringify(info)}\n\n`); } catch { c.pages.delete(page); }
  }

  // ── Play counts ── written at most every 15 seconds
  count(file) { this.counts[file] = (this.counts[file] || 0) + 1; this.timer ||= setTimeout(() => this.flush().catch(e => console.error('Saving the play counts failed:', e.message)), 15000); }
  async flush() { if (!this.timer) return; clearTimeout(this.timer); this.timer = null; await writeJson(path.join(this.dir, 'playcounts.json'), this.counts, 0); }

  // ── Liked and banned songs ──
  save(name) { return writeJson(path.join(this.dir, name === 'liked' ? 'likes.json' : 'banned.json'), this[name]); }

  async add(name, song) {
    if (this[name].some(s => s.path === song.path)) return false;
    this[name].push({ path: song.path, title: song.title, artist: song.artist, album: song.album, [`${name}At`]: Date.now() });
    await this.save(name);
    const own = this.channels[name]?.manager; if (own && !own.songs.some(s => s.path === song.path)) own.addSong(song);
    if (name === 'banned') {
      // Every file of the same track goes, so a copy in lower quality doesn't slip through.
      const key = songKey(song), c = this.channel('main'), before = c.manager.getRawCurrentSong();
      c.manager.removeByPaths(c.manager.songs.filter(s => s.path === song.path || (key && songKey(s) === key)).map(s => s.path));
      if (c.manager.getRawCurrentSong() !== before) this.tell(c);
    }
    return true;
  }

  // file: one song, or null for the whole list. What was taken off can be put back until the next one.
  async remove(name, file) {
    const out = this[name].filter(s => file == null || s.path === file); if (!out.length) return 0;
    this.gone[name] = { before: [...this[name]], out }; this[name] = this[name].filter(s => !out.includes(s));
    await this.save(name); this.sync(name, out);
    return out.length;
  }
  async putBack(name) {
    const g = this.gone[name]; if (!g) return 0; delete this.gone[name];
    const back = g.out.filter(s => !this[name].some(x => x.path === s.path));
    this[name] = [...g.before.filter(s => back.includes(s) || this[name].includes(s)), ...this[name].filter(s => !g.before.includes(s))];
    await this.save(name); this.sync(name, back);
    return back.length;
  }
  // After a change of a list: the channel that plays it, and for banned songs also the radio, get the same songs.
  sync(name, changed) {
    for (const c of [this.channels[name], name === 'banned' && this.channels.main].filter(Boolean)) {
      const want = this.songsFor(c.name), wanted = new Set(want.map(s => s.path)), have = new Set(c.manager.songs.map(s => s.path));
      const keys = new Set(changed.map(songKey).filter(Boolean)), paths = new Set(changed.map(s => s.path)), touched = s => paths.has(s.path) || keys.has(songKey(s));
      const off = c.manager.songs.filter(s => touched(s) && !wanted.has(s.path)).map(s => s.path); if (off.length) c.manager.removeByPaths(off);
      for (const s of want) if (touched(s) && !have.has(s.path)) c.manager.addSong(s);
    }
  }

  async setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode; await writeJson(path.join(this.dir, 'station.json'), { mode });
    const c = this.channel('main'); c.manager.loadSongs(this.songsFor('main'));
    if (c.manager.clients.size) c.manager._play();
    this.tell(c);
  }

  stop() { for (const c of Object.values(this.channels)) for (const res of c.manager.clients.keys()) res.end(); }
}
