const audio      = document.getElementById('audio');
audio.crossOrigin = 'anonymous';
const castBtn    = document.getElementById('castBtn');
const playPauseBtn = document.getElementById('playPauseBtn');
const skipBtn    = document.getElementById('skipBtn');
const banBtn     = document.getElementById('banBtn');
const likeBtn    = document.getElementById('likeBtn');
const volumeEl   = document.getElementById('volume');
const startBox   = document.getElementById('startBox');
const startBtn   = document.getElementById('startBtn');
const liveBadge  = document.getElementById('liveBadge');
const statSongs   = document.getElementById('statSongs');
const statArtists = document.getElementById('statArtists');
const statAlbums  = document.getElementById('statAlbums');
const statSize    = document.getElementById('statSize');

const titleEl    = document.getElementById('songTitle');
const artistEl   = document.getElementById('songArtist');
const albumEl    = document.getElementById('songAlbum');
const artworkEl  = document.getElementById('songArtwork');
const qualityEl  = document.getElementById('qualityBadge');
const bitrateEl  = document.getElementById('bitrateLabel');
const userNameEl = document.getElementById('userName');
const adminLink  = document.getElementById('adminLink');

// Tracks which song paths the current user has liked. Populated at boot, then
// kept in sync as the user likes/unlikes from the player.
const likedPaths = new Set();
let currentSongPath = null;

async function loadLikedPaths() {
  try {
    const res = await fetch('/api/liked');
    if (!res.ok) return;
    const list = await res.json();
    likedPaths.clear();
    for (const s of list) if (s && s.path) likedPaths.add(s.path);
    reflectLikeState();
  } catch {}
}

function reflectLikeState() {
  const liked = currentSongPath && likedPaths.has(currentSongPath);
  likeBtn.classList.toggle('liked', !!liked);
  likeBtn.title = liked ? 'Unlike this song' : 'Like this song';
  likeBtn.setAttribute('aria-label', liked ? 'Unlike song' : 'Like song');
}

// ── Now playing (SSE) ──────────────────────────────────────────────────────
function updateSongInfo(data) {
  titleEl.textContent  = data.title  || 'Unknown';
  artistEl.textContent = data.artist || '';
  albumEl.textContent  = data.album  || '';
  document.title = [data.title, data.artist, 'PapaStreams'].filter(Boolean).join(' - ');
  currentSongPath      = data.path || null;
  reflectLikeState();

  if (data.quality) {
    qualityEl.textContent = data.quality;
    qualityEl.classList.toggle('hd', data.quality === 'HD');
    qualityEl.classList.toggle('sd', data.quality === 'SD');
    qualityEl.style.display = 'inline-block';
  } else {
    qualityEl.style.display = 'none';
  }
  bitrateEl.textContent = data.bitrate || '';

  // Load artwork
  if (data.artworkUrl) {
    artworkEl.src = data.artworkUrl;
    artworkEl.style.display = 'block';
    artworkEl.onerror = () => {
      artworkEl.style.display = 'none';
    };
  } else {
    artworkEl.style.display = 'none';
  }

  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: data.title || 'PapaStreams',
      artist: data.artist || '',
      album: data.album || '',
      artwork: data.artworkUrl ? [{ src: data.artworkUrl }] : [],
    });
  }
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.onmessage = e => {
    const data = JSON.parse(e.data);
    updateSongInfo(data);
  };
  es.onerror   = () => {
    console.log('SSE connection error, reconnecting...');
    es.close();
    setTimeout(connectSSE, 3000);
  };
}

// ── Playing ────────────────────────────────────────────────────────────────
// The server makes music only while somebody is connected. So this page connects only to be heard: a pause ends
// the connection, and nothing is played silently while the browser blocks the sound.
let playing = false; // what the listener wants
let retryTimer = null, retryWait = 2000, pauseTimer = null;

// Chrome starts a live AAC stream in 2 seconds, but a live MP3 only after a minute.
const streamUrl = audio.canPlayType('audio/aac') ? '/stream?format=aac' : '/stream';

function showPlaying(on) {
  playing = on;
  playPauseBtn.classList.toggle('paused', !on);
  playPauseBtn.title = on ? 'Pause' : 'Play';
  playPauseBtn.setAttribute('aria-label', playPauseBtn.title);
  if (!on) liveBadge.style.opacity = '0.5';
}

