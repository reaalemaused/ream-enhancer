# Ream Enhancer: loop ad

A 36 s, 1440×1440 loop at 120 BPM: one shape morphs through 13 UI states, driven by a cursor.
Act 1 is deliberately rendered at 12 fps; when the loader finishes the film switches to 60 fps with motion blur.

- `ad.html`: the whole animation. `seek(t)` computes every style from `t` (no transitions, timers or carried state).
  Springs are closed-form step responses; a value that changes target many times is the sum of one spring per change,
  including the previous loop's, so frame 36 s is identical to frame 0. Open `ad.html?t=12.5` to inspect a moment.
- `tools/snap.mjs`: render single frames (`node tools/snap.mjs <dir> beats`).
- `tools/render.mjs`: full render, 4 subframes per frame blended with ffmpeg `tmix` (`node tools/render.mjs out/video.mp4 3`).
- `tools/audio.py`: synthesises the UI sounds, places each by its measured peak, and loops the music to 36 s.
- `fonts/`: Geist, Geist Mono and Geist Pixel (SIL Open Font License, `fonts/OFL.txt`).

Music is not in the repo: put it at `music/source.wav`.
