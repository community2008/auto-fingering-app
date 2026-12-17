import fs from "node:fs";
import path from "node:path";
import https from "node:https";

const NAMES = JSON.parse(fs.readFileSync("scripts/sample-names.json", "utf8"));
const OUT_DIR = "public/samples/splendid-grand";
const BASE = "https://smpldsnds.github.io/sfzinstruments-splendid-grand-piano/samples/";
const CONCURRENCY = 10;
fs.mkdirSync(OUT_DIR, { recursive: true });

function encoded(name) {
  return name.replace(/ /g, "%20").replace(/#/g, "%23");
}

function download(url, dest, retries = 4) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const file = fs.createWriteStream(dest + ".part");
      const req = https.get(url, { timeout: 30000 }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          file.close();
          fs.unlinkSync(dest + ".part");
          return attempt(n); // follow via https.get on new url handled below
        }
        if (res.statusCode !== 200) {
          file.close();
          try { fs.unlinkSync(dest + ".part"); } catch {}
          if (n > 0) return setTimeout(() => attempt(n - 1), 800);
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        res.pipe(file);
        file.on("finish", () => {
          file.close();
          fs.renameSync(dest + ".part", dest);
          resolve(res.headers["content-length"]);
        });
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", (e) => {
        file.close();
        try { fs.unlinkSync(dest + ".part"); } catch {}
        if (n > 0) return setTimeout(() => attempt(n - 1), 800);
        reject(e);
      });
    };
    attempt(retries);
  });
}

let index = 0;
let done = 0;
let failed = 0;
let totalBytes = 0;
async function worker() {
  while (index < NAMES.length) {
    const name = NAMES[index++];
    const file = path.join(OUT_DIR, name + ".ogg");
    if (fs.existsSync(file)) { done++; continue; }
    try {
      const size = await download(BASE + encoded(name) + ".ogg", file);
      totalBytes += Number(size || 0);
      done++;
    } catch (e) {
      failed++;
      console.error("FAIL", name, e.message);
    }
    if (done % 25 === 0) console.log(`progress ${done}/${NAMES.length} (${(totalBytes/1048576).toFixed(1)} MB, failed ${failed})`);
  }
}

console.log(`Downloading ${NAMES.length} samples with concurrency ${CONCURRENCY}...`);
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
console.log(`DONE: ${done}/${NAMES.length}, failed ${failed}, total ${(totalBytes/1048576).toFixed(1)} MB`);
