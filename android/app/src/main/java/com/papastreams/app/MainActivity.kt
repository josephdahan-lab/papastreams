package com.papastreams.app

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.mediarouter.app.MediaRouteButton
import com.bumptech.glide.Glide
import com.bumptech.glide.load.engine.DiskCacheStrategy
import com.google.android.gms.cast.MediaInfo
import com.google.android.gms.cast.MediaLoadRequestData
import com.google.android.gms.cast.MediaMetadata
import com.google.android.gms.cast.framework.CastButtonFactory
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.cast.framework.CastSession
import com.google.android.gms.cast.framework.SessionManagerListener
import com.google.android.gms.common.images.WebImage
import com.papastreams.app.databinding.ActivityMainBinding
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private var playerService: PlayerService? = null
    private var isBound = false
    private var sseClient: SseClient? = null
    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    private var serverUrl: String = DEFAULT_URL
    private var currentArtUrl: String? = null

    // Cast
    private var castContext: CastContext? = null
    private var castSession: CastSession? = null

    private val castSessionListener = object : SessionManagerListener<CastSession> {
        override fun onSessionStarted(session: CastSession, sessionId: String) {
            castSession = session
            loadStreamOnCast()
        }
        override fun onSessionResumed(session: CastSession, wasSuspended: Boolean) {
            castSession = session
        }
        override fun onSessionEnded(session: CastSession, error: Int) {
            castSession = null
        }
        override fun onSessionStarting(session: CastSession) {}
        override fun onSessionStartFailed(session: CastSession, error: Int) {}
        override fun onSessionEnding(session: CastSession) {}
        override fun onSessionResuming(session: CastSession, sessionId: String) {}
        override fun onSessionResumeFailed(session: CastSession, error: Int) {}
        override fun onSessionSuspended(session: CastSession, reason: Int) {}
    }

    // ── Service connection ──────────────────────────────────────────────────
    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            playerService = (binder as PlayerService.LocalBinder).getService()
            isBound = true
            refreshPlayButton()
        }
        override fun onServiceDisconnected(name: ComponentName) {
            playerService = null
            isBound = false
        }
    }

    // ── Lifecycle ───────────────────────────────────────────────────────────
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        loadPrefs()
        requestNotificationPermission()

        binding.playBtn.setOnClickListener { togglePlayback() }
        binding.settingsBtn.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }

        bindService(
            Intent(this, PlayerService::class.java),
            serviceConnection,
            Context.BIND_AUTO_CREATE
        )

        // Cast setup
        try {
            castContext = CastContext.getSharedInstance(this)
            CastButtonFactory.setUpMediaRouteButton(applicationContext, binding.castBtn)
            binding.castBtn.visibility = android.view.View.VISIBLE
        } catch (e: Exception) {
            // Cast not available on this device
            binding.castBtn.visibility = android.view.View.GONE
        }

        fetchStatus()
        connectSSE()
    }

    override fun onResume() {
        super.onResume()
        val saved = prefs().getString(PREF_URL, DEFAULT_URL) ?: DEFAULT_URL
        if (saved != serverUrl) {
            serverUrl = saved
            currentArtUrl = null
            sseClient?.disconnect()
            fetchStatus()
            connectSSE()
        }
        refreshPlayButton()

        castContext?.sessionManager?.addSessionManagerListener(castSessionListener, CastSession::class.java)
        castSession = castContext?.sessionManager?.currentCastSession
    }

    override fun onPause() {
        super.onPause()
        castContext?.sessionManager?.removeSessionManagerListener(castSessionListener, CastSession::class.java)
    }

    override fun onDestroy() {
        sseClient?.disconnect()
        if (isBound) { unbindService(serviceConnection); isBound = false }
        bgExecutor.shutdown()
        super.onDestroy()
    }

    // ── Playback ────────────────────────────────────────────────────────────
    private fun togglePlayback() {
        val svc = playerService ?: run {
            startPlayerService()
            return
        }
        if (svc.isPlaying()) {
            svc.stop()
            refreshPlayButton(false)
        } else {
            startPlayback(svc)
        }
    }

    private fun startPlayerService() {
        val intent = Intent(this, PlayerService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun startPlayback(svc: PlayerService) {
        startPlayerService()
        svc.play("$serverUrl/stream")
        refreshPlayButton(true)
    }

    private fun refreshPlayButton(playing: Boolean = playerService?.isPlaying() ?: false) {
        binding.playBtn.text    = if (playing) "■" else "▶"
        binding.statusText.text = if (playing) "Listening live" else "Tap to listen"
    }

    // ── Metadata ────────────────────────────────────────────────────────────
    private fun connectSSE() {
        sseClient?.disconnect()
        sseClient = SseClient(serverUrl)
        sseClient!!.connect(
            onEvent = { info -> runOnUiThread { updateNowPlaying(info) } },
            onError = {
                mainHandler.postDelayed({
                    if (!isDestroyed && !isFinishing) connectSSE()
                }, 5000)
            }
        )
    }

    private fun fetchStatus() {
        bgExecutor.execute {
            runCatching {
                val url  = java.net.URL("$serverUrl/api/status")
                val conn = (url.openConnection() as java.net.HttpURLConnection).also {
                    it.connectTimeout = 5_000
                    it.readTimeout    = 5_000
                }
                val body = conn.inputStream.bufferedReader().readText()
                val json = org.json.JSONObject(body)

                val nextJson = json.optJSONObject("nextSong")
                val nextSong = if (nextJson != null) {
                    NextSongInfo(
                        title      = nextJson.optString("title", "Unknown"),
                        artist     = nextJson.optString("artist", ""),
                        album      = nextJson.optString("album", ""),
                        artworkUrl = nextJson.optString("artworkUrl").ifEmpty { null }
                    )
                } else null

                NowPlayingInfo(
                    title      = json.optString("title", "PapaStreams"),
                    artist     = json.optString("artist", ""),
                    album      = json.optString("album", ""),
                    artworkUrl = json.optString("artworkUrl").ifEmpty { null },
                    nextSong   = nextSong
                )
            }.getOrNull()?.let { info ->
                runOnUiThread { updateNowPlaying(info) }
            }
        }
    }

    private fun updateNowPlaying(info: NowPlayingInfo) {
        binding.songTitle.text  = info.title
        binding.songArtist.text = info.artist
        binding.songAlbum.text  = info.album

        // Only reload artwork if URL changed (prevents flicker on SSE reconnect)
        val artUrl = info.artworkUrl
        if (artUrl != null && artUrl != currentArtUrl) {
            currentArtUrl = artUrl
            Glide.with(this)
                .load("$serverUrl$artUrl")
                .diskCacheStrategy(DiskCacheStrategy.NONE)
                .skipMemoryCache(true)
                .placeholder(R.drawable.ic_music_placeholder)
                .error(R.drawable.ic_music_placeholder)
                .into(binding.artwork)
        } else if (artUrl == null) {
            currentArtUrl = null
            binding.artwork.setImageResource(R.drawable.ic_music_placeholder)
        }

        // Next song
        val next = info.nextSong
        if (next != null) {
            binding.nextTitle.text  = next.title
            binding.nextArtist.text = if (next.album.isNotEmpty()) {
                "${next.artist} \u2014 ${next.album}"
            } else {
                next.artist
            }
            if (next.artworkUrl != null) {
                Glide.with(this)
                    .load("$serverUrl${next.artworkUrl}")
                    .diskCacheStrategy(DiskCacheStrategy.NONE)
                    .skipMemoryCache(true)
                    .placeholder(R.drawable.ic_music_placeholder)
                    .error(R.drawable.ic_music_placeholder)
                    .into(binding.nextArtwork)
            } else {
                binding.nextArtwork.setImageResource(R.drawable.ic_music_placeholder)
            }
            binding.nextSongCard.visibility = android.view.View.VISIBLE
        } else {
            binding.nextSongCard.visibility = android.view.View.GONE
        }

        playerService?.updateNotification(info)

        // Update cast metadata if casting
        if (castSession?.isConnected == true) {
            loadStreamOnCast()
        }
    }

    // ── Cast ────────────────────────────────────────────────────────────────
    private fun loadStreamOnCast() {
        val session = castSession ?: return
        val remoteClient = session.remoteMediaClient ?: return

        val metadata = MediaMetadata(MediaMetadata.MEDIA_TYPE_MUSIC_TRACK).apply {
            putString(MediaMetadata.KEY_TITLE, binding.songTitle.text.toString())
            putString(MediaMetadata.KEY_ARTIST, binding.songArtist.text.toString())
            putString(MediaMetadata.KEY_ALBUM_TITLE, binding.songAlbum.text.toString())
            if (currentArtUrl != null) {
                addImage(WebImage(android.net.Uri.parse("$serverUrl$currentArtUrl")))
            }
        }

        val mediaInfo = MediaInfo.Builder("$serverUrl/stream")
            .setStreamType(MediaInfo.STREAM_TYPE_LIVE)
            .setContentType("audio/mpeg")
            .setMetadata(metadata)
            .build()

        remoteClient.load(MediaLoadRequestData.Builder().setMediaInfo(mediaInfo).build())
    }

    // ── Helpers ─────────────────────────────────────────────────────────────
    private fun prefs() = getSharedPreferences("papastreams", Context.MODE_PRIVATE)

    private fun loadPrefs() {
        serverUrl = prefs().getString(PREF_URL, DEFAULT_URL) ?: DEFAULT_URL
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100
            )
        }
    }

    companion object {
        const val DEFAULT_URL = "http://192.168.1.100:3000"
        const val PREF_URL    = "server_url"
    }
}
