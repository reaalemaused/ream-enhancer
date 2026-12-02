"""Real video processing with FFmpeg: interpolation, motion blur, upscaling, enhancement, export."""
import json, math, os, re, shutil, subprocess, threading, time
from fractions import Fraction
from pathlib import Path
from .config import CPU, PREVIEW_SECONDS


class Cancelled(Exception): pass
class ProcessingError(Exception): pass


def probe(path: Path) -> dict:
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(path)],
                       capture_output=True, text=True, timeout=60)
    if r.returncode != 0: raise ProcessingError("This file couldn't be read as a video.")
    info = json.loads(r.stdout)
    vs = [s for s in info.get("streams", []) if s.get("codec_type") == "video" and s.get("disposition", {}).get("attached_pic", 0) == 0]
    if not vs: raise ProcessingError("No video track was found in this file.")
    v = vs[0]
    w, h = int(v.get("width") or 0), int(v.get("height") or 0)
    rot = 0
    for sd in v.get("side_data_list", []) or []:
        if "rotation" in sd: rot = int(float(sd["rotation"]))
    if "rotate" in (v.get("tags") or {}): rot = int(v["tags"]["rotate"])
    if abs(rot) % 180 == 90: w, h = h, w                       # ffmpeg auto-rotates on decode
    def frac(s):
        try:
            f = Fraction(s); return float(f) if f.denominator else 0.0
        except Exception: return 0.0
    fps = frac(v.get("avg_frame_rate", "0/0")) or frac(v.get("r_frame_rate", "0/0"))
    dur = float(info.get("format", {}).get("duration") or v.get("duration") or 0)
    if not (w and h and fps and dur): raise ProcessingError("This video is missing size, frame-rate or duration information.")
    has_audio = any(s.get("codec_type") == "audio" for s in info.get("streams", []))
    fmt = info.get("format", {}).get("format_name", "")
    playable = v.get("codec_name") == "h264" and v.get("pix_fmt") in ("yuv420p", "yuvj420p") and ("mp4" in fmt or "mov" in fmt)
    playable = playable or (v.get("codec_name") in ("vp8", "vp9") and "webm" in fmt)
    return dict(width=w, height=h, fps=round(fps, 3), duration=round(dur, 3), codec=v.get("codec_name"),
                has_audio=has_audio, browser_playable=playable)


# ----------------------------------------------------------------- settings
def out_size(w, h, short_target):
    s = short_target / min(w, h)
    return int(round(w * s / 2) * 2), int(round(h * s / 2) * 2)


def resolve(meta, st, plan_limits, kind="video"):
    """Validate requested settings against the plan. Returns (resolved dict, list of errors)."""
    errs = []
    q = st.get("quality", "basic")
    if q not in ("off", "basic", "advanced"): errs.append("Unknown enhancement level.")
    elif q not in plan_limits["quality"]: errs.append("Advanced enhancement requires Premium.")
    res = st.get("resolution", "original")
    short = min(meta["width"], meta["height"])
    cap = plan_limits["max_short_side_photo" if kind == "photo" else "max_short_side_video"]
    if res == "original": target_short = short
    else:
        try: target_short = int(res)
        except Exception: target_short = short; errs.append("Unknown resolution.")
        if kind == "video" and target_short > 2160: errs.append("Video exports are limited to 4K (2160p).")
        if target_short > cap: errs.append(f"{target_short}p requires Premium." if cap < 2160 else f"{target_short}p isn't available.")
    capped = False
    if target_short > cap and res == "original":
        target_short = cap; capped = True
    out = dict(quality=q, short=target_short, capped=capped)
    out["width"], out["height"] = out_size(meta["width"], meta["height"], target_short)
    if kind == "photo": return out, errs
    fps = st.get("fps", "original")
    if fps == "original": tf = meta["fps"]
    else:
        try: tf = float(fps)
        except Exception: tf = meta["fps"]; errs.append("Unknown frame rate.")
    if tf > plan_limits["max_fps"]: errs.append(f"{int(tf)} FPS requires Premium.")
    if tf > 120: errs.append("120 FPS is the maximum.")
    out["fps"] = tf
    out["interp"] = "fast" if st.get("interpolation") == "fast" else "smooth"
    mb = st.get("motion_blur") or {}
    out["blur"] = bool(mb.get("enabled"))
    out["blur_mode"] = mb.get("mode", "basic") if mb.get("mode") in ("basic", "advanced") else "basic"
    out["blur_amount"] = max(0.0, min(1.0, float(mb.get("amount", 50)) / 100.0))
    if out["blur"] and out["blur_mode"] not in plan_limits["blur_modes"]: errs.append("Advanced motion blur requires Premium.")
    codec = st.get("codec", "h264")
    if codec not in ("h264", "hevc"): errs.append("Unknown codec.")
    elif codec not in plan_limits["codecs"]: errs.append("HEVC export requires Premium.")
    out["codec"] = codec
    out["max_bitrate"] = bool(st.get("max_quality")) and plan_limits["max_quality_bitrate"]
    if st.get("max_quality") and not plan_limits["max_quality_bitrate"]: errs.append("Maximum-quality bitrate requires Premium.")
    return out, errs


