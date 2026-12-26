// The liked and the banned songs of the person who is logged in: play them, or take them off. The page says which list.
const LIST = document.body.dataset.list;
const WORDS = { liked: { one: 'liked song', many: 'liked songs', off: 'Unlike', gone: 'is not a liked song any more', url: '/api/unlike' }, banned: { one: 'banned song', many: 'banned songs', off: 'Unban', gone: 'can play again', url: '/api/unban' } }[LIST];
const $ = id => document.getElementById(id);
const songList = $('songList'), playBtn = $('playBtn'), allBtn = $('allBtn'), audio = $('audio');

let songs = [], canChange = false, events = null, isPlaying = false, activePath = null, toastTimer = null;

const post = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || 'That did not work. Try again in a moment.');
  return out;
};

// Nothing asks "are you sure?": it is done, and Undo brings it back.
function toast(text, undo) {
  const el = $('toast');
  el.textContent = text;
  if (undo) el.append(Object.assign(document.createElement('button'), { type: 'button', textContent: 'Undo', onclick: () => { el.hidden = true; undo(); } }));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 9000);
}

function draw() {
  $('count').textContent = `${songs.length} ${songs.length === 1 ? WORDS.one : WORDS.many}`;
  playBtn.disabled = !songs.length;
  allBtn.hidden = !canChange || !songs.length;
  if (!songs.length) { songList.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: LIST === 'liked' ? 'Press the heart on the radio to keep a song here.' : 'Nothing is banned from your station.' })); return; }
  const div = (cls, text) => Object.assign(document.createElement('div'), { className: cls, textContent: text });
  songList.replaceChildren(...songs.map(song => {
    const row = div('banned-row', ''), info = div('song-info', '');
    row.dataset.path = song.path;
    info.append(div('song-title', song.title || ''), div('song-meta', [song.artist, song.album].filter(Boolean).join(' • ')));
    row.append(info);
    if (canChange) row.append(Object.assign(document.createElement('button'), { type: 'button', className: 'unban-btn', textContent: WORDS.off, ariaLabel: `${WORDS.off}: ${song.title || ''}`, onclick: () => takeOff(song) }));
    row.classList.toggle('now-playing', isPlaying && song.path === activePath);
    return row;
  }));
}

async function load() {
  try {
    const [me, list] = await Promise.all(['/api/me', `/api/${LIST}`].map(async u => { const r = await fetch(u); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Your list can’t be read right now.'); return r.json(); }));
    canChange = !!me.canChange; songs = list; draw();
  } catch (e) {
    songList.replaceChildren(Object.assign(document.createElement('p'), { className: 'error', textContent: e.message }));
  }
}
const undo = async () => { try { await post(`/api/undo/${LIST}`); } catch (e) { toast(e.message); } load(); };

async function takeOff(song) {
  try { await post(WORDS.url, { path: song.path }); toast(`“${song.title}” ${WORDS.gone}.`, undo); } catch (e) { toast(e.message); }
  await load();
  if (!songs.length) stop();
}
allBtn.addEventListener('click', async () => {
  try { const { removed } = await post(`${WORDS.url}-all`); stop(); toast(`${removed} ${removed === 1 ? 'song is' : 'songs are'} off this list.`, undo); } catch (e) { toast(e.message); }
  load();
});

// ── Play the list ──
function showPlaying() {
  playBtn.classList.toggle('playing', isPlaying);
  playBtn.querySelector('.btn-label').textContent = isPlaying ? 'Stop' : 'Play';
  for (const row of songList.querySelectorAll('.banned-row')) row.classList.toggle('now-playing', isPlaying && row.dataset.path === activePath);
}
function stop() {
  events?.close(); events = null;
  audio.pause(); audio.removeAttribute('src'); audio.load();
  isPlaying = false; activePath = null; $('nowPlaying').hidden = true;
  showPlaying();
}
function listen() {
  const es = events = new EventSource(`/api/events/${LIST}`);
  es.onmessage = e => {
    const song = JSON.parse(e.data), art = $('nowPlayingArt');
    activePath = song.path;
    $('nowPlaying').hidden = false;
    $('nowPlayingTitle').textContent = song.title || 'Unknown';
    art.style.display = song.artworkUrl ? 'block' : 'none';
    art.onerror = () => { art.style.display = 'none'; };
    if (song.artworkUrl) art.src = song.artworkUrl;
    showPlaying();
  };
  es.onerror = () => { es.close(); if (isPlaying) setTimeout(() => { if (isPlaying && events === es) listen(); }, 3000); };
}
playBtn.addEventListener('click', async () => {
  if (isPlaying) return stop();
  try {
    audio.src = `/stream/${LIST}${audio.canPlayType('audio/aac') ? '?format=aac' : ''}`; // MP3 starts a minute late in Chrome
    await audio.play();
    isPlaying = true; listen(); showPlaying();
  } catch (e) {
    console.error('Playback failed:', e);
    toast('This list can’t be played right now.');
  }
});
// Paused from a headset or the lock screen: after a minute the connection ends, so the server doesn't play for nobody.
let pauseTimer = null;
audio.addEventListener('pause', () => { pauseTimer = setTimeout(() => { if (isPlaying) stop(); }, 60000); });
audio.addEventListener('play', () => clearTimeout(pauseTimer));
audio.addEventListener('ended', stop);
audio.addEventListener('error', () => { if (isPlaying) stop(); });

load();
