const bannedAudio = document.getElementById('bannedAudio');
const bannedList = document.getElementById('bannedList');
const bannedCount = document.getElementById('bannedCount');
const playBannedBtn = document.getElementById('playBannedBtn');
const bannedArtwork = document.getElementById('bannedArtwork');
const bannedTitle = document.getElementById('bannedTitle');

let currentlyPlaying = null;

// Load banned songs list
async function loadBannedList() {
  try {
    const res = await fetch('/api/banned');
    const songs = await res.json();

    bannedCount.textContent = `${songs.length} song${songs.length !== 1 ? 's' : ''}`;

    if (songs.length === 0) {
      bannedList.innerHTML = '<p class="empty">No banned songs yet. All songs are available!</p>';
      return;
    }

    bannedList.innerHTML = songs.map(song => `
      <div class="banned-row" data-path="${encodeURIComponent(song.path)}">
        <div class="song-info">
          <div class="song-title">${escapeHtml(song.title)}</div>
          <div class="song-meta">${escapeHtml(song.artist)} • ${escapeHtml(song.album)}</div>
        </div>
        <button class="unban-btn" title="Unban this song">Unban</button>
      </div>
    `).join('');

    // Wire up unban buttons
    document.querySelectorAll('.unban-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const row = e.target.closest('.banned-row');
        const path = decodeURIComponent(row.dataset.path);
        await unbanSong(path, row);
      });
    });
  } catch (e) {
    console.error('Failed to load banned songs:', e);
    bannedList.innerHTML = '<p class="error">Failed to load banned songs</p>';
  }
}

// Play banned stream
playBannedBtn.addEventListener('click', async () => {
  try {
    bannedAudio.src = '/stream/banned';
    await bannedAudio.play();
    playBannedBtn.classList.add('playing');
    connectBannedSSE();
  } catch (e) {
    console.error('Failed to play banned stream:', e);
    alert('Could not play banned stream. Try again.');
  }
});

// Connect to banned stream SSE
function connectBannedSSE() {
  const es = new EventSource('/api/events/banned');
  es.onmessage = e => {
    const data = JSON.parse(e.data);
    currentlyPlaying = data.title;
    bannedTitle.textContent = data.title || 'Unknown';

    // Load artwork
    if (data.artworkUrl) {
      bannedArtwork.src = data.artworkUrl;
      bannedArtwork.style.display = 'block';
      bannedArtwork.onerror = () => {
        bannedArtwork.style.display = 'none';
      };
    } else {
      bannedArtwork.style.display = 'none';
    }

    updateCurrentlyPlaying();
  };
  es.onerror = () => {
    es.close();
    setTimeout(connectBannedSSE, 3000);
  };
}

// Update currently playing highlight
function updateCurrentlyPlaying() {
  document.querySelectorAll('.banned-row').forEach(row => {
    const title = row.querySelector('.song-title').textContent;
    if (title === currentlyPlaying) {
      row.classList.add('now-playing');
    } else {
      row.classList.remove('now-playing');
    }
  });
}

// Unban a song
async function unbanSong(path, row) {
  try {
    const res = await fetch('/api/unban', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });

    if (res.ok) {
      row.remove();
      const count = parseInt(bannedCount.textContent);
      bannedCount.textContent = `${Math.max(0, count - 1)} song${count - 2 !== 1 ? 's' : ''}`;

      if (document.querySelectorAll('.banned-row').length === 0) {
        bannedList.innerHTML = '<p class="empty">No banned songs yet. All songs are available!</p>';
      }
    } else {
      alert('Failed to unban song');
    }
  } catch (e) {
    console.error('Unban failed:', e);
    alert('Failed to unban song');
  }
}

// Utility: escape HTML
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Stop banned stream when audio ends
bannedAudio.addEventListener('ended', () => {
  playBannedBtn.classList.remove('playing');
});

// Load on page load
loadBannedList();
