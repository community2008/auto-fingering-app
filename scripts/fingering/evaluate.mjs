// Re-run the browser solver on normalized score data. See docs/practice-and-fingering.md.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createJiti } from "jiti";

const corpora = new Map([["abc", "Beringer"], ["mut", "Mutopia etudes"], ["chopin", "Chopin"]]);
const { positionals: [directory], values } = parseArgs({
  allowPositionals: true,
  options: {
    prepare: { type: "boolean" }, timing: { type: "boolean" }, baseline: { type: "string" },
    model: { type: "string" }, set: { type: "string" }, "by-piece": { type: "boolean" },
  },
});
if (!directory) throw new Error("Expected a data directory. Run data.py first.");
if (values.set && !corpora.has(values.set)) throw new Error("Expected --set abc, mut or chopin");
const read = name => JSON.parse(readFileSync(join(directory, name + ".json"), "utf8"));
const baseline = values.baseline && resolve(values.baseline);
const load = createJiti(resolve("package.json"), { fsCache: false });

function makeSlices({ notes, hand, sec }, anchors) {
  const slices = [];
  let prevEnd = 0, phraseId = 0, held = [];
  notes.forEach(([tick, durationTick, midi], i) => {
    let slice = slices.at(-1);
    if (!slice || slice.onsetTick !== tick) {
      if ((tick - prevEnd) * sec >= 0.5) phraseId++;
      held = held.filter(n => n.endTick > tick);
      slice = {
        hand, sliceId: "s" + slices.length, notes: [], onsetTick: tick, onsetSec: tick * sec,
        phraseId, heldNotes: [...held], isGrace: false, measureIndex: Math.floor(tick * sec / 2),
      };
      slices.push(slice);
    }
    const noteUid = "n" + i;
    slice.notes.push({
      noteUid, hand, onsetTick: tick, onsetSec: tick * sec, durationTick, midi,
      measureIndex: slice.measureIndex, durationSec: durationTick * sec, voice: "1",
      staff: hand === "RH" ? 1 : 2, isTieStart: false, isTieStop: false, isGrace: false,
      anchorFinger: anchors?.[i] || undefined,
    });
    held.push({ noteUid, midi, endTick: tick + durationTick, onsetTick: tick });
    prevEnd = Math.max(prevEnd, tick + durationTick);
  });
  return slices;
}

function prepare(solve) {
  const examples = read("train");
  for (const example of examples) {
    if (example.cat !== "train") continue;
    const { fingerByNoteUid } = solve(makeSlices(example, example.labels[0]));
    example.weak = example.notes.map((_, i) => fingerByNoteUid["n" + i] ?? 0);
  }
  writeFileSync(join(directory, "with-weak.json"), JSON.stringify(examples));
}

function count(stats, example, result) {
  const { notes, labels, sec } = example;
  const predicted = notes.map((_, i) => result["n" + i]);
  if (predicted.some(f => !Number.isInteger(f) || f < 1 || f > 5)) {
    throw new Error("Incomplete prediction for " + example.name);
  }
  const slots = labels[0].filter(Boolean).length;
  // One complete reference per excerpt. Never cherry-pick fingers note by note.
  const hits = Math.max(...labels.map(line => line.filter((f, i) => f === predicted[i]).length));
  stats.hits += hits;
  stats.labels += slots;
  stats.whole += Number(hits === slots);
  stats.sequences++;
  for (let i = 1; i < notes.length; i++) {
    const [tick, , pitch] = notes[i];
    const [prev, , prevPitch] = notes[i - 1];
    for (let j = i - 1; j >= 0 && notes[j][0] === tick; j--) {
      if (predicted[i] === predicted[j]) stats.chordPairs++;
    }
    if (prev !== tick && pitch !== prevPitch && (tick - prev) * sec <= 0.35 &&
        predicted[i] === predicted[i - 1] && notes[i - 2]?.[0] !== prev && notes[i + 1]?.[0] !== tick) {
      stats.quickReuse++;
    }
  }
  stats.match = (stats.hits * 100 / stats.labels).toFixed(1) + "%";
}

function loadLumikey(root) {
  const { createLumikeyPrior, parseLumikeyWeightBinary } = load(join(root, "src/prior/lumikeyTransformer.ts"));
  const side = name => parseLumikeyWeightBinary(readFileSync("public/models/lumikey-prior-" + name + ".bin"));
  return createLumikeyPrior({ left: side("left"), right: side("right") });
}

