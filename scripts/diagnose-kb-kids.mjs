import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle" });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2600);
await page.evaluate(() => {
  window.__snaps = [];
  const snap = () => {
    const kb = document.querySelector(".keyboard");
    const wrap = kb.firstElementChild;
    const kids = [...wrap.children].map(k => ({ tag: k.tagName, cls: (k.className||"").toString().split(" ").slice(0,3).join("."),
      h: Math.round(k.getBoundingClientRect().height), y: Math.round(k.getBoundingClientRect().y), txt: (k.textContent||"").trim().slice(0,45) }));
    window.__snaps.push({ t: Math.round(performance.now()), kbY: Math.round(kb.getBoundingClientRect().y), kbH: Math.round(kb.getBoundingClientRect().height), kids });
  };
  snap(); window.__t = setInterval(snap, 100);
});
await page.locator('[data-testid="audio-play-btn"]').click();
await page.waitForTimeout(6000);
const snaps = await page.evaluate(() => { clearInterval(window.__t); return window.__snaps; });
let prev = null;
for (const s of snaps) {
  const key = JSON.stringify(s.kids.map(k=>k.tag+k.cls+k.h+k.txt));
  if (key !== prev) { console.log(`--- t=${s.t} kbY=${s.kbY} kbH=${s.kbH} ---`); console.log(s.kids.map(k=>`  ${k.tag}.${k.cls} h=${k.h} y=${k.y} "${k.txt}"`).join("\n")); prev = key; }
}
await browser.close();
