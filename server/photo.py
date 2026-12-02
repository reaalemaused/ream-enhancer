"""Real photo enhancement with OpenCV: denoise, Lanczos upscale, local contrast, sharpening, colour."""
from pathlib import Path
import numpy as np, cv2
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 120_000_000


class PhotoError(Exception): pass


def probe(path: Path) -> dict:
    try:
        with Image.open(path) as im:
            fmt = (im.format or "").upper()
            im = ImageOps.exif_transpose(im)
            w, h = im.size
    except Exception:
        raise PhotoError("This file couldn't be read as a photo.")
    if fmt not in ("JPEG", "PNG", "WEBP"):
        raise PhotoError(f"{fmt or 'This'} images aren't supported. Use JPG, PNG or WEBP.")
    if w * h > 60_000_000: raise PhotoError("Photos larger than 60 megapixels aren't supported.")
    return dict(width=w, height=h, format=fmt)


def _load(path):
    im = ImageOps.exif_transpose(Image.open(path))
    alpha = None
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        im = im.convert("RGBA"); a = np.array(im); alpha = a[..., 3]; rgb = a[..., :3]
    else:
        rgb = np.array(im.convert("RGB"))
    return rgb, alpha


def enhance(src: Path, dst: Path, meta: dict, r: dict, set_progress):
    rgb, alpha = _load(src)
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    q = r["quality"]; W, H = r["width"], r["height"]
    up = W > meta["width"]
    set_progress(0.1, "Reducing noise" if q != "off" else "Resizing")
    if q == "basic":
        bgr = cv2.fastNlMeansDenoisingColored(bgr, None, 2, 2, 5, 15) if bgr.shape[0] * bgr.shape[1] <= 16e6 else cv2.bilateralFilter(bgr, 5, 12, 5)
    elif q == "advanced":
        bgr = cv2.fastNlMeansDenoisingColored(bgr, None, 4, 4, 7, 21)
    set_progress(0.4, "Upscaling" if up else "Resizing")
    if (W, H) != (meta["width"], meta["height"]):
        bgr = cv2.resize(bgr, (W, H), interpolation=cv2.INTER_LANCZOS4 if up else cv2.INTER_AREA)
        if alpha is not None: alpha = cv2.resize(alpha, (W, H), interpolation=cv2.INTER_LANCZOS4 if up else cv2.INTER_AREA)
    if q != "off":
        set_progress(0.6, "Recovering detail")
        lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
        L = lab[..., 0]
        clahe = cv2.createCLAHE(clipLimit=1.3 if q == "basic" else 1.9, tileGridSize=(8, 8))
        mix = 0.45 if q == "basic" else 0.6
        lab[..., 0] = cv2.addWeighted(clahe.apply(L), mix, L, 1 - mix, 0)
        bgr = cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)
        if q == "advanced":
            det = cv2.detailEnhance(bgr, sigma_s=8, sigma_r=0.12)
            bgr = cv2.addWeighted(det, 0.35, bgr, 0.65, 0)
        set_progress(0.8, "Sharpening")
        f = max(1.0, W / meta["width"])
        sigma = 0.8 * f
        amount = (0.45 if q == "basic" else 0.8)
        blur = cv2.GaussianBlur(bgr, (0, 0), sigma)
        diff = bgr.astype(np.int16) - blur.astype(np.int16)
        mask = (np.abs(diff).max(axis=2, keepdims=True) > 2)          # don't sharpen flat noise
        bgr = np.clip(bgr + amount * diff * mask, 0, 255).astype(np.uint8)
        hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV).astype(np.float32)
        hsv[..., 1] = np.clip(hsv[..., 1] * (1.05 if q == "basic" else 1.1), 0, 255)
        bgr = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2BGR)
    set_progress(0.92, "Saving")
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    im = Image.fromarray(rgb) if alpha is None else Image.fromarray(np.dstack([rgb, alpha]), "RGBA")
    fmt = meta["format"]
    if fmt == "JPEG":
        im.convert("RGB").save(dst, "JPEG", quality=95, subsampling=0, optimize=True)
    elif fmt == "WEBP":
        im.save(dst, "WEBP", quality=95, method=5)
    else:
        im.save(dst, "PNG", optimize=False, compress_level=6)
    return dst
