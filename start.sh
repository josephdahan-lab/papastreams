#!/usr/bin/env bash
set -e

# ── Prerequisites check ────────────────────────────────────────────────────────
if ! command -v node &>/dev/null; then
  echo "ERROR: Node.js not found. Install Node 18+ from https://nodejs.org"
  exit 1
fi
if ! command -v ffmpeg &>/dev/null; then
  echo "ERROR: ffmpeg not found."
  echo "  Ubuntu/Debian: sudo apt install ffmpeg"
  echo "  Arch:          sudo pacman -S ffmpeg"
  exit 1
fi

cd "$(dirname "$0")/server"

if [ ! -d node_modules ]; then
  echo "Installing dependencies…"
  npm install
fi

echo ""
echo "  ╔═══════════════════════════╗"
echo "  ║      PapaStreams 🎵        ║"
echo "  ╚═══════════════════════════╝"
echo ""

# Optional: override music directory or port via env
# MUSIC_DIR=/your/music PORT=3000 ./start.sh
exec node server.js
