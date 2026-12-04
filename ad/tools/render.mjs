// Render the ad: 60 fps, 4 subframes per frame blended with ffmpeg tmix (motion blur).
// node tools/render.mjs <out.mp4> [workers=3] [fromSec=0] [toSec=36]
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");
const [, , out = "out/video.mp4", workersArg = "3", fromArg = "0", toArg = "36"] = process.argv;
const FPS = 60, SUB = 4, SHUTTER = 0.75, WORKERS = +workersArg;
const f0 = Math.round(+fromArg * FPS), f1 = Math.round(+toArg * FPS);
const tmp = path.resolve(path.dirname(out), "segments");
fs.mkdirSync(tmp, { recursive: true });
const browser = await chromium.launch();
const per = Math.ceil((f1 - f0) / WORKERS);
let done = 0; const total = f1 - f0; const t0 = Date.now();
async function worker(w) {
  const a = f0 + w * per, b = Math.min(f1, a + per);
  if (a >= b) return null;
  const seg = path.join(tmp, `seg${w}.mp4`);
  const ff = spawn("ffmpeg", ["-v", "error", "-y", "-f", "image2pipe", "-framerate", String(FPS * SUB), "-c:v", "png", "-i", "-",
    "-vf", `tmix=frames=${SUB},select='eq(mod(n\\,${SUB})\\,${SUB - 1})',setpts=N/${FPS}/TB`, "-r", String(FPS),
    "-c:v", "libx264", "-preset", "medium", "-crf", "10", "-pix_fmt", "yuv420p", seg], { stdio: ["pipe", "inherit", "inherit"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1440 }, deviceScaleFactor: 1 });
  page.on("pageerror", e => console.error("pageerror", e));
  await page.goto("file://" + path.resolve("ad.html"));
  await page.evaluate(() => window.ready);
  let lastKey = null, lastBuf = null;
  const write = buf => new Promise(r => ff.stdin.write(buf) ? r() : ff.stdin.once("drain", r));
  for (let f = a; f < b; f++) {
    for (let k = 0; k < SUB; k++) {
      const t = f / FPS + (k - (SUB - 1) / 2) * (SHUTTER / FPS / SUB);
      const key = await page.evaluate(([t, tf]) => window.seek(t, tf), [t, f / FPS]);
      if (key !== lastKey) { lastBuf = await page.screenshot({ type: "png" }); lastKey = key; }
      await write(lastBuf);
    }
    done++;
    if (done % 120 === 0) console.log(`${done}/${total} frames, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  ff.stdin.end();
  await new Promise(r => ff.on("close", r));
  await page.close();
  return seg;
}
const segs = (await Promise.all(Array.from({ length: WORKERS }, (_, w) => worker(w)))).filter(Boolean);
await browser.close();
const list = path.join(tmp, "list.txt");
fs.writeFileSync(list, segs.map(s => `file '${s}'`).join("\n"));
await new Promise(r => spawn("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", out], { stdio: "inherit" }).on("close", r));
console.log("wrote", out, ((Date.now() - t0) / 1000).toFixed(0) + " s");
