---
title: Ream Enhancer
emoji: 🎞️
colorFrom: gray
colorTo: gray
sdk: docker
app_port: 8000
pinned: false
short_description: Frame interpolation, upscaling and motion blur
---

# Ream Enhancer

Video and photo enhancement website. You upload, choose settings, preview, compare
original and enhanced side by side, and download. The processing is real: FFmpeg does
the frame interpolation, motion blur, upscaling and encoding, and OpenCV does the photo
enhancement.

```
server/   FastAPI backend (API, job queue, processing, premium auth)
web/      Front end (vanilla HTML/CSS/JS, served by the backend)
```

## Run locally

You need Python 3.10+ and FFmpeg (`brew install ffmpeg` or `sudo apt install ffmpeg`).

```sh
cp .env.example .env      # then put your own codes and secret in it
./run.sh                  # http://localhost:8000
```

Or with Docker:

```sh
docker build -t ream-enhancer .
docker run -p 8000:8000 --env-file .env -v ream-data:/data ream-enhancer
```

## Premium codes

- Codes live **only on the server**, in `REAM_PREMIUM_CODES` (comma separated) or in a
  file named by `REAM_PREMIUM_CODES_FILE`. They are never sent to the browser.
- `POST /api/premium/verify` checks a code in constant time. It allows 8 attempts per
  10 minutes per IP. A valid code returns a signed token that expires after 30 days.
- The server enforces every plan limit (FPS, resolution, codec, length) on every
  request. Editing the front end can't unlock anything.
- To revoke all existing tokens, change `REAM_SECRET`. To retire a code, remove it from
  the list and restart.

## Plans (edit in `server/config.py`)

| | Free | Premium |
|---|---|---|
| Frame rate | up to 60 | up to 120 |
| Video resolution | up to 1080p | up to 2160p (4K) |
| Photo resolution | up to 1080p | up to 4320p (8K) |
| Enhancement | Basic | Basic, Advanced |
| Motion blur | Basic (frame blend) | + Advanced (shutter-accurate) |
| Codec | H.264 | H.264, HEVC, maximum bitrate |
| Video length | 60 s | 5 min |
| Queue | normal | priority |

## Deploy

The app is one Docker container. It needs a host with real CPU, because frame
interpolation is heavy.

- **Render:** push this folder to a GitHub repo, then choose *New → Blueprint*.
  `render.yaml` is already included. Set `REAM_PREMIUM_CODES` in the dashboard.
- **Railway / Fly.io / any VPS:** deploy the Dockerfile. Set `REAM_PREMIUM_CODES` and
  `REAM_SECRET`, and mount a volume at `/data`.
- Run **one** uvicorn worker. The job queue is in memory. FFmpeg already uses all cores.
- If you put it behind a proxy (Nginx or Cloudflare), raise the upload body limit to
  500 MB or more.

## Honest limits

- Smooth interpolation runs on the CPU. It takes about 5–10 s per second of 1080p
  video on 4 cores, and more at 120 FPS or with advanced blur. Fast blend is roughly
  50× faster but softer.
- Upscaling is Lanczos with adaptive sharpening, not generative AI. It cleans and
  sharpens but can't invent detail. AI models (Real-ESRGAN, RIFE) could replace those
  steps later, on a GPU server.
- Not supported: HEIC/HEIF, RAW/DNG, GIF, TIFF. Videos over 10 minutes or above 8K are
  rejected at upload.
- Uploads and results are deleted after `REAM_TTL_HOURS` (2 h by default).
