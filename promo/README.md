# Ream Enhancer promo (30 s, 1920×1080, 60 FPS)

Everything is generated from code, so you can change text, timing or sound and re-render.

**v2 style:** an Apple-style page that scrolls between sections, headings that slide, fade and scale in as they
scroll into view, every line revealed letter by letter in time with the voice, and liquid (gooey SVG) morph
transitions between sections.

| File | What it does |
|---|---|
| `scene.html` | The animation. `renderFrame(t)` draws the frame at time `t` (seconds). Word times come from the voiceover. |
| `render.js` | Drives Chromium frame by frame and encodes `build/video.mp4`. `node render.js stills 3.5 12` saves preview frames. |
| `audio.py` | Synthesizes the music bed and every sound effect into `build/music.wav` and `build/sfx.wav`. |
| `mix.sh` | Cuts the voiceover at its pauses, places each phrase on its scene, ducks the music under it, and writes `ream_enhancer_promo.mp4`. |
| `scene_v1.html`, `audio_v1.py` | The first version (Everett voice, no scrolling). |

```sh
pip install numpy scipy
node render.js video 60      # ~5 min
python3 audio.py
./mix.sh                     # needs assets/vo_siri.mp3 (not in git)
```

Voiceover (ElevenLabs, voice "Ivanna", turbo v2.5):

> Ever wanted smooth video, but you're stuck on thirty FPS? Choppy. Stuttering. It just doesn't feel right.
> Well, I got a solution for you. Ream Enhancer. Drop in your clip, and it builds new frames in between.
> Sixty FPS, free, in your browser. Or a hundred and twenty with Premium. Ream Enhancer.

If you record a new voiceover, update the word times in `scene.html` and the cut points in `mix.sh`.
