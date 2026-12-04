// Render single frames at given times: node tools/snap.mjs out_dir t1 t2 ...   (or "beats" / "halfbeats")
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import path from "node:path";
import fs from "node:fs";
const [, , outDir, ...args] = process.argv;
fs.mkdirSync(outDir, { recursive: true });
let times = args;
if (args[0] === "beats") times = Array.from({ length: 72 }, (_, i) => (i * 0.5).toFixed(2));
if (args[0] === "halfbeats") times = Array.from({ length: 144 }, (_, i) => (i * 0.25).toFixed(2));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1440 }, deviceScaleFactor: 1 });
const errors = [];
page.on("pageerror", e => errors.push(String(e)));
page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
await page.goto("file://" + path.resolve("ad.html"));
await page.evaluate(() => window.ready);
for (const t of times) {
  await page.evaluate(t => window.seek(+t), t);
  await page.screenshot({ path: path.join(outDir, `t${String(t).padStart(6, "0")}.png`) });
}
if (errors.length) console.log("ERRORS:\n" + errors.join("\n"));
await browser.close();
