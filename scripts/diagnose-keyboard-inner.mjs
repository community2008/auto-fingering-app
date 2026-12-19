import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle" });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2600);
await page.evaluate(() => {
  window.__snaps = [];
  const kb = document.querySelector(".keyboard");
  const snap = () => {
    const rows = [];
    kb.querySelectorAll("*").forEach(el => {
      const r = el.getBoundingClientRect();
      const cls = (el.className || "").toString();
      if (/step-guide|keyboard-toolbar|keyboard-scroll|keyboard-intro|practice-overview|svg|badge|feedback/.test(cls) || el.tagName === "svg")
        rows.push({ tag: el.tagName, cls: cls.split(" ").slice(0,3).join("."), h: Math.round(r.height), y: Math.round(r.y), disp: getComputedStyle(el).display });
    });
    window.__snaps.push({ t: Math.round(performance.now()), h: Math.round(kb.getBoundingClientRect().height),
      scrollH: kb.scrollHeight, rows });
  };
  snap(); window.__t = setInterval(snap, 100);
});
await page.locator('[data-testid="audio-play-btn"]').click();
await page.waitForTimeout(6000);
const snaps = await page.evaluate(() => { clearInterval(window.__t); return window.__snaps; });
let prev = null;
for (const s of snaps) {
  const key = JSON.stringify(s.rows);
  if (key !== prev) {
    console.log(`--- t=${s.t} kbH=${s.h} scrollH=${s.scrollH} ---`);
    console.log(s.rows.map(r => `${r.tag}.${r.cls} h=${r.h} y=${r.y} ${r.disp}`).join("\n"));
    prev = key;
  }
}
await browser.close();