async function startRadio() {
  clearTimeout(retryTimer);
  clearTimeout(pauseTimer);
  startBox.hidden = true;
  showPlaying(true);
  audio.src = streamUrl; // a new connection, so it is live from here
  audio.volume = parseFloat(volumeEl.value);
  try {
    await audio.play();
  } catch (e) {
    if (e.name !== 'NotAllowedError') return; // stopped meanwhile, or the 'error' event below tries again
    stopRadio();
    startBox.hidden = false;
  }
}

function stopRadio() {
  clearTimeout(retryTimer);
  clearTimeout(pauseTimer);
  showPlaying(false);
  audio.removeAttribute('src');
  audio.load(); // ends the connection
}

// Browsers play sound only after a click, unless the listener allowed sound for this site. Then any click will do.
const inFirefox = /Firefox\//.test(navigator.userAgent), inChrome = /Chrome\//.test(navigator.userAgent) && !/Edg|OPR|Mobile/.test(navigator.userAgent);
document.getElementById('startHint').textContent = 'Your browser blocks sound until you click. To let the radio start by itself, ' + (
  inChrome ? 'click the icon left of the web address, open “Site settings” and set “Sound” to “Allow”.'
    : inFirefox ? 'click the autoplay icon left of the web address and choose “Allow Audio and Video”.'
      : 'allow sound or autoplay for this site in the browser settings.');
startBtn.addEventListener('click', startRadio);
window.addEventListener('click', e => {
  if (!startBox.hidden && !e.target.closest('a, #startBox, #playPauseBtn')) startRadio();
}, true);

// The connection broke (network, server restart): try again, less and less often.
function reconnect() {
  if (!playing) return;
  liveBadge.style.opacity = '0.5';
  clearTimeout(retryTimer);
  retryTimer = setTimeout(startRadio, retryWait);
  retryWait = Math.min(retryWait * 2, 30000);
}
audio.addEventListener('error', reconnect);
audio.addEventListener('ended', reconnect);

// Paused from outside the page: a headset, the lock screen, a phone call. After a minute the connection ends, so
// the server doesn't play for nobody. Continuing before that goes back to live.
audio.addEventListener('pause', () => {
  if (!playing || audio.ended) return;
  showPlaying(false);
  pauseTimer = setTimeout(stopRadio, 60000);
});
audio.addEventListener('play', () => {
  if (!playing) startRadio();
});

audio.addEventListener('playing', () => {
  retryWait = 2000;
  liveBadge.style.opacity = '1';
});

audio.addEventListener('stalled', () => {
  liveBadge.style.opacity = '0.5';
});

// The volume is remembered on this device.
const savedVolume = parseFloat(localStorage.getItem('papastreams-volume'));
if (savedVolume >= 0 && savedVolume <= 1) volumeEl.value = savedVolume;

volumeEl.addEventListener('input', () => {
  audio.volume = parseFloat(volumeEl.value);
  localStorage.setItem('papastreams-volume', volumeEl.value);
});

// ── Play / Pause ───────────────────────────────────────────────────────────
playPauseBtn.addEventListener('click', () => (playing ? stopRadio() : startRadio()));

// Pause the radio when jumping to All Blues so the two don't play over each other.
document.getElementById('allBluesLink').addEventListener('click', stopRadio);

// ── Skip / Ban ──────────────────────────────────────────────────────────
skipBtn.addEventListener('click', async () => {
  try {
    await fetch('/api/skip', { method: 'POST' });
  } catch (e) {
    console.error('Skip failed:', e);
  }
});

banBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/ban', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: currentSongPath }) });
    if (res.ok) {
      showCounts(undefined, (await res.json()).count);
      banBtn.classList.add('banned');
      setTimeout(() => banBtn.classList.remove('banned'), 300);
    }
  } catch (e) {
    console.error('Ban failed:', e);
  }
});