# ----------------------------------------------------------------- filter graph
def interp_filter(fps, method):
    if method == "fast":
        return f"framerate=fps={fps:g}:interp_start=0:interp_end=255:scene=8"
    return f"minterpolate=fps={fps:g}:mi_mode=mci:mc_mode=obmc:me_mode=bilat:vsbmc=0:scd=fdiff:scd_threshold=8"


def build_filters(meta, r):
    """Order: denoise -> (downscale) -> frame-rate/motion-blur -> (upscale) -> sharpen/colour -> format."""
    f = []
    q = r["quality"]
    src_fps, tf = meta["fps"], r["fps"]
    up = r["short"] > min(meta["width"], meta["height"])
    scale = (f"scale={r['width']}:{r['height']}:flags=lanczos+accurate_rnd+full_chroma_int"
             if (r["width"], r["height"]) != (meta["width"], meta["height"]) else None)
    if q == "basic": f.append("hqdn3d=1.2:1.0:3:3")
    elif q == "advanced": f.append("hqdn3d=2.0:1.6:5:5")
    if scale and not up: f.append(scale)                    # downscale first: everything after is cheaper
    blur, amt = r["blur"], r["blur_amount"]
    if blur and r["blur_mode"] == "advanced":
        # true shutter-angle blur: synthesise N sub-frames per output frame, average the open-shutter span
        n = 4 if tf <= 60 else 2
        sub = tf * n
        if src_fps < sub - 0.5: f.append(interp_filter(sub, r["interp"]))
        else: f.append(f"fps={sub:g}")
        m = max(2, min(2 * n, round(1 + amt * (2 * n - 1))))   # intensity 0..100% -> 2..2N sub-frames averaged
        f.append(f"tmix=frames={m}")
        f.append(f"fps={tf:g}")
    else:
        if tf > src_fps + 0.5: f.append(interp_filter(tf, r["interp"]))
        elif tf < src_fps - 0.5:
            if blur:                                         # dropping frames: blend the ones we drop
                k = max(2, round(src_fps / tf * max(amt, 0.1)))
                f.append(f"tmix=frames={k}")
            f.append(f"fps={tf:g}")
        else:
            f.append(f"fps={tf:g}")
        if blur and not (tf < src_fps - 0.5):
            w = 0.15 + 0.85 * amt                            # basic: weighted blend of neighbouring frames
            f.append(f"tmix=frames=3:weights='{w:.3f} 1 {w:.3f}'")
    if scale and up: f.append(scale)
    if q == "basic":
        f.append("cas=strength=0.35")
        f.append("eq=contrast=1.02:saturation=1.05")
    elif q == "advanced":
        f.append("cas=strength=0.6")
        f.append("unsharp=5:5:0.35:3:3:0.0")
        f.append("vibrance=intensity=0.12")
        f.append("eq=contrast=1.035:saturation=1.03")
        f.append("gradfun=strength=0.6:radius=14")
    f.append("format=yuv420p")
    return ",".join(f)


def cost_factor(meta, r):
    """Rough seconds of CPU per second of source video, used for the ETA shown before processing."""
    px = r["width"] * r["height"] / (1920 * 1080)
    src_px = meta["width"] * meta["height"] / (1920 * 1080)
    base = 0.25 + 0.35 * px * r["fps"] / 30
    interp_px = min(src_px, px)
    tf = r["fps"]
    if r["blur"] and r["blur_mode"] == "advanced":
        tf = tf * (4 if r["fps"] <= 60 else 2)
    if tf > meta["fps"] + 0.5:
        base += (22.0 if r["interp"] == "smooth" else 0.8) * interp_px * (tf / 60)
    if r["quality"] == "advanced": base *= 1.4
    if r["codec"] == "hevc": base *= 1.8
    return base


def encode_args(r):
    if r["codec"] == "hevc":
        crf = "18" if r["max_bitrate"] else "22"
        return ["-c:v", "libx265", "-preset", "medium", "-crf", crf, "-tag:v", "hvc1", "-x265-params", "log-level=error"]
    crf = "14" if r["max_bitrate"] else "18"
    return ["-c:v", "libx264", "-preset", "medium", "-crf", crf, "-profile:v", "high"]


# ----------------------------------------------------------------- execution
class Runner:
    """Runs ffmpeg processes for one job; supports cancellation and progress callbacks."""
    def __init__(self, job):
        self.job = job; self.procs = []; self.lock = threading.Lock()

    def kill(self):
        with self.lock:
            for p in self.procs:
                if p.poll() is None:
                    try: p.kill()
                    except Exception: pass

    def run(self, cmd, on_time=None):
        if self.job.cancelled: raise Cancelled()
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        with self.lock: self.procs.append(p)
        err = []
        t = threading.Thread(target=lambda: err.extend(p.stderr.readlines()[-30:]), daemon=True); t.start()
        for line in p.stdout:
            if line.startswith("out_time_us=") and on_time:
                try: on_time(max(0, int(line.split("=")[1])) / 1e6)
                except ValueError: pass
        p.wait(); t.join(timeout=2)
        if self.job.cancelled: raise Cancelled()
        if p.returncode != 0:
            msg = "".join(err[-6:]).strip()
            raise ProcessingError("FFmpeg failed: " + (msg.splitlines()[-1] if msg else f"exit {p.returncode}"))


