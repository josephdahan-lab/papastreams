import fs from 'fs/promises';
import crypto from 'crypto';

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(pw, salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(test, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    if (k) out[k] = v;
  }
  return out;
}

export default class AuthStore {
  constructor(usersFile, sessionsFile) {
    this.usersFile = usersFile;
    this.sessionsFile = sessionsFile;
    this.users = [];
    this.sessions = {};
    this._saveUsersTimer = null;
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.usersFile, 'utf8'));
      this.users = data.users || [];
    } catch {
      this.users = [];
    }
    try {
      this.sessions = JSON.parse(await fs.readFile(this.sessionsFile, 'utf8')) || {};
    } catch {
      this.sessions = {};
    }
    if (!this.users.find(u => u.username.toLowerCase() === 'admin')) {
      this.users.push({
        id: crypto.randomUUID(),
        username: 'admin',
        passwordHash: hashPassword('admin'),
        isAdmin: true,
        totalMs: 0,
        createdAt: Date.now(),
      });
      await this.saveUsers();
      console.log('Created default admin user (admin / admin)');
    }
  }

  async updateUser(id, { username, password, isAdmin }) {
    const u = this.findById(id);
    if (!u) throw new Error('User not found');
    if (username != null) {
      const trimmed = String(username).trim();
      if (trimmed && trimmed !== u.username) {
        if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
          throw new Error('Username may only contain letters, numbers, dot, dash, underscore');
        }
        const existing = this.findByUsername(trimmed);
        if (existing && existing.id !== id) throw new Error('Username already taken');
        u.username = trimmed;
      }
    }
    if (password) {
      if (password.length < 4) throw new Error('Password must be at least 4 characters');
      u.passwordHash = hashPassword(password);
      // Invalidate this user's existing sessions
      for (const [tok, s] of Object.entries(this.sessions)) {
        if (s.userId === id) delete this.sessions[tok];
      }
      await this.saveSessions();
    }
    if (typeof isAdmin === 'boolean') u.isAdmin = isAdmin;
    await this.saveUsers();
    return u;
  }

  async setAdmin(id, value) {
    const u = this.findById(id);
    if (!u) throw new Error('User not found');
    u.isAdmin = !!value;
    await this.saveUsers();
    return u;
  }

  async saveUsers() {
    await fs.writeFile(this.usersFile, JSON.stringify({ users: this.users }, null, 2));
  }

  async saveSessions() {
    await fs.writeFile(this.sessionsFile, JSON.stringify(this.sessions, null, 2));
  }

  _scheduleSaveUsers() {
    clearTimeout(this._saveUsersTimer);
    this._saveUsersTimer = setTimeout(() => {
      this.saveUsers().catch(e => console.error('saveUsers failed:', e));
    }, 1000);
  }

  findByUsername(username) {
    if (!username) return null;
    const lower = username.toLowerCase();
    return this.users.find(u => u.username.toLowerCase() === lower) || null;
  }

  findById(id) {
    return this.users.find(u => u.id === id) || null;
  }

  async register(username, password) {
    username = (username || '').trim();
    if (!username) throw new Error('Username is required');
    if (username.length > 32) throw new Error('Username is too long');
    if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
      throw new Error('Username may only contain letters, numbers, dot, dash, underscore');
    }
    if (!password || password.length < 4) throw new Error('Password must be at least 4 characters');
    if (this.findByUsername(username)) throw new Error('Username already taken');
    const user = {
      id: crypto.randomUUID(),
      username,
      passwordHash: hashPassword(password),
      isAdmin: false,
      totalMs: 0,
      createdAt: Date.now(),
    };
    this.users.push(user);
    await this.saveUsers();
    return user;
  }

  async login(username, password) {
    const user = this.findByUsername(username);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw new Error('Invalid username or password');
    }
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions[token] = { userId: user.id, createdAt: Date.now() };
    await this.saveSessions();
    return { token, user };
  }

  async logout(token) {
    if (token && this.sessions[token]) {
      delete this.sessions[token];
      await this.saveSessions();
    }
  }

  userFromToken(token) {
    if (!token) return null;
    const s = this.sessions[token];
    if (!s) return null;
    return this.findById(s.userId);
  }

  addListenMs(userId, ms) {
    if (!userId || !ms || ms < 0) return;
    const u = this.findById(userId);
    if (!u) return;
    u.totalMs = (u.totalMs || 0) + ms;
    this._scheduleSaveUsers();
  }

  leaderboard(limit = 10) {
    return this.users
      .filter(u => u.username.toLowerCase() !== 'admin')
      .slice()
      .sort((a, b) => (b.totalMs || 0) - (a.totalMs || 0))
      .slice(0, limit)
      .map(u => ({
        username: u.username,
        hours: +((u.totalMs || 0) / 3600000).toFixed(2),
      }));
  }

  async deleteUser(id) {
    this.users = this.users.filter(u => u.id !== id);
    for (const [tok, s] of Object.entries(this.sessions)) {
      if (s.userId === id) delete this.sessions[tok];
    }
    await this.saveUsers();
    await this.saveSessions();
  }

  publicUser(u) {
    return {
      id: u.id,
      username: u.username,
      isAdmin: !!u.isAdmin,
      hours: +((u.totalMs || 0) / 3600000).toFixed(2),
      createdAt: u.createdAt,
    };
  }
}
