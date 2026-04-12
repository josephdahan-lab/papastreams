const castAudio = document.getElementById('castAudio');
const startCast = document.getElementById('startCast');

const streamUrl = '/stream';
castAudio.src = streamUrl;
castAudio.volume = 0.8;

startCast.addEventListener('click', async () => {
  try {
    await castAudio.play();
    startCast.textContent = 'Playing';
    startCast.disabled = true;
  } catch (error) {
    console.error('Cast playback failed:', error);
    alert('Playback was blocked. Please allow audio playback and try again.');
  }
});
