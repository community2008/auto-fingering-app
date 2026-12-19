import { chromium } from "playwright-core";
import fs from "node:fs";
import JSZip from "jszip";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const xml = fs.readFileSync("test-corpus/01-single-staff-melody.musicxml", "utf8");
const zip = new JSZip();
zip.file("mimetype", "application/vnd.recordare.musicxml", { compression: "STORE" });
zip.file("META-INF/container.xml", '<?xml version="1.0" encoding="utf-8"?>\n<container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>');
zip.file("score.musicxml", xml);
const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
for (const name of ["piece.mxl", "4096", "score.bin"]) {
  await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(500);
  await page.locator('input[type="file"]').first().setInputFiles({ name, mimeType: "application/octet-stream", buffer: buf });
  await page.waitForTimeout(2400);
  const svg = await page.locator('[data-testid="osmd-canvas-surface"] svg').count();
  const txt = await page.locator("body").innerText();
  console.log(`${name}: svg=${svg} error=${/无法识别|Invalid|失败/.test(txt)}`);
}
await browser.close();
