"""Synthesizes the music bed and sound effects for the promo, timed to scene.html.

Writes build/music.wav and build/sfx.wav (48 kHz stereo, 30 s).
"""
import os
import numpy as np
from scipy import signal
from scipy.io import wavfile

SR = 48000
DUR = 30.0
N = int(SR * DUR)
rng = np.random.default_rng(7)
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "build")


def t_(d):
    return np.arange(int(d * SR)) / SR


def env(n, a, r, curve=4.0):
    """Attack (linear) then exponential-ish release, both in seconds."""
    e = np.ones(n)
    na = max(1, int(a * SR))
    e[:na] = np.linspace(0, 1, na)
    nr = n - na
    if nr > 0:
        e[na:] = np.exp(-curve * np.linspace(0, 1, nr)) * (1 - np.linspace(0, 1, nr) ** 8)
    return e


def lp(x, f, order=2):
    return signal.sosfilt(signal.butter(order, f, "low", fs=SR, output="sos"), x)


def hp(x, f, order=2):
    return signal.sosfilt(signal.butter(order, f, "high", fs=SR, output="sos"), x)


def bp(x, lo, hi, order=2):
    return signal.sosfilt(signal.butter(order, [lo, hi], "band", fs=SR, output="sos"), x)


def sweep_lp(x, f0, f1):
    """Two-pole lowpass with a cutoff that sweeps (exponentially) from f0 to f1."""
    n = len(x)
    fc = f0 * (f1 / f0) ** np.linspace(0, 1, n)
    a = 1 - np.exp(-2 * np.pi * fc / SR)
    y1 = np.zeros(n)
    y2 = np.zeros(n)
    s1 = s2 = 0.0
    for i in range(n):
        s1 += a[i] * (x[i] - s1)
        s2 += a[i] * (s1 - s2)
        y2[i] = s2
    return y2


def reverb_ir(dur=2.2, decay=3.5):
    n = int(dur * SR)
    e = np.exp(-decay * np.linspace(0, dur, n))
    l = lp(rng.standard_normal(n) * e, 7000)
    r = lp(rng.standard_normal(n) * e, 7000)
    return np.stack([l, r], 1) / np.sqrt(np.sum(e ** 2))


IR = reverb_ir()


def verb(st, wet=0.3):
    out = np.zeros((len(st) + len(IR) - 1, 2))
    for c in range(2):
        out[:, c] = signal.fftconvolve(st[:, c], IR[:, c])
    out[: len(st)] += st * (1 - wet) / max(wet, 1e-3)
    return out * wet


def pan(mono, p=0.0):
    """p in [-1, 1], constant power. p may be an array."""
    ang = (np.asarray(p) + 1) * np.pi / 4
    return np.stack([mono * np.cos(ang), mono * np.sin(ang)], 1)


def place(bus, st, at, gain=1.0):
    i = int(at * SR)
    if i >= len(bus):
        return
    st = st[: len(bus) - i]
    bus[i : i + len(st)] += st * gain


def db(x):
    return 10 ** (x / 20)


# ------------------------------------------------------------------ sound effects
def whoosh(d=0.7, f0=250, f1=3500, peak=0.55, direction=1, reverse=False):
    n = int(d * SR)
    x = rng.standard_normal(n)
    if reverse:
        f0, f1 = f1, f0
    y = sweep_lp(x, f0, f1) - sweep_lp(x, f0 * 0.25, f1 * 0.25) * 0.6
    k = int(peak * n)
    e = np.concatenate([np.linspace(0, 1, k) ** 2, np.exp(-5 * np.linspace(0, 1, n - k))])
    if reverse:
        e = e[::-1]
    y = y * e
    y /= np.max(np.abs(y)) + 1e-9
    p = np.linspace(-0.6, 0.6, n) * direction
    return verb(pan(y, p), 0.18) * 1.9


def riser(d=2.6):
    tt = t_(d)
    n = len(tt)
    prog = tt / d
    noise = hp(rng.standard_normal(n), 400)
    noise = sweep_lp(noise, 600, 14000)
    freq = 110 * (8 ** (prog ** 1.6))
    tone = np.sin(2 * np.pi * np.cumsum(freq) / SR) + 0.4 * np.sin(2 * np.pi * np.cumsum(freq * 1.5) / SR)
    trem = 0.75 + 0.25 * np.sin(2 * np.pi * np.cumsum(2 + 22 * prog ** 2) / SR)
    y = (noise * 0.7 + tone * 0.35) * trem * (prog ** 2.2)
    y[-int(0.02 * SR):] *= np.linspace(1, 0, int(0.02 * SR))
    y /= np.max(np.abs(y))
    return verb(pan(y, 0.0), 0.25)


