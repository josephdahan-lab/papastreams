const errEl = document.getElementById('adminError');
const tbody = document.querySelector('#usersTable tbody');
const foldersList = document.getElementById('foldersList');
const userNameEl = document.getElementById('userName');

let musicDirs = [];

function showError(msg) {
  errEl.textContent = msg || '';
}

document.addEventListener('papa-user', e => { if (e.detail.home) document.getElementById('peopleLink').href = `${e.detail.home}admin/people`; });

async function bootstrap() {
  const me = await fetch('/api/me').then(r => r.json()).catch(() => ({ user: null }));
  if (!me.user) return;
  userNameEl.textContent = me.user.username;
  await loadUsers();
  await loadSettings();
}

// ── Listeners ──────────────────────────────────────────────────────
async function loadUsers() {
  showError('');
  try {
    const res = await fetch('/api/admin/users');
    if (!res.ok) throw new Error('Failed to load the listeners');
    const { users } = await res.json();
    tbody.replaceChildren(...users.sort((a, b) => b.hours - a.hours).map(u => {
      const tr = document.createElement('tr');
      for (const text of [u.username, u.hours.toFixed(2), new Date(u.createdAt).toLocaleDateString()]) tr.append(Object.assign(document.createElement('td'), { textContent: text }));
      return tr;
    }));
  } catch (e) {
    showError(e.message);
  }
}

// ── Settings (music folders) ──────────────────────────────────────────────
async function loadSettings() {
  try {
    const res = await fetch('/api/admin/settings');
    if (!res.ok) throw new Error('Failed to load settings');
    const data = await res.json();
    musicDirs = data.musicDirs || [];
    renderFolders();
  } catch (e) {
    showError(e.message);
  }
}

function renderFolders() {
  foldersList.innerHTML = '';
  musicDirs.forEach((dir, i) => {
    const li = document.createElement('li');
    li.className = 'folder-row';
    const span = document.createElement('span');
    span.className = 'folder-path';
    span.textContent = dir;
    li.appendChild(span);
    if (musicDirs.length > 1) {
      const btn = document.createElement('button');
      btn.className = 'auth-btn small danger';
      btn.textContent = 'Remove';
      btn.addEventListener('click', () => removeFolder(i));
      li.appendChild(btn);
    }
    foldersList.appendChild(li);
  });
}

async function saveFolders(newDirs) {
  const res = await fetch('/api/admin/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ musicDirs: newDirs }),
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    showError(d.error || 'Save failed');
    return false;
  }
  const data = await res.json();
  musicDirs = data.musicDirs;
  renderFolders();
  return true;
}

async function removeFolder(index) {
  const next = musicDirs.slice();
  next.splice(index, 1);
  if (!next.length) {
    showError('At least one folder is required');
    return;
  }
  await saveFolders(next);
}

document.getElementById('addFolderForm').addEventListener('submit', async e => {
  e.preventDefault();
  const input = document.getElementById('newFolder');
  const val = input.value.trim();
  if (!val) return;
  if (musicDirs.includes(val)) {
    showError('Folder already in list');
    return;
  }
  const ok = await saveFolders([...musicDirs, val]);
  if (ok) input.value = '';
});

bootstrap();
