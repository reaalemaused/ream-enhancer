/* Ream Enhancer — graphics-chip (GPU) video engine.
   Decodes and encodes with the device's video hardware (WebCodecs, through Mediabunny) and does the
   enhancement, scaling, frame blending and motion blur in WebGL2 shaders. It mirrors the FFmpeg filter
   chain in local.js (buildFilters); Smooth motion interpolation still runs in the FFmpeg engine. */
import {
  Input, ALL_FORMATS, BlobSource, Output, Mp4OutputFormat, BufferTarget, Conversion, VideoSample,
  QUALITY_HIGH, QUALITY_VERY_HIGH, canEncodeVideo,
} from "./vendor/mediabunny/mediabunny.min.mjs";

export class Unsupported extends Error {}

// ------------------------------------------------------------------ capability checks
let glOK = null;
export function available() {
  if (glOK !== null) return glOK;
  try {
    glOK = typeof VideoEncoder === "function" && typeof VideoDecoder === "function" && typeof VideoFrame === "function" &&
      typeof OffscreenCanvas === "function" && !!new OffscreenCanvas(4, 4).getContext("webgl2");
  } catch { glOK = false; }
  return glOK;
}
const encCache = new Map();
export function canEncode(codec, width, height) {
  const k = `${codec} ${width}x${height}`;
  if (!encCache.has(k)) encCache.set(k, canEncodeVideo(codec === "hevc" ? "hevc" : "avc", { width, height }).catch(() => false));
  return encCache.get(k);
}

// ------------------------------------------------------------------ probing
export async function probe(file) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt || !(await vt.canDecode())) return null;
    const duration = await input.computeDuration();
    const stats = await vt.computePacketStats(240);
    let fps = stats.averagePacketRate;
    if (!(fps >= 1 && fps <= 240)) fps = 30;
    const audio = await input.getPrimaryAudioTrack();
    const width = vt.displayWidth, height = vt.displayHeight;
    if (!(width && height && duration > 0)) return null;
    return { width, height, fps: Math.round(fps * 1000) / 1000, duration: Math.round(duration * 1000) / 1000,
      codec: vt.codec || "", has_audio: !!audio, browser_playable: true, gpu: true };
  } catch { return null; }
  finally { input.dispose(); }
}