def impact(d=2.0, f0=95, f1=32, bright=1.0):
    tt = t_(d)
    freq = f1 + (f0 - f1) * np.exp(-tt * 9)
    sub = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-tt * 2.2)
    nb = lp(rng.standard_normal(len(tt)), 2500) * np.exp(-tt * 18) * 0.8
    crack = hp(rng.standard_normal(len(tt)), 3000) * np.exp(-tt * 45) * 0.5 * bright
    y = np.tanh((sub * 1.3 + nb + crack) * 1.4)
    y /= np.max(np.abs(y))
    st = pan(y, 0)
    return st * 0.75 + verb(st, 0.35)[: len(st)] * 0.9


def shimmer(d=2.2, notes=(1046.5, 1318.5, 1568.0, 1975.5, 2093.0), spread=0.06):
    tt = t_(d)
    y = np.zeros((len(tt), 2))
    for i, f in enumerate(notes):
        start = int(i * spread * SR)
        tn = tt[: len(tt) - start]
        tone = (np.sin(2 * np.pi * f * tn) + 0.3 * np.sin(2 * np.pi * f * 2.01 * tn)) * np.exp(-tn * 3.2) * np.minimum(1, tn * 200)
        y[start:] += pan(tone, (i / max(1, len(notes) - 1)) * 1.2 - 0.6)
    y /= np.max(np.abs(y))
    return verb(y, 0.5)


def glitch(d=0.09, seed=0):
    r = np.random.default_rng(seed)
    n = int(d * SR)
    tt = np.arange(n) / SR
    f = r.uniform(180, 900)
    sq = np.sign(np.sin(2 * np.pi * f * tt))
    nz = r.standard_normal(n)
    y = sq * 0.5 + nz * 0.5
    hold = r.integers(8, 40)                     # sample-and-hold "bitcrush"
    y = np.repeat(y[::hold], hold)[:n]
    y = np.round(y * 4) / 4
    y *= env(n, 0.002, d, 2)
    y = bp(y, 300, 6000)
    y /= np.max(np.abs(y)) + 1e-9
    return pan(y, r.uniform(-0.5, 0.5)) * 1.6


def pop(f0=900, f1=420, d=0.12):
    tt = t_(d)
    freq = f1 + (f0 - f1) * np.exp(-tt * 40)
    y = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-tt * 30)
    y[: int(0.002 * SR)] *= np.linspace(0, 1, int(0.002 * SR))
    st = pan(y, 0)
    return st + verb(st, 0.2)[: len(st)] * 0.6


def click(d=0.05, f=2600):
    tt = t_(d)
    y = np.sin(2 * np.pi * f * tt) * np.exp(-tt * 160) + hp(rng.standard_normal(len(tt)), 4000) * np.exp(-tt * 400) * 0.6
    return pan(y / np.max(np.abs(y)), 0.1)


def thud(d=0.4):
    tt = t_(d)
    freq = 55 + 120 * np.exp(-tt * 25)
    y = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-tt * 10) + lp(rng.standard_normal(len(tt)), 900) * np.exp(-tt * 40) * 0.5
    return pan(y / np.max(np.abs(y)), 0)


def powerdown(d=0.9):
    tt = t_(d)
    freq = 320 * (0.12 ** (tt / d))
    ph = np.cumsum(freq) / SR
    saw = 2 * (ph % 1) - 1
    y = lp(saw, 1800) * (1 - tt / d) ** 1.5
    return verb(pan(y / np.max(np.abs(y)), 0), 0.25)


def ding():
    tt = t_(1.6)
    f = 1567.98
    y = sum(a * np.sin(2 * np.pi * f * r * tt) * np.exp(-tt * k) for a, r, k in [(1, 1, 3), (0.5, 2.76, 6), (0.25, 5.4, 10)])
    return verb(pan(y / np.max(np.abs(y)), 0.15), 0.4)


def liquid_sfx(d=0.9, rising=True, seed=0):
    """A wet swoosh with bubbly 'blub' pops, for the liquid morph transitions."""
    r = np.random.default_rng(seed)
    st = whoosh(d, 180, 2200, 0.6, 1 if rising else -1) * 0.55
    for k in range(9):
        at = r.uniform(0.05, d * 0.85)
        dd = r.uniform(0.05, 0.11)
        tt = t_(dd)
        f0 = r.uniform(180, 420) * (1.3 if rising else 1.0)
        f = f0 * (1 + 2.2 * (tt / dd) ** 1.5)           # rising chirp = water drop
        y = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.sin(np.pi * tt / dd) ** 2
        b = pan(y, r.uniform(-0.6, 0.6)) * r.uniform(0.35, 0.8)
        i = int(at * SR)
        st[i : i + len(b)] += b[: len(st) - i]
    return verb(st, 0.25)


