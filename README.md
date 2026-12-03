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

## Two editions

| | **Free edition (GitHub Pages)** | **Server edition (Docker)** |
|---|---|---|
| Hosting cost | $0 | a server with real CPU |
| Where processing runs | the visitor's phone or computer (graphics chip via WebGL2 + WebCodecs; FFmpeg WebAssembly fallback) | your server (native FFmpeg + OpenCV) |
| Uploads | none: files never leave the device | streamed to the server |
| Premium codes | Supabase Edge Function (`supabase/functions/premium`) | FastAPI (`REAM_PREMIUM_CODES`) |
| Limits | Free 20 s / 60 FPS / 1080p · Premium 60 s / 120 FPS / 1440p video, 4K photos | Free 60 s / 60 FPS / 1080p · Premium 5 min / 120 FPS / 4K |

Both editions share the same `web/` front end. `<html data-mode="browser">` switches it to the in-browser engine (`web/local.js`).

In the free edition, videos run on the graphics-chip engine (`web/gpu.js`): hardware decoding and encoding through
[Mediabunny](https://mediabunny.dev) (MPL-2.0, vendored unmodified in `web/vendor/mediabunny`) and the enhancement,
scaling, frame blending and motion blur as WebGL2 shaders. Smooth-motion interpolation, photos, and files or devices
the graphics chip can't handle use FFmpeg WebAssembly (`web/vendor/core`) instead, downloaded only when needed.

### Free edition: publish to GitHub Pages

```sh
tools/build_pages.sh site     # copies web/ into site/ and switches it to browser mode
```

Push the contents of `site/` to the `gh-pages` branch. Then in the GitHub repo choose
**Settings → Pages → Deploy from a branch → gh-pages / (root)**.

### Managing premium codes (free edition)

Codes live in your Supabase project, in the private `ream` schema, and are never in the website:

- **Add a code:** Supabase dashboard → Table Editor → schema `ream` → `premium_codes` → Insert row.
  Type the code in CAPITALS, for example `REAM-ABCD-1234`.
- **How long a code lasts:** each new code works for **720 hours** (30 days), counted from the first time
  anyone enters it. Change the `hours` column to give a code a different length. `first_used_at` fills
  in by itself on first use; clear it to restart that code's clock. When the time is up, Premium ends on
  every device that used the code and the site says "That code has expired."
- **Disable a code:** set `active` to false. Premium ends on every device that used it.
- **Sign everyone out of Premium:** change the `token_secret` row in `ream.app_config` to a new long random value.
- Free Supabase projects pause after a week without traffic. If Premium stops working, open the project in the
  dashboard and choose **Restore**. Free features keep working either way.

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
