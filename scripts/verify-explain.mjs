import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", e => errs.push("pageerror: " + e.message));
page.on("console", m => { if (m.type() === "error") errs.push("console: " + m.text()); });
await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
await page.waitForTimeout(800);

// open first example score
const cards = page.locator(".example-score");
console.log("example cards:", await cards.count());
await cards.first().click();
await page.waitForTimeout(2500);
await page.screenshot({ path: "verify-score.png", fullPage: false });

// find explain toggle
const toggle = page.locator('[data-testid="explain-mode-toggle"]');
console.log("explain toggle count:", await toggle.count());
if (await toggle.count()) {
  await toggle.click();
  await page.waitForTimeout(400);
  console.log("explain pressed:", await toggle.getAttribute("aria-pressed"));
  // click a note in the score SVG
  const heads = page.locator("[data-notehead], .vf-notehead, g.notehead, [data-anchor-note]");
  console.log("potential noteheads:", await heads.count());
  // Fallback: click anywhere in the score area
  const scorePane = page.locator('[data-testid="top-score-pane"]');
  const box = await scorePane.boundingBox();
  if (box) {
    // try to find an OSMD notehead via evaluate
    const noteRect = await page.evaluate(() => {
      const el = document.querySelector('[class*="notehead"], g[id*="note"], .notehead');
      if (el) { const r = el.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; }
      return null;
    });
    console.log("noteRect:", noteRect);
    if (noteRect) { await page.mouse.click(noteRect.x, noteRect.y); }
  }
  await page.waitForTimeout(800);
  const pop = page.locator('[data-testid="note-explain-popover"]');
  console.log("explain popover count:", await pop.count());
  if (await pop.count()) console.log("popover text:", (await pop.innerText()).slice(0, 600));
  await page.screenshot({ path: "verify-explain.png", fullPage: false });
}
console.log("=== errors ===", errs.slice(0, 15));
await browser.close();
