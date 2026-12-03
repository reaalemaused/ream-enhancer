/* Ream Enhancer — in-browser engine.
   Used when the page is hosted statically (GitHub Pages): FFmpeg compiled to WebAssembly runs on the
   visitor's own device, and this file answers the same API calls app.js makes to the server version.
   Premium codes are never in this file: they are checked by a Supabase Edge Function (see ream-premium). */
(() => {
  "use strict";
  if (document.documentElement.dataset.mode !== "browser") return;

  const meta = (n) => (document.querySelector(`meta[name="${n}"]`) || {}).content || "";
  const PREMIUM_URL = meta("ream-premium");
  const VENDOR = new URL("vendor/", document.baseURI).href;
  const WASM_BYTES = 32232419;                       // uncompressed size of vendor/core/ffmpeg-core.wasm
  const PREVIEW_SECONDS = 3;
  const PLANS = {
    free: { max_fps: 60, max_short_side_video: 1080, max_short_side_photo: 1080, quality: ["off", "basic"],
      blur_modes: ["basic"], codecs: ["h264"], max_video_seconds: 20, max_quality_bitrate: false },
    premium: { max_fps: 120, max_short_side_video: 1440, max_short_side_photo: 2160, quality: ["off", "basic", "advanced"],
      blur_modes: ["basic", "advanced"], codecs: ["h264", "hevc"], max_video_seconds: 60, max_quality_bitrate: true },
  };
  const VIDEO_EXT = ["mp4", "mov", "m4v", "webm", "mkv", "avi"], PHOTO_EXT = ["jpg", "jpeg", "png", "webp"];
  const MAX_VIDEO_MB = 300, MAX_PHOTO_MB = 40, MAX_PHOTO_MP = 40;
  const MOBILE = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
  const SPEED = MOBILE ? 2.5 : 1;                     // ETA multiplier for phones/tablets

  class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  class Cancelled extends Error {}
  const uid = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const even = (x) => Math.max(2, Math.round(x / 2) * 2);

  // ------------------------------------------------------------------ graphics-chip engine (gpu.js)
  let gpuP = null;
  const gpu = () => gpuP || (gpuP = import(new URL("gpu.js", document.baseURI).href)
    .then((G) => (G.available() ? G : null)).catch((e) => { console.warn("Graphics-chip engine unavailable:", e); return null; }));
  // The GPU engine handles everything except Smooth-motion interpolation, if this device can encode the output.
  async function gpuFor(m, r) {
    if (m.kind !== "video" || !m.meta.gpu) return null;
    const G = await gpu(); if (!G) return null;
    const needsInterp = r.blur && r.blur_mode === "advanced" ? m.meta.fps < r.fps * (r.fps <= 60 ? 4 : 2) - 0.5 : r.fps > m.meta.fps + 0.5;
    if (needsInterp && r.interp === "smooth") return null;
    return (await G.canEncode(r.codec, r.width, r.height)) ? G : null;
  }

  // ------------------------------------------------------------------ FFmpeg (WebAssembly)
  let ff = null, ffLoading = null, wasmURL = null, mounted = null, cancelling = false;
  let onLog = null, onLoad = null; const logs = [];
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

  async function download(url, onP) {
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error("Couldn't download the enhancer engine. Check your connection and reload.");
    const reader = res.body.getReader(), parts = []; let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onP && onP(Math.min(0.99, got / WASM_BYTES)); }
    return new Blob(parts, { type: "application/wasm" });
  }
  function engine(onP) {
    if (onP) onLoad = onP;                            // whoever asks last gets the download progress
    if (ff) return Promise.resolve(ff);
    if (!ffLoading) ffLoading = (async () => {
      const { FFmpeg } = await import(VENDOR + "ffmpeg/index.js");
      if (!wasmURL) wasmURL = URL.createObjectURL(await download(VENDOR + "core/ffmpeg-core.wasm", (p) => onLoad && onLoad(p)));
      const f = new FFmpeg();
      f.on("log", ({ message }) => { logs.push(message); if (logs.length > 600) logs.splice(0, 300); if (onLog) onLog(message); });
      await f.load({ coreURL: VENDOR + "core/ffmpeg-core.js", wasmURL });
      for (const d of ["/in", "/work"]) { try { await f.createDir(d); } catch {} }
      ff = f; mounted = null; return f;
    })().finally(() => { ffLoading = null; onLoad = null; });
    return ffLoading;
  }
  async function mount(file) {
    const f = await engine();
    if (mounted === file) return;
    if (mounted) { try { await f.unmount("/in"); } catch {} }
    await f.mount("WORKERFS", { files: [file] }, "/in");
    mounted = file;
  }
  function friendly(text) {
    if (/memory|OOM|Aborted\(|RuntimeError|out of bounds/i.test(text))
      return "Your device ran out of memory for this job. Try a shorter clip, a lower resolution or frame rate, or Fast blend.";
    const last = text.split("\n").map((s) => s.trim()).filter(Boolean).pop() || "unknown error";
    return "Processing failed: " + last.slice(0, 160);
  }
  async function run(args, dur, onP) {
    const f = await engine();
    if (cancelling) throw new Cancelled();
    logs.length = 0;
    onLog = dur && onP ? (m) => { const t = /time=\s*(-?\d+):(\d+):([\d.]+)/.exec(m); if (t) onP(Math.max(0, Math.min(1, (+t[1] * 3600 + +t[2] * 60 + +t[3]) / dur))); } : null;
    let rc;
    try { rc = await f.exec(["-hide_banner", "-nostdin", "-y", ...args]); }
    catch (e) { if (cancelling) throw new Cancelled(); throw new Error(friendly(String(e && e.message || e))); }
    finally { onLog = null; }
    if (cancelling) throw new Cancelled();
    if (rc !== 0) throw new Error(friendly(logs.slice(-10).join("\n")));
  }
  async function take(path, type) {
    const f = await engine(); const data = await f.readFile(path);
    try { await f.deleteFile(path); } catch {}
    return new Blob([data], { type });
  }

  // ------------------------------------------------------------------ probing
  async function probeVideo(file) {
    await mount(file);
    const f = await engine(); logs.length = 0;
    try { await f.exec(["-hide_banner", "-i", "/in/" + file.name]); } catch {}
    const L = logs.join("\n");
    const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(L);
    const vline = L.split("\n").find((l) => /Stream #.*Video:/.test(l) && !/attached pic/.test(l));
    if (!vline) throw new HttpError(422, "No video track was found in this file.");
    const size = /, (\d{2,5})x(\d{2,5})[\s,\[]/.exec(vline);
    const fps = / ([\d.]+) fps/.exec(vline) || / ([\d.]+)(k?) tbr/.exec(vline);
    const rot = /rotation of (-?[\d.]+)/.exec(L);
    let w = size ? +size[1] : 0, h = size ? +size[2] : 0;
    if (rot && Math.abs(Math.round(+rot[1])) % 180 === 90) [w, h] = [h, w];
    const dur = d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0;
    let rate = fps ? +fps[1] * (fps[2] === "k" ? 1000 : 1) : 0;
    if (rate > 240 || rate < 1) rate = 30;
    if (!(w && h && dur)) throw new HttpError(422, "This video is missing size or duration information.");
    return { width: w, height: h, fps: Math.round(rate * 1000) / 1000, duration: Math.round(dur * 1000) / 1000,
      codec: (/Video: (\w+)/.exec(vline) || [])[1] || "", has_audio: /Stream #.*Audio:/.test(L), browser_playable: true };
  }
  function probePhoto(file) {
    return new Promise((ok, bad) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => { const w = img.naturalWidth, h = img.naturalHeight; URL.revokeObjectURL(url);
        if (!w || !h) return bad(new HttpError(422, "This file couldn't be read as a photo."));
        if (w * h > MAX_PHOTO_MP * 1e6) return bad(new HttpError(413, `Photos up to ${MAX_PHOTO_MP} megapixels are supported.`));
        ok({ width: w, height: h, format: /png$/i.test(file.name) ? "PNG" : /webp$/i.test(file.name) ? "WEBP" : "JPEG" }); };
      img.onerror = () => { URL.revokeObjectURL(url); bad(new HttpError(422, "This file couldn't be read as a photo. Try JPG or PNG.")); };
      img.src = url;
    });
  }

  // ------------------------------------------------------------------ settings (same rules as the server)
  function outSize(w, h, short) { const s = short / Math.min(w, h); return [even(w * s), even(h * s)]; }
  function resolve(meta, st, L, kind) {
    const errs = []; const q = st.quality || "basic";
    if (!["off", "basic", "advanced"].includes(q)) errs.push("Unknown enhancement level.");
    else if (!L.quality.includes(q)) errs.push("Advanced enhancement requires Premium.");
    const res = st.resolution ?? "original", short = Math.min(meta.width, meta.height);
    const cap = kind === "photo" ? L.max_short_side_photo : L.max_short_side_video;
    let target = short, capped = false;
    if (res !== "original") {
      target = parseInt(res, 10) || short;
      if (target > cap) errs.push(L === PLANS.free ? `${target}p requires Premium.`
        : kind === "video" ? `In-browser video goes up to ${cap}p. ${target}p needs the server version.` : `${target}p isn't available in the browser.`);
    } else if (target > cap) { target = cap; capped = true; }
    const [width, height] = outSize(meta.width, meta.height, target);
    const r = { quality: q, short: target, capped, cap, width, height };
    if (kind === "photo") return [r, errs];
    const tf = st.fps === "original" || st.fps == null ? meta.fps : parseFloat(st.fps);
    if (tf > L.max_fps) errs.push(`${Math.round(tf)} FPS requires Premium.`);
    if (tf > 120) errs.push("120 FPS is the maximum.");
    const mb = st.motion_blur || {};
    Object.assign(r, { fps: tf, interp: st.interpolation === "fast" ? "fast" : "smooth", blur: !!mb.enabled,
      blur_mode: mb.mode === "advanced" ? "advanced" : "basic", blur_amount: Math.max(0, Math.min(1, (+mb.amount || 0) / 100)),
      codec: st.codec === "hevc" ? "hevc" : "h264", max_bitrate: !!st.max_quality && L.max_quality_bitrate });
    if (r.blur && !L.blur_modes.includes(r.blur_mode)) errs.push("Advanced motion blur requires Premium.");
    if (!L.codecs.includes(r.codec)) errs.push("HEVC export requires Premium.");
    if (st.max_quality && !L.max_quality_bitrate) errs.push("Maximum-quality bitrate requires Premium.");
    return [r, errs];
  }
  const g = (x) => String(+(+x).toFixed(3));
  function interp(fps, method) {
    return method === "fast" ? `framerate=fps=${g(fps)}:interp_start=0:interp_end=255:scene=8`
      : `minterpolate=fps=${g(fps)}:mi_mode=mci:mc_mode=obmc:me_mode=bilat:vsbmc=0:scd=fdiff:scd_threshold=8`;
  }
  function buildFilters(meta, r) {
    const f = [], q = r.quality, src = meta.fps, tf = r.fps, up = r.short > Math.min(meta.width, meta.height);
    const scale = r.width !== meta.width || r.height !== meta.height ? `scale=${r.width}:${r.height}:flags=lanczos+accurate_rnd+full_chroma_int` : null;
    if (q === "basic") f.push("hqdn3d=1.2:1.0:3:3"); else if (q === "advanced") f.push("hqdn3d=2.0:1.6:5:5");
    if (scale && !up) f.push(scale);
    const amt = r.blur_amount;
    if (r.blur && r.blur_mode === "advanced") {
      const n = tf <= 60 ? 4 : 2, sub = tf * n;
      f.push(src < sub - 0.5 ? interp(sub, r.interp) : `fps=${g(sub)}`);
      f.push(`tmix=frames=${Math.max(2, Math.min(2 * n, Math.round(1 + amt * (2 * n - 1))))}`, `fps=${g(tf)}`);
    } else {
      if (tf > src + 0.5) f.push(interp(tf, r.interp));
      else if (tf < src - 0.5) { if (r.blur) f.push(`tmix=frames=${Math.max(2, Math.round((src / tf) * Math.max(amt, 0.1)))}`); f.push(`fps=${g(tf)}`); }
      else f.push(`fps=${g(tf)}`);
      if (r.blur && !(tf < src - 0.5)) { const w = (0.15 + 0.85 * amt).toFixed(3); f.push(`tmix=frames=3:weights='${w} 1 ${w}'`); }
    }
    if (scale && up) f.push(scale);
    if (q === "basic") f.push("cas=strength=0.35", "eq=contrast=1.02:saturation=1.05");
    else if (q === "advanced") f.push("cas=strength=0.6", "unsharp=5:5:0.35:3:3:0.0", "vibrance=intensity=0.12", "eq=contrast=1.035:saturation=1.03", "gradfun=strength=0.6:radius=14");
    f.push("format=yuv420p");
    return f.join(",");
  }
  function encodeArgs(r, preview) {
    if (r.codec === "hevc" && !preview)
      return ["-c:v", "libx265", "-preset", "ultrafast", "-crf", r.max_bitrate ? "20" : "24", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=none:frame-threads=1"];
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", r.max_bitrate ? "15" : "18", "-profile:v", "high"];
  }
  function costSeconds(meta, r, seconds, onGpu) {   // FFmpeg path calibrated on a desktop browser; phones x2.5
    if (onGpu) {                                      // hardware decode/encode + shaders: rough, per frame
      const outMP = (r.width * r.height) / 1e6, srcMP = (meta.width * meta.height) / 1e6;
      let ms = r.fps * seconds * (1.5 + 2.5 * outMP) + meta.fps * seconds * (1 + 1.5 * srcMP);
      if (r.quality === "advanced") ms *= 1.2;
      if (r.blur && r.blur_mode === "advanced") ms *= 1.15;
      return (ms / 1000) * (MOBILE ? 2 : 1) + 1;
    }
    const outMP = (r.width * r.height) / 1e6, srcMP = (meta.width * meta.height) / 1e6;
    let ms = 0.07 * outMP * r.fps * seconds * 1000 + 0.012 * srcMP * meta.fps * seconds * 1000;
    let tf = r.fps; if (r.blur && r.blur_mode === "advanced") tf *= r.fps <= 60 ? 4 : 2;
    if (tf > meta.fps + 0.5) ms += (r.interp === "smooth" ? 0.16 : 0.012) * Math.min(srcMP, outMP) * tf * seconds * 1000;
    if (r.quality === "advanced") ms *= 1.35;
    if (r.codec === "hevc") ms *= 2.5;
    return (ms / 1000) * SPEED;
  }

  // ------------------------------------------------------------------ premium (Supabase Edge Function)
  const planOf = new Map();                          // token -> "premium" | "free"
  async function premiumCall(body) {
    if (!PREMIUM_URL) throw new HttpError(503, "Premium isn't set up on this site yet.");
    let res;
    try { res = await fetch(PREMIUM_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(12000) }); }
    catch { throw new HttpError(503, "Can't reach the Premium service. Check your connection and try again."); }
    let data = null; try { data = await res.json(); } catch {}
    if (!res.ok) throw new HttpError(res.status, (data && data.detail) || `Premium check failed (${res.status}).`);
    return data;
  }
  function localExp(token) { try { return JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))).exp || 0; } catch { return 0; } }
  async function planFor(token) {
    if (!token) return "free";
    if (planOf.has(token) && (planOf.get(token) === "free" || localExp(token) > Date.now() / 1000)) return planOf.get(token);
    try { const r = await premiumCall({ action: "check", token }); planOf.set(token, r.plan === "premium" ? "premium" : "free"); }
    catch { return localExp(token) > Date.now() / 1000 ? "premium" : "free"; }   // offline: trust until expiry
    return planOf.get(token);
  }

  // ------------------------------------------------------------------ media + jobs
  const MEDIA = new Map(), JOBS = new Map(); let current = null;
  function publicJob(j) {
    let eta = null;
    if (j.status === "processing" && j.started && j.progress > 0.04) { const el = (Date.now() - j.started) / 1000; eta = Math.max(0, el / j.progress - el); }
    else if (j.status === "queued" || j.status === "processing") eta = j.estimate;
    const d = { id: j.id, status: j.status, progress: Math.round(j.progress * 1e4) / 1e4, stage: j.stage, eta: eta == null ? null : Math.round(eta),
      error: j.error, mode: j.mode, kind: j.media.kind, position: 0 };
    if (j.status === "done") Object.assign(d, { result_url: j.url, download_url: j.url, original_url: j.originalUrl || j.media.view_url, output: j.output, filename: j.filename });
    return d;
  }
  const setJ = (j, p, s) => { if (p != null) j.progress = Math.max(j.progress, Math.min(1, p)); if (s) j.stage = s; };

  async function runVideoGpu(j, G) {
    const m = j.media, r = j.r; j.abort = new AbortController(); j.gpu = true;
    const signal = j.abort.signal;
    if (j.mode === "preview") {
      const dur = Math.min(PREVIEW_SECONDS, m.meta.duration), start = Math.max(0, Math.min(j.preview_start || 0, m.meta.duration - dur));
      setJ(j, 0.03, "Rendering preview on your graphics chip");
      const enh = await G.enhance(m.file, m.meta, { ...r, codec: "h264" }, { start, end: start + dur, audio: false, signal, onProgress: (p) => setJ(j, 0.03 + 0.85 * p) });
      setJ(j, 0.9, "Preparing comparison");
      const orig = await G.transcode(m.file, { start, end: start + dur, signal });
      j.originalUrl = URL.createObjectURL(orig);
      return { blob: enh, codec: "h264" };
    }
    setJ(j, 0.02, "Enhancing on your graphics chip");
    const blob = await G.enhance(m.file, m.meta, r, { audio: m.meta.has_audio, signal, onProgress: (p) => setJ(j, 0.02 + 0.96 * p) });
    setJ(j, 0.99, "Finalising");
    return { blob, codec: r.codec };
  }

  async function runVideo(j) {
    const m = j.media, r = j.r, src = "/in/" + m.file.name, vf = buildFilters(m.meta, r);
    const G = await gpuFor(m, j.mode === "preview" ? { ...r, codec: "h264" } : r);
    if (G) {
      try { return await runVideoGpu(j, G); }
      catch (e) {
        if (e instanceof Cancelled || cancelling) throw new Cancelled();
        console.warn("Graphics-chip engine failed; using the FFmpeg engine instead.", e);
        j.gpu = false; j.abort = null; j.progress = 0.02; j.started = Date.now(); setJ(j, null, "Switching to compatibility mode");
      }
    }
    if (!ff) { setJ(j, null, "Loading the enhancer · one-time download"); await engine(); setJ(j, null, "Enhancing on this device"); }
    await mount(m.file);
    if (j.mode === "preview") {
      const dur = Math.min(PREVIEW_SECONDS, m.meta.duration), start = Math.max(0, Math.min(j.preview_start || 0, m.meta.duration - dur));
      setJ(j, 0.03, "Rendering preview");
      await run(["-ss", start.toFixed(3), "-t", dur.toFixed(3), "-i", src, "-vf", vf, "-an", ...encodeArgs(r, true), "/work/enh.mp4"], dur, (p) => setJ(j, 0.03 + 0.85 * p));
      setJ(j, 0.9, "Preparing comparison");
      await run(["-ss", start.toFixed(3), "-t", dur.toFixed(3), "-i", src, "-vf", "format=yuv420p", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "/work/orig.mp4"], dur, (p) => setJ(j, 0.9 + 0.08 * p));
      const enh = await take("/work/enh.mp4", "video/mp4"), orig = await take("/work/orig.mp4", "video/mp4");
      j.originalUrl = URL.createObjectURL(orig);
      return { blob: enh, codec: "h264" };
    }
    setJ(j, 0.02, "Enhancing on this device");
    const audio = m.meta.has_audio ? ["-map", "0:a:0?", "-c:a", "aac", "-b:a", "192k"] : [];
    await run(["-i", src, "-map", "0:v:0", ...audio, "-vf", vf, ...encodeArgs(r, false), "-movflags", "+faststart", "/work/out.mp4"],
      m.meta.duration, (p) => setJ(j, 0.02 + 0.95 * p));
    setJ(j, 0.98, "Finalising");
    return { blob: await take("/work/out.mp4", "video/mp4"), codec: r.codec };
  }

  async function runPhoto(j) {
    const m = j.media, r = j.r, W = r.width, H = r.height;
    setJ(j, 0.05, "Decoding photo");
    const down = r.short <= Math.min(m.meta.width, m.meta.height);
    const opts = { imageOrientation: "from-image" };
    if (down) Object.assign(opts, { resizeWidth: W, resizeHeight: H, resizeQuality: "high" });
    const bmp = await createImageBitmap(m.file, opts);
    const w = bmp.width, h = bmp.height;
    const cv = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
    const cx = cv.getContext("2d", { willReadFrequently: true }); cx.drawImage(bmp, 0, 0); bmp.close && bmp.close();
    const px = cx.getImageData(0, 0, w, h).data;
    let alpha = false; if (m.meta.format !== "JPEG") for (let i = 3; i < px.length; i += 4) if (px[i] < 255) { alpha = true; break; }
    const f = await engine(); await f.writeFile("/work/in.rgba", new Uint8Array(px.buffer));
    setJ(j, 0.25, "Enhancing");
    const q = r.quality, scale = w !== W || h !== H ? `scale=${W}:${H}:flags=lanczos+accurate_rnd+full_chroma_int` : null;
    const yuv = ["format=yuv444p"], rgb = [];
    if (q === "basic") yuv.push("hqdn3d=1.5:1.2:0:0"); else if (q === "advanced") yuv.push("hqdn3d=3:2.4:0:0");
    if (scale) yuv.push(scale);
    if (q === "basic") yuv.push("cas=strength=0.35", "eq=contrast=1.03:saturation=1.06");
    else if (q === "advanced") { yuv.push("cas=strength=0.55", "unsharp=5:5:0.45:3:3:0.0", "eq=contrast=1.05:saturation=1.03"); rgb.push("format=gbrp", "vibrance=intensity=0.12"); }
    const chain = [...yuv, ...rgb].join(",");
    const ext = { JPEG: "jpg", PNG: "png", WEBP: "webp" }[m.meta.format];
    const mime = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" }[ext];
    const input = ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`, "-i", "/work/in.rgba"];
    const graph = alpha
      ? ["-filter_complex", `[0:v]split[c][a];[a]alphaextract${scale ? "," + scale : ""}[am];[c]${chain},format=rgba[cp];[cp][am]alphamerge,format=rgba`]
      : ["-vf", chain + ",format=rgba"];
    // FFmpeg returns raw pixels; the browser's own encoder writes the file (the WebAssembly JPEG path is unreliable)
    await run([...input, ...graph, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "/work/out.rgba"]);
    try { await f.deleteFile("/work/in.rgba"); } catch {}
    setJ(j, 0.9, "Saving");
    const raw = await f.readFile("/work/out.rgba"); try { await f.deleteFile("/work/out.rgba"); } catch {}
    const oc = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(W, H) : Object.assign(document.createElement("canvas"), { width: W, height: H });
    oc.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(raw.buffer, raw.byteOffset, W * H * 4), W, H), 0, 0);
    const encode = (type) => oc.convertToBlob ? oc.convertToBlob({ type, quality: 0.95 }) : new Promise((ok) => oc.toBlob(ok, type, 0.95));
    let blob = await encode(mime), outExt = ext;
    if (!blob || blob.type !== mime) { blob = await encode("image/png"); outExt = "png"; }   // e.g. Safari can't write WEBP
    return { blob, ext: outExt };
  }

  async function runJob(j) {
    if (j.status === "cancelled") return;
    j.status = "processing"; j.started = Date.now(); setJ(j, 0.01, "Starting"); current = j; cancelling = false;
    try {
      const out = j.media.kind === "photo" ? await runPhoto(j) : await runVideo(j);
      if (j.url) URL.revokeObjectURL(j.url);
      j.url = URL.createObjectURL(out.blob);
      const stem = j.media.name.replace(/\.[^.]+$/, "").slice(0, 80) || "ream";
      const ext = j.media.kind === "photo" ? out.ext : "mp4";
      j.filename = `${stem}_ream${j.mode === "preview" ? "_preview" : ""}.${ext}`;
      j.output = { width: j.r.width, height: j.r.height, size: out.blob.size, ext: "." + ext };
      if (j.media.kind === "video") Object.assign(j.output, { fps: j.r.fps, codec: out.codec });
      j.status = "done"; setJ(j, 1, "Done");
    } catch (e) {
      if (e instanceof Cancelled || cancelling) { j.status = "cancelled"; j.stage = "Cancelled"; }
      else { j.status = "error"; j.error = e.message || "Processing failed."; console.error(e); }
    } finally { current = null; cancelling = false; }
  }

  async function makeViewable(m) {                   // H.264 copy when the browser can't play the original codec
    const [w, h] = Math.min(m.meta.width, m.meta.height) > 720 ? outSize(m.meta.width, m.meta.height, 720) : [even(m.meta.width), even(m.meta.height)];
    const G = m.meta.gpu ? await gpu() : null;
    if (G) {
      try { const b = await serial(() => G.transcode(m.file, { width: w, height: h })); m.view_url = URL.createObjectURL(b); return; }
      catch (e) { console.warn("Graphics-chip preview copy failed; using FFmpeg.", e); }
    }
    await serial(async () => {
      await mount(m.file);
      await run(["-i", "/in/" + m.file.name, "-vf", `scale=${w}:${h},format=yuv420p`, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-an", "/work/view.mp4"]);
      m.view_url = URL.createObjectURL(await take("/work/view.mp4", "video/mp4"));
    });
  }

  // ------------------------------------------------------------------ API emulation for app.js
  async function api(path, { method = "GET", json = null, token = null } = {}) {
    const u = new URL(path, location.href), p = u.pathname;
    let mm;
    if (p === "/api/config") {
      return { plan: await planFor(token), plans: PLANS, preview_seconds: PREVIEW_SECONDS, max_video_mb: MAX_VIDEO_MB,
        max_photo_mb: MAX_PHOTO_MB, video_formats: VIDEO_EXT, photo_formats: PHOTO_EXT, premium_available: !!PREMIUM_URL, mode: "browser" };
    }
    if (p === "/api/premium/verify") {
      const code = String((json && json.code) || "");
      if (code.length > 64) throw new HttpError(403, "That code isn't valid.");
      const r = await premiumCall({ action: "verify", code });
      planOf.set(r.token, "premium"); return r;
    }
    if ((mm = /^\/api\/media\/([0-9a-f]{32})$/.exec(p))) {
      const m = MEDIA.get(mm[1]); if (!m) throw new HttpError(404, "Please choose the file again.");
      if (m.kind === "video" && !m._conv) { m.view_ready = false; m._conv = makeViewable(m).then(() => { m.view_ready = true; }, () => { m.view_error = true; }); }
      return { view_ready: m.view_ready, view_error: !!m.view_error };
    }
    if (p === "/api/estimate" || p === "/api/jobs") {
      const m = MEDIA.get(json && json.media_id); if (!m) throw new HttpError(404, "Please choose the file again.");
      const plan = await planFor(token), L = PLANS[plan];
      const [r, errs] = resolve(m.meta, (json && json.settings) || {}, L, m.kind);
      const onGpu = !!(await gpuFor(m, r)), onGpuPreview = r.codec === "h264" ? onGpu : !!(await gpuFor(m, { ...r, codec: "h264" }));
      if (p === "/api/estimate") {
        const out = { plan, errors: errs, width: r.width, height: r.height, capped: r.capped, cap: r.cap };
        if (m.kind === "video") Object.assign(out, { fps: r.fps, gpu: onGpu, eta_export: Math.round(3 + costSeconds(m.meta, r, m.meta.duration, onGpu)),
          eta_preview: Math.round(2 + costSeconds(m.meta, r, Math.min(PREVIEW_SECONDS, m.meta.duration), onGpuPreview) * 1.25),
          too_long: m.meta.duration > L.max_video_seconds + 0.5, max_seconds: L.max_video_seconds });
        else out.eta_export = Math.round(2 + (r.width * r.height) / 1e6 * 0.6 * SPEED);
        return out;
      }
      let mode = json.mode === "preview" ? "preview" : "export";
      if (m.kind === "photo") mode = "export";
      if (errs.length) throw new HttpError(errs.some((e) => /Premium/.test(e)) ? 403 : 400, errs.join(" "));
      if (m.kind === "video" && mode === "export" && m.meta.duration > L.max_video_seconds + 0.5)
        throw new HttpError(403, `In the browser your plan exports videos up to ${L.max_video_seconds} seconds. This video is ${Math.round(m.meta.duration)} seconds.` + (plan === "free" ? ` Premium allows up to ${PLANS.premium.max_video_seconds} seconds.` : ""));
      if (current || JOBS.size && [...JOBS.values()].some((x) => x.status === "queued")) throw new HttpError(409, "Another job is still running. Wait for it to finish or cancel it.");
      const est = m.kind === "video" ? costSeconds(m.meta, r, mode === "preview" ? Math.min(PREVIEW_SECONDS, m.meta.duration) : m.meta.duration, mode === "preview" ? onGpuPreview : onGpu) * (mode === "preview" ? 1.25 : 1) : 3;
      const j = { id: uid(), media: m, mode, r, preview_start: +json.preview_start || 0, status: "queued", progress: 0, stage: "Starting",
        error: null, estimate: est, created: Date.now() };
      JOBS.set(j.id, j); serial(() => runJob(j));
      return publicJob(j);
    }
    if ((mm = /^\/api\/jobs\/([0-9a-f]{32})(\/cancel)?$/.exec(p))) {
      const j = JOBS.get(mm[1]); if (!j) throw new HttpError(404, "Job not found.");
      if (mm[2]) {
        if (j.status === "queued") { j.status = "cancelled"; j.stage = "Cancelled"; }
        else if (j.status === "processing") {
          cancelling = true;
          if (j.abort) j.abort.abort();
          if (!j.gpu && ff) { const f = ff; ff = null; mounted = null; f.terminate(); }
        }
      }
      return publicJob(j);
    }
    throw new HttpError(404, "Not found.");
  }

  async function upload(file, onRing, onStage) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    const kind = VIDEO_EXT.includes(ext) ? "video" : PHOTO_EXT.includes(ext) ? "photo" : null;
    if (!kind) throw new HttpError(415, "This file type isn't supported.");
    const safe = new File([file], `source.${ext}`, { type: file.type });
    const id = uid();
    let meta;
    if (kind === "video") {
      onStage("Reading video");
      const G = await gpu();
      meta = G ? await G.probe(safe).catch(() => null) : null;
      if (!meta) {                                    // formats/codecs the graphics chip can't read: FFmpeg engine
        if (!ff) { onStage("Loading the enhancer · one-time download"); await engine((p) => onRing(p)); }
        onStage("Reading video");
        meta = await serial(() => probeVideo(safe));
      }
      onRing(1);
      if (meta.duration > 600) throw new HttpError(413, "Videos longer than 10 minutes aren't supported.");
      if (Math.max(meta.width, meta.height) > 4096) throw new HttpError(413, "Videos above 4K aren't supported in the browser.");
    } else {
      onStage("Reading photo"); onRing(1);
      meta = await probePhoto(file);
      engine().catch(() => {});                       // warm up while the visitor picks settings
    }
    const m = { id, kind, name: file.name, size: file.size, meta, file: safe, view_url: URL.createObjectURL(file), view_ready: true };
    m.thumb_url = m.view_url;
    for (const [k, old] of MEDIA) { if (k !== id) { URL.revokeObjectURL(old.view_url); MEDIA.delete(k); } }
    MEDIA.set(id, m);
    return m;
  }

  // start fetching the engine as soon as someone reaches for an upload button
  addEventListener("pointerdown", (e) => {
    const t = e.target.closest && e.target.closest("#pickVideo, #pickPhoto, #upload"); if (!t) return;
    if (t.id === "pickPhoto") engine().catch(() => {});
    else gpu().then((G) => { if (!G) engine().catch(() => {}); });
  }, { passive: true });

  window.ReamLocal = { api, upload };
})();
