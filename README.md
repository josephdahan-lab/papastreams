# PapaStreams

**Version 2.0.0** · Self-hosted radio for your local music library, with a station for each person. PapaStreams shuffles your collection into a continuous stream for the web browser and Google Cast.

## Features

- **A station per person**: skipping, liking, banning and switching to HD change only your own radio. Nobody sees what somebody else likes or bans
- *Liked songs* and *Banned songs* can be played as lists of their own; taking songs off has an Undo
- Hours listened per person, shown to that person and to administrators
- Continuous shuffled radio stream transcoded on the fly with `ffmpeg`
- Web player with now-playing metadata, album artwork, and live library stats
- **HD / SD quality badge** (HD means lossless, the same as in HD Music) and bitrate display for the currently playing track
- Mode toggle between the full library and an HD-only (lossless) subset
- Multi-folder music library, configurable from the admin page
- Plays only while somebody listens: one `ffmpeg` for each person who is listening, none when nobody is connected, and the web player disconnects when it is paused or when the browser blocks its sound
- Android companion app with background playback and media-session controls (it has no login yet, so it can't open a station at the moment)
- Google Cast support from both the web player and a dedicated cast page
- Fast startup from a cached song list, with a standalone batch scanner for (re)building the library
- **Top radio stations** at the bottom of the player: links to other radios, now KNKX On Demand's *All Blues with John Kessler*, which opens in a new tab and pauses the radio (the icon belongs to KNKX)

## Login

PapaStreams uses the shared login of the Papa apps (PapaLogin): log in once and every app is open. People, passwords and roles are managed there. *Use* is needed to listen, *manage* for the admin page (music folders). The key of this app is in `~/.config/papalogin/papastreams.json`; without that file nobody can come in.

A cast device can't log in, so the player gives it an address with a ticket that works for 12 hours.

## Requirements

- Node.js 18+
- `ffmpeg` on the `PATH`
- A directory of audio files (`.mp3`, `.flac`, `.ogg`, `.aac`, `.m4a`, `.opus`, `.wav`, `.wma`)

## Quick start

```bash
git clone https://github.com/josephdahan-lab/papastreams.git
cd papastreams
MUSIC_DIR=/path/to/your/music ./start.sh
```

Then open <http://localhost:3000>.

### Environment variables

| Variable    | Default            | Description                                                          |
| ----------- | ------------------ | -------------------------------------------------------------------- |
| `MUSIC_DIR` | `/nas/Music`       | Seed folder used only when `settings.json` doesn't exist yet         |
| `PAPASTREAMS_DATA` | `server/data` | What people like, ban and listen to                               |
| `PORT`      | `3000`             | HTTP port for the web player and stream                              |

After first launch, the music folder list lives in `server/settings.json` and is managed from the admin UI — you can add or remove folders there and the server will rescan in the background. "HD Music" mode now filters by lossless codec / extension (`.flac`, `.wav`, `.alac`, `.ape`) rather than a fixed folder.

## How it works

On startup the server loads the cached song list (`server/songs.cache.json`). The automatic background rescan on startup is disabled; to build or refresh the cache, run the standalone batch scanner and then restart the service:

```bash
cd server
node batch-scan.js /path/to/your/music
sudo systemctl restart papastreams
```

The batch scanner reads metadata in parallel batches and writes the whole cache in one go, which is much faster than the old in-process scan on large libraries. Adding or removing folders from the admin UI still triggers a rescan.

`server/library.js` is the one music library; `server/station.js` is the radio of one person, made when that person first comes and playing only while they listen. Their songs are in `server/data/people/<number>/` (`likes.json`, `banned.json`, `playcounts.json`, `station.json`), the hours in `server/data/listeners.json`; both stay out of git. The lists of version 1 (`server/likes.json`, `banned.json`, `users.json`, `playcounts.json`) are only read: each person gets their own songs once, by user name.

Clients connect to `/stream` (an infinite `audio/mpeg` response, or `audio/aac` with `?format=aac`, which the web player uses because Chrome plays a live MP3 only after a minute) and `/api/events` (Server-Sent Events carrying title, artist, album, artwork URL, quality, and bitrate).

## API

Everything here is about the station of the person who is logged in.

| Endpoint             | Method | Purpose                                      |
| -------------------- | ------ | -------------------------------------------- |
| `/stream`            | GET    | Your radio                                   |
| `/stream/liked`, `/stream/banned` | GET | Your liked or banned songs           |
| `/api/events`        | GET    | SSE now-playing metadata                     |
| `/api/status`        | GET    | Polling fallback for current track           |
| `/api/stats`         | GET    | Library size, artist/album counts            |
| `/api/artwork`       | GET    | Embedded or folder artwork for a track       |
| `/api/skip`          | POST   | Skip the current track                      |
| `/api/like`, `/api/ban` | POST | Like or ban the current track, or `{path}`  |
| `/api/liked`, `/api/banned` | GET | Your lists                               |
| `/api/unlike`, `/api/unban` | POST | Take off a track by path, `-all` for all |
| `/api/undo/liked`, `/api/undo/banned` | POST | Put back what was taken off last |
| `/api/mine`, `/api/mine/export` | GET | Counts for the profile, everything as JSON |
| `/api/mode`          | GET/POST | Switch between `all` and `hd` modes        |

## Android app

Sources live under [`android/`](android/). Build the APK with:

```bash
cd android
./build-apk.sh
```

## Deployment

PapaStreams runs as a systemd service with automatic restart on failure:

```bash
sudo cp papastreams.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now papastreams.service
```

Check status:

```bash
sudo systemctl status papastreams
```

The service is also monitored by the [papaMonitor](https://github.com/josephdahan-lab/papamonitor) watchdog, which checks port 3000 every 2 minutes and restarts the service if it stops responding.

## Project layout

```
papastreams/
├── server/              Node.js streaming server and web player
│   ├── server.js
│   ├── library.js       The music library, shared by all stations
│   ├── station.js       The radio, likes and bans of one person
│   ├── people.js        Hours listened
│   ├── streamManager.js One stream: plays only while somebody listens
│   ├── musicScanner.js
│   ├── batch-scan.js    Standalone library scanner
│   └── public/          Static web client
├── android/             Kotlin Android app
├── papastreams.service  systemd unit file
└── start.sh             Launcher script
```

## Changelog

### v1.4.0 (2026-12-25)
- The radio starts in about 2 seconds in Chrome: the web player gets AAC, the Android app and cast devices still get MP3
- A "Start the radio" button while the browser blocks the sound, instead of playing silently
- Music is made only while somebody is connected; pausing disconnects, and switching between all music and HD no longer leaves extra `ffmpeg` processes
- All Blues moved to "Top radio stations" at the bottom of the player
- Long titles wrap, the lists are centered, text is easier to read, the volume is remembered, the browser tab shows the song
- HD means lossless everywhere
- The default music folder is `/nas/Music`; a scan that finds nothing keeps the old song list

### v1.3.0 (2026-12-24)
- Shared login of the Papa apps; own user names, passwords, sessions and password mails removed (listening hours are kept)
- Casting works with a ticket instead of an open address
- Faster library scan, play counts saved less often, slow listeners no longer fill the memory

### v1.2.0 (2026-10-03)
- Added an **All Blues on KNKX** bookmark to the top of the web player; it opens KNKX On Demand in a new tab and pauses (or mutes, if others are listening) the radio
- Disabled the automatic background rescan on startup; added `batch-scan.js` for building the song cache
- Android: default server URL changed to `http://192.168.1.21:3000`; Gradle wrapper scripts added to the repo
- `.gitignore` now excludes Android build output and `local.properties`

### v1.1.0 (2026-07-22)
- Added systemd service unit for reliable auto-restart and boot startup
- Added password reset via email (nodemailer + dotenv)
- Added `.gitignore`

### v1.0.0
- Initial release with user accounts, HD/SD modes, banned playlists, Cast support, and Android app
