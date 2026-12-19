import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
const reqs = [];
page.on("request", (r) => reqs.push({ t: Date.now(), m: r.method(), u: r.url() }));
page.on("response", (r) => { const u = r.url(); if (r.status() >= 400) console.log("HTTP", r.status(), r.request().method(), u); });
await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle", timeout: 60000 });
const mark = (label) => { console.log(`--- ${label}: total=${reqs.length}`); const since = reqs.splice(0); for (const r of since) console.log(r.m, r.u.replace("https://127.0.0.1:4173", "")); };
mark("initial load");
await page.locator(".example-score").first().click();
await page.waitForTimeout(2600);
mark("open example");
await page.locator('[data-testid="explain-mode-toggle"]').click();
await page.waitForTimeout(200);
const centers = await page.evaluate(() => [...document.querySelectorAll('[data-testid="osmd-canvas-surface"] svg .vf-notehead')].map((n) => { const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }).filter((p) => p.x > 0 && p.y > 100));
for (const idx of [2, 3, 4]) { if (centers[idx]) { await page.mouse.click(centers[idx].x, centers[idx].y); await page.waitForTimeout(300); if (await page.locator('[data-testid="symbol-card"]').count()) break; } }
mark("open explain card");
const playBtn = page.locator('[data-testid="note-explain-popover"] .sym-play').first();
if (await playBtn.count()) { await playBtn.click(); await page.waitForTimeout(1500); }
mark("first preview");
await page.waitForTimeout(3000);
if (await playBtn.count()) { await playBtn.click(); await page.waitForTimeout(1000); }
mark("second preview");
await browser.close();
