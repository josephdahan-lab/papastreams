const audio      = document.getElementById('audio');
audio.crossOrigin = 'anonymous';
const castBtn    = document.getElementById('castBtn');
const playPauseBtn = document.getElementById('playPauseBtn');
const skipBtn    = document.getElementById('skipBtn');
const banBtn     = document.getElementById('banBtn');
const likeBtn    = document.getElementById('likeBtn');
const volumeEl   = document.getElementById('volume');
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
const logoutBtn  = document.getElementById('logoutBtn');
const leaderboardListEl = document.getElementById('leaderboardList');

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

  // Update Cast metadata if session is active
  if (castSession) {
    loadStreamOnCast(data);
  }
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.onmessage = e => {
    const data = JSON.parse(e.data);
    console.log('SSE event received:', {
      title: data.title,
      artist: data.artist,
      album: data.album,
      hasNextSong: !!data.nextSong,
      timestamp: new Date().toLocaleTimeString()
    });
    updateSongInfo(data);
  };
  es.onerror   = () => {
    console.log('SSE connection error, reconnecting...');
    es.close();
    setTimeout(connectSSE, 3000);
  };
}

// ── Autoplay ───────────────────────────────────────────────────────────────
// Browsers block audio autoplay with sound until the user has interacted with
// the page. To still get the stream flowing immediately we try unmuted first,
// then fall back to muted autoplay (which browsers always allow). The first
// user interaction anywhere unmutes so sound kicks in seamlessly.
let streamStarted = false;

async function startStream() {
  if (streamStarted) return;
  if (!audio.src || audio.src === window.location.href) {
    audio.src = '/stream';
  }
  audio.volume = parseFloat(volumeEl.value);
  audio.muted = false;
  try {
    await audio.play();
    streamStarted = true;
    liveBadge.style.opacity = '1';
    return;
  } catch {
    // Fall through to muted autoplay
  }
  try {
    audio.muted = true;
    await audio.play();
    streamStarted = true;
    liveBadge.style.opacity = '0.5';
    armUnmuteOnGesture();
  } catch {
    // Last resort: wait for any gesture and retry unmuted.
    streamStarted = false;
    liveBadge.style.opacity = '0.5';
    armRetryOnGesture();
  }
}

function armUnmuteOnGesture() {
  const unmute = () => {
    audio.muted = false;
    liveBadge.style.opacity = '1';
  };
  const opts = { once: true, capture: true };
  ['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
    window.addEventListener(ev, unmute, opts)
  );
}

function armRetryOnGesture() {
  const retry = () => { startStream(); };
  const opts = { once: true, capture: true };
  ['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
    window.addEventListener(ev, retry, opts)
  );
}

// If audio errors out (network hiccup, server restart), reconnect after a
// short backoff so listeners don't have to refresh.
audio.addEventListener('error', () => {
  liveBadge.style.opacity = '0.5';
  streamStarted = false;
  setTimeout(() => {
    if (pauseMode === 'stop') return;
    audio.src = '';
    startStream();
  }, 2000);
});

audio.addEventListener('playing', () => {
  liveBadge.style.opacity = '1';
});

audio.addEventListener('stalled', () => {
  liveBadge.style.opacity = '0.5';
});

volumeEl.addEventListener('input', () => {
  audio.volume = parseFloat(volumeEl.value);
});

// ── Play / Pause ───────────────────────────────────────────────────────────
// Pause behaviour depends on how many people are listening to the main stream:
//   • If we're the only listener, stopping our connection lets the server
//     auto-pause ffmpeg (it pauses when clients drop to 0).
//   • If others are listening, we must not cut their audio — just mute locally.
// `pauseMode` remembers which path we took so the resume click can undo it.
let pauseMode = null; // null | 'mute' | 'stop'

function setPlayPauseUI(paused) {
  playPauseBtn.classList.toggle('paused', paused);
  const label = paused ? 'Play' : 'Pause';
  playPauseBtn.setAttribute('aria-label', label);
  playPauseBtn.title = label;
}

async function getListenerCount() {
  try {
    const res = await fetch('/api/listeners');
    if (!res.ok) return 1;
    const { count } = await res.json();
    return typeof count === 'number' ? count : 1;
  } catch {
    return 1;
  }
}

