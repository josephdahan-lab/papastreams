// The listeners: who they are comes from PapaLogin; this file keeps their id (used in the liked and banned
// lists) and how long they have listened.
import fs from 'fs/promises';
import crypto from 'crypto';

export async function writeJson(file, value, indent = 2) { // whole file or nothing, readable by this user only
  await fs.writeFile(`${file}.tmp`, JSON.stringify(value, null, indent), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

const hours = u => +((u.totalMs || 0) / 3600000).toFixed(2);

export default class People {
  constructor(file) { this.file = file; this.users = []; this.timer = null; }

  async load() {
    let data;
    try { data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`${this.file} can't be read (${e.message}). Fix or restore it first: starting now would lose the listening hours.`);
      return;
    }
    // Passwords from before the shared login are dropped here, and the old "admin" account with them.
    this.users = (data.users || []).filter(u => u.username.toLowerCase() !== 'admin' || u.totalMs > 0).map(({ id, username, totalMs, createdAt }) => ({ id, username, totalMs: totalMs || 0, createdAt }));
    if (JSON.stringify(data) !== JSON.stringify({ users: this.users })) await this.save();
  }

  save() { clearTimeout(this.timer); this.timer = null; return writeJson(this.file, { users: this.users }); }
  later() { this.timer ||= setTimeout(() => this.save().catch(e => console.error('Saving the listeners failed:', e.message)), 5000); }

  // The person of a request; new ones are added the first time they come. Another app has no person.
  of(papa) {
    if (!papa?.user) return null;
    let u = this.users.find(x => x.username.toLowerCase() === papa.user.toLowerCase());
    if (!u) { u = { id: crypto.randomUUID(), username: papa.user, totalMs: 0, createdAt: Date.now() }; this.users.push(u); this.later(); }
    return u;
  }

  findById(id) { return this.users.find(u => u.id === id) || null; }
  add(u, ms) { if (ms > 0) { u.totalMs = (u.totalMs || 0) + ms; this.later(); } }
  leaderboard(limit = 10) { return this.users.filter(u => u.totalMs > 0).sort((a, b) => b.totalMs - a.totalMs).slice(0, limit).map(u => ({ username: u.username, hours: hours(u) })); }
  show(u, manage = false) { return { id: u.id, username: u.username, isAdmin: manage, hours: hours(u), createdAt: u.createdAt }; }
}
