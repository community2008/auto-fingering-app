import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
const page = await (await browser.newContext({ viewport: { width: 768, height: 1100 } })).newPage();
const errs = [];
page.on("pageerror", e => errs.push(e.message));
page.on("console", m => { if (m.type() === "error") errs.push(m.text()); });
await page.addInitScript(() => {
  window.__snd = 0;
  const orig = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...a) { window.__snd++; return orig.apply(this, a); };
});
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle", timeout: 60000 });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2500);
await page.locator('[data-testid="explain-mode-toggle"]').click();
await page.waitForTimeout(250);
const centers = await page.evaluate(() => [...document.querySelectorAll('[data-testid="osmd-canvas-surface"] svg .vf-notehead')].map(n => { const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }).filter(p => p.y > 162 && p.y < 247));
console.log("visible noteheads:", centers.length, "top band count");
let opened = false;
for (const p of centers.slice(0, 8)) {
  await page.mouse.click(p.x, p.y);
  await page.waitForTimeout(280);
  if (await page.locator('[data-testid="symbol-card"]').count()) { opened = true; break; }
}
console.log("explain card opened in single-line viewport:", opened);
const playBtn = page.locator('[data-testid="note-explain-popover"] .sym-play').first();
if (await playBtn.count()) {
  await page.evaluate(() => { window.__snd = 0; });
  await playBtn.click();
  await page.waitForTimeout(1700);
  console.log("preview sound nodes:", await page.evaluate(() => window.__snd), "pressed:", await playBtn.getAttribute("aria-pressed"));
}
console.log("errors:", errs.slice(0, 3));
await browser.close();