// ------------------------------------------------------------------ WebGL2 shaders
const VS = `#version 300 es
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
out vec4 o;
`;
// Rotate the decoded frame upright, then a light spatial (3x3 bilateral) + temporal denoise, like hqdn3d.
const FS_PREP = HEAD + `
uniform sampler2D uRaw, uPrev; uniform ivec2 uRawSize, uDisp; uniform int uRot;
uniform float uSig, uTsig; uniform bool uDenoise, uHasPrev;
vec3 raw(ivec2 d) {
  d = clamp(d, ivec2(0), uDisp - 1); ivec2 c = d; int W = uRawSize.x, H = uRawSize.y;
  if (uRot == 90) c = ivec2(d.y, H - 1 - d.x); else if (uRot == 180) c = ivec2(W - 1 - d.x, H - 1 - d.y);
  else if (uRot == 270) c = ivec2(W - 1 - d.y, d.x);
  return texelFetch(uRaw, clamp(c, ivec2(0), uRawSize - 1), 0).rgb;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy); vec3 c = raw(p);
  if (!uDenoise) { o = vec4(c, 1.0); return; }
  vec3 acc = vec3(0.0); float ws = 0.0; float k2 = 0.5 / (uSig * uSig);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec3 s = raw(p + ivec2(x, y)); vec3 d = s - c;
    float w = exp(-dot(d, d) * k2) * ((x == 0 && y == 0) ? 1.0 : ((x == 0 || y == 0) ? 0.6 : 0.36));
    acc += s * w; ws += w;
  }
  vec3 r = acc / ws;
  if (uHasPrev) { vec3 pv = texelFetch(uPrev, p, 0).rgb; vec3 d = pv - r; r = mix(r, pv, 0.5 * exp(-dot(d, d) * 0.5 / (uTsig * uTsig))); }
  o = vec4(r, 1.0);
}`;
// Separable Lanczos-3 resampling (one axis per pass), widened when shrinking so it doesn't alias.
const FS_RESAMPLE = HEAD + `
uniform sampler2D uT; uniform ivec2 uSrc; uniform float uRatio; uniform int uAxis;
float lz(float x) { x = abs(x); if (x < 1e-5) return 1.0; if (x >= 3.0) return 0.0; float px = 3.14159265 * x; return 3.0 * sin(px) * sin(px / 3.0) / (px * px); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float pos = (float(uAxis == 0 ? p.x : p.y) + 0.5) * uRatio - 0.5;
  float sc = max(uRatio, 1.0); int r = int(ceil(3.0 * sc)); int base = int(floor(pos));
  vec3 acc = vec3(0.0); float ws = 0.0;
  for (int i = 0; i < 160; i++) {
    int k = i - r; if (k > r) break;
    int q = base + k; float w = lz((float(q) - pos) / sc);
    ivec2 c = uAxis == 0 ? ivec2(clamp(q, 0, uSrc.x - 1), p.y) : ivec2(p.x, clamp(q, 0, uSrc.y - 1));
    acc += texelFetch(uT, c, 0).rgb * w; ws += w;
  }
  o = vec4(clamp(acc / ws, 0.0, 1.0), 1.0);
}`;
// Weighted sum of up to 8 frames: frame blending (Fast interpolation) and motion blur (like framerate + tmix).
const FS_MIX = HEAD + `
uniform sampler2D uF0, uF1, uF2, uF3, uF4, uF5, uF6, uF7; uniform float uW[8]; uniform int uN;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 a = uW[0] * texelFetch(uF0, p, 0).rgb;
  if (uN > 1) a += uW[1] * texelFetch(uF1, p, 0).rgb; if (uN > 2) a += uW[2] * texelFetch(uF2, p, 0).rgb;
  if (uN > 3) a += uW[3] * texelFetch(uF3, p, 0).rgb; if (uN > 4) a += uW[4] * texelFetch(uF4, p, 0).rgb;
  if (uN > 5) a += uW[5] * texelFetch(uF5, p, 0).rgb; if (uN > 6) a += uW[6] * texelFetch(uF6, p, 0).rgb;
  if (uN > 7) a += uW[7] * texelFetch(uF7, p, 0).rgb;
  o = vec4(a, 1.0);
}`;
// Contrast-adaptive sharpening (as FFmpeg's cas), luma unsharp mask, vibrance and contrast/saturation (eq).
const FS_FINISH = HEAD + `
uniform sampler2D uT; uniform ivec2 uSize; uniform int uQ;
uniform float uCas, uUnsharp, uVib, uCon, uSat;
const vec3 LW = vec3(0.2126, 0.7152, 0.0722);
vec3 at(ivec2 q) { return texelFetch(uT, clamp(q, ivec2(0), uSize - 1), 0).rgb; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy); p.y = uSize.y - 1 - p.y;          // canvas rows run bottom-up
  vec3 e = at(p);
  if (uQ == 0) { o = vec4(e, 1.0); return; }
  vec3 a = at(p + ivec2(-1, -1)), b = at(p + ivec2(0, -1)), c = at(p + ivec2(1, -1)), d = at(p + ivec2(-1, 0));
  vec3 f = at(p + ivec2(1, 0)), g = at(p + ivec2(-1, 1)), h = at(p + ivec2(0, 1)), i = at(p + ivec2(1, 1));
  vec3 mn = min(min(min(d, e), min(f, b)), h); mn += min(mn, min(min(a, c), min(g, i)));
  vec3 mx = max(max(max(d, e), max(f, b)), h); mx += max(mx, max(max(a, c), max(g, i)));
  vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  vec3 w = -amp / mix(16.0, 4.01, uCas);
  vec3 col = clamp(((b + d + f + h) * w + e) / (1.0 + 4.0 * w), 0.0, 1.0);
  if (uUnsharp > 0.0) {
    float bl = 0.0; float k[5] = float[5](1.0, 4.0, 6.0, 4.0, 1.0);
    for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) bl += k[x + 2] * k[y + 2] * dot(at(p + ivec2(x, y)), LW);
    col += uUnsharp * (dot(e, LW) - bl / 256.0);
  }
  if (uVib != 0.0) {
    float l = dot(col, LW); float s = max(max(col.r, col.g), col.b) - min(min(col.r, col.g), col.b);
    col = mix(vec3(l), col, clamp(1.0 + uVib * (1.0 - s), 0.0, 2.0));
  }
  float Y = dot(col, LW), cb = (col.b - Y) / 1.8556, cr = (col.r - Y) / 1.5748;
  Y = (Y - 0.5) * uCon + 0.5; cb *= uSat; cr *= uSat;
  float R = Y + 1.5748 * cr, B = Y + 1.8556 * cb, G = (Y - 0.2126 * R - 0.0722 * B) / 0.7152;
  o = vec4(clamp(vec3(R, G, B), 0.0, 1.0), 1.0);
}`;
// 32x18 luma thumbnail for scene-cut detection (Fast blend doesn't blend across cuts, like framerate's scene=).
const FS_THUMB = HEAD + `
uniform sampler2D uT; uniform ivec2 uSrc;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy); vec2 cell = vec2(uSrc) / vec2(32.0, 18.0); float s = 0.0;
  for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++)
    s += dot(texelFetch(uT, clamp(ivec2((vec2(p) + (vec2(x, y) + 0.5) / 4.0) * cell), ivec2(0), uSrc - 1), 0).rgb, vec3(0.2126, 0.7152, 0.0722));
  o = vec4(s / 16.0, 0.0, 0.0, 1.0);
}`;

