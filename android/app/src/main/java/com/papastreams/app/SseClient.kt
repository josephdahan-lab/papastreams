package com.papastreams.app

import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

data class NextSongInfo(
    val title: String,
    val artist: String,
    val album: String,
    val artworkUrl: String?
)

data class NowPlayingInfo(
    val title: String,
    val artist: String,
    val album: String,
    val artworkUrl: String?,
    val nextSong: NextSongInfo? = null
)

class SseClient(private val baseUrl: String) {

    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.SECONDS)   // infinite — it's a stream
        .build()

    private var call: Call? = null

    fun connect(onEvent: (NowPlayingInfo) -> Unit, onError: () -> Unit) {
        val request = Request.Builder()
            .url("$baseUrl/api/events")
            .header("Accept", "text/event-stream")
            .build()

        call = http.newCall(request)
        call?.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (!call.isCanceled()) onError()
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    val source = response.body?.source()
                        ?: run { onError(); return }

                    while (!source.exhausted() && !call.isCanceled()) {
                        val line = source.readUtf8Line() ?: break
                        if (line.startsWith("data: ")) {
                            runCatching {
                                val json = JSONObject(line.removePrefix("data: "))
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
                                    title      = json.optString("title", "Unknown"),
                                    artist     = json.optString("artist", ""),
                                    album      = json.optString("album", ""),
                                    artworkUrl = json.optString("artworkUrl").ifEmpty { null },
                                    nextSong   = nextSong
                                )
                            }.getOrNull()?.let(onEvent)
                        }
                    }
                    if (!call.isCanceled()) onError()
                } catch (e: Exception) {
                    if (!call.isCanceled()) onError()
                }
            }
        })
    }

    fun disconnect() {
        call?.cancel()
        call = null
    }
}
