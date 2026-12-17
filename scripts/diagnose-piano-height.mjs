import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle" });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2600);
await page.evaluate(() => {
  window.__snaps = [];
  const pane = document.querySelector('[data-testid="bottom-piano-pane"]');
  const snap = () => {
    const kids = [...pane.children].map(k => ({
      cls: (k.className || "").toString().split(" ").slice(0, 2).join(" "),
      h: Math.round(k.getBoundingClientRect().height),
      disp: getComputedStyle(k).display,
    }));
    window.__snaps.push({ t: Math.round(performance.now()), h: Math.round(pane.getBoundingClientRect().height), kids });
  };
  snap();
  window.__snapTimer = setInterval(snap, 120);
});
await page.locator('[data-testid="audio-play-btn"]').click();
await page.waitForTimeout(6000);
const snaps = await page.evaluate(() => { clearInterval(window.__snapTimer); return window.__snaps; });
let prev = null;
for (const s of snaps) {
  const key = s.h + "|" + s.kids.map(k => k.h + ":" + k.disp).join(",");
  if (key !== prev) { console.log(`t=${s.t} paneH=${s.h}`, JSON.stringify(s.kids)); prev = key; }
}
console.log("total samples:", snaps.length);
await browser.close();
