const directoryEl = document.getElementById('userDirectory');
const likedCountEl = document.getElementById('likedCount');

let currentUserId = null;

async function fetchMe() {
  try {
    const me = await fetch('/api/me').then(r => r.json());
    currentUserId = me.user ? me.user.id : null;
  } catch {
    currentUserId = null;
  }
}

async function loadDirectory() {
  try {
    const res = await fetch('/api/liked/all');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { playlists } = await res.json();

    const total = playlists.reduce((n, p) => n + p.songs.length, 0);
    likedCountEl.textContent =
      `${playlists.length} user${playlists.length !== 1 ? 's' : ''} · ${total} liked song${total !== 1 ? 's' : ''}`;

    if (playlists.length === 0) {
      directoryEl.innerHTML = '<p class="empty">No liked songs yet.</p>';
      return;
    }

    directoryEl.innerHTML = playlists.map(pl => {
      const isMine = pl.userId === currentUserId;
      const href = `liked-user.html?owner=${encodeURIComponent(pl.userId)}`;
      return `
        <a class="user-row${isMine ? ' own' : ''}" href="${href}">
          <div class="user-row-main">
            <div class="user-row-name"></div>
            <div class="user-row-meta">${pl.songs.length} liked song${pl.songs.length !== 1 ? 's' : ''}</div>
          </div>
          <span class="user-row-chevron">›</span>
        </a>
      `;
    }).join('');

    const rows = directoryEl.querySelectorAll('.user-row');
    playlists.forEach((pl, i) => {
      const isMine = pl.userId === currentUserId;
      const nameEl = rows[i].querySelector('.user-row-name');
      nameEl.textContent = isMine ? `${pl.username} (you)` : pl.username;
    });
  } catch (e) {
    console.error('Failed to load liked songs:', e);
    directoryEl.innerHTML = '<p class="error">Failed to load liked songs</p>';
  }
}

(async () => {
  await fetchMe();
  await loadDirectory();
})();
