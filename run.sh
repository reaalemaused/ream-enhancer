#!/usr/bin/env sh
# Local run: ./run.sh   then open http://localhost:8000
set -e
cd "$(dirname "$0")"
command -v ffmpeg >/dev/null || { echo "FFmpeg is required (brew install ffmpeg / apt install ffmpeg)"; exit 1; }
[ -d .venv ] || python3 -m venv .venv
. .venv/bin/activate
pip install -q -r requirements.txt
[ -f .env ] && { set -a; . ./.env; set +a; }
exec uvicorn server.main:app --host 0.0.0.0 --port "${PORT:-8000}"
