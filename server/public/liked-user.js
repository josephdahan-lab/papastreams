const params = new URLSearchParams(location.search);
const ownerId = params.get('owner');

const ownerHeading = document.getElementById('ownerHeading');
const ownerMeta = document.getElementById('ownerMeta');
const songListEl = document.getElementById('songList');
const playBtn = document.getElementById('playBtn');
const unlikeAllBtn = document.getElementById('unlikeAllBtn');
const nowPlaying = document.getElementById('nowPlaying');
const nowPlayingTitle = document.getElementById('nowPlayingTitle');
const nowPlayingArt = document.getElementById('nowPlayingArt');
const likedAudio = document.getElementById('likedAudio');

let currentUserId = null;
let eventSource = null;
let isPlaying = false;
let activeTitle = null;

if (!ownerId) {
  location.href = 'liked.html';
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
    const res = await fetch('/api/liked/all');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { playlists } = await res.json();
    const pl = playlists.find(p => p.userId === ownerId);

    const isMine = ownerId === currentUserId;
    // Only the owner can edit their liked list (no legacy equivalent).
    const canEdit = isMine;
    const label = pl
      ? (isMine ? `${pl.username} (you)` : pl.username)
      : 'Unknown user';

    ownerHeading.textContent = `❤️ ${label}`;

    if (!pl || pl.songs.length === 0) {
      ownerMeta.textContent = 'No liked songs';
      songListEl.innerHTML = '<p class="empty">This playlist is empty.</p>';
      playBtn.disabled = true;
      unlikeAllBtn.hidden = !canEdit;
      unlikeAllBtn.disabled = true;
      return;
    }

    ownerMeta.textContent = `${pl.songs.length} liked song${pl.songs.length !== 1 ? 's' : ''}`;
    playBtn.disabled = false;
    unlikeAllBtn.hidden = !canEdit;
    unlikeAllBtn.disabled = false;

    songListEl.innerHTML = pl.songs.map(song => `
      <div class="banned-row" data-path="${encodeURIComponent(song.path)}">
        <div class="song-info">
          <div class="song-title"></div>
          <div class="song-meta"></div>
        </div>
        ${canEdit ? '<button class="unban-btn" title="Remove from liked songs">Unlike</button>' : ''}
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
          await unlikeSong(path);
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
    likedAudio.src = `/stream/liked/${encodeURIComponent(ownerId)}${likedAudio.canPlayType('audio/aac') ? '?format=aac' : ''}`; // MP3 starts a minute late in Chrome
    await likedAudio.play();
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
likedAudio.addEventListener('pause', () => { pauseTimer = setTimeout(() => { if (isPlaying) stopPlayback(); }, 60000); });
likedAudio.addEventListener('play', () => clearTimeout(pauseTimer));

function stopPlayback() {
  if (eventSource) { eventSource.close(); eventSource = null; }
  likedAudio.pause();
  likedAudio.removeAttribute('src');
  likedAudio.load();
  isPlaying = false;
  activeTitle = null;
  nowPlaying.hidden = true;
  reflectPlayState();
  highlightCurrent();
}

function connectSSE() {
  const es = new EventSource(`/api/events/liked/${encodeURIComponent(ownerId)}`);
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

async function unlikeSong(path) {
  try {
    const res = await fetch('/api/unlike', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (res.ok) {
      await loadPlaylist();
    } else {
      const msg = await res.json().catch(() => ({}));
      alert(msg.error || 'Failed to unlike song');
    }
  } catch (e) {
    console.error('Unlike failed:', e);
    alert('Failed to unlike song');
  }
}

unlikeAllBtn.addEventListener('click', async () => {
  if (!confirm('Remove all songs from your liked playlist?')) return;
  try {
    const res = await fetch('/api/unlike-all', { method: 'POST' });
    if (res.ok) {
      stopPlayback();
      await loadPlaylist();
    } else {
      alert('Failed to unlike all');
    }
  } catch (e) {
    console.error('Unlike-all failed:', e);
    alert('Failed to unlike all');
  }
});

likedAudio.addEventListener('ended', stopPlayback);
likedAudio.addEventListener('error', () => { if (isPlaying) stopPlayback(); });

(async () => {
  await fetchMe();
  await loadPlaylist();
})();
