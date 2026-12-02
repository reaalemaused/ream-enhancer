"""Runtime configuration and plan limits. Everything here is enforced on the server."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("REAM_DATA", ROOT / "data")).resolve()
WEB = ROOT / "web"

MAX_VIDEO_MB = int(os.environ.get("REAM_MAX_VIDEO_MB", "500"))
MAX_PHOTO_MB = int(os.environ.get("REAM_MAX_PHOTO_MB", "50"))
TTL_HOURS = float(os.environ.get("REAM_TTL_HOURS", "2"))          # uploads + results are deleted after this
def _cpus():
    """CPU count that respects container limits (os.cpu_count() reports the whole host)."""
    try:
        q, per = open("/sys/fs/cgroup/cpu.max").read().split()
        if q != "max": return max(1, round(int(q) / int(per)))
    except Exception: pass
    try: return len(os.sched_getaffinity(0))
    except Exception: return os.cpu_count() or 2


CPU = max(1, int(os.environ.get("REAM_CPUS") or _cpus()))
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get(
    "REAM_ALLOWED_ORIGINS", "https://reaalemaused.github.io").split(",") if o.strip()]
PREVIEW_SECONDS = 3.0

VIDEO_EXT = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"}
PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp"}
KNOWN_UNSUPPORTED = {
    ".heic": "HEIC photos aren't supported yet. Export the photo as JPG or PNG and try again.",
    ".heif": "HEIF photos aren't supported yet. Export the photo as JPG or PNG and try again.",
    ".gif": "GIFs aren't supported. Convert to MP4 (video) or PNG (photo).",
    ".tif": "TIFF isn't supported. Use JPG, PNG or WEBP.", ".tiff": "TIFF isn't supported. Use JPG, PNG or WEBP.",
    ".raw": "RAW camera files aren't supported. Export as JPG or PNG.", ".dng": "RAW camera files aren't supported. Export as JPG or PNG.",
}

PLANS = {
    "free": {
        "max_fps": 60, "max_short_side_video": 1080, "max_short_side_photo": 1080,
        "quality": ["off", "basic"], "blur_modes": ["basic"], "codecs": ["h264"],
        "max_video_seconds": 60, "max_quality_bitrate": False,
    },
    "premium": {
        "max_fps": 120, "max_short_side_video": 2160, "max_short_side_photo": 4320,
        "quality": ["off", "basic", "advanced"], "blur_modes": ["basic", "advanced"], "codecs": ["h264", "hevc"],
        "max_video_seconds": 300, "max_quality_bitrate": True,
    },
}
FPS_CHOICES = ["original", 24, 30, 60, 90, 120]
RES_CHOICES = ["original", 720, 1080, 1440, 2160, 4320]


def premium_codes():
    """Codes come from REAM_PREMIUM_CODES (comma separated) or a codes file. Never sent to the browser."""
    codes = [c.strip() for c in os.environ.get("REAM_PREMIUM_CODES", "").split(",") if c.strip()]
    f = os.environ.get("REAM_PREMIUM_CODES_FILE")
    if f and Path(f).exists():
        codes += [l.strip() for l in Path(f).read_text().splitlines() if l.strip() and not l.startswith("#")]
    return codes


def secret_key() -> bytes:
    s = os.environ.get("REAM_SECRET")
    if s: return s.encode()
    p = DATA / ".secret"
    if not p.exists():
        DATA.mkdir(parents=True, exist_ok=True)
        p.write_bytes(os.urandom(32).hex().encode())
        p.chmod(0o600)
    return p.read_bytes()