def swell_grow(d=0.7, seed=3):
    """Liquid blob swelling from the centre: low bubbly swell plus merging pops."""
    st = liquid_sfx(d, True, seed)
    tt = t_(d)
    sub = np.sin(2 * np.pi * np.cumsum(60 + 90 * (tt / d)) / SR) * (tt / d) ** 2
    s2 = pan(sub, 0) * 0.5
    st[: len(s2)] += s2
    return st


# ------------------------------------------------------------------ place the effects on the timeline (v2)
sfx = np.zeros((N, 2))
scroll = lambda at, g=-20: place(sfx, whoosh(0.8, 160, 1500, 0.55, 1), at, db(g))

# PAGE 1: the problem
scroll(0.05, -22)
place(sfx, shimmer(2.4), 1.27, db(-16))
scroll(2.1)
place(sfx, impact(1.2, 80, 30, 0.6), 3.2, db(-12))
place(sfx, glitch(0.14, 1), 3.2, db(-10))
place(sfx, glitch(0.08, 2), 3.56, db(-12))
for k, tg in enumerate([3.75, 3.95, 4.12, 4.3]):
    place(sfx, glitch(0.04, 10 + k), tg, db(-20))
scroll(4.4)
place(sfx, glitch(0.06, 5), 5.3, db(-17))
for k, tg in enumerate([6.05, 6.4, 6.75]):
    place(sfx, glitch(0.11, 20 + k), tg, db(-11))
place(sfx, powerdown(1.0), 6.95, db(-14))

# liquid 1 -> PAGE 2: the turn
place(sfx, liquid_sfx(0.95, True, 1), 8.35, db(-11))
place(sfx, riser(1.7), 10.3, db(-5))
# liquid 2 (grow) -> PAGE 3: logo
place(sfx, swell_grow(0.6, 2), 11.42, db(-11))
place(sfx, impact(2.4), 12.0, db(-6))
place(sfx, shimmer(3.0, (880.0, 1318.5, 1760.0, 2217.5, 2637.0), 0.035), 12.02, db(-14))
# liquid 3 (drip) -> PAGE 4: how it works
place(sfx, liquid_sfx(0.65, False, 3), 13.28, db(-12))
scroll(13.85, -22)
place(sfx, whoosh(0.45, 600, 5000, 0.8, 1), 14.1, db(-19))
place(sfx, thud(), 14.5, db(-11))
place(sfx, pop(700, 350), 14.52, db(-18))
place(sfx, click(), 14.82, db(-15))
scroll(14.95)
for f0, tg in [(900, 15.72), (1100, 15.96), (1350, 16.36)]:
    place(sfx, pop(f0, f0 * 0.5), tg, db(-12))
place(sfx, ding(), 16.9, db(-18))
scroll(16.95)
place(sfx, shimmer(1.8, (1318.5, 1568.0, 1975.5, 2637.0), 0.05), 17.7, db(-19))
# liquid 4 -> PAGE 5: 60 / 120
place(sfx, liquid_sfx(0.8, True, 4), 18.95, db(-11))
place(sfx, impact(1.4, 110, 40, 0.8), 19.72, db(-11))
place(sfx, pop(1000, 600), 21.0, db(-14))
place(sfx, pop(1200, 700), 21.85, db(-14))
scroll(22.5)
for k in range(12):
    u = k / 12
    tg = 23.66 + 0.77 * (np.cbrt(u / 4) if u < 0.5 else 1 - np.cbrt((1 - u) / 4))
    place(sfx, click(0.03, 3000 + 60 * k), tg, db(-20))
place(sfx, impact(1.6, 100, 35, 1.0), 24.43, db(-9))
place(sfx, shimmer(2.0, (1568.0, 1975.5, 2349.3, 3136.0), 0.05), 24.62, db(-15))
# liquid 5 (grow) -> PAGE 6: end card
place(sfx, swell_grow(0.6, 5), 25.97, db(-11))
place(sfx, impact(2.6, 85, 28, 0.5), 26.55, db(-10))
place(sfx, shimmer(3.2, (659.3, 987.8, 1318.5, 1975.5, 2637.0), 0.05), 26.57, db(-16))
place(sfx, shimmer(2.0, (1975.5, 2637.0), 0.08), 27.95, db(-23))


