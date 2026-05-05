const directoryEl = document.getElementById('userDirectory');
const bannedCountEl = document.getElementById('bannedCount');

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
    const res = await fetch('/api/banned/all');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { playlists } = await res.json();

    const total = playlists.reduce((n, p) => n + p.songs.length, 0);
    bannedCountEl.textContent =
      `${playlists.length} user${playlists.length !== 1 ? 's' : ''} · ${total} banned song${total !== 1 ? 's' : ''}`;

    if (playlists.length === 0) {
      directoryEl.innerHTML = '<p class="empty">No banned songs yet.</p>';
      return;
    }

    directoryEl.innerHTML = playlists.map(pl => {
      const isMine = pl.userId === currentUserId;
      const label = pl.isLegacy
        ? 'Legacy'
        : (isMine ? `${pl.username} (you)` : pl.username);
      const href = `banned-user.html?owner=${encodeURIComponent(pl.userId)}`;
      return `
        <a class="user-row${isMine ? ' own' : ''}${pl.isLegacy ? ' legacy' : ''}" href="${href}">
          <div class="user-row-main">
            <div class="user-row-name"></div>
            <div class="user-row-meta">${pl.songs.length} banned song${pl.songs.length !== 1 ? 's' : ''}</div>
          </div>
          <span class="user-row-chevron">›</span>
        </a>
      `;
    }).join('');

    // Insert usernames safely (avoid HTML injection)
    const rows = directoryEl.querySelectorAll('.user-row');
    playlists.forEach((pl, i) => {
      const isMine = pl.userId === currentUserId;
      const nameEl = rows[i].querySelector('.user-row-name');
      nameEl.textContent = pl.isLegacy
        ? 'Legacy'
        : (isMine ? `${pl.username} (you)` : pl.username);
    });
  } catch (e) {
    console.error('Failed to load banned songs:', e);
    directoryEl.innerHTML = '<p class="error">Failed to load banned songs</p>';
  }
}

(async () => {
  await fetchMe();
  await loadDirectory();
})();
