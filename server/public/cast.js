const castAudio = document.getElementById('castAudio');
const startCast = document.getElementById('startCast');

castAudio.volume = 0.8;

// The device that plays fetches the music itself and isn't logged in, so its address carries a ticket (12 hours).
const ready = fetch('/api/cast-ticket').then(r => r.json()).then(t => { castAudio.src = t.url; });

startCast.addEventListener('click', async () => {
  try {
    await ready;
    await castAudio.play();
    startCast.textContent = 'Playing';
    startCast.disabled = true;
  } catch (error) {
    console.error('Cast playback failed:', error);
    alert('Playback was blocked. Please allow audio playback and try again.');
  }
});

// Paused for a minute: end the connection, so the server doesn't play for nobody. Play connects again.
let pauseTimer = null;
castAudio.addEventListener('pause', () => {
  pauseTimer = setTimeout(() => { if (castAudio.paused && (castAudio.remote?.state || 'disconnected') === 'disconnected') castAudio.load(); }, 60000);
});
castAudio.addEventListener('play', () => clearTimeout(pauseTimer));