const QUALITY = {   // same strengths as the FFmpeg chain in local.js
  off: { denoise: false, q: 0 },
  basic: { denoise: true, sig: 1.2, tsig: 3, q: 1, cas: 0.35, unsharp: 0, vib: 0, con: 1.02, sat: 1.05 },
  advanced: { denoise: true, sig: 2.0, tsig: 5, q: 2, cas: 0.6, unsharp: 0.35, vib: 0.12, con: 1.035, sat: 1.03 },
};

class Pipeline {
  constructor(meta, r, endTime) {
    this.r = r; this.meta = meta; this.endRel = endTime; this.Q = QUALITY[r.quality] || QUALITY.basic;
    this.W = r.width; this.H = r.height; this.tf = r.fps; this.src = meta.fps;
    this.canvas = new OffscreenCanvas(this.W, this.H);
    const gl = this.gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Unsupported("WebGL2 is unavailable.");
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.prog = { prep: this.program(FS_PREP), res: this.program(FS_RESAMPLE), mix: this.program(FS_MIX), fin: this.program(FS_FINISH), thumb: this.program(FS_THUMB) };
    this.fbo = gl.createFramebuffer(); this.pool = new Map(); this.frames = []; this.k = 0; this.t0 = null; this.raw = gl.createTexture();
    this.plan();
  }
  program(fs) {
    const gl = this.gl, p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Unsupported("Shader: " + gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Unsupported("Shader link: " + gl.getProgramInfoLog(p));
    const loc = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, ""); loc[name] = gl.getUniformLocation(p, name); }
    return { p, loc };
  }
  // How each output frame is built from source frames: a list of [time offset, weight] taps, sampled
  // either by blending the two nearest source frames ("blend") or by taking the latest one ("nearest").
  plan() {
    const r = this.r, src = this.src, tf = this.tf, amt = r.blur_amount;
    let mode = "nearest", taps = [[0, 1]];
    if (r.blur && r.blur_mode === "advanced") {
      const n = tf <= 60 ? 4 : 2, sub = tf * n, K = Math.max(2, Math.min(2 * n, Math.round(1 + amt * (2 * n - 1))));
      mode = src < sub - 0.5 ? "blend" : "nearest"; taps = Array.from({ length: K }, (_, i) => [-i / sub, 1 / K]);
    } else {
      if (tf > src + 0.5) mode = "blend";
      else if (tf < src - 0.5 && r.blur) { const N = Math.max(2, Math.round((src / tf) * Math.max(amt, 0.1))); taps = Array.from({ length: N }, (_, i) => [-i / src, 1 / N]); }
      if (r.blur && !(tf < src - 0.5)) { const w = 0.15 + 0.85 * amt, s = 1 + 2 * w; taps = [[0, w / s], [-1 / tf, 1 / s], [-2 / tf, w / s]]; }
    }
    this.mode = mode; this.taps = taps; this.back = Math.max(...taps.map(([o]) => -o)) + 2 / src;
  }
  tex(w, h) {
    const key = w + "x" + h, list = this.pool.get(key);
    if (list && list.length) return list.pop();
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    t.w = w; t.h = h; return t;
  }
  free(t) { if (!t) return; const key = t.w + "x" + t.h; if (!this.pool.has(key)) this.pool.set(key, []); this.pool.get(key).push(t); }
  draw(prog, target, w, h, uni, texs) {
    const gl = this.gl; gl.useProgram(prog.p);
    if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0); }
    else gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    let unit = 0;
    for (const [name, t] of Object.entries(texs || {})) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); gl.uniform1i(prog.loc[name], unit++); }
    for (const [name, v] of Object.entries(uni || {})) {
      const l = prog.loc[name]; if (l == null) continue;
      if (Array.isArray(v)) { if (v.int) gl.uniform2i(l, v[0], v[1]); else gl.uniform1fv(l, v); }
      else if (typeof v === "boolean") gl.uniform1i(l, v ? 1 : 0);
      else if (Number.isInteger(v) && /^u(Rot|Axis|N|Q)$/.test(name)) gl.uniform1i(l, v);
      else gl.uniform1f(l, v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  resample(t, w, h) {            // two passes; returns a new texture of w x h
    const tmp = this.tex(w, t.h), out = this.tex(w, h), iv = (a, b) => Object.assign([a, b], { int: true });
    this.draw(this.prog.res, tmp, w, t.h, { uSrc: iv(t.w, t.h), uRatio: t.w / w, uAxis: 0 }, { uT: t });
    this.draw(this.prog.res, out, w, h, { uSrc: iv(w, t.h), uRatio: t.h / h, uAxis: 1 }, { uT: tmp });
    this.free(tmp); return out;
  }
  ingest(sample) {
    const gl = this.gl, rot = ((sample.rotation || 0) % 360 + 360) % 360;
    const vf = sample.toVideoFrame();
    const rw = vf.displayWidth, rh = vf.displayHeight;
    gl.bindTexture(gl.TEXTURE_2D, this.raw);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, vf);
    vf.close();
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const [dw, dh] = rot % 180 === 90 ? [rh, rw] : [rw, rh];
    const iv = (a, b) => Object.assign([a, b], { int: true });
    const den = this.tex(dw, dh), prev = this.lastDen && this.lastDen.w === dw && this.lastDen.h === dh ? this.lastDen : null;
    this.draw(this.prog.prep, den, dw, dh, { uRawSize: iv(rw, rh), uDisp: iv(dw, dh), uRot: rot, uSig: (this.Q.sig || 1) * 0.012,
      uTsig: (this.Q.tsig || 1) * 0.01, uDenoise: !!this.Q.denoise, uHasPrev: !!prev }, { uRaw: this.raw, uPrev: prev || this.raw });
    if (this.lastDen && !this.frames.some((f) => f.tex === this.lastDen)) this.free(this.lastDen);
    this.lastDen = den;
    this.up = Math.min(this.W, this.H) > Math.min(dw, dh);
    const tex = (dw !== this.W || dh !== this.H) && !this.up ? this.resample(den, this.W, this.H) : den;
    const f = { t: sample.timestamp, tex, cut: false };
    if (this.mode === "blend") {
      const th = this.tex(32, 18); this.draw(this.prog.thumb, th, 32, 18, { uSrc: iv(tex.w, tex.h) }, { uT: tex });
      const px = new Uint8Array(32 * 18 * 4); gl.readPixels(0, 0, 32, 18, gl.RGBA, gl.UNSIGNED_BYTE, px); this.free(th);
      const lum = new Uint8Array(32 * 18); for (let i = 0; i < lum.length; i++) lum[i] = px[i * 4];
      const last = this.frames[this.frames.length - 1];
      if (last && last.lum) { let s = 0; for (let i = 0; i < lum.length; i++) s += Math.abs(lum[i] - last.lum[i]); f.cut = (s / lum.length) * (100 / 255) > 8; }
      f.lum = lum;
    }
    this.frames.push(f);
  }
  // [frame, weight] pairs that make up the source picture at time t
  at(t) {
    const F = this.frames; let a = 0;
    for (let i = F.length - 1; i >= 0; i--) if (F[i].t <= t + 1e-6) { a = i; break; }
    const b = F[a + 1];
    if (this.mode !== "blend" || !b || F[a].t > t) return [[F[a], 1]];
    const frac = (t - F[a].t) / Math.max(1e-6, b.t - F[a].t);
    if (frac < 1e-3) return [[F[a], 1]];
    if (b.cut) return [[frac < 0.5 ? F[a] : b, 1]];
    return [[F[a], 1 - frac], [b, frac]];
  }
  renderAt(t) {
    const weights = new Map();
    for (const [off, w] of this.taps) for (const [f, fw] of this.at(Math.max(this.t0, t + off))) weights.set(f, (weights.get(f) || 0) + w * fw);
    let list = [...weights].filter(([, w]) => w > 1e-4).sort((x, y) => y[1] - x[1]).slice(0, 8);
    const sum = list.reduce((s, [, w]) => s + w, 0); list = list.map(([f, w]) => [f, w / sum]);
    let img = list[0][0].tex, owned = false;
    if (list.length > 1) {
      const out = this.tex(img.w, img.h), texs = {}, W8 = new Array(8).fill(0);
      list.forEach(([f, w], i) => { texs["uF" + i] = f.tex; W8[i] = w; });
      for (let i = list.length; i < 8; i++) texs["uF" + i] = list[0][0].tex;
      this.draw(this.prog.mix, out, img.w, img.h, { uW: W8, uN: list.length }, texs); img = out; owned = true;
    }
    if (img.w !== this.W || img.h !== this.H) { const s = this.resample(img, this.W, this.H); if (owned) this.free(img); img = s; owned = true; }
    const Q = this.Q, iv = (a, b) => Object.assign([a, b], { int: true });
    this.draw(this.prog.fin, null, this.W, this.H, { uSize: iv(this.W, this.H), uQ: Q.q, uCas: Q.cas || 0, uUnsharp: Q.unsharp || 0,
      uVib: Q.vib || 0, uCon: Q.con || 1, uSat: Q.sat || 1 }, { uT: img });
    if (owned) this.free(img);
    const vf = new VideoFrame(this.canvas, { timestamp: Math.round(t * 1e6), duration: Math.round(1e6 / this.tf) });
    return new VideoSample(vf, { timestamp: t, duration: 1 / this.tf });
  }
  push(sample) {
    const t = sample.timestamp;
    if (this.t0 == null) { this.t0 = t; this.end = t + this.endRel; }
    this.ingest(sample);
    const last = t + (sample.duration || 1 / this.src) >= this.end - 0.5 / this.src;
    const out = [];
    for (;;) {
      const tk = this.t0 + this.k / this.tf;
      if (tk >= this.end - 1e-6 || (!last && tk >= t - 1e-6)) break;
      out.push(this.renderAt(tk)); this.k++;
    }
    const keep = this.t0 + this.k / this.tf - this.back;          // drop frames no future output can need
    while (this.frames.length > 2 && this.frames[1].t < keep) { const f = this.frames.shift(); if (f.tex !== this.lastDen) this.free(f.tex); }
    return out;
  }
  dispose() {
    const gl = this.gl;
    for (const list of this.pool.values()) for (const t of list) gl.deleteTexture(t);
    for (const f of this.frames) gl.deleteTexture(f.tex);
    if (this.lastDen) gl.deleteTexture(this.lastDen);
    gl.deleteTexture(this.raw); gl.deleteFramebuffer(this.fbo);
    const lose = gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext();
  }
}

