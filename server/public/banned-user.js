const params = new URLSearchParams(location.search);
const ownerId = params.get('owner');

const ownerHeading = document.getElementById('ownerHeading');
const ownerMeta = document.getElementById('ownerMeta');
const songListEl = document.getElementById('songList');
const playBtn = document.getElementById('playBtn');
const unbanAllBtn = document.getElementById('unbanAllBtn');
const nowPlaying = document.getElementById('nowPlaying');
const nowPlayingTitle = document.getElementById('nowPlayingTitle');
const nowPlayingArt = document.getElementById('nowPlayingArt');
const bannedAudio = document.getElementById('bannedAudio');

let currentUserId = null;
let eventSource = null;
let isPlaying = false;
let activeTitle = null;

if (!ownerId) {
  location.href = 'banned.html';
}

async function fetchMe() {
  try {
    const me = await fetch('/api/me').then(r => r.json());
    currentUserId = me.user ? me.user.id : null;
  } catch {
    currentUserId = null;
  }
}

async function loadPlaylist() {
  try {
    const res = await fetch('/api/banned/all');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { playlists } = await res.json();
    const pl = playlists.find(p => p.userId === ownerId);

    const isMine = ownerId === currentUserId;
    const isLegacy = !!(pl && pl.isLegacy);
    const canEdit = isMine || isLegacy; // Legacy has no owner, so anyone can clean it up.
    const label = pl
      ? (isLegacy ? 'Legacy' : (isMine ? `${pl.username} (you)` : pl.username))
      : 'Unknown user';

    ownerHeading.textContent = `🚫 ${label}`;

    if (!pl || pl.songs.length === 0) {
      ownerMeta.textContent = 'No banned songs';
      songListEl.innerHTML = '<p class="empty">This playlist is empty.</p>';
      playBtn.disabled = true;
      unbanAllBtn.hidden = !canEdit;
      unbanAllBtn.disabled = true;
      return;
    }

    ownerMeta.textContent = `${pl.songs.length} banned song${pl.songs.length !== 1 ? 's' : ''}`;
    playBtn.disabled = false;
    unbanAllBtn.hidden = !canEdit;
    unbanAllBtn.disabled = false;

    songListEl.innerHTML = pl.songs.map(song => `
      <div class="banned-row" data-path="${encodeURIComponent(song.path)}">
        <div class="song-info">
          <div class="song-title"></div>
          <div class="song-meta"></div>
        </div>
        ${canEdit ? '<button class="unban-btn" title="Unban this song">Unban</button>' : ''}
      </div>
    `).join('');

    const rows = songListEl.querySelectorAll('.banned-row');
    pl.songs.forEach((song, i) => {
      rows[i].querySelector('.song-title').textContent = song.title || '';
      rows[i].querySelector('.song-meta').textContent =
        `${song.artist || ''}${song.artist && song.album ? ' • ' : ''}${song.album || ''}`;
    });

    if (canEdit) {
      songListEl.querySelectorAll('.unban-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          const row = e.target.closest('.banned-row');
          const path = decodeURIComponent(row.dataset.path);
          await unbanSong(path);
        });
      });
    }

    reflectPlayState();
    highlightCurrent();
  } catch (e) {
    console.error('Failed to load playlist:', e);
    songListEl.innerHTML = '<p class="error">Failed to load playlist</p>';
  }
}

playBtn.addEventListener('click', async () => {
  if (isPlaying) {
    stopPlayback();
    return;
  }
  try {
    bannedAudio.src = `/stream/banned/${encodeURIComponent(ownerId)}${bannedAudio.canPlayType('audio/aac') ? '?format=aac' : ''}`; // MP3 starts a minute late in Chrome
    await bannedAudio.play();
    isPlaying = true;
    connectSSE();
    reflectPlayState();
  } catch (e) {
    console.error('Playback failed:', e);
    alert('Could not play this playlist.');
  }
});

// Paused from a headset or the lock screen: after a minute the connection ends, so the server doesn't play for nobody.
let pauseTimer = null;
bannedAudio.addEventListener('pause', () => { pauseTimer = setTimeout(() => { if (isPlaying) stopPlayback(); }, 60000); });
bannedAudio.addEventListener('play', () => clearTimeout(pauseTimer));

function stopPlayback() {
  if (eventSource) { eventSource.close(); eventSource = null; }
  bannedAudio.pause();
  bannedAudio.removeAttribute('src');
  bannedAudio.load();
  isPlaying = false;
  activeTitle = null;
  nowPlaying.hidden = true;
  reflectPlayState();
  highlightCurrent();
}

function connectSSE() {
  const es = new EventSource(`/api/events/banned/${encodeURIComponent(ownerId)}`);
  eventSource = es;
  es.onmessage = e => {
    const data = JSON.parse(e.data);
    activeTitle = data.title;
    nowPlaying.hidden = false;
    nowPlayingTitle.textContent = data.title || 'Unknown';
    if (data.artworkUrl) {
      nowPlayingArt.src = data.artworkUrl;
      nowPlayingArt.style.display = 'block';
      nowPlayingArt.onerror = () => { nowPlayingArt.style.display = 'none'; };
    } else {
      nowPlayingArt.style.display = 'none';
    }
    highlightCurrent();
  };
  es.onerror = () => {
    es.close();
    if (isPlaying) setTimeout(() => { if (isPlaying) connectSSE(); }, 3000);
  };
}

function reflectPlayState() {
  playBtn.classList.toggle('playing', isPlaying);
  playBtn.querySelector('.btn-label').textContent = isPlaying ? 'Stop' : 'Play';
}

function highlightCurrent() {
  songListEl.querySelectorAll('.banned-row').forEach(row => {
    const title = row.querySelector('.song-title').textContent;
    row.classList.toggle('now-playing', isPlaying && title === activeTitle);
  });
}

async function unbanSong(path) {
  try {
    const res = await fetch('/api/unban', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, owner: ownerId }),
    });
    if (res.ok) {
      await loadPlaylist();
    } else {
      const msg = await res.json().catch(() => ({}));
      alert(msg.error || 'Failed to unban song');
    }
  } catch (e) {
    console.error('Unban failed:', e);
    alert('Failed to unban song');
  }
}

unbanAllBtn.addEventListener('click', async () => {
  const isLegacy = ownerId === '_legacy';
  const msg = isLegacy
    ? 'Unban all legacy (orphan) banned songs?'
    : 'Unban all songs from your banned playlist?';
  if (!confirm(msg)) return;
  try {
    const res = await fetch('/api/unban-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: ownerId }),
    });
    if (res.ok) {
      stopPlayback();
      await loadPlaylist();
    } else {
      alert('Failed to unban all');
    }
  } catch (e) {
    console.error('Unban-all failed:', e);
    alert('Failed to unban all');
  }
});

bannedAudio.addEventListener('ended', stopPlayback);
bannedAudio.addEventListener('error', () => { if (isPlaying) stopPlayback(); });

(async () => {
  await fetchMe();
  await loadPlaylist();
})();
