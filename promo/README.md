# Ream Enhancer promo (30 s, 1920×1080, 60 FPS)

Everything is generated from code, so you can change text, timing or sound and re-render.

| File | What it does |
|---|---|
| `scene.html` | The animation. `renderFrame(t)` draws the frame at time `t` (seconds). Word times come from the voiceover. |
| `render.js` | Drives Chromium frame by frame and encodes `build/video.mp4`. `node render.js stills 3.5 12` saves preview frames. |
| `audio.py` | Synthesizes the music bed and every sound effect into `build/music.wav` and `build/sfx.wav`. |
| `mix.sh` | Mixes video, music, effects and the voiceover (`assets/vo.mp3`) into `ream_enhancer_promo.mp4`. |

```sh
pip install numpy scipy
node render.js video 60      # ~5 min
python3 audio.py
./mix.sh
```

Voiceover script (ElevenLabs, voice "Everett", turbo v2.5):

> Did you ever want smooth video... but you're stuck on thirty FPS? Choppy pans. Stuttering motion.
> It just doesn't feel right. Well... I got a solution for you. Ream Enhancer. Drop in your clip, and it
> builds brand-new frames in between, for buttery smooth motion. Sixty FPS, free, right in your browser.
> Or go Premium for a hundred and twenty. Ream Enhancer. Make every frame count.

If you record a new voiceover, update the word times in `scene.html` and the cut points in `mix.sh`.
