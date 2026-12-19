import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
const page = await ctx.newPage();
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle", timeout: 60000 });
await page.locator(".example-score").first().click();
await page.waitForTimeout(2000);
// crop the piano pane region
const pane = page.locator('[data-testid="bottom-piano-pane"]');
await pane.screenshot({ path: "verify-piano-warm.png" });
console.log("piano pane screenshot saved");
await browser.close();
