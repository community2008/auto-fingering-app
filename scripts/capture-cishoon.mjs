import { chromium } from "playwright-core";

const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://piano.cishoon.top/";

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
try {
  const contexts = [
    { name: "landscape", width: 1180, height: 820 },
    { name: "portrait", width: 390, height: 844 },
  ];
  for (const c of contexts) {
    const ctx = await browser.newContext({
      viewport: { width: c.width, height: c.height },
      deviceScaleFactor: 1,
      isMobile: c.name === "portrait",
      hasTouch: true,
    });
    const page = await ctx.newPage();
    const consoleMsgs = [];
    page.on("console", (m) => consoleMsgs.push(m.type() + ": " + m.text()));
    await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
    await page.waitForTimeout(2500);
    await page.screenshot({ path: `cishoon-${c.name}.png`, fullPage: true });
    // dump visible text + structure
    const info = await page.evaluate(() => ({
      title: document.title,
      text: document.body.innerText.slice(0, 4000),
      buttons: [...document.querySelectorAll("button")].map((b) => b.innerText.trim()).filter(Boolean).slice(0, 60),
      links: [...document.querySelectorAll("a")].map((a) => ({ t: a.innerText.trim(), h: a.getAttribute("href") })).slice(0, 40),
    }));
    console.log(`\n===== ${c.name} =====`);
    console.log(JSON.stringify(info, null, 2));
    console.log("console:", consoleMsgs.slice(0, 10));
    await ctx.close();
  }
} finally {
  await browser.close();
}
