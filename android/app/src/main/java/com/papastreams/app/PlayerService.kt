package com.papastreams.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer

class PlayerService : Service() {

    private lateinit var player: ExoPlayer
    private val binder = LocalBinder()
    var currentInfo: NowPlayingInfo? = null

    inner class LocalBinder : Binder() {
        fun getService() = this@PlayerService
    }

    override fun onCreate() {
        super.onCreate()
        player = ExoPlayer.Builder(this).build()
        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_ENDED || state == Player.STATE_IDLE) {
                    // Stream died — try reconnecting after a short pause
                    android.os.Handler(mainLooper).postDelayed({
                        if (player.playbackState != Player.STATE_READY) {
                            val url = currentStreamUrl ?: return@postDelayed
                            player.setMediaItem(MediaItem.fromUri(url))
                            player.prepare()
                            player.play()
                        }
                    }, 3000)
                }
            }
        })
        createNotificationChannel()
    }

    override fun onBind(intent: Intent): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onDestroy() {
        player.release()
        super.onDestroy()
    }

    private var currentStreamUrl: String? = null

    fun play(streamUrl: String) {
        currentStreamUrl = streamUrl
        player.setMediaItem(MediaItem.fromUri(streamUrl))
        player.prepare()
        player.play()
        startForeground(NOTIFICATION_ID, buildNotification("Connecting…"))
    }

    fun stop() {
        player.stop()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    fun isPlaying(): Boolean = player.isPlaying || player.playbackState == Player.STATE_BUFFERING

    fun updateNotification(info: NowPlayingInfo) {
        currentInfo = info
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification("${info.title}  •  ${info.artist}"))
    }

    private fun buildNotification(text: String): Notification {
        val activityIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("PapaStreams")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(activityIntent)
            .setOngoing(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .build()
    }

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "PapaStreams Playback",
            NotificationManager.IMPORTANCE_LOW
        ).apply { description = "Now playing" }
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .createNotificationChannel(channel)
    }

    companion object {
        const val CHANNEL_ID       = "papastreams_playback"
        const val NOTIFICATION_ID  = 1
    }
}
