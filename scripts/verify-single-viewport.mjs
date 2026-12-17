import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 768, height: 1100 }, deviceScaleFactor: 1 });
await ctx.addInitScript(() => { try { localStorage.clear(); } catch {} });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errs.push("console: " + m.text()); });
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle", timeout: 60000 });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2600);
const read = () => page.evaluate(() => {
  const viewer = document.querySelector('[data-testid="score-viewer"]');
  const scroller = document.querySelector('[data-testid="score-scroll-container"]');
  const svg = scroller?.querySelector("svg");
  const cr = scroller?.getBoundingClientRect(); const sr = svg?.getBoundingClientRect();
  return {
    mode: viewer?.getAttribute("data-layout-mode"),
    indicator: document.querySelector('[data-testid="score-system-indicator"]')?.textContent ?? null,
    prevDisabled: document.querySelector('[data-testid="score-prev-system-btn"]')?.disabled,
    nextDisabled: document.querySelector('[data-testid="score-next-system-btn"]')?.disabled,
    scroller: cr && { y: Math.round(cr.y), h: Math.round(cr.height), w: Math.round(cr.width), scrollTop: Math.round(scroller.scrollTop), scrollH: scroller.scrollHeight, scrollW: scroller.scrollWidth },
    svg: sr && { y: Math.round(sr.y), h: Math.round(sr.height), w: Math.round(sr.width) },
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  };
});
console.log("initial:", JSON.stringify(await read()));
await page.screenshot({ path: "verify-viewport-system1-768.png" });

// manual next line (button)
await page.locator('[data-testid="score-next-system-btn"]').click();
await page.waitForTimeout(350);
console.log("after next button:", JSON.stringify(await read()));
await page.screenshot({ path: "verify-viewport-system2-768.png" });
// manual prev line via wheel up
await page.locator('[data-testid="score-scroll-container"]').hover();
await page.mouse.wheel(0, -120);
await page.waitForTimeout(350);
console.log("after wheel up:", JSON.stringify(await read()));

// playback across line boundary: start, jump speed to 2x, poll until indicator flips
await page.locator('[data-testid="score-next-system-btn"]').click().catch(() => {});
await page.waitForTimeout(200);
// force start from beginning via 开头 button then play
const startBtn = page.getByRole("button", { name: /开头/ }).first();
if (await startBtn.count()) await startBtn.click().catch(() => {});
await page.waitForTimeout(200);
const playBtn = page.getByRole("button", { name: /^播放$/ }).first();
console.log("play btn count", await playBtn.count());
let flipped = false;
if (await playBtn.count()) {
  await playBtn.click();
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < 22000) {
    await page.waitForTimeout(150);
    const cur = await read();
    if (!last || cur.indicator !== last.indicator || cur.scroller?.scrollTop !== last.scroller?.scrollTop) {
      console.log("t+" + (Date.now() - t0) + "ms:", JSON.stringify({ indicator: cur.indicator, scrollTop: cur.scroller?.scrollTop, playing: await page.locator('[data-testid="score-next-system-btn"]').isDisabled() }));
      last = cur;
    }
    if (cur.indicator === "2/2") { flipped = true; break; }
  }
}
console.log("flipped to line 2 during playback:", flipped);
await page.screenshot({ path: "verify-viewport-playback-768.png" });
console.log("errors:", errs.slice(0, 4));
await browser.close();
