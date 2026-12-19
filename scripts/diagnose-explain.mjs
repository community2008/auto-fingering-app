import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
for (const w of [1500, 1024, 768]) {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors"] });
  const page = await (await browser.newContext({ viewport: { width: w, height: 950 } })).newPage();
  await page.goto("https://127.0.0.1:4173/", { waitUntil: "networkidle" });
  const before = await page.locator('[data-testid="explain-mode-toggle"]').count();
  await page.locator(".example-score").first().click();
  await page.waitForTimeout(2200);
  const info = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="explain-mode-toggle"]');
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const parent = el.parentElement;
    return { found: true, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
      parentHidden: parent.hasAttribute("hidden"), parentDisplay: getComputedStyle(parent).display,
      text: el.innerText, title: el.getAttribute("title"),
      headerScrollW: document.querySelector(".studio-header")?.scrollWidth,
      headerClientW: document.querySelector(".studio-header")?.clientWidth };
  });
  console.log(`viewport ${w}: beforeScore=${before}`, JSON.stringify(info));
  if (info.found) await page.screenshot({ path: `explain-${w}.png` });
  await browser.close();
}
