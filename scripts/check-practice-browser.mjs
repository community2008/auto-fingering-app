import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const app = new URL(process.env.STUDIO_URL || "https://localhost:5173/");
const useWebKit = process.env.BROWSER === "webkit";
const browser = useWebKit ? await webkit.launch() : await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });

try {
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: useWebKit,
    ignoreHTTPSErrors: true,
    viewport: { width: 768, height: 940 },
  });
  const uploads = [];
  const models = [];
  let denyModel = false;
  let corruptModel = false;
  const engraver = Promise.withResolvers();
  let requestedEngraver = false;
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== app.origin) return route.abort();
    if (url.pathname.startsWith("/models/")) {
      models.push(url.pathname);
      if (denyModel) return route.abort();
      if (corruptModel) return route.fulfill({ body: Buffer.from("<html>missing file</html>") });
    }
    if (url.pathname.startsWith("/api/scores")) {
      if (route.request().method() === "PUT") uploads.push(url.pathname);
      return route.fulfill({ json: [] });
    }
    if (url.pathname.includes("opensheetmusicdisplay")) {
      requestedEngraver = true;
      return engraver.promise.then(() => route.continue());
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const byId = id => page.getByTestId(id);
  const click = id => byId(id).click();
  const score = byId("osmd-canvas-surface");
  // The app restores the last score from IndexedDB. Start independent
  // scenarios with an empty test profile instead of racing that restore.
  const freshStart = async () => {
    await page.goto("about:blank");
    await context.setStorageState({ cookies: [], origins: [] });
    await page.goto(app.href);
  };
  const waitForScore = async () => {
    await score.locator("svg").first().waitFor();
    await byId("step-current").waitFor();
  };
  const checkFit = async () => {
    const viewport = page.viewportSize();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const surface = await byId("score-scroll-container").boundingBox();
    assert.ok(surface.height >= 155, "The score needs space for both hands");
    for (const item of [byId("step-current"), byId("step-next"), byId("step-loop"), byId("reading-mode")]) {
      if (!(await item.isVisible())) continue;
      const box = await item.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= viewport.width + 1, "Clipped practice control");
      assert.ok(box.y >= surface.y + surface.height || box.y + box.height <= surface.y, "Control covers score");
      assert.ok(await item.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Clipped note list");
    }
  };

  await page.goto(app.href);
  assert.equal(requestedEngraver, false);
  assert.deepEqual(models, []);
  // Change scores while the first render is waiting for the engraving module.
  await page.getByRole("button", { name: /单手旋律/ }).tap();
  await byId("step-current").waitFor();
  await page.locator(".score-library select").selectOption("琶音与和弦");
  await byId("step-current").locator("[data-step-pitch]").nth(3).waitFor();
  engraver.resolve();
  await waitForScore();
  assert.deepEqual(models, ["/models/sequence-v1.bin"]);
  assert.match(await score.locator("svg").first().textContent(), /琶音与和弦/);
  assert.equal(await byId("step-current").locator("[data-step-pitch]").count(), 4);
  await checkFit();
  await byId("piano-zoom").tap();
  await checkFit();
  await click("step-loop");
  assert.equal(await byId("ab-loop-toggle-btn").getAttribute("aria-pressed"), "true");
  await score.locator('[data-practice-hand="RH"]').nth(2).waitFor();
  assert.equal(await score.locator('[data-practice-hand="LH"]').count(), 1);
  await click("step-preview");
  assert.match(await byId("step-remaining").textContent(), /0\/4/);
  await page.keyboard.press("x");
  await byId("step-error").waitFor();
  assert.doesNotMatch(await byId("practice-report-toggle-btn").textContent(), /100%/);

  const point = async midi => {
    const key = await byId(`piano-key-${midi}`).locator("rect").first().boundingBox();
    return { id: midi, x: key.x + key.width / 2, y: key.y + key.height * 0.86 };
  };
  if (useWebKit) {
    // Playwright has no multi-touch API on WebKit. Hold the right-hand chord
    // on QWERTY, then strike the bass on the touch keyboard.
    for (const key of ["z", "c", "b"]) await page.keyboard.down(key);
    await score.locator('[data-practice-hit]').nth(2).waitFor();
    const bass = await point(48);
    await page.touchscreen.tap(bass.x, bass.y);
    for (const key of ["z", "c", "b"]) await page.keyboard.up(key);
  } else {
    const points = [];
    const touch = await context.newCDPSession(page);
    for (const midi of [48, 60, 64, 67]) {
      points.push(await point(midi));
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points });
      if (points.length < 4) {
        await byId("step-current").locator(`[data-step-pitch="${midi}"][data-hit]`).waitFor();
        await score.locator("[data-practice-hit]").nth(points.length - 1).waitFor();
      }
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  assert.match(await byId("step-position").textContent(), /2\//);
  assert.equal(await score.locator("[data-practice-hit]").count(), 0);
  assert.equal(await page.locator("[data-key-pressed]").count(), 0);
  await checkFit();

  await byId("piano-zoom").tap();
  await page.setViewportSize({ width: 1024, height: 680 });
  await checkFit();
  const normalHeight = (await byId("score-scroll-container").boundingBox()).height;
  await byId("reading-mode").tap();
  await byId("unified-piano-88").waitFor({ state: "detached" });
  await checkFit();
  assert.ok((await byId("score-scroll-container").boundingBox()).height > normalHeight + 120);
  await page.keyboard.press("ArrowLeft");
  assert.match(await byId("step-position").textContent(), /1\//);
  await page.keyboard.press("Escape");
  await byId("unified-piano-88").waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await click("step-loop");
  assert.equal(await byId("ab-loop-toggle-btn").getAttribute("aria-pressed"), "false");

  await freshStart();
  await page.getByRole("button", { name: /基本功练习/ }).click();
  await page.getByRole("button", { name: "两个八度" }).click();
  await page.getByRole("button", { name: "打开练习谱" }).click();
  await waitForScore();
  assert.match(await byId("step-position").textContent(), /1\/29/);
  assert.equal(await byId("score-zoom-label").textContent(), "105%");
  await click("score-zoom-out-btn");
  await page.setViewportSize({ width: 768, height: 940 });
  assert.equal(await byId("score-zoom-label").textContent(), "95%");
  await click("score-zoom-label");
  assert.equal(await byId("score-zoom-label").textContent(), "85%");
  await byId("reading-mode").tap();
  const digits = score.locator(".osmd-fingering");
  await digits.nth(57).waitFor();
  assert.equal(await digits.count(), 58);
  await byId("reading-fingers").tap();
  const noFingerHints = async () => {
    await score.locator('.osmd-fingering[data-scaffolding-opacity="0"]').nth(57).waitFor({ state: "attached" });
    assert.ok(await digits.evaluateAll(nodes => nodes.length === 58 && nodes.every(node => getComputedStyle(node).opacity === "0")));
    assert.equal(await page.locator(".step-note b, .step-hand em").count(), 0);
    assert.equal(await score.locator(".vf-stavenote").count(), 58);
    await checkFit();
  };
  await noFingerHints();
  await page.setViewportSize({ width: 1440, height: 900 });
  await byId("score-zoom-label").filter({ hasText: "105%" }).waitFor();
  await waitForScore();
  await noFingerHints();
  await page.keyboard.press("Escape");
  await byId("unified-piano-88").waitFor();
  await score.locator('.osmd-fingering[data-scaffolding-opacity="1"]').nth(57).waitFor();
  assert.equal(await byId("step-current").locator(".step-note b").count(), 2);
  if (await byId("typing-labels").isVisible()) {
    await click("typing-labels");
    assert.equal(await byId("typing-key-60").textContent(), "Z");
  }
  await page.keyboard.press("[");
  await page.keyboard.press("[");
  await page.keyboard.down("z");
  assert.equal(await byId("piano-key-36").getAttribute("data-key-pressed"), "true");
  await page.keyboard.press("]");
  await page.keyboard.up("z");
  assert.equal(await page.locator("[data-key-pressed]").count(), 0);
  await page.keyboard.press("]");
  await click("practice-mode-rh-only");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  assert.match(await byId("step-next").textContent(), /穿指/);
  assert.equal(await score.locator('[data-practice-hand="LH"]').count(), 0);
  assert.equal(await score.locator('[data-practice-hand="RH"]').count(), 1);
  await checkFit();
  assert.deepEqual(uploads, [], "Built-in scores must stay out of the upload library");

  const badge = byId("prior-used-badge");
  assert.match(await badge.textContent(), /乐句模型/);
  const requestsBeforeSwitch = models.length;
  await click("header-midi-status-btn");
  const spans = page.getByRole("group", { name: "手型跨度预设" }).getByRole("button");
  assert.equal(await spans.count(), 3);
  for (const button of await spans.all()) {
    const box = await button.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, "Hand size presets should be easy to tap");
  }
  const sources = byId("prior-sources");
  await sources.locator("summary").click();
  const { train } = JSON.parse(readFileSync(new URL("./fingering/dataset-v1.json", import.meta.url)));
  assert.ok((await sources.innerText()).includes(train.labels.toLocaleString("en-US")));
  const counts = train.labelsBySource;
  for (const [i, count] of [counts.mutopia, counts.ranote, counts.pdmx].entries()) {
    assert.ok((await sources.locator("li").nth(i).innerText()).includes(count.toLocaleString("en-US")));
  }
  assert.deepEqual(await sources.locator("a[target=_blank]").evaluateAll(links =>
    links.map(link => new URL(link.href).hostname)), ["github.com", "ranote.zzxxccvv.com", "zenodo.org"]);
  const notice = await byId("prior-notice").getAttribute("href");
  assert.match(notice, /^data:text\/plain/);
  assert.match(decodeURIComponent(notice), /RANOTE[\s\S]*PDMX v9/);
  await sources.locator("summary").click();
  await click("prior-mode-classic-btn");
  await badge.waitFor({ state: "detached" });
  await click("prior-mode-assist-btn");
  await badge.waitFor({ state: "attached" });
  assert.match(await badge.textContent(), /Lumikey/);
  assert.deepEqual(models.slice(-2).sort(), ["/models/lumikey-prior-left.bin", "/models/lumikey-prior-right.bin"]);
  await click("prior-mode-temporal-btn");
  await byId("prior-download-progress").filter({ hasText: "已就绪" }).waitFor();
  assert.match(await badge.textContent(), /轻量网络/);
  assert.equal(models.at(-1), "/models/temporal-v1.bin");
  await click("prior-mode-sequence-btn");
  await byId("prior-download-progress").filter({ hasText: "已就绪" }).waitFor();
  assert.match(await badge.textContent(), /乐句模型/);
  assert.equal(models.length, requestsBeforeSwitch + 3, "Switching back must reuse the sequence model");
  const strength = byId("prior-lambda-slider");
  const initialStrength = await strength.inputValue();
  await strength.scrollIntoViewIfNeeded();
  const track = await strength.boundingBox();
  await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width / 8, track.y + track.height / 2, { steps: 6 });
  assert.notEqual(await strength.inputValue(), initialStrength);
  assert.match(await badge.textContent(), /默认/, "Applying the model should wait for pointer release");
  await page.mouse.up();
  await badge.filter({ hasText: "较弱" }).waitFor({ state: "attached" });
  await click("prior-strength-reset");
  await badge.filter({ hasText: "默认" }).waitFor({ state: "attached" });
  assert.equal(await strength.inputValue(), initialStrength);
  assert.equal(models.length, requestsBeforeSwitch + 3);
  await click("practice-settings-close-btn");

  // Landscape Safari leaves less vertical space once its controls are visible.
  // Zoom and the optional position lanes must leave the bottom of each key playable.
  await page.setViewportSize({ width: 1024, height: 680 });
  await byId("score-zoom-label").filter({ hasText: "85%" }).waitFor();
  await click("header-midi-status-btn");
  await click("show-piano-overhead-toggle");
  await click("practice-settings-close-btn");
  await click("piano-zoom");
  await checkFit();
  const keyBottom = await byId("piano-key-64").locator("rect").first().boundingBox();
  const pianoBox = await page.locator(".keyboard-scroll").boundingBox();
  assert.ok(keyBottom.y + keyBottom.height <= pianoBox.y + pianoBox.height + 1, "Clipped enlarged keys");
  await page.waitForFunction(() => {
    const area = document.querySelector('[data-testid="score-scroll-container"]').getBoundingClientRect();
    const notes = document.querySelectorAll(".vf-stavenote .vf-notehead");
    return notes.length && [...notes].every(n => {
      const { top, bottom } = n.getBoundingClientRect();
      return top >= area.top && bottom <= area.bottom;
    });
  });
  await click("piano-zoom");
  await page.setViewportSize({ width: 1440, height: 900 });
  const head = score.locator(".vf-stavenote .vf-notehead").first();
  await head.tap();
  await click("finger-btn-2");
  await byId("anchor-indicators").getByRole("button").first().waitFor();
  assert.match(await badge.textContent(), /乐句模型/);
  if (await byId("popover-close-btn").isVisible()) await click("popover-close-btn");
  await click("reading-mode");
  await click("reading-fingers");
  await byId("anchor-indicators").waitFor({ state: "detached" });
  await score.locator(".vf-stavenote .vf-notehead").nth(3).tap();
  await byId("step-position").filter({ hasText: "4/29" }).waitFor();
  assert.equal(await byId("note-anchor-popover").count(), 0);
  await click("reading-fingers");
  await byId("anchor-indicators").getByRole("button").first().waitFor();
  await click("reading-mode");

  await page.setViewportSize({ width: 810, height: 980 });
  await click("enter-guided-session-btn");
  const launch = byId("guided-launch-card");
  await launch.waitFor();
  assert.ok(await launch.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Clipped practice plan");
  const plan = await launch.boundingBox();
  for (const id of ["guided-start-session-btn", "guided-timebox-40"]) {
    const control = await byId(id).boundingBox();
    assert.ok(control.y + control.height <= plan.y + plan.height, "Start and duration should be visible together");
    assert.ok(control.x >= plan.x && control.x + control.width <= plan.x + plan.width, "Clipped duration");
  }

  // MIDI alone is ambiguous when seeking among repeated pitches in one measure.
  await page.setViewportSize({ width: 1440, height: 900 });
  await freshStart();
  const note = "<note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>eighth</type></note>";
  await page.locator('input[accept=".musicxml,.xml,.mxl"]').setInputFiles({
    name: "repeats.musicxml", mimeType: "application/xml",
    buffer: Buffer.from(`<score-partwise version="4.0">
      <part-list><score-part id="P"><part-name>Piano</part-name></score-part></part-list>
      <part id="P"><measure number="1"><attributes><divisions>2</divisions>
      <time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef>
      </attributes>${note.repeat(8)}</measure></part></score-partwise>`),
  });
  await waitForScore();
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  await click("waiting-mode-toggle-btn");
  for (const index of [5, 4]) {
    assert.match(await byId("step-position").textContent(), new RegExp(`${index}/8`));
    const cursor = score.locator("img[id^=cursorImg]").first();
    await cursor.waitFor();
    const bar = await cursor.boundingBox();
    const selection = await score.locator("[data-selected-note]").first().boundingBox();
    assert.ok(Math.abs(bar.x + bar.width / 2 - selection.x - selection.width / 2) < 2);
    await page.keyboard.press("ArrowLeft");
  }
  denyModel = true;
  await freshStart();
  await page.getByRole("button", { name: /单手旋律/ }).click();
  await waitForScore();
  await byId("status-prior-fallback-badge").waitFor();
  await click("slice-next-btn");
  assert.match(await byId("step-position").textContent(), /2\//);
  // Some static hosts serve the app HTML with status 200 for a missing file.
  denyModel = false;
  corruptModel = true;
  await click("header-midi-status-btn");
  await click("prior-mode-classic-btn");
  await byId("prior-fallback-alert").waitFor({ state: "detached" });
  await click("prior-mode-sequence-btn");
  await byId("prior-fallback-alert").waitFor();
  assert.equal(await byId("prior-download-progress").count(), 0, "Invalid weights reported ready");
  corruptModel = false;
  await click("prior-mode-classic-btn");
  await click("prior-mode-sequence-btn");
  await byId("prior-download-progress").filter({ hasText: "已就绪" }).waitFor();
  assert.equal(await byId("prior-fallback-alert").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Practice controls, touch chords, drills and repeated-pitch cursor checks passed.");
} finally {
  await browser.close();
}