def process_video(job, src: Path, meta: dict, r: dict, outdir: Path, preview_start=None):
    """Writes outdir/enhanced.mp4 (and original.mp4 for previews). Progress is reported through job.set()."""
    runner = Runner(job); job.runner = runner
    ff = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
    vf = build_filters(meta, r)
    enc = encode_args(r)
    out = outdir / "enhanced.mp4"
    if preview_start is not None:
        dur = min(PREVIEW_SECONDS, meta["duration"])
        start = max(0.0, min(preview_start, meta["duration"] - dur))
        job.set(stage="Rendering preview", progress=0.02)
        tmp = outdir / "_enh.mp4"
        cmd = ff + ["-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-vf", vf, "-an", *enc,
                    "-progress", "pipe:1", "-nostats", str(tmp)]
        runner.run(cmd, on_time=lambda s: job.set(progress=0.05 + 0.85 * min(1, s / dur)))
        # matching untouched original clip, same timing, for the side-by-side
        job.set(stage="Preparing comparison", progress=0.92)
        runner.run(ff + ["-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-vf", "format=yuv420p", "-an",
                         "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", str(outdir / "original.mp4")])
        tmp.rename(out)
        return out
    # full export: split into overlapping chunks and process them in parallel
    D = meta["duration"]
    n = 1 if D < 4 else min(CPU, max(1, int(D // 2)))
    pad = 0.5
    tf = r["fps"]
    bounds = [round(D * i / n * tf) / tf for i in range(n + 1)]; bounds[-1] = D
    progress = [0.0] * n
    lens = [bounds[i + 1] - bounds[i] for i in range(n)]
    def upd(i, s):
        progress[i] = min(lens[i], max(0.0, s - (bounds[i] - max(0, bounds[i] - pad))))
        job.set(progress=0.02 + 0.9 * sum(progress) / D)
    job.set(stage="Enhancing" if n == 1 else f"Enhancing on {n} cores")
    parts, errors = [], []
    threads_each = max(1, CPU // n)
    def work(i):
        try:
            a = max(0.0, bounds[i] - pad); b = min(D, bounds[i + 1] + pad)
            skip = bounds[i] - a
            first = round(skip * tf); count = round(lens[i] * tf) if i < n - 1 else None
            trim = f"trim=start_frame={first}" + (f":end_frame={first + count}" if count else "") + ",setpts=PTS-STARTPTS"
            part = outdir / f"_part{i:02d}.mp4"
            cmd = ff + ["-ss", f"{a:.3f}", "-t", f"{b - a:.3f}", "-i", str(src), "-vf", vf + "," + trim, "-an", *enc,
                        "-threads", str(threads_each), "-progress", "pipe:1", "-nostats", str(part)]
            runner.run(cmd, on_time=lambda s: upd(i, s))
            parts.append((i, part))
        except Exception as e:
            errors.append(e); runner.kill()
    ths = [threading.Thread(target=work, args=(i,)) for i in range(n)]
    for t in ths: t.start()
    for t in ths: t.join()
    if job.cancelled: raise Cancelled()
    if errors: raise errors[0] if isinstance(errors[0], (ProcessingError, Cancelled)) else ProcessingError(str(errors[0]))
    job.set(stage="Finalising", progress=0.94)
    parts.sort()
    lst = outdir / "_parts.txt"
    lst.write_text("".join(f"file '{p.name}'\n" for _, p in parts))
    cmd = ff + ["-f", "concat", "-safe", "0", "-i", str(lst)]
    if meta["has_audio"]:
        cmd += ["-i", str(src), "-map", "0:v:0", "-map", "1:a:0?", "-c:a", "aac", "-b:a", "192k", "-shortest"]
    cmd += ["-c:v", "copy", "-movflags", "+faststart", str(out)]
    runner.run(cmd)
    for _, p in parts: p.unlink(missing_ok=True)
    lst.unlink(missing_ok=True)
    return out


def make_browser_copy(src: Path, dst: Path, meta: dict):
    """H.264 copy of the original for in-browser playback when the upload's codec isn't playable (e.g. HEVC MOV)."""
    short = min(meta["width"], meta["height"])
    if short <= 1080: vf = "format=yuv420p"
    else:
        w, h = out_size(meta["width"], meta["height"], 1080); vf = f"scale={w}:{h}:flags=lanczos,format=yuv420p"
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(src), "-vf", vf,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(dst)]
    subprocess.run(cmd, check=True, timeout=1800)


def thumbnail(src: Path, dst: Path, meta: dict):
    t = min(1.0, meta["duration"] / 3)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", f"{t:.2f}", "-i", str(src),
                    "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "3", str(dst)], timeout=120)
