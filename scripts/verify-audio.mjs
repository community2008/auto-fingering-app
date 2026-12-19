import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
const local = [], cdn = [];
page.on("request", r => {
  const u = r.url();
  if (/\/samples\/splendid-grand\//.test(u)) local.push(u);
  if (/smpldsnds\.github\.io|gleitz\.github\.io/.test(u) && /ogg|m4a|js/.test(u)) cdn.push(u);
});
page.on("pageerror", e => console.log("PAGEERROR", e.message));
await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
await page.locator(".example-score").first().click();
await page.waitForTimeout(1500);
// click play button
for (const name of ["播放", "试听", "听本步"]) {
  const b = page.getByRole("button", { name });
  if (await b.count()) { await b.first().click().catch(()=>{}); break; }
}
await page.keyboard.press("z").catch(()=>{});
await page.waitForTimeout(7000);
console.log("LOCAL sample requests:", local.length);
console.log("CDN sample requests:", cdn.length);
if (cdn.length) console.log("CDN sample:", cdn[0]);
if (local.length) console.log("LOCAL sample:", local[0]);
// check status text
const status = await page.evaluate(() => {
  const t = document.body.innerText;
  const m = t.match(/音频[:：][^\s]+/g);
  return m ? m.slice(0,3) : null;
});
console.log("status text:", status);
await browser.close();
