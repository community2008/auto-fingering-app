// Compare the physical motion after changing the hover planner, independently
// of the choice of fingering. See docs/fingering/README.md for the baseline.
import { resolve } from "node:path";
import { createJiti } from "jiti";

const [baseline, preset] = process.argv.slice(2);
if (!baseline || !["S", "M", "L"].includes(preset)) {
  throw new Error("Expected a baseline checkout directory and one preset (S, M, L)");
}
const load = createJiti(import.meta.url);
const { DEFAULT_HAND_SPAN_PROFILE } = load("../../src/domain/types.ts");
const { computeVerticalCost } = load("../../src/solver/costModel.ts");
const profile = { ...DEFAULT_HAND_SPAN_PROFILE, preset };

function player(root) {
  const { HandTrack, PianoMotion } = load(resolve(root, "src/physics/trajectory.ts"));
  const { SPAN_PRESET_SCALE } = load(resolve(root, "src/solver/keyboard.ts"));
  const scale = SPAN_PRESET_SCALE[preset];
  return notes => new PianoMotion({
    RH: new HandTrack(notes, "RH", scale), LH: new HandTrack([], "LH", scale),
  }, preset);
}

const before = player(baseline);
const after = player(".");
function* combinations(first, last, n) {
  if (!n) yield [];
  else for (let i = first; i <= last - n + 1; i++) {
    for (const tail of combinations(i + 1, last, n - 1)) yield [i, ...tail];
  }
}

for (const size of [2, 3]) {
  const samples = [0.04, 0.18].map(time => ({ time, improved: 0, worse: 0 }));
  let reachable = 0, changed = 0;
  for (const fingers of combinations(1, 5, size)) {
    for (let low = 60; low <= 71; low++) {
      for (const upper of combinations(low + 1, low + 12, size - 1)) {
        const notes = [low, ...upper].map((midi, i) => ({
          finger: fingers[i], midi, start: 0, end: 0.5,
        }));
        const chord = { hand: "RH", notes };
        if (computeVerticalCost(chord, fingers, new Map(), profile).hasUnreachableSpan) continue;
        reachable++;
        const a = before(notes), b = after(notes);
        // Isolated, sustained grips have one target. Simulate only changed
        // targets. This comparison assumes unchanged forces and key dynamics.
        if (JSON.stringify(a.goals(0.2)) === JSON.stringify(b.goals(0.2))) continue;
        changed++;
        for (const sample of samples) {
          const passes = motion => !motion.check(sample.time, motion.at(sample.time)).invalidHands.size;
          const prev = passes(a), curr = passes(b);
          if (curr && !prev) sample.improved++;
          if (!curr && prev) {
            sample.worse++;
            console.log("Regression", { preset, low, upper, fingers, time: sample.time });
          }
        }
      }
    }
  }
  console.log(JSON.stringify({ preset, size, reachable, changed, samples }));
}