playPauseBtn.addEventListener('click', async () => {
  if (pauseMode) {
    if (pauseMode === 'mute') {
      audio.muted = false;
    } else {
      streamStarted = false;
      audio.src = '';
      await startStream();
    }
    pauseMode = null;
    setPlayPauseUI(false);
    return;
  }

  const count = await getListenerCount();
  if (count > 1) {
    audio.muted = true;
    pauseMode = 'mute';
  } else {
    audio.pause();
    audio.src = '';
    streamStarted = false;
    liveBadge.style.opacity = '0.5';
    pauseMode = 'stop';
  }
  setPlayPauseUI(true);
});

// Pause the radio when jumping to All Blues so the two don't play over each other.
document.getElementById('allBluesLink').addEventListener('click', () => {
  if (!pauseMode) playPauseBtn.click();
});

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
    const res = await fetch('/api/ban', { method: 'POST' });
    if (res.ok) {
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
      : await fetch('/api/like', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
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

function createCastMediaInfo(title, artist, album, artworkUrl) {
  const streamUrl = `${window.location.origin}/stream`;

  const mediaInfo = new chrome.cast.media.MediaInfo(streamUrl, 'audio/mpeg');

  const metadata = new chrome.cast.media.MusicTrackMediaMetadata();
  metadata.title = title || 'PapaStreams';
  metadata.artist = artist || '';
  metadata.albumName = album || '';

  if (artworkUrl) {
    try {
      const fullArtworkUrl = artworkUrl.startsWith('http')
        ? artworkUrl
        : `${window.location.origin}${artworkUrl}`;
      const img = new chrome.cast.media.Image(fullArtworkUrl);
      metadata.images = [img];
    } catch (e) {
      console.warn('[Cast] Failed to set artwork:', e);
    }
  }

  mediaInfo.metadata = metadata;
  mediaInfo.customData = { source: 'papastreams' };

  return mediaInfo;
}

function loadStreamOnCast(songData = null) {
  if (!castSession) {
    console.warn('[Cast] No active cast session');
    return;
  }

  try {
    const mediaInfo = songData
      ? createCastMediaInfo(songData.title, songData.artist, songData.album, songData.artworkUrl)
      : createCastMediaInfo('PapaStreams', '', '', null);

    const request = new chrome.cast.media.LoadRequest(mediaInfo);
    request.autoplay = true;

    console.log('[Cast] Loading stream on device...');
    castSession.loadMedia(request)
      .then(() => console.log('[Cast] Stream loaded successfully'))
      .catch(e => console.error('[Cast] Failed to load stream:', e));
  } catch (e) {
    console.error('[Cast] Error creating media info:', e);
  }
}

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
logoutBtn.addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = 'login.html';
});

async function loadLeaderboard() {
  try {
    const res = await fetch('/api/leaderboard');
    if (!res.ok) return;
    const { leaderboard } = await res.json();
    leaderboardListEl.innerHTML = '';
    if (!leaderboard.length) {
      leaderboardListEl.innerHTML = '<li class="leaderboard-empty">No listeners yet</li>';
      return;
    }
    leaderboard.forEach((u, i) => {
      const li = document.createElement('li');
      li.className = 'leaderboard-row';
      li.innerHTML = `
        <span class="lb-rank">${i + 1}</span>
        <span class="lb-name"></span>
        <span class="lb-hours">${u.hours.toFixed(2)} h</span>
      `;
      li.querySelector('.lb-name').textContent = u.username;
      leaderboardListEl.appendChild(li);
    });
  } catch {}
}

async function bootstrap() {
  let me;
  try {
    me = await fetch('/api/me').then(r => r.json());
  } catch {
    window.location.href = 'login.html';
    return;
  }
  if (!me.user) {
    window.location.href = 'login.html';
    return;
  }
  if (me.user.username.toLowerCase() === 'admin') {
    // The built-in admin account cannot listen — send it to the admin page.
    window.location.href = 'admin.html';
    return;
  }
  userNameEl.textContent = me.user.username;
  if (me.user.isAdmin) {
    adminLink.style.display = 'inline-block';
  }

  connectSSE();
  loadStats();
  loadLeaderboard();
  loadLikedPaths();
  setInterval(loadLeaderboard, 30000);
  startStream();
}

// ── Boot ───────────────────────────────────────────────────────────────────
bootstrap();
