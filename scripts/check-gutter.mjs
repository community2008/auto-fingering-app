import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const page = await (await browser.newContext({ viewport: { width: 768, height: 1100 } })).newPage();
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle", timeout: 60000 });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2500);
const info = await page.evaluate(() => {
  const g = document.querySelector('[data-testid="margin-risk-gutter"]');
  return [...g.querySelectorAll("[data-measure-index]")].map(b => ({ m: b.dataset.measureIndex, text: b.textContent, left: Math.round(b.getBoundingClientRect().left), w: Math.round(b.getBoundingClientRect().width), pressed: b.getAttribute("aria-pressed") }));
});
console.log(JSON.stringify(info));
await browser.close();
