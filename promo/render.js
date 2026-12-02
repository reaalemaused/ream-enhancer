// Renders scene.html frame by frame.
//   node render.js stills 1.5 4 6.5 ...   -> build/still_<t>.jpg
//   node render.js video [fps]            -> build/video.mp4 (silent, 30 s)
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const path = require("path");

const DUR = 30;
(async () => {
  const [mode, ...args] = process.argv.slice(2);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => console.error("PAGE ERROR:", e.message));
  await page.goto("file://" + path.join(__dirname, "scene.html"));
  await page.evaluate(() => window.ready);
  const stage = await page.$("#stage");

  if (mode === "stills") {
    for (const t of args) {
      await page.evaluate((t) => window.renderFrame(t), +t);
      await stage.screenshot({ path: path.join(__dirname, "build", `still_${t}.jpg`), type: "jpeg", quality: 85 });
    }
  } else {
    const fps = +(args[0] || 60), n = Math.round(DUR * fps);
    const ff = spawn("ffmpeg", ["-v", "error", "-y", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-",
      "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      path.join(__dirname, "build", "video.mp4")], { stdio: ["pipe", "inherit", "inherit"] });
    const t0 = Date.now();
    for (let i = 0; i < n; i++) {
      await page.evaluate((t) => window.renderFrame(t), i / fps);
      const buf = await stage.screenshot({ type: "jpeg", quality: 94 });
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
      if (i % 120 === 0) console.log(`frame ${i}/${n}  ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
    ff.stdin.end();
    await new Promise((r) => ff.on("close", r));
  }
  await browser.close();
})();
