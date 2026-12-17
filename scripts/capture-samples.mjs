import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
const sampleUrls = new Set();
page.on("request", r => {
  const u = r.url();
  if (/smpldsnds|gleitz|\.ogg|\.m4a|splendid|soundfont|sfz/i.test(u)) sampleUrls.add(u);
});
await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
await page.waitForTimeout(500);
// open example score then play to trigger audio prepare
const card = page.locator(".example-score").first();
await card.click();
await page.waitForTimeout(2000);
// try clicking play button / keyboard key to trigger audio load
const labels = ["播放", "试听", "听本步"];
for (const l of labels) {
  const btn = page.getByRole("button", { name: l });
  if (await btn.count()) { await btn.first().click().catch(()=>{}); break; }
}
// click a virtual piano key
await page.keyboard.press("z").catch(()=>{});
await page.waitForTimeout(6000);
console.log("=== captured sample URLs (" + sampleUrls.size + ") ===");
[...sampleUrls].sort().forEach(u => console.log(u));
await browser.close();
