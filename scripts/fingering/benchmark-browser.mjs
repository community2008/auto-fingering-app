// Run against the local preview after npm run build. No upload or score rendering.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import { chromium, webkit } from "playwright-core";

const load = createJiti(import.meta.url);
const { parseMusicXml } = load("../../src/musicxml/parser.ts");
const { DEFAULT_HAND_SPAN_PROFILE: profile } = load("../../src/domain/types.ts");
const xml = readFileSync("test-corpus/05-realworld-wuchang.musicxml", "utf8");
const doc = parseMusicXml(xml, { DOMParser: new JSDOM("").window.DOMParser });
const target = doc.noteEvents.find(n => !n.isTieStop && n.hand === "RH" && n.measureIndex >= 20);
const workerFile = readdirSync("dist/assets").find(name => /^fingering\.worker-.*\.js$/.test(name));
assert.ok(workerFile, "Build the production worker first");
const app = new URL(process.env.STUDIO_URL || "https://localhost:4173/");
const isWebKit = process.env.BROWSER === "webkit";
const browser = isWebKit ? await webkit.launch() : await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });

try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.href === app.href) return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
    if (url.origin === app.origin && (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/models/"))) {
      return route.continue();
    }
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(app.href);
  const stats = await page.evaluate(async ({ workerFile, onsetSlices, uid, profile }) => {
    const worker = new Worker(`/assets/${workerFile}`, { type: "module" });
    let requestId = 0;
    function run(edit = {}) {
      return new Promise((resolve, reject) => {
        const start = performance.now();
        const timeout = setTimeout(() => reject(new Error("Worker timed out")), 30000);
        worker.onerror = e => reject(new Error(e.message));
        worker.onmessage = ({ data }) => {
          if (data.type === "prior-progress") return;
          clearTimeout(timeout);
          if (!data.ok || !data.result.priorUsed) {
            reject(new Error(data.error || data.result?.priorFallbackReason || "Model missing"));
          } else {
            resolve({ result: data.result, elapsed: performance.now() - start });
          }
        };
        worker.postMessage({
          requestId: ++requestId, priorMode: "sequence", onsetSlices, profile, ...edit,
        });
      });
    }
    const first = await run();
    const priorFingerByNoteUid = first.result.fingerByNoteUid;
    const override = { finger: priorFingerByNoteUid[uid] === 5 ? 4 : 5, mode: "phrase" };
    const edit = {
      type: "local-resolve", priorFingerByNoteUid, targetNoteUid: uid,
      override, anchors: { [uid]: override }, priorReleases: first.result.earlyReleasesByNoteUid,
    };
    async function sample(input) {
      const measurements = [];
      for (let i = 0; i < 6; i++) {
        const { result, elapsed } = await run(input);
        if (input && result.fingerByNoteUid[uid] !== override.finger) throw new Error("Lost lock");
        if (i) measurements.push([result.solveTimeMs, elapsed]);
      }
      return [0, 1].map(col => measurements.map(m => m[col]).sort((a, b) => a - b)[2]);
    }
    return {
      cold: [first.result.solveTimeMs, first.elapsed],
      cached: await sample(), edit: await sample(edit),
    };
  }, { workerFile, onsetSlices: doc.onsetSlices, uid: target.noteUid, profile });
  console.log(browser.browserType().name(), browser.version(), "milliseconds");
  console.table(Object.fromEntries(Object.entries(stats).map(([step, [solver, total]]) =>
    [step, { solver: solver.toFixed(1), roundTrip: total.toFixed(1) }])));
} finally {
  await browser.close();
}
