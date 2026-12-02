/* Ream Enhancer front end. No premium codes live here: they are validated on a server (FastAPI or a Supabase
   Edge Function). In "browser" mode (static hosting) processing runs on the visitor's device via local.js. */
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const TOKEN_KEY = "ream_token";
  const store = {
    get() { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } },
    set(v) { try { v ? localStorage.setItem(TOKEN_KEY, v) : localStorage.removeItem(TOKEN_KEY); } catch {} },
  };

  const state = {
    config: null, plan: "free", token: store.get(), media: null, kind: null, job: null, poll: null, xhr: null,
    settings: { quality: "basic", fps: "original", interpolation: "smooth", resolution: "original",
      motion_blur: { enabled: false, mode: "basic", amount: 50 }, codec: "h264", max_quality: false },
  };

  // ---------------------------------------------------------------- helpers
  const fmtTime = (s) => { s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60); return m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`; };
  const clock = (s) => { s = Math.max(0, s || 0); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`; };
  const fmtSize = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1e3)) + " KB";
  const resLabel = (w, h) => { const s = Math.min(w, h); return s >= 4320 ? "8K" : s >= 2160 ? "4K" : s >= 1440 ? "1440p" : s >= 1080 ? "1080p" : s >= 720 ? "720p" : `${s}p`; };
  let toastT;
  function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("is-on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("is-on"), 4200); }
  function notice(msg) { const n = $("#notice"); if (!msg) { n.hidden = true; return; } n.textContent = msg; n.hidden = false; }
  // API origin: empty = same server; the GitHub Pages copy points this at the Hugging Face engine
  const API = ((document.querySelector('meta[name="ream-api"]') || {}).content || "").replace(/\/+$/, "");
  const U = (p) => (p && p.startsWith("/") ? API + p : p);
  const LOCAL = document.documentElement.dataset.mode === "browser" ? window.ReamLocal : null;
  async function api(path, opts = {}) {
    if (LOCAL) return LOCAL.api(path, { method: opts.method || "GET", json: opts.json || null, token: state.token });
    const headers = Object.assign({}, opts.headers || {});
    if (state.token) headers.Authorization = "Bearer " + state.token;
    if (opts.json) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
    let res;
    try { res = await fetch(U(path), { method: opts.method || "GET", headers, body: opts.body }); }
    catch { throw new Error("Can't reach the Ream Enhancer server. Check your connection and try again."); }
    let data = null; try { data = await res.json(); } catch {}
    if (!res.ok) { const e = new Error((data && data.detail) || `Request failed (${res.status})`); e.status = res.status; throw e; }
    return data;
  }

  // ---------------------------------------------------------------- logo mark with orbiting light
  async function buildMarks() {
    let L; try { L = await (await fetch("assets/logo.json")).json(); } catch { return; }
    const r = (L.rot * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    const p = (t) => [L.cx + L.rx * Math.cos(t) * c - L.ry * Math.sin(t) * s, L.cy + L.rx * Math.cos(t) * s + L.ry * Math.sin(t) * c];
    const [ax, ay] = p(Math.PI * 0.08), [bx, by] = p(Math.PI * 1.08);
    const ell = `M${ax} ${ay}A${L.rx} ${L.ry} ${L.rot} 1 1 ${bx} ${by}A${L.rx} ${L.ry} ${L.rot} 1 1 ${ax} ${ay}`;
    const svg = `<svg viewBox="${L.viewBox}" aria-hidden="true"><path class="mark__glyph" d="${L.path}"/>
      <path class="mark__orbit" d="${ell}" pathLength="1" stroke-width="${L.sw + 1}" stroke-dasharray="0.16 0.84"/></svg>`;
    $$("[data-mark]").forEach((m) => (m.innerHTML = svg));
  }

  // ---------------------------------------------------------------- intro + reveals
  function splitTitle() {
    const h = $("[data-split]"); let i = 0;
    h.innerHTML = h.textContent.trim().split(" ").map((w) =>
      `<span class="w">${[...w].map((ch) => `<span class="l"><span style="--i:${i++}">${ch}</span></span>`).join("")}</span>`).join(" ");
    h.setAttribute("aria-label", "Ream Enhancer");
  }
  function reveals() {
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("is-in"); io.unobserve(e.target); } }), { threshold: 0.12 });
    $$(".reveal").forEach((el) => io.observe(el));
    const nav = $("#nav");
    addEventListener("scroll", () => nav.classList.toggle("is-scrolled", scrollY > 8), { passive: true });
  }

  // ---------------------------------------------------------------- segmented controls
  function segValue(name) { return name === "blur_mode" ? state.settings.motion_blur.mode : state.settings[name]; }
  function setSeg(name, v) {
    if (name === "blur_mode") state.settings.motion_blur.mode = v;
    else state.settings[name] = isNaN(+v) || v === "" ? v : +v;
  }
  function placeThumb(seg) {
    const on = $("button.is-on", seg), th = $(".seg__thumb", seg);
    if (!on || !th) return;
    th.style.width = on.offsetWidth + "px"; th.style.height = on.offsetHeight + "px";
    th.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
  }
  function renderSegs() {
    $$(".seg").forEach((seg) => {
      const name = seg.dataset.setting, val = String(segValue(name));
      $$("button", seg).forEach((b) => b.classList.toggle("is-on", b.dataset.v === val));
      placeThumb(seg);
    });
  }
  function initSegs() {
    $$(".seg").forEach((seg) => {
      const th = document.createElement("span"); th.className = "seg__thumb"; seg.prepend(th);
      $$("button", seg).forEach((b) => {
        b.type = "button";
        if (b.hasAttribute("data-premium")) b.insertAdjacentHTML("beforeend", '<svg class="lock" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7V5a3.5 3.5 0 017 0v2"/><rect x="3" y="7" width="10" height="7" rx="2"/></svg>');
        b.addEventListener("click", () => {
          if (b.hasAttribute("data-premium") && state.plan !== "premium") return askPremium(b.textContent.trim());
          setSeg(seg.dataset.setting, b.dataset.v); renderSegs(); onSettings();
        });
      });
    });
    addEventListener("resize", () => $$(".seg").forEach(placeThumb));
  }

  function askPremium(what) {
    toast(`${what} is a Premium feature. Enter your access code to unlock it.`);
    const p = $("#premium"); p.scrollIntoView({ behavior: "smooth", block: "center" });
    p.classList.add("is-pulse"); setTimeout(() => p.classList.remove("is-pulse"), 1600);
    setTimeout(() => $("#codeInput").focus({ preventScroll: true }), 700);
  }

  // ---------------------------------------------------------------- plan
  function applyPlan(plan, exp) {
    state.plan = plan;
    const prem = plan === "premium";
    document.body.classList.toggle("is-premium", prem);
    const pill = $("#planPill"); pill.textContent = prem ? "Premium" : "Free"; pill.classList.toggle("is-premium", prem);
    $("#navUnlock").hidden = prem;
    $("#codeForm").hidden = prem; $("#premiumActive").hidden = !prem;
    $("#premiumTitle").textContent = prem ? "Everything unlocked." : "Unlock everything.";
    if (prem && exp) $("#premiumExp").textContent = "Active on this device until " + new Date(exp * 1000).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
    $$("[data-premium-check]").forEach((l) => { l.classList.toggle("is-locked", !prem); });
    if (!prem) {   // fall back to settings the free plan allows
      const s = state.settings;
      if (s.quality === "advanced") s.quality = "basic";
      if (+s.fps > 60) s.fps = 60;
      if (+s.resolution > 1080) s.resolution = 1080;
      if (s.motion_blur.mode === "advanced") s.motion_blur.mode = "basic";
      s.codec = "h264"; s.max_quality = false; $("#maxQuality").checked = false;
    }
    renderSegs(); onSettings();
  }

  function initPremium() {
    const form = $("#codeForm"), input = $("#codeInput"), msg = $("#codeMsg"), btn = $("#codeBtn");
    const say = (t) => { msg.textContent = t; msg.classList.toggle("is-on", !!t); };
    input.addEventListener("input", () => { form.classList.remove("is-error"); say(""); });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const code = input.value.trim();
      if (!code) { input.focus(); return; }
      btn.classList.add("is-busy"); btn.disabled = true;
      try {
        const r = await api("/api/premium/verify", { method: "POST", json: { code } });
        state.token = r.token; store.set(r.token); input.value = ""; say("");
        applyPlan("premium", r.expires); toast("Premium unlocked.");
      } catch (err) {
        form.classList.remove("is-error"); void form.offsetWidth; form.classList.add("is-error");
        say(err.message); input.select();
      } finally { btn.classList.remove("is-busy"); btn.disabled = false; }
    });
    $("#signOut").addEventListener("click", () => { state.token = null; store.set(null); applyPlan("free"); toast("Premium removed from this device."); });
    $("#maxQuality").addEventListener("change", (e) => {
      if (state.plan !== "premium") { e.target.checked = false; return askPremium("Maximum bitrate"); }
      state.settings.max_quality = e.target.checked; onSettings();
    });
  }

  // ---------------------------------------------------------------- upload
  function initUpload() {
    const card = $("#upload"), fv = $("#fileVideo"), fp = $("#filePhoto");
    $("#pickVideo").addEventListener("click", () => fv.click());
    $("#pickPhoto").addEventListener("click", () => fp.click());
    [fv, fp].forEach((inp) => inp.addEventListener("change", () => { if (inp.files[0]) startUpload(inp.files[0]); inp.value = ""; }));
    $("#replaceBtn").addEventListener("click", () => { resetMedia(); });
    $("#uploadCancel").addEventListener("click", () => { if (state.xhr) state.xhr.abort(); if (LOCAL) { state.uploadTok = null; resetMedia(); } });
    let depth = 0;
    card.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; card.classList.add("is-drag"); });
    card.addEventListener("dragover", (e) => e.preventDefault());
    card.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; card.classList.remove("is-drag"); } });
    card.addEventListener("drop", (e) => {
      e.preventDefault(); depth = 0; card.classList.remove("is-drag");
      const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) startUpload(f);
    });
    addEventListener("dragover", (e) => e.preventDefault()); addEventListener("drop", (e) => e.preventDefault());
  }

  function classify(file) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (state.config.video_formats.includes(ext)) return "video";
    if (state.config.photo_formats.includes(ext)) return "photo";
    return null;
  }

  function resetMedia() {
    stopPoll(); state.media = null; state.kind = null;
    $("#mediaStage").innerHTML = ""; $("#mediaReady").hidden = true; $("#uploadBusy").hidden = true; $("#uploadIdle").hidden = false;
    $("#settings").classList.add("is-disabled"); $("#settingsHint").textContent = "Upload a video or photo to begin.";
    $("#result").hidden = true; $("#progress").hidden = true; notice(""); $("#summary").innerHTML = "";
  }

  function startUpload(file) {
    notice("");
    const kind = classify(file);
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (!kind) {
      const special = { heic: "HEIC photos aren't supported yet. Export the photo as JPG or PNG and try again.", heif: "HEIF photos aren't supported yet. Export as JPG or PNG.", gif: "GIFs aren't supported. Use MP4 for video or PNG for stills." };
      return notice(special[ext] || `“.${ext}” files aren't supported. Videos: MP4, MOV, M4V, WEBM, MKV, AVI. Photos: JPG, PNG, WEBP.`);
    }
    const max = (kind === "video" ? state.config.max_video_mb : state.config.max_photo_mb) * 1024 * 1024;
    if (file.size > max) return notice(`This ${kind} is ${fmtSize(file.size)}. The limit is ${fmtSize(max)}.`);
    $("#uploadIdle").hidden = true; $("#mediaReady").hidden = true; $("#uploadBusy").hidden = false;
    $("#result").hidden = true; $("#progress").hidden = true;
    $("#uploadName").textContent = file.name; $("#uploadStage").textContent = LOCAL ? "Opening file" : "Uploading";
    setRing(0);
    if (LOCAL) {                                      // nothing is uploaded: the file stays on this device
      const tok = state.uploadTok = {};
      LOCAL.upload(file, setRing, (t) => { $("#uploadStage").textContent = t; })
        .then((m) => { if (state.uploadTok === tok) mediaReady(m, file); })
        .catch((e) => { if (state.uploadTok === tok) { resetMedia(); notice(e.message); } });
      return;
    }
    const xhr = new XMLHttpRequest(); state.xhr = xhr;
    xhr.open("POST", U("/api/upload?filename=") + encodeURIComponent(file.name));
    if (state.token) xhr.setRequestHeader("Authorization", "Bearer " + state.token);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) setRing(e.loaded / e.total); };
    xhr.upload.onload = () => { setRing(1); $("#uploadStage").textContent = kind === "video" ? "Analysing video" : "Analysing photo"; };
    xhr.onload = () => {
      state.xhr = null;
      let data = null; try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data) return mediaReady(data, file);
      resetMedia(); notice((data && data.detail) || `Upload failed (${xhr.status}).`);
    };
    xhr.onerror = () => { state.xhr = null; resetMedia(); notice("The upload failed. Check your connection and try again."); };
    xhr.onabort = () => { state.xhr = null; resetMedia(); };
    xhr.send(file);
  }
  function setRing(p) {
    $("#ringBar").style.strokeDashoffset = String(326.73 * (1 - p));
    $("#ringNum").textContent = Math.round(p * 100) + "%";
  }

  function mediaReady(m, file) {
    state.media = m; state.kind = m.kind;
    $("#uploadBusy").hidden = true; $("#mediaReady").hidden = false;
    const st = $("#mediaStage"); st.innerHTML = "";
    const mm = m.meta; st.style.aspectRatio = `${mm.width} / ${mm.height}`;
    if (m.kind === "video") {
      const v = document.createElement("video");
      v.controls = true; v.playsInline = true; v.preload = "metadata"; v.id = "srcVideo";
      const local = URL.createObjectURL(file);
      v.src = local;
      v.addEventListener("error", () => serverView(v, m), { once: true });
      st.append(v);
    } else {
      const img = new Image(); img.alt = "Uploaded photo"; img.src = URL.createObjectURL(file);
      img.onerror = () => { img.src = U(m.view_url); };
      st.append(img);
    }
    const chips = [`<span class="chip"><strong>${m.kind === "video" ? "Video" : "Photo"}</strong></span>`,
      `<span class="chip">${mm.width}×${mm.height}</span>`];
    if (m.kind === "video") chips.push(`<span class="chip">${+mm.fps.toFixed(2)} fps</span>`, `<span class="chip">${clock(mm.duration)}</span>`);
    chips.push(`<span class="chip">${fmtSize(m.size)}</span>`);
    $("#mediaMeta").innerHTML = chips.join("");
    $$("[data-video-only]").forEach((el) => el.classList.toggle("is-closed", m.kind !== "video"));
    $$("[data-photo-only]").forEach((el) => el.hidden = m.kind !== "photo");
    $("#previewBtn").hidden = m.kind !== "video";
    if (m.kind === "photo" && +state.settings.resolution === 4320 && state.plan !== "premium") state.settings.resolution = "original";
    if (m.kind === "video" && +state.settings.resolution === 4320) state.settings.resolution = 2160;
    $("#settings").classList.remove("is-disabled");
    $("#settingsHint").textContent = m.kind === "video" ? "Choose how your video should be enhanced." : "Choose how your photo should be enhanced.";
    requestAnimationFrame(() => { renderSegs(); onSettings(); });
    setTimeout(() => $("#settings").scrollIntoView({ behavior: "smooth", block: "start" }), 450);
  }

  async function serverView(v, m) {   // browser can't play the original codec (e.g. HEVC): use the server's H.264 copy
    const st = $("#mediaStage"); const note = document.createElement("span"); note.className = "stage-note";
    note.textContent = "Preparing a playable preview…"; st.append(note);
    for (let i = 0; i < 400; i++) {
      try { const info = await api(`/api/media/${m.id}`); if (info.view_ready) break; if (info.view_error) { note.textContent = "Preview unavailable in this browser — you can still enhance the file."; return; } } catch { return; }
      await new Promise((r) => setTimeout(r, 1500));
    }
    note.remove(); v.src = U(m.view_url);
  }

  // ---------------------------------------------------------------- settings + estimate
  function initSettings() {
    const on = $("#blurOn"), amt = $("#blurAmount");
    on.addEventListener("change", () => { state.settings.motion_blur.enabled = on.checked; onSettings(); });
    amt.addEventListener("input", () => { state.settings.motion_blur.amount = +amt.value; onSettings(true); });
    $("#exportBtn").addEventListener("click", () => submit("export"));
    $("#previewBtn").addEventListener("click", () => submit("preview"));
    $("#pCancel").addEventListener("click", cancelJob);
  }
  let estT;
  function onSettings(light) {
    const s = state.settings, mb = s.motion_blur;
    const amt = $("#blurAmount"); amt.value = mb.amount; amt.style.setProperty("--p", mb.amount + "%");
    $("#blurOut").textContent = mb.amount + "%";
    $("#blurOn").checked = mb.enabled;
    $("#blurControls").classList.toggle("is-off", !mb.enabled);
    $("#blurHint").textContent = mb.mode === "advanced"
      ? "Advanced renders extra in-between frames and averages them like a real camera shutter."
      : "Basic blends neighbouring frames for a softer sense of motion.";
    $("#qualityHint").textContent = { off: "No enhancement — resolution and frame-rate changes only.",
      basic: "Light denoise, adaptive sharpening and colour balance.",
      advanced: "Stronger denoise, detail recovery, debanding and richer colour." }[s.quality];
    clearTimeout(estT); estT = setTimeout(estimate, light ? 350 : 120);
  }
  async function estimate() {
    if (!state.media) return;
    const sum = $("#summary");
    try {
      const r = await api("/api/estimate", { method: "POST", json: { media_id: state.media.id, mode: "export", settings: state.settings } });
      let h = `Output <strong>${r.width}×${r.height}</strong>`;
      if (state.kind === "video") {
        h += ` · <strong>${+(+r.fps).toFixed(2)} fps</strong> · export about <strong>${fmtTime(r.eta_export)}</strong> · 3-second preview about <strong>${fmtTime(Math.max(3, r.eta_preview))}</strong>`;
      }
      const cap = r.cap || 1080, premSec = ((state.config.plans || {}).premium || {}).max_video_seconds || 300;
      const premLen = premSec >= 120 ? `${premSec / 60} minutes` : `${premSec} seconds`;
      if (r.capped) h += `<span class="warn">Your ${state.kind} is larger than ${cap}p; your plan exports at ${cap}p.${state.plan === "free" ? " Premium allows higher resolutions." : ""}</span>`;
      if (r.too_long) h += `<span class="warn">This video is ${clock(state.media.meta.duration)} long. Your plan exports up to ${r.max_seconds} seconds${state.plan === "free" ? ` — Premium allows up to ${premLen}` : ""}. You can still preview it.</span>`;
      if (r.errors && r.errors.length) h += `<span class="warn">${r.errors.join(" ")}</span>`;
      sum.innerHTML = h;
      $("#exportBtn").disabled = !!(r.too_long || (r.errors && r.errors.length));
    } catch (e) {
      sum.innerHTML = `<span class="warn">${e.message}</span>`;
      if (e.status === 404) resetMedia();
    }
  }

  // ---------------------------------------------------------------- jobs
  function previewStart() { const v = $("#srcVideo"); return v && isFinite(v.currentTime) ? v.currentTime : 0; }
  async function submit(mode) {
    if (!state.media) return;
    notice("");
    const btn = mode === "preview" ? $("#previewBtn") : $("#exportBtn");
    btn.classList.add("is-busy");
    try {
      const v = $("#srcVideo"); if (v) v.pause();
      const job = await api("/api/jobs", { method: "POST", json: { media_id: state.media.id, mode, settings: state.settings, preview_start: previewStart() } });
      state.job = job; showProgress(job);
      $("#progress").scrollIntoView({ behavior: "smooth", block: "center" });
      poll(job.id);
    } catch (e) {
      notice(e.message);
      if (e.status === 403 && /Premium/.test(e.message)) askPremium("That setting");
    } finally { btn.classList.remove("is-busy"); }
  }
  function stopPoll() { clearTimeout(state.poll); state.poll = null; }
  function poll(id) {
    stopPoll();
    const tick = async () => {
      let j; try { j = await api(`/api/jobs/${id}`); } catch (e) { state.poll = setTimeout(tick, 2000); return; }
      showProgress(j);
      if (j.status === "done") return showResult(j);
      if (j.status === "error") { $("#progress").hidden = true; return notice(j.error || "Processing failed."); }
      if (j.status === "cancelled") { $("#progress").hidden = true; return toast("Cancelled."); }
      state.poll = setTimeout(tick, 700);
    };
    tick();
  }
  function showProgress(j) {
    const p = $("#progress"); p.hidden = false; $("#result").hidden = true;
    const pct = Math.round(j.progress * 100);
    $("#pStage").textContent = j.status === "queued" ? (j.position > 1 ? `In queue · position ${j.position}` : "Starting") : j.stage;
    $("#pPct").textContent = pct + "%";
    $("#pBar").style.transform = `scaleX(${Math.max(0.005, j.progress)})`;
    $("#pEta").textContent = j.eta != null && j.status !== "done" ? `About ${fmtTime(j.eta)} remaining` : "";
  }
  async function cancelJob() {
    if (!state.job) return;
    try { await api(`/api/jobs/${state.job.id}/cancel`, { method: "POST" }); } catch {}
  }

  // ---------------------------------------------------------------- result / compare
  function showResult(j) {
    stopPoll(); $("#progress").hidden = true;
    const r = $("#result"); r.hidden = false;
    const o = j.output, preview = j.mode === "preview";
    $("#rTitle").textContent = preview ? "Preview" : "Enhanced";
    let meta = `${o.width}×${o.height} · ${resLabel(o.width, o.height)}`;
    if (j.kind === "video") meta += ` · ${+(+o.fps).toFixed(2)} fps · ${o.codec === "hevc" ? "HEVC" : "H.264"}`;
    meta += ` · ${fmtSize(o.size)}`;
    $("#rMeta").textContent = meta;
    const dl = $("#rDownload"); dl.href = U(j.download_url);
    if (j.filename) dl.download = j.filename; else dl.setAttribute("download", "");
    dl.textContent = preview ? "Download preview" : "Download";
    $("#rNote").textContent = preview
      ? "This is a 3-second preview from the point you paused the video. Adjust settings and preview again, or export the full video."
      : (j.kind === "video" ? "Both sides play in sync. The original is muted." : "Click a photo to zoom in on detail.");
    const A = $("#paneA"), B = $("#paneB");
    A.innerHTML = ""; B.innerHTML = "";
    const ar = `${o.width} / ${o.height}`; A.style.aspectRatio = ar; B.style.aspectRatio = ar;
    if (j.kind === "photo") {
      const a = new Image(), b = new Image();
      a.src = U(state.media.view_url); b.src = /^blob:/.test(j.result_url) ? j.result_url : U(j.result_url) + "?t=" + Date.now(); a.alt = "Original"; b.alt = "Enhanced";
      A.append(a); B.append(b);
      [A, B].forEach((pane) => pane.onclick = (e) => {
        const zoom = !A.classList.contains("is-zoom");
        const rect = pane.getBoundingClientRect(); const ox = ((e.clientX - rect.left) / rect.width) * 100, oy = ((e.clientY - rect.top) / rect.height) * 100;
        [A, B].forEach((p) => { p.classList.toggle("is-zoom", zoom); $("img", p).style.transformOrigin = `${ox}% ${oy}%`; });
      });
      $("#transport").hidden = true;
    } else {
      const a = document.createElement("video"), b = document.createElement("video");
      a.src = U(j.original_url); b.src = U(j.result_url);
      [a, b].forEach((v) => { v.playsInline = true; v.preload = "auto"; v.loop = true; });
      a.muted = true; b.muted = preview;
      b.addEventListener("error", () => { $("#rNote").textContent = "Your browser can't play this file inline (HEVC isn't supported in every browser). Download it to watch."; });
      A.append(a); B.append(b);
      syncPlayers(a, b);
      $("#transport").hidden = false;
    }
    setTimeout(() => r.scrollIntoView({ behavior: "smooth", block: "start" }), 120);
  }

  function syncPlayers(a, b) {
    const play = $("#playBtn"), scrub = $("#scrub"), lbl = $("#timeLbl");
    let dragging = false;
    const dur = () => Math.min(a.duration || Infinity, b.duration || Infinity);
    play.classList.remove("is-playing");
    play.onclick = async () => {
      if (b.paused) { try { a.currentTime = b.currentTime; await Promise.all([a.play(), b.play()]); play.classList.add("is-playing"); } catch {} }
      else { a.pause(); b.pause(); play.classList.remove("is-playing"); }
    };
    b.ontimeupdate = () => {
      if (Math.abs(a.currentTime - b.currentTime) > 0.08) a.currentTime = b.currentTime;
      const d = dur(); if (!dragging && isFinite(d)) { scrub.value = String(Math.round((b.currentTime / d) * 1000)); scrub.style.setProperty("--p", (b.currentTime / d) * 100 + "%"); }
      lbl.textContent = `${clock(b.currentTime)} / ${clock(isFinite(d) ? Math.round(d) : 0)}`;
    };
    b.onloadedmetadata = b.ontimeupdate;
    scrub.oninput = () => { dragging = true; const d = dur(); if (!isFinite(d)) return; const t = (scrub.value / 1000) * d; a.currentTime = t; b.currentTime = t; scrub.style.setProperty("--p", scrub.value / 10 + "%"); };
    scrub.onchange = () => { dragging = false; };
  }

  // ---------------------------------------------------------------- boot
  async function boot() {
    splitTitle(); initSegs(); initUpload(); initSettings(); initPremium(); reveals();
    buildMarks();
    try { state.config = await api("/api/config"); }
    catch (e) { state.config = { video_formats: ["mp4", "mov", "m4v", "webm", "mkv", "avi"], photo_formats: ["jpg", "jpeg", "png", "webp"], max_video_mb: 500, max_photo_mb: 50, plan: "free" }; toast(e.message); }
    if (state.token && state.config.plan !== "premium") { state.token = null; store.set(null); }
    let exp = null;
    if (state.token) { try { exp = JSON.parse(atob(state.token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))).exp; } catch {} }
    applyPlan(state.config.plan || "free", exp);
    const minShow = 900 - performance.now();
    setTimeout(() => {
      document.body.classList.remove("is-loading");
      requestAnimationFrame(() => { document.body.classList.add("is-ready"); renderSegs(); });
    }, Math.max(150, minShow));
  }
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", boot) : boot();
})();
