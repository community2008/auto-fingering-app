// Compare both encoders before fitting on a new corpus. Receives only local files.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createJiti } from "jiti";

const load = createJiti(import.meta.url);
const { scoreFeatures, SEQUENCE_INPUTS } = load("../../src/prior/scoreFeatures.ts");
const { slicesToPriorNotes } = load("../../src/prior/lumikeyAdapter.ts");
const files = process.argv.slice(2);
if (!files.length) throw new Error("Provide one or more prepared JSON corpora.");
let maxError = 0, count = 0;
for (const file of files) {
  const raw = readFileSync(file);
  const examples = JSON.parse(raw);
  const size = examples.reduce((sum, ex) => sum + ex.notes.length * SEQUENCE_INPUTS, 0);
  const buffer = execFileSync(process.env.PYTHON || "python3", [join(import.meta.dirname, "features.py")], {
    input: raw, maxBuffer: size * 4 + 4096,
  });
  if (buffer.length !== size * 4) throw new Error("Incomplete reference for " + file);
  const expected = new Float32Array(buffer.buffer, buffer.byteOffset, size);
  let start = 0;
  for (const { name, hand, notes, sec } of examples) {
    const slices = notes.map(([tick, length, midi], i) => ({
      hand, sliceId: String(tick), onsetSec: tick * sec,
      notes: [{ noteUid: String(i), midi, durationSec: length * sec }],
    }));
    const inputs = slicesToPriorNotes(slices, hand);
    const { x, order } = scoreFeatures(hand, inputs, "keyboard");
    for (let t = 0; t < order.length; t++) {
      const i = Number(inputs[order[t]].noteUid);
      for (let j = 0; j < SEQUENCE_INPUTS; j++) {
        const error = Math.abs(x[t * SEQUENCE_INPUTS + j] - expected[start + i * SEQUENCE_INPUTS + j]);
        if (!(error < 1e-6)) throw new Error(`${name}, note ${i}, feature ${j}, error ${error}`);
        maxError = Math.max(maxError, error);
      }
    }
    start += x.length;
    count += order.length;
  }
}
console.log({ count, featuresPerNote: SEQUENCE_INPUTS, maxError });
