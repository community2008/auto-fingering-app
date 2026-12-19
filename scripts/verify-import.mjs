import { chromium } from "playwright-core";
import fs from "node:fs";

const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const XML = fs.readFileSync("test-corpus/01-single-staff-melody.musicxml");
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
page.on("console", (m) => { if (m.type() === "error") errs.push("console: " + m.text()); });

async function upload(name, buffer, mimeType = "application/octet-stream") {
  await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(600);
  const accept = await page.locator('input[type="file"]').first().getAttribute("accept");
  console.log("accept =", accept);
  await page.locator('input[type="file"]').first().setInputFiles({ name, mimeType, buffer });
  await page.waitForTimeout(2600);
  const svg = await page.locator('[data-testid="osmd-canvas-surface"] svg').count();
  const err = await page.locator("body").innerText();
  return { svg, hasError: /无法识别|请选择|解析失败|Error/i.test(err) };
}

console.log("--- case 1: normal .musicxml ---");
console.log(await upload("melody.musicxml", XML, "application/vnd.recordare.musicxml+xml"));

console.log("--- case 2: Android-style filename without extension ---");
console.log(await upload("1234", XML, "application/octet-stream"));

console.log("--- case 3: invalid file (should show friendly error, no crash) ---");
console.log(await upload("notes.txt", Buffer.from("just some random text"), "text/plain"));

// warm background check on a valid score
await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
await page.waitForTimeout(600);
await page.locator('input[type="file"]').first().setInputFiles({ name: "melody.musicxml", mimeType: "application/xml", buffer: XML });
await page.waitForTimeout(2600);
const colors = await page.evaluate(() => {
  const pick = (sel) => {
    const el = document.querySelector(sel);
    return el ? getComputedStyle(el).backgroundColor : "MISSING";
  };
  return {
    card: pick('[data-testid="top-score-pane"] > div:first-child'),
    scroll: pick('[data-testid="score-scroll-container"]'),
    surface: pick('[data-testid="osmd-canvas-surface"]'),
    keyboardPane: pick(".piano-pane"),
  };
});
console.log("--- computed backgrounds ---", colors);
await page.screenshot({ path: "verify-score-warm.png" });
console.log("--- errors ---", errs.slice(0, 6));
await browser.close();
