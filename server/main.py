"""Ream Enhancer HTTP API + static site."""
import json, re, shutil, threading, time, uuid
from pathlib import Path
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from .config import (DATA, WEB, MAX_VIDEO_MB, MAX_PHOTO_MB, VIDEO_EXT, PHOTO_EXT, KNOWN_UNSUPPORTED, PLANS,
                     PREVIEW_SECONDS, ALLOWED_ORIGINS, premium_codes)
from . import auth, video, photo, jobs

app = FastAPI(title="Ream Enhancer", docs_url=None, redoc_url=None)
MEDIA = DATA / "media"
MEDIA.mkdir(parents=True, exist_ok=True)
_media: dict[str, dict] = {}
ID = re.compile(r"^[0-9a-f]{32}$")


def plan_of(req: Request) -> str:
    h = req.headers.get("authorization", "")
    return auth.plan_from_token(h[7:] if h.lower().startswith("bearer ") else None)


def err(status, msg):
    raise HTTPException(status_code=status, detail=msg)


@app.get("/api/config")
def config(req: Request):
    return dict(plan=plan_of(req), plans=PLANS, preview_seconds=PREVIEW_SECONDS,
                max_video_mb=MAX_VIDEO_MB, max_photo_mb=MAX_PHOTO_MB,
                video_formats=sorted(e[1:] for e in VIDEO_EXT), photo_formats=sorted(e[1:] for e in PHOTO_EXT),
                premium_available=bool(premium_codes()))


class CodeIn(BaseModel):
    code: str


@app.post("/api/premium/verify")
def verify(body: CodeIn, req: Request):
    ip = req.client.host if req.client else "?"
    if auth.rate_limited(ip):
        err(429, "Too many attempts. Please wait a few minutes and try again.")
    time.sleep(0.35)                                        # slow down guessing
    if len(body.code) > 64 or not auth.check_code(body.code):
        err(403, "That code isn't valid.")
    token, exp = auth.issue_token()
    return dict(ok=True, token=token, expires=exp, plan="premium")


@app.post("/api/upload")
async def upload(req: Request, filename: str):
    name = Path(filename).name[:180] or "upload"
    ext = Path(name).suffix.lower()
    if ext in KNOWN_UNSUPPORTED: err(415, KNOWN_UNSUPPORTED[ext])
    if ext in VIDEO_EXT: kind, limit = "video", MAX_VIDEO_MB
    elif ext in PHOTO_EXT: kind, limit = "photo", MAX_PHOTO_MB
    else: err(415, f"“{ext or name}” files aren't supported. Videos: MP4, MOV, M4V, WEBM, MKV, AVI. Photos: JPG, PNG, WEBP.")
    cl = int(req.headers.get("content-length") or 0)
    if cl > limit * 1024 * 1024: err(413, f"{kind.title()}s can be up to {limit} MB.")
    mid = uuid.uuid4().hex
    d = MEDIA / mid; d.mkdir(parents=True)
    src = d / f"source{ext}"
    size = 0
    try:
        with open(src, "wb") as f:
            async for chunk in req.stream():
                size += len(chunk)
                if size > limit * 1024 * 1024: raise HTTPException(413, f"{kind.title()}s can be up to {limit} MB.")
                f.write(chunk)
        if size == 0: err(400, "The file is empty.")
        if kind == "video":
            meta = video.probe(src)
            if meta["duration"] > 600: err(413, "Videos longer than 10 minutes aren't supported.")
            if max(meta["width"], meta["height"]) > 4096 * 2: err(413, "Videos above 8K aren't supported.")
            video.thumbnail(src, d / "thumb.jpg", meta)
            view = f"/api/media/{mid}/view"
            info = dict(id=mid, kind=kind, name=name, size=size, meta=meta, path=str(src), view_url=view,
                        thumb_url=f"/api/media/{mid}/thumb", view_ready=meta["browser_playable"])
            if not meta["browser_playable"]:
                def conv():
                    try: video.make_browser_copy(src, d / "view.mp4", meta); info["view_ready"] = True
                    except Exception: info["view_error"] = True
                threading.Thread(target=conv, daemon=True).start()
        else:
            meta = photo.probe(src)
            info = dict(id=mid, kind=kind, name=name, size=size, meta=meta, path=str(src),
                        view_url=f"/api/media/{mid}/view", thumb_url=f"/api/media/{mid}/view", view_ready=True)
    except HTTPException:
        shutil.rmtree(d, ignore_errors=True); raise
    except (video.ProcessingError, photo.PhotoError) as e:
        shutil.rmtree(d, ignore_errors=True); err(422, str(e))
    _media[mid] = info
    return public_media(info)


def public_media(m):
    return {k: v for k, v in m.items() if k != "path"}


def get_media(mid):
    if not ID.match(mid) or mid not in _media or not Path(_media[mid]["path"]).exists():
        err(404, "This upload has expired. Please upload it again.")
    return _media[mid]


