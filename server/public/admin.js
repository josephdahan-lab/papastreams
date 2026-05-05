const errEl = document.getElementById('adminError');
const tbody = document.querySelector('#usersTable tbody');
const foldersList = document.getElementById('foldersList');
const userNameEl = document.getElementById('userName');
const logoutBtn = document.getElementById('logoutBtn');

let currentUserId = null;
let musicDirs = [];

function showError(msg) {
  errEl.textContent = msg || '';
}

async function bootstrap() {
  const me = await fetch('/api/me').then(r => r.json()).catch(() => ({ user: null }));
  if (!me.user) {
    window.location.href = 'login.html';
    return;
  }
  if (!me.user.isAdmin) {
    window.location.href = 'index.html';
    return;
  }
  currentUserId = me.user.id;
  userNameEl.textContent = me.user.username;
  logoutBtn.addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = 'login.html';
  });
  await loadUsers();
  await loadSettings();
}

// ── Users ──────────────────────────────────────────────────────────────────
async function loadUsers() {
  showError('');
  try {
    const res = await fetch('/api/admin/users');
    if (!res.ok) throw new Error('Failed to load users');
    const { users } = await res.json();
    tbody.innerHTML = '';
    users
      .slice()
      .sort((a, b) => a.username.localeCompare(b.username))
      .forEach(renderUserRow);
  } catch (e) {
    showError(e.message);
  }
}

function renderUserRow(u) {
  const tr = document.createElement('tr');
  tr.dataset.id = u.id;
  tr.innerHTML = `
    <td class="cell-username"></td>
    <td class="cell-role"></td>
    <td class="cell-hours"></td>
    <td class="cell-actions"></td>
  `;
  tr.querySelector('.cell-username').textContent = u.username;
  tr.querySelector('.cell-role').textContent = u.isAdmin ? 'Admin' : 'User';
  tr.querySelector('.cell-hours').textContent = u.hours.toFixed(2);

  const actions = tr.querySelector('.cell-actions');
  const editBtn = document.createElement('button');
  editBtn.className = 'auth-btn small';
  editBtn.textContent = 'Edit';
  editBtn.addEventListener('click', () => openEditor(tr, u));
  actions.appendChild(editBtn);

  if (u.id !== currentUserId) {
    const delBtn = document.createElement('button');
    delBtn.className = 'auth-btn small danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteUser(u.id));
    actions.appendChild(delBtn);
  }

  tbody.appendChild(tr);
}

function openEditor(tr, u) {
  tr.innerHTML = `
    <td><input type="text" class="edit-username" value=""></td>
    <td>
      <label class="inline-check">
        <input type="checkbox" class="edit-admin"> Admin
      </label>
    </td>
    <td><input type="password" class="edit-password" placeholder="new password (optional)"></td>
    <td class="cell-actions"></td>
  `;
  tr.querySelector('.edit-username').value = u.username;
  tr.querySelector('.edit-admin').checked = !!u.isAdmin;

  const actions = tr.querySelector('.cell-actions');
  const saveBtn = document.createElement('button');
  saveBtn.className = 'auth-btn small';
  saveBtn.textContent = 'Save';
  saveBtn.addEventListener('click', async () => {
    const body = {
      username: tr.querySelector('.edit-username').value.trim(),
      isAdmin: tr.querySelector('.edit-admin').checked,
    };
    const pw = tr.querySelector('.edit-password').value;
    if (pw) body.password = pw;
    const res = await fetch(`/api/admin/users/${u.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      showError(d.error || 'Update failed');
      return;
    }
    loadUsers();
  });
  actions.appendChild(saveBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'auth-btn small';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => loadUsers());
  actions.appendChild(cancelBtn);
}

async function deleteUser(id) {
  if (!confirm('Delete this user?')) return;
  const res = await fetch(`/api/admin/users/${id}/delete`, { method: 'POST' });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    showError(d.error || 'Delete failed');
    return;
  }
  loadUsers();
}

document.getElementById('createUserForm').addEventListener('submit', async e => {
  e.preventDefault();
  const username = document.getElementById('newUsername').value.trim();
  const password = document.getElementById('newPassword').value;
  const isAdmin = document.getElementById('newIsAdmin').checked;
  const res = await fetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, isAdmin }),
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    showError(d.error || 'Create failed');
    return;
  }
  document.getElementById('newUsername').value = '';
  document.getElementById('newPassword').value = '';
  document.getElementById('newIsAdmin').checked = false;
  loadUsers();
});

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
