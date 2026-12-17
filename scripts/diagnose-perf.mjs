import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
await page.waitForTimeout(600);
await page.locator(".example-score").first().click();
await page.waitForTimeout(2600);

// Install observers before playback.
await page.evaluate(() => {
  window.__diag = { longtasks: [], shifts: [], frames: [], mutations: 0 };
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) window.__diag.longtasks.push({ start: e.startTime, dur: e.duration });
  }).observe({ entryTypes: ["longtask"] });
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) {
      if (e.hadRecentInput) continue;
      window.__diag.shifts.push({
        t: e.startTime, value: e.value,
        sources: (e.sources || []).map((s) => ({
          node: s.node ? (s.node.nodeName + (s.node.id ? "#" + s.node.id : "") +
            (s.node.className && typeof s.node.className === "string" ? "." + s.node.className.split(" ").slice(0, 3).join(".") : "")) : "?",
          prev: s.previousRect, cur: s.currentRect,
        })),
      });
    }
  }).observe({ type: "layout-shift", buffered: true });
  let last = 0;
  const step = (t) => {
    if (last) window.__diag.frames.push(t - last);
    last = t;
    if (window.__diag.frames.length < 2000) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  // Track DOM mutations in the piano pane
  const pane = document.querySelector('[data-testid="bottom-piano-pane"]');
  if (pane) new MutationObserver((recs) => { window.__diag.mutations += recs.length; }).observe(pane, { childList: true, subtree: true, attributes: true });
});

const btn = page.locator('[data-testid="audio-play-btn"]');
console.log("play button:", await btn.count());
if (await btn.count()) await btn.click();
await page.waitForTimeout(6000);

const d = await page.evaluate(() => {
  const x = window.__diag;
  const frames = x.frames.slice(10);
  const sorted = [...frames].sort((a, b) => a - b);
  return {
    longtasks: x.longtasks.length,
    longtaskMaxMs: Math.max(0, ...x.longtasks.map((e) => e.dur)),
    longtaskTotalMs: x.longtasks.reduce((s, e) => s + e.dur, 0),
    shifts: x.shifts.length,
    shiftSum: x.shifts.reduce((s, e) => s + e.value, 0),
    topShifts: x.shifts.sort((a, b) => b.value - a.value).slice(0, 6),
    frameCount: frames.length,
    frameMedian: sorted[Math.floor(sorted.length / 2)],
    frameP95: sorted[Math.floor(sorted.length * 0.95)],
    frameMax: sorted[sorted.length - 1],
    pianoMutations: x.mutations,
  };
});
console.log(JSON.stringify(d, null, 2));
await browser.close();
