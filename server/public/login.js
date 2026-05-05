async function submitAuth(endpoint, errEl) {
  errEl.textContent = '';
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errEl.textContent = data.error || 'Something went wrong';
      return;
    }
    window.location.href = 'index.html';
  } catch (e) {
    errEl.textContent = 'Network error';
  }
}

// If already logged in, skip straight to the player.
fetch('/api/me').then(r => r.json()).then(d => {
  if (d.user) window.location.href = 'index.html';
}).catch(() => {});

const loginForm = document.getElementById('loginForm');
if (loginForm) {
  loginForm.addEventListener('submit', e => {
    e.preventDefault();
    submitAuth('/api/login', document.getElementById('loginError'));
  });
}

const registerForm = document.getElementById('registerForm');
if (registerForm) {
  registerForm.addEventListener('submit', e => {
    e.preventDefault();
    submitAuth('/api/register', document.getElementById('registerError'));
  });
}