// ------------------------------------------------------------------ jobs
async function convert(file, opts, { onProgress, signal } = {}) {
  const make = async (audio) => {
    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    const conv = await Conversion.init({ input, output, trim: opts.trim, video: opts.video, audio });
    return { input, output, conv };
  };
  let job = await make(opts.audio);
  const dropped = (type) => job.conv.discardedTracks.some((d) => d.track.type === type);
  if (opts.audio && !opts.audio.discard && dropped("audio")) {    // e.g. no AAC encoder: keep the audio in any MP4 codec
    job.input.dispose(); job = await make({});
  }
  const { input, output, conv } = job;
  try {
    if (!conv.isValid || dropped("video")) throw new Unsupported("This device can't encode the video in this format.");
    if (onProgress) conv.onProgress = (p) => onProgress(Math.max(0, Math.min(1, p)));
    const stop = () => conv.cancel().catch(() => {});
    if (signal) { if (signal.aborted) stop(); signal.addEventListener("abort", stop, { once: true }); }
    await conv.execute();
    return new Blob([output.target.buffer], { type: "video/mp4" });
  } finally { input.dispose(); }
}

/** Enhance a video (or a [start, end) part of it) on the graphics chip. */
export async function enhance(file, meta, r, { start = 0, end = null, audio = true, onProgress, signal } = {}) {
  const span = (end ?? meta.duration) - start;
  let pipe = null, err = null;
  try {
    return await convert(file, {
      trim: end != null || start > 0 ? { start, end: end ?? meta.duration } : undefined,
      video: { forceTranscode: true, codec: r.codec === "hevc" ? "hevc" : "avc", quality: r.max_bitrate ? QUALITY_VERY_HIGH : QUALITY_HIGH,
        allowTransformationMetadata: false, processedWidth: r.width, processedHeight: r.height,
        process: (s) => { try { pipe = pipe || new Pipeline(meta, r, span); return pipe.push(s); } catch (e) { err = e; throw e; } } },
      audio: audio ? { codec: "aac" } : { discard: true },
    }, { onProgress, signal });
  } catch (e) { throw err || e; }
  finally { if (pipe) pipe.dispose(); }
}

/** Plain H.264 copy (for the before/after comparison and for browsers that can't play the original). */
export function transcode(file, { start = 0, end = null, width, height, signal } = {}) {
  return convert(file, {
    trim: end != null || start > 0 ? { start, end } : undefined,
    video: { forceTranscode: true, codec: "avc", quality: QUALITY_HIGH, allowTransformationMetadata: false, ...(width ? { width, height, fit: "fill" } : {}) },
    audio: { discard: true },
  }, { signal });
}
