// The listeners: who they are comes from PapaLogin; this file keeps how long they have listened.
import fs from 'fs/promises';

export async function writeJson(file, value, indent = 2) { // whole file or nothing, readable by this user only
  await fs.writeFile(`${file}.tmp`, JSON.stringify(value, null, indent), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}
const read = async file => { try { return JSON.parse(await fs.readFile(file, 'utf8')).users || []; } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`${file} can't be read (${e.message}). Fix or restore it first: starting now would lose the listening hours.`); } };
const hours = u => +((u.totalMs || 0) / 3600000).toFixed(2);

export default class People {
  // before: the list of version 1, where people had another number (kept as `old`). It is only read.
  constructor(file, before) { this.file = file; this.before = before; this.users = []; this.timer = null; }

  async load() {
    this.users = await read(this.file);
    if (this.users) return;
    this.users = (await read(this.before) || []).filter(u => u.username.toLowerCase() !== 'admin' || u.totalMs > 0).map(u => ({ id: null, old: u.id, username: u.username, totalMs: u.totalMs || 0, createdAt: u.createdAt }));
    await this.save();
  }

  save() { clearTimeout(this.timer); this.timer = null; return writeJson(this.file, { users: this.users }); }
  later() { this.timer ||= setTimeout(() => this.save().catch(e => console.error('Saving the listeners failed:', e.message)), 5000); }

  // The person of a request; new ones are added the first time they come. Another app has no person, and PapaLogin
  // asking for somebody's profile doesn't make them a listener.
  of(papa) {
    if (!papa?.id) return null;
    const name = papa.user.toLowerCase();
    let u = this.users.find(x => x.id === papa.id);
    if (!u) {
      u = this.users.find(x => !x.id && x.username.toLowerCase() === name); // from version 1, not seen since
      if (!u && papa.service) return { id: papa.id, username: papa.user, totalMs: 0 };
      if (u) u.id = papa.id; else this.users.push(u = { id: papa.id, username: papa.user, totalMs: 0, createdAt: Date.now() });
      this.later();
    }
    if (u.username.toLowerCase() !== name) { u.username = papa.user; this.later(); }
    return u;
  }

  findById(id) { return this.users.find(u => u.id === id) || null; }
  add(u, ms) { if (ms > 0) { u.totalMs = (u.totalMs || 0) + ms; this.later(); } }
  show(u, manage = false) { return { id: u.id, username: u.username, isAdmin: manage, hours: hours(u), createdAt: u.createdAt }; }
}
