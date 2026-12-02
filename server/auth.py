"""Premium access: codes are checked server-side only; a signed, expiring token is returned to the browser."""
import base64, hashlib, hmac, json, time, threading
from .config import premium_codes, secret_key

TOKEN_DAYS = 30
_attempts: dict[str, list[float]] = {}
_lock = threading.Lock()
MAX_ATTEMPTS, WINDOW = 8, 600


def rate_limited(ip: str) -> bool:
    now = time.time()
    with _lock:
        a = [t for t in _attempts.get(ip, []) if now - t < WINDOW]
        _attempts[ip] = a
        if len(a) >= MAX_ATTEMPTS: return True
        a.append(now)
        return False


def check_code(code: str) -> bool:
    code = (code or "").strip().upper().encode()
    ok = False
    for c in premium_codes():          # constant-time compare against every code
        ok |= hmac.compare_digest(hashlib.sha256(code).digest(), hashlib.sha256(c.strip().upper().encode()).digest())
    return ok


def _sign(payload: bytes) -> str:
    return base64.urlsafe_b64encode(hmac.new(secret_key(), payload, hashlib.sha256).digest()).decode().rstrip("=")


def issue_token() -> tuple[str, int]:
    exp = int(time.time()) + TOKEN_DAYS * 86400
    p = base64.urlsafe_b64encode(json.dumps({"plan": "premium", "exp": exp}).encode()).decode().rstrip("=")
    return f"{p}.{_sign(p.encode())}", exp


def plan_from_token(token: str | None) -> str:
    if not token or "." not in token: return "free"
    p, sig = token.rsplit(".", 1)
    if not hmac.compare_digest(sig, _sign(p.encode())): return "free"
    try:
        data = json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
    except Exception:
        return "free"
    return "premium" if data.get("plan") == "premium" and data.get("exp", 0) > time.time() else "free"
