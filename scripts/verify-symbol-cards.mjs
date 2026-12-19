import { chromium } from "playwright-core";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const URL = "https://127.0.0.1:4173/";
const widths = process.argv[2] ? [Number(process.argv[2])] : [1500, 1024, 768];
for (const w of widths) {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ["--ignore-certificate-errors", "--autoplay-policy=no-user-gesture-required"] });
  const page = await (await browser.newContext({ viewport: { width: w, height: 950 } })).newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errs.push("console: " + m.text()); });
  await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
  await page.locator(".example-score").first().click();
  await page.waitForTimeout(2400);

  const headerInfo = await page.evaluate(() => {
    const header = document.querySelector(".studio-header");
    const btn = document.querySelector('[data-testid="symbol-table-toggle"]');
    const r = btn?.getBoundingClientRect();
    return { headerScrollW: header?.scrollWidth, headerClientW: header?.clientWidth, btn: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), text: btn.innerText } : null };
  });
  console.log(`[${w}] header:`, JSON.stringify(headerInfo));

  const toggle = page.locator('[data-testid="explain-mode-toggle"]');
  await toggle.click();
  await page.waitForTimeout(300);
  console.log(`[${w}] hint:`, await page.locator('[data-testid="explain-hint"]').innerText().catch(() => "MISSING"));

  // click noteheads until the explain popover shows a symbol card with compare examples
  const centers = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-testid="osmd-canvas-surface"] svg .vf-notehead')];
    return nodes.map((n) => { const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })
      .filter((p) => p.x > 0 && p.y > 100);
  });
  console.log(`[${w}] noteheads:`, centers.length);
  let picked = null;
  const order = [2, 3, 4, 6, 8, 10, 12, 1, 0, 5, 7, 9, 11, 13, 14, 15];
  for (const idx of order) {
    if (idx >= centers.length) continue;
    const p = centers[idx];
    await page.mouse.click(p.x, p.y);
    await page.waitForTimeout(350);
    const count = await page.locator('[data-testid="symbol-card"]').count();
    if (count) { picked = { idx, p }; break; }
  }
  console.log(`[${w}] picked note:`, JSON.stringify(picked));
  const pop = page.locator('[data-testid="note-explain-popover"]');
  if (await pop.count()) {
    const info = await page.evaluate(() => {
      const pop = document.querySelector('[data-testid="note-explain-popover"]');
      const card = pop.querySelector('[data-testid="symbol-card"]');
      const r = pop.getBoundingClientRect();
      return {
        cardId: card?.getAttribute("data-card-id"),
        title: pop.querySelector(".explain-pitch")?.textContent,
        hasContext: !!pop.querySelector(".symcard-context"),
        context: pop.querySelector(".symcard-context")?.innerText?.replace(/\n/g, " | "),
        near: [...pop.querySelectorAll(".symcard-near .sym-chip")].map((b) => b.textContent),
        bodyParas: pop.querySelectorAll(".symcard-body p").length,
        examples: pop.querySelectorAll(".sym-example").length,
        related: [...pop.querySelectorAll(".symcard-see .sym-chip")].map((b) => b.textContent),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        scrollH: pop.querySelector(".explain-scroll")?.scrollHeight,
        clientH: pop.querySelector(".explain-scroll")?.clientHeight,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    console.log(`[${w}] popover:`, JSON.stringify(info));

    await page.screenshot({ path: `verify-symbol-card-${w}.png` });

    // play first example
    const playBtn = pop.locator(".sym-play").first();
    if (await playBtn.count()) {
      await playBtn.click();
      await page.waitForTimeout(450);
      console.log(`[${w}] example playing:`, await playBtn.getAttribute("aria-pressed"));
      await page.waitForTimeout(3600);
      console.log(`[${w}] example after end:`, await playBtn.getAttribute("aria-pressed"));
    }
    // switch card via related chip
    const relChip = pop.locator(".symcard-see .sym-chip").first();
    if (await relChip.count()) {
      await relChip.click();
      await page.waitForTimeout(250);
      console.log(`[${w}] related click ->`, await page.evaluate(() => document.querySelector('[data-testid="note-explain-popover"] [data-testid="symbol-card"]')?.getAttribute("data-card-id")));
    }

    // open symbol table from footer link
    const tableLink = pop.locator(".explain-foot-link");
    if (await tableLink.count()) {
      await tableLink.click();
      await page.waitForTimeout(400);
      const dlg = page.locator('[data-testid="symbol-table-dialog"]');
      console.log(`[${w}] symbol dialog open:`, await dlg.count(), "items:", await dlg.locator(".symtable-item").count());
      if (w === 1500) await page.screenshot({ path: `verify-symbol-table-${w}.png` });
      if (await dlg.locator(".symtable-item").count()) {
        await dlg.locator(".symtable-item").nth(12).click();
        await page.waitForTimeout(300);
        console.log(`[${w}] table detail:`, await dlg.locator(".symcard-title").innerText().catch(() => "none"));
        if (w === 1500) await page.screenshot({ path: `verify-symbol-table-detail-${w}.png` });
        await dlg.locator(".symtable-back").click();
        await dlg.locator(".symtable-tabs button").nth(1).click();
        await page.waitForTimeout(200);
        console.log(`[${w}] help sections:`, await dlg.locator(".help-section").count());
        if (w === 1500) await page.screenshot({ path: `verify-symbol-help-${w}.png` });
      }
      await dlg.locator('button[aria-label="关闭"]').click();
      await page.waitForTimeout(200);
    }
  } else {
    await page.screenshot({ path: `verify-symbol-card-${w}-missing.png` });
  }
  console.log(`[${w}] errors:`, errs.slice(0, 5));
  await browser.close();
}