function timeSolves(solve, makeTemporal, lumikey) {
  const { JSDOM } = load("jsdom");
  const { parseMusicXml } = load("./src/musicxml/parser.ts");
  const { localResolveFingering } = load("./src/solver/localResolve.ts");
  const xml = readFileSync("test-corpus/05-realworld-wuchang.musicxml", "utf8");
  const doc = parseMusicXml(xml, { DOMParser: new JSDOM("").window.DOMParser });
  function measure(name, run) {
    const cold = run();
    const warm = Array.from({ length: 5 }, run);
    const times = warm.map(result => result.solveTimeMs).sort((a, b) => a - b);
    console.log(name, { coldMs: cold.solveTimeMs, medianMs: times[2] });
    return cold;
  }
  function checked(result) {
    if (!result.priorUsed) throw new Error(result.priorFallbackReason || "Missing prediction");
    return result;
  }
  const assisted = (solver, priorModel) => checked(solver(doc.onsetSlices, undefined, { priorModel }));
  if (baseline) {
    const old = load(join(baseline, "src/solver/solveFingering.ts"));
    const previous = loadLumikey(baseline);
    measure("Baseline default", () => assisted(old.solveFingering, previous));
  }
  const temporal = makeTemporal();
  const initial = measure("TCN + solver", () => assisted(solve, temporal));
  // A new instance has no cached predictions, even after JIT warm-up.
  measure("TCN + solver (fresh predictions)", () => assisted(solve, makeTemporal()));
  measure("Classic", () => solve(doc.onsetSlices));
  measure("Lumikey + solver", () => assisted(solve, lumikey));
  const target = doc.noteEvents.find(n => !n.isTieStop && n.hand === "RH" && n.measureIndex >= 20);
  const finger = initial.fingerByNoteUid[target.noteUid] === 5 ? 4 : 5;
  const override = { finger, mode: "phrase" };
  measure("TCN + local anchor edit", () => checked(localResolveFingering({
    onsetSlices: doc.onsetSlices, priorFingerByNoteUid: initial.fingerByNoteUid, priorModel: temporal,
    targetNoteUid: target.noteUid, override, anchors: { [target.noteUid]: override },
  })));
}

function evaluate(solve) {
  const { buildPriorTableForSlices, argmax5 } = load("./src/prior/lumikeyAdapter.ts");
  const { createTemporalPrior } = load("./src/prior/temporal.ts");
  const lumikey = loadLumikey(process.cwd());
  const weights = readFileSync(values.model ?? "public/models/temporal-v1.bin");
  if (values.timing) return timeSolves(solve, () => createTemporalPrior(weights), lumikey);
  const temporal = createTemporalPrior(weights);
  const greedy = model => slices => {
    const table = buildPriorTableForSlices(slices, model).noteLogProbsByUid;
    return Object.fromEntries(Object.entries(table).map(([uid, row]) => [uid, argmax5(row)]));
  };
  const constrained = (solver, priorModel) => slices => {
    const result = solver(slices, undefined, { priorModel });
    if (priorModel && !result.priorUsed) throw new Error(result.priorFallbackReason || "Missing prediction");
    return result.fingerByNoteUid;
  };
  const methods = {
    Classic: constrained(solve),
    "Lumikey only": greedy(lumikey),
    "TCN only": greedy(temporal),
    "Lumikey + solver": constrained(solve, lumikey),
    "TCN + solver": constrained(solve, temporal),
  };
  if (baseline) {
    const old = load(join(baseline, "src/solver/solveFingering.ts"));
    methods["Baseline classic"] = constrained(old.solveFingering);
    methods["Baseline default"] = constrained(old.solveFingering, loadLumikey(baseline));
  }
  for (const [filename, name] of corpora) {
    if (values.set && values.set !== filename) continue;
    const groups = new Map([[name, {}]]);
    for (const example of read(filename)) {
      const slices = makeSlices(example);
      const keys = [name];
      if (values["by-piece"]) keys.push(example.name.replace(/-(LH|RH)$/, ""));
      for (const [key, predict] of Object.entries(methods)) {
        const result = predict(slices);
        for (const group of keys) {
          if (!groups.has(group)) groups.set(group, {});
          const stats = groups.get(group);
          stats[key] ??= { hits: 0, labels: 0, whole: 0, sequences: 0, chordPairs: 0, quickReuse: 0 };
          count(stats[key], example, result);
        }
      }
    }
    for (const [label, stats] of groups) {
      console.log(label);
      console.table(stats);
    }
  }
}

const { solveFingering } = load("./src/solver/solveFingering.ts");
if (values.prepare) prepare(solveFingering);
else evaluate(solveFingering);