@app.get("/api/media/{mid}")
def media_info(mid: str):
    return public_media(get_media(mid))


@app.get("/api/media/{mid}/view")
def media_view(mid: str):
    m = get_media(mid); d = Path(m["path"]).parent
    if m["kind"] == "video" and not m["meta"]["browser_playable"]:
        p = d / "view.mp4"
        if not p.exists(): err(425, "Preparing a playable copy…")
        return FileResponse(p, media_type="video/mp4")
    return FileResponse(m["path"])


@app.get("/api/media/{mid}/thumb")
def media_thumb(mid: str):
    m = get_media(mid); p = Path(m["path"]).parent / "thumb.jpg"
    if not p.exists(): err(404, "No thumbnail")
    return FileResponse(p, media_type="image/jpeg")


class JobIn(BaseModel):
    media_id: str
    mode: str = "export"
    settings: dict = {}
    preview_start: float = 0.0


@app.post("/api/estimate")
def estimate(body: JobIn, req: Request):
    m = get_media(body.media_id); plan = plan_of(req)
    r, errs = video.resolve(m["meta"], body.settings, PLANS[plan], m["kind"])
    cap = PLANS[plan]["max_short_side_photo" if m["kind"] == "photo" else "max_short_side_video"]
    out = dict(plan=plan, errors=errs, width=r["width"], height=r["height"], capped=r.get("capped", False), cap=cap)
    if m["kind"] == "video":
        cf = video.cost_factor(m["meta"], r)
        from .config import CPU
        par = min(CPU, max(1, int(m["meta"]["duration"] // 2)))
        out["eta_export"] = round(4 + cf * m["meta"]["duration"] / max(1, par * 0.85))
        out["eta_preview"] = round(2 + cf * min(PREVIEW_SECONDS, m["meta"]["duration"]))
        out["fps"] = r["fps"]
        lim = PLANS[plan]["max_video_seconds"]
        out["too_long"] = m["meta"]["duration"] > lim
        out["max_seconds"] = lim
    return out


@app.post("/api/jobs")
def create_job(body: JobIn, req: Request):
    m = get_media(body.media_id); plan = plan_of(req)
    if body.mode not in ("preview", "export"): err(400, "Unknown mode.")
    if m["kind"] == "photo" and body.mode == "preview": body.mode = "export"
    r, errs = video.resolve(m["meta"], body.settings, PLANS[plan], m["kind"])
    if errs: err(403 if any("Premium" in e for e in errs) else 400, " ".join(errs))
    eta = None
    if m["kind"] == "video":
        lim = PLANS[plan]["max_video_seconds"]
        if body.mode == "export" and m["meta"]["duration"] > lim + 0.5:
            err(403, f"Your plan exports videos up to {lim} seconds. This video is {m['meta']['duration']:.0f} seconds."
                     + (" Unlock Premium for up to 5 minutes." if plan == "free" else ""))
        cf = video.cost_factor(m["meta"], r)
        eta = cf * (PREVIEW_SECONDS if body.mode == "preview" else m["meta"]["duration"] / 3.4)
    active = [j for j in jobs.JOBS.values() if j.status in ("queued", "processing")]
    if len(active) > 40: err(503, "The enhancer is very busy right now. Please try again in a few minutes.")
    j = jobs.Job(m, body.mode, r, plan, body.preview_start, eta)
    jobs.submit(j)
    return j.public()


def get_job(jid):
    if not ID.match(jid) or jid not in jobs.JOBS: err(404, "Job not found or expired.")
    return jobs.JOBS[jid]


@app.get("/api/jobs/{jid}")
def job_status(jid: str):
    return get_job(jid).public()


@app.post("/api/jobs/{jid}/cancel")
def job_cancel(jid: str):
    j = get_job(jid); jobs.cancel(j); return j.public()


@app.get("/api/jobs/{jid}/result")
def job_result(jid: str, download: int = 0):
    j = get_job(jid)
    if j.status != "done" or not j.output or not Path(j.output).exists(): err(404, "Result not available.")
    stem = Path(j.media["name"]).stem[:80]
    fname = f"{stem}_ream{'_preview' if j.mode == 'preview' else ''}{Path(j.output).suffix}"
    return FileResponse(j.output, filename=fname if download else None,
                        content_disposition_type="attachment" if download else "inline")


@app.get("/api/jobs/{jid}/original")
def job_original(jid: str):
    j = get_job(jid)
    if not j.original or not Path(j.original).exists(): err(404, "Not available.")
    return FileResponse(j.original, media_type="video/mp4")


@app.get("/healthz")
def health():
    return dict(ok=True)


@app.middleware("http")
async def headers(req: Request, call_next):
    resp = await call_next(req)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Referrer-Policy"] = "same-origin"
    if req.url.path.startswith("/api/"): resp.headers["Cache-Control"] = "no-store"
    return resp


app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS, allow_methods=["GET", "POST"],
                   allow_headers=["Authorization", "Content-Type"], max_age=3600)
app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
