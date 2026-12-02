"""In-process job queue with two lanes (quick previews/photos vs. full video exports)."""
import itertools, json, queue, shutil, threading, time, traceback, uuid
from pathlib import Path
from .config import DATA, TTL_HOURS
from . import video, photo

JOBS: dict[str, "Job"] = {}
_lock = threading.Lock()
_seq = itertools.count()


class Job:
    def __init__(self, media, mode, resolved, plan, preview_start, eta):
        self.id = uuid.uuid4().hex
        self.media = media; self.mode = mode; self.r = resolved; self.plan = plan
        self.preview_start = preview_start
        self.status = "queued"; self.progress = 0.0; self.stage = "Waiting in queue"
        self.error = None; self.output = None; self.original = None
        self.created = time.time(); self.started = None; self.finished = None
        self.estimate = eta; self.cancelled = False; self.runner = None
        self.dir = DATA / "jobs" / self.id

    def set(self, progress=None, stage=None):
        if progress is not None: self.progress = max(self.progress, min(1.0, progress))
        if stage is not None: self.stage = stage

    def public(self):
        eta = None
        if self.status == "processing" and self.started and self.progress > 0.04:
            el = time.time() - self.started
            eta = max(0, el / self.progress - el)
        elif self.status in ("queued", "processing"):
            eta = self.estimate
        d = dict(id=self.id, status=self.status, progress=round(self.progress, 4), stage=self.stage,
                 eta=None if eta is None else round(eta), error=self.error, mode=self.mode, kind=self.media["kind"],
                 position=queue_position(self) if self.status == "queued" else 0)
        if self.status == "done":
            d["result_url"] = f"/api/jobs/{self.id}/result"
            d["download_url"] = f"/api/jobs/{self.id}/result?download=1"
            d["original_url"] = f"/api/jobs/{self.id}/original" if self.original else self.media["view_url"]
            d["output"] = self.output_meta
        return d


class Lane:
    def __init__(self, name):
        self.q = queue.PriorityQueue(); self.name = name; self.waiting = []
        threading.Thread(target=self.loop, daemon=True, name=f"lane-{name}").start()

    def put(self, job):
        pr = 0 if job.plan == "premium" else 1              # premium jobs are processed first
        self.waiting.append(job)
        self.q.put((pr, next(_seq), job))

    def loop(self):
        while True:
            _, _, job = self.q.get()
            if job in self.waiting: self.waiting.remove(job)
            if job.cancelled: continue
            run(job)


def queue_position(job):
    for lane in LANES.values():
        if job in lane.waiting:
            ordered = sorted(lane.waiting, key=lambda j: (0 if j.plan == "premium" else 1, j.created))
            return ordered.index(job) + 1
    return 0


def run(job: Job):
    job.status = "processing"; job.started = time.time(); job.set(0.01, "Starting")
    job.dir.mkdir(parents=True, exist_ok=True)
    m = job.media; src = Path(m["path"])
    try:
        if m["kind"] == "photo":
            ext = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp"}[m["meta"]["format"]]
            out = job.dir / f"enhanced{ext}"
            photo.enhance(src, out, m["meta"], job.r, lambda p, s: job.set(p, s))
            job.output_meta = dict(width=job.r["width"], height=job.r["height"], size=out.stat().st_size, ext=ext)
        else:
            ps = job.preview_start if job.mode == "preview" else None
            out = video.process_video(job, src, m["meta"], job.r, job.dir, preview_start=ps)
            if job.mode == "preview": job.original = job.dir / "original.mp4"
            job.output_meta = dict(width=job.r["width"], height=job.r["height"], fps=job.r["fps"],
                                   size=out.stat().st_size, ext=".mp4", codec=job.r["codec"])
        job.output = out
        job.status = "done"; job.set(1.0, "Done")
    except (video.Cancelled,):
        job.status = "cancelled"; job.stage = "Cancelled"
    except (video.ProcessingError, photo.PhotoError) as e:
        job.status = "error"; job.error = str(e)
    except Exception as e:
        traceback.print_exc()
        job.status = "error"; job.error = "Something went wrong while processing. Please try different settings."
    finally:
        job.finished = time.time()
        if job.status != "done": shutil.rmtree(job.dir, ignore_errors=True)


LANES = {"quick": Lane("quick"), "export": Lane("export")}


def submit(job: Job):
    with _lock: JOBS[job.id] = job
    lane = "export" if (job.media["kind"] == "video" and job.mode == "export") else "quick"
    LANES[lane].put(job)
    return job


def cancel(job: Job):
    job.cancelled = True
    if job.runner: job.runner.kill()
    if job.status == "queued": job.status = "cancelled"; job.stage = "Cancelled"


def janitor():
    """Delete uploads and results older than TTL_HOURS."""
    while True:
        cutoff = time.time() - TTL_HOURS * 3600
        for sub in ("media", "jobs"):
            base = DATA / sub
            if not base.exists(): continue
            for d in base.iterdir():
                try:
                    if d.is_dir() and d.stat().st_mtime < cutoff: shutil.rmtree(d, ignore_errors=True)
                except FileNotFoundError: pass
        with _lock:
            for k in [k for k, j in JOBS.items() if j.created < cutoff]: JOBS.pop(k, None)
        time.sleep(600)


threading.Thread(target=janitor, daemon=True, name="janitor").start()