likeBtn.addEventListener('click', async () => {
  if (!currentSongPath) return;
  const alreadyLiked = likedPaths.has(currentSongPath);
  // Optimistic toggle
  const path = currentSongPath;
  if (alreadyLiked) likedPaths.delete(path);
  else likedPaths.add(path);
  reflectLikeState();
  likeBtn.classList.add('pulse');
  setTimeout(() => likeBtn.classList.remove('pulse'), 300);

  try {
    const res = alreadyLiked
      ? await fetch('/api/unlike', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path }),
        })
      : await fetch('/api/like', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showCounts((await res.json()).count);
  } catch (e) {
    console.error('Like toggle failed:', e);
    // Roll back the optimistic change
    if (alreadyLiked) likedPaths.add(path);
    else likedPaths.delete(path);
    reflectLikeState();
  }
});

// ── Library stats ──────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function loadStats() {
  fetch('/api/stats')
    .then(r => r.json())
    .then(s => {
      statSongs.textContent   = s.songs.toLocaleString();
      statArtists.textContent = s.artists.toLocaleString();
      statAlbums.textContent  = s.albums.toLocaleString();
      statSize.textContent    = formatBytes(s.totalSize);
    })
    .catch(() => {});
}

// ── Google Cast ────────────────────────────────────────────────────────────
castBtn.addEventListener('click', () => {
  // Open dedicated cast page
  window.open('cast.html', 'cast', 'width=500,height=600');
});

// ── Mode toggle (All / HD) ────────────────────────────────────────────────
const modeAllBtn = document.getElementById('modeAll');
const modeHdBtn  = document.getElementById('modeHd');

function setModeUI(mode) {
  modeAllBtn.classList.toggle('active', mode === 'all');
  modeHdBtn.classList.toggle('active', mode === 'hd');
}

async function switchMode(mode) {
  setModeUI(mode);
  try {
    const res = await fetch('/api/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (res.ok) {
      loadStats();
    }
  } catch (e) {
    console.error('Mode switch failed:', e);
  }
}

modeAllBtn.addEventListener('click', () => switchMode('all'));
modeHdBtn.addEventListener('click', () => switchMode('hd'));

// Fetch initial mode from server
fetch('/api/mode').then(r => r.json()).then(d => setModeUI(d.mode)).catch(() => {});

// ── Theme toggle (Dark / Light) ───────────────────────────────────────────
const themeToggle = document.getElementById('themeToggle');

function applyTheme(theme) {
  document.body.classList.toggle('light', theme === 'light');
  localStorage.setItem('papastreams-theme', theme);
}

themeToggle.addEventListener('click', () => {
  const isLight = document.body.classList.contains('light');
  applyTheme(isLight ? 'dark' : 'light');
});

// Restore saved preference
applyTheme(localStorage.getItem('papastreams-theme') || 'dark');

// ── Auth / user ────────────────────────────────────────────────────────────
function showCounts(liked, banned) {
  if (liked !== undefined) document.getElementById('likedN').textContent = `· ${liked}`;
  if (banned !== undefined) document.getElementById('bannedN').textContent = `· ${banned}`;
}
function showHours(h) {
  document.getElementById('ownHours').textContent = h >= 1 ? ` You have listened for ${Math.floor(h).toLocaleString()} ${Math.floor(h) === 1 ? 'hour' : 'hours'}.` : '';
}

async function bootstrap() {
  const me = await fetch('/api/me').then(r => r.json());
  if (!me.user) return; // logged out: the notice at the bottom has the link
  userNameEl.textContent = /s$/i.test(me.user.name) ? `${me.user.name}’ station` : `${me.user.name}’s station`;
  showCounts(me.liked, me.banned);
  showHours(me.user.hours);
  if (me.user.isAdmin) {
    adminLink.style.display = 'inline-block';
  }
  // "Look only" people listen; these buttons need the role to use the app.
  if (!me.canChange) for (const b of [skipBtn, banBtn, likeBtn, modeAllBtn, modeHdBtn]) { b.disabled = true; b.title = 'Your role can only listen'; }

  connectSSE();
  loadStats();
  loadLikedPaths();
  setInterval(() => { if (!document.hidden) fetch('/api/me').then(r => r.json()).then(m => { if (m.user) { showCounts(m.liked, m.banned); showHours(m.user.hours); } }).catch(() => {}); }, 60000);
  startRadio();
}

// ── Boot ───────────────────────────────────────────────────────────────────
bootstrap();
