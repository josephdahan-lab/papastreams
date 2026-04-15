const audio      = document.getElementById('audio');
audio.crossOrigin = 'anonymous';
const playBtn    = document.getElementById('playBtn');
const castBtn    = document.getElementById('castBtn');
const skipBtn    = document.getElementById('skipBtn');
const banBtn     = document.getElementById('banBtn');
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

let isPlaying = false;

// ── Now playing (SSE) ──────────────────────────────────────────────────────
function updateSongInfo(data) {
  titleEl.textContent  = data.title  || 'Unknown';
  artistEl.textContent = data.artist || '';
  albumEl.textContent  = data.album  || '';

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

// ── Play / Pause ───────────────────────────────────────────────────────────
playBtn.addEventListener('click', async () => {
  if (isPlaying) {
    audio.pause();
    audio.src = '';
    isPlaying = false;
    playBtn.classList.remove('playing');
    liveBadge.style.opacity = '0.5';
  } else {
    audio.src = '/stream';
    audio.volume = parseFloat(volumeEl.value);
    try {
      await audio.play();
      isPlaying = true;
      playBtn.classList.add('playing');
      liveBadge.style.opacity = '1';
    } catch (e) {
      console.error('Playback error:', e);
    }
  }
});

audio.addEventListener('error', () => {
  isPlaying = false;
  playBtn.classList.remove('playing');
  liveBadge.style.opacity = '0.5';
});

volumeEl.addEventListener('input', () => {
  audio.volume = parseFloat(volumeEl.value);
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

// ── Boot ───────────────────────────────────────────────────────────────────
connectSSE();
loadStats();