# ------------------------------------------------------------------ music bed
def mtof(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def pad_voice(f, d, bright=1400, det=0.004):
    tt = t_(d)
    y = np.zeros(len(tt))
    for k in (-1, 0, 1):
        ph = np.cumsum(np.full(len(tt), f * (1 + det * k))) / SR + rng.random()
        y += 2 * (ph % 1) - 1
    return lp(y / 3, bright)


def chord(notes, d, a=0.8, r=0.6, bright=1400, gain=0.12):
    n = int(d * SR)
    e = np.minimum(1, np.arange(n) / (a * SR)) * np.minimum(1, (n - np.arange(n)) / (r * SR))
    out = np.zeros((n, 2))
    for i, m in enumerate(notes):
        out += pan(pad_voice(mtof(m), d, bright) * e, (i / max(1, len(notes) - 1)) * 0.8 - 0.4)
    return out * gain


music = np.zeros((N, 2))

# Part 1 (0 - 11.8): calm but uneasy pad, then a low drone + heartbeat under the "problem"
place(music, chord([45, 52, 57, 59, 64], 9.2, a=1.5, r=2.0, bright=1100, gain=0.2), 0.0)
dr = t_(7.6)
drone = np.sin(2 * np.pi * mtof(34) * dr) * 0.5 + np.sin(2 * np.pi * mtof(46) * dr) * 0.25
drone *= np.minimum(1, dr / 1.0) * np.minimum(1, (7.6 - dr) / 1.5)
place(music, pan(drone, 0) * 0.28, 3.2)
heart = np.zeros(int(5.0 * SR))
for b in np.arange(0, 4.5, 0.75):
    k = thud(0.3)[:, 0]
    i = int(b * SR)
    heart[i : i + len(k)] += k[: len(heart) - i] * (0.6 if (b / 0.75) % 2 == 0 else 0.35)
place(music, pan(lp(heart, 300), 0) * 0.45, 3.6)
# brighter pad under "I got a solution for you"
place(music, chord([50, 57, 62, 64, 69], 3.0, a=0.8, r=0.6, bright=1800, gain=0.12), 8.9)

# Part 2 (12.0 - 30): bright and driving, 120 BPM, Fmaj7 - Am7 - Cmaj7 - G
BPM, T0 = 120, 12.0
beat = 60 / BPM
bar = 4 * beat
END = 26.5
prog = [[53, 57, 60, 64], [57, 60, 64, 67], [48, 55, 59, 64], [55, 59, 62, 67]]
roots = [41, 45, 48, 43]
for k in range(4):
    cs = T0 + k * 2 * bar
    ch = prog[k % 4]
    place(music, verb(chord([n + 12 for n in ch], min(2 * bar + 0.6, END + 0.3 - cs), a=0.25, r=0.8, bright=2600, gain=0.075), 0.3), cs)
    arp = [ch[0], ch[1], ch[2], ch[3], ch[2] + 12, ch[3], ch[1] + 12, ch[2]]
    for s in range(int(2 * bar / (beat / 2))):
        at = cs + s * beat / 2
        if at >= END - 0.1:
            break
        f = mtof(arp[s % len(arp)] + 12)
        tt = t_(0.35)
        pl = (np.sin(2 * np.pi * f * tt) + 0.35 * np.sin(2 * np.pi * 2 * f * tt)) * np.exp(-tt * 14)
        place(music, verb(pan(pl, 0.35 if s % 2 else -0.35), 0.35) * 0.05, at)
    for s in range(8):
        at = cs + s * beat
        if at >= END - 0.1 or at < 14.0:
            continue
        tt = t_(beat * 0.9)
        f = mtof(roots[k % 4] - 12)
        b = np.tanh(2 * np.sin(2 * np.pi * f * tt)) * np.minimum(1, tt * 300) * np.exp(-tt * 3)
        place(music, pan(lp(b, 400), 0) * 0.16, at)


def kick():
    tt = t_(0.35)
    f = 45 + 110 * np.exp(-tt * 30)
    y = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-tt * 9)
    return pan(np.tanh(y * 1.6), 0)


def hat():
    tt = t_(0.12)
    return pan(hp(rng.standard_normal(len(tt)), 7000) * np.exp(-tt * 60), 0.25)


t = 14.0
while t < 25.9:
    place(music, kick(), t, 0.42)
    place(music, hat(), t + beat / 2, 0.06)
    t += beat
place(music, verb(chord([53, 60, 64, 67, 69, 76], 3.8, a=0.05, r=2.5, bright=3200, gain=0.07), 0.4), 26.55)

fade = np.ones(N)
fade[int(29.0 * SR):] = np.linspace(1, 0, N - int(29.0 * SR)) ** 1.5
music *= fade[:, None]
sfx *= fade[:, None] ** 0.5

for name, bus in (("music", music), ("sfx", sfx)):
    peak = np.max(np.abs(bus))
    bus = bus / peak * 0.89 if peak > 0.89 else bus
    wavfile.write(os.path.join(OUT, f"{name}.wav"), SR, (bus * 32767).astype(np.int16))
    print(name, "peak", round(float(peak), 3))
