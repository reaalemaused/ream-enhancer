"""Build the ad's soundtrack.

python3 tools/audio.py <sfx.json> <music.wav|-> <out_with_music.wav> <out_sfx_only.wav>

Every UI sound is synthesised here, and placed so that its measured peak (not its
start) lands on the event time. The music is the first 6 bars (12 s at 120 BPM) of
the sample, looped three times, so the soundtrack is exactly 36 s and loops cleanly.
"""
import json
import subprocess
import sys

import numpy as np

SR = 48000
LEN = 36.0
N = int(SR * LEN)
rng = np.random.default_rng(7)


def env(n, attack, decay):
    t = np.arange(n) / SR
    a = np.clip(t / max(attack, 1e-4), 0, 1)
    return a * np.exp(-t / decay)


def tone(freq, dur, attack=0.002, decay=0.05, sweep=0.0):
    n = int(SR * dur)
    t = np.arange(n) / SR
    f = freq * (1 + sweep * t / dur)
    ph = 2 * np.pi * np.cumsum(f) / SR
    return np.sin(ph) * env(n, attack, decay)


def noise(dur, decay, lo=None, hi=None):
    n = int(SR * dur)
    x = rng.standard_normal(n)
    X = np.fft.rfft(x)
    fr = np.fft.rfftfreq(n, 1 / SR)
    m = np.ones_like(fr)
    if lo:
        m *= 1 / (1 + (lo / np.maximum(fr, 1)) ** 4)
    if hi:
        m *= 1 / (1 + (fr / hi) ** 4)
    x = np.fft.irfft(X * m, n)
    x /= np.abs(x).max() + 1e-9
    return x * env(n, 0.0005, decay)


def mix(*parts):
    n = max(len(p) for p in parts)
    out = np.zeros(n)
    for p in parts:
        out[: len(p)] += p
    return out


SOUNDS = {
    # pointer press: tight transient + short body
    "click": lambda: mix(noise(0.03, 0.004, 1800, 7000) * 0.7, tone(1900, 0.04, 0.0005, 0.012) * 0.35, tone(420, 0.05, 0.001, 0.02) * 0.25),
    "release": lambda: mix(noise(0.025, 0.003, 2500, 8000) * 0.35, tone(2400, 0.03, 0.0005, 0.008) * 0.2),
    "grab": lambda: mix(noise(0.03, 0.005, 1200, 5000) * 0.6, tone(300, 0.06, 0.001, 0.025) * 0.35),
    "tick": lambda: mix(noise(0.02, 0.002, 3500, 10000) * 0.45, tone(3200, 0.02, 0.0003, 0.006) * 0.2),
    "key": lambda: mix(noise(0.035, 0.006, 900, 6000) * 0.55, tone(240, 0.05, 0.001, 0.018) * 0.3),
    "pop": lambda: tone(620, 0.12, 0.002, 0.045, sweep=0.45) * 0.5,
    "toggle": lambda: mix(tone(170, 0.09, 0.001, 0.035) * 0.7, noise(0.03, 0.004, 1500, 6000) * 0.5),
    "drop": lambda: mix(tone(95, 0.2, 0.002, 0.07, sweep=-0.25) * 0.9, noise(0.04, 0.006, 600, 4000) * 0.4),
    "stretch": lambda: tone(330, 0.22, 0.03, 0.09, sweep=0.35) * 0.35,
    "morph": lambda: noise(0.22, 0.06, 250, 2200) * 0.22,
    "success": lambda: mix(tone(1318.5, 0.5, 0.002, 0.16) * 0.28, np.concatenate([np.zeros(int(SR * 0.07)), tone(1975.5, 0.5, 0.002, 0.2) * 0.24])),
}


def place(track, sample, t, gain):
    """Mix `sample` so that its peak lands on time t (wrapping around the loop)."""
    peak = int(np.argmax(np.abs(sample)))
    start = int(round(t * SR)) - peak
    idx = (np.arange(len(sample)) + start) % N
    np.add.at(track, idx, sample * gain)


def load_audio(path):
    raw = subprocess.run(["ffmpeg", "-v", "quiet", "-i", path, "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2).astype(np.float64)


def music_loop(path):
    x = load_audio(path)
    bar6 = int(12 * SR)
    seg = x[:bar6].copy()
    xf = int(0.03 * SR)
    fade = np.linspace(0, 1, xf)[:, None]
    seg[:xf] = seg[:xf] * fade + x[bar6:bar6 + xf] * (1 - fade)  # the sample's own tail flows into each loop start
    out = np.concatenate([seg, seg, seg])[:N]
    return out / (np.abs(out).max() + 1e-9)


def write(path, x):
    x = np.clip(x, -1, 1).astype(np.float32)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "-", "-c:a", "pcm_s16le", path], input=x.tobytes(), check=True)


def main():
    sfx_path, music_path, out_music, out_sfx = sys.argv[1:5]
    events = json.load(open(sfx_path))
    cache = {k: f() for k, f in SOUNDS.items()}
    sfx = np.zeros(N)
    for e in events:
        place(sfx, cache[e["type"]], e["t"], e.get("gain", 1))
    sfx = np.stack([sfx, sfx], 1)
    sfx_only = sfx / (np.abs(sfx).max() + 1e-9) * 0.7
    write(out_sfx, sfx_only)
    if music_path != "-":
        m = music_loop(music_path)
        both = m * 0.62 + sfx_only * 0.55
        both *= 0.89 / np.abs(both).max()
        write(out_music, both)
    # report where each sound's peak actually landed, for the beat-grid check
    offs = [round((e["t"] * 4) % 1, 3) for e in events]
    print(f"{len(events)} sounds placed; {sum(1 for o in offs if o in (0.0,))}/{len(events)} exactly on a half-beat")


if __name__ == "__main__":
    main()
