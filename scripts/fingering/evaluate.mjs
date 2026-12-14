// Re-run the browser solver on normalized score data. See docs/practice-and-fingering.md.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createJiti } from "jiti";

const heldOut = ["ranote-test", "pdmx-test"];
const corpora = new Map([
  ["abc", "Beringer"], ["mut", "Mutopia etudes"], ["chopin", "Chopin"],
  ["ranote-test", "Czerny Op. 849"], ["pdmx-test", "PDMX holdout"],
]);
const { positionals: [directory], values } = parseArgs({
  allowPositionals: true,
  options: {
    prepare: { type: "boolean" }, timing: { type: "boolean" }, baseline: { type: "string" },
    sequence: { type: "string" }, compare: { type: "boolean" }, locks: { type: "boolean" },
    breakdown: { type: "boolean" },
    strength: { type: "string" },
    json: { type: "string" }, model: { type: "string" }, set: { type: "string" }, "by-piece": { type: "boolean" },
  },
});
if (!directory && (!values.timing || values.prepare)) throw new Error("Pass a dataset folder. See npm run dataset:fingering -- --help.");
if (values.set === "dev") corpora.set("dev", "Validation");
if (values.set === "text") corpora.set("text", "Exploratory text marks");
if (values.set === "holdout") corpora.set("holdout", "Combined holdout");
if (values.set && !corpora.has(values.set)) throw new Error("Expected --set dev, holdout, text, " + [...corpora.keys()].join(", "));
const read = name => JSON.parse(readFileSync(join(directory, name + ".json"), "utf8"));
const baseline = values.baseline && resolve(values.baseline);
const load = createJiti(resolve("package.json"), { fsCache: false });

function splitFor(name) {
  if (name === "dev") return "dev";
  if (name === "holdout" || heldOut.includes(name)) return "test";
}

function hasExport(name) {
  const part = splitFor(name);
  return part && existsSync(join(directory, `sequence-${part}.json`));
}

function examplesFor(name) {
  const tagged = (rows, edition) => rows.map(row => ({ ...row, edition }));
  // Share the exact split files and checksums used by the trainer. Older
  // work folders can still be evaluated from their component files below.
  if (hasExport(name)) {
    const part = splitFor(name);
    const path = join(directory, `sequence-${part}.json`);
    const bytes = readFileSync(path);
    const lock = JSON.parse(readFileSync(new URL("./dataset-v1.json", import.meta.url)));
    if (createHash("sha256").update(bytes).digest("hex") !== lock[part].sha256) {
      throw new Error("Unexpected dataset in " + path);
    }
    const rows = JSON.parse(bytes);
    if (heldOut.includes(name)) return rows.filter(row => row.source + "-test" === name);
    const sources = { mutopia: "Mutopia", ranote: "RANOTE", pdmx: "PDMX" };
    return rows.map(row => ({
      ...row,
      edition: part === "dev" ? sources[row.source] : corpora.get(row.source + "-test"),
    }));
  }
  if (name === "holdout") {
    return heldOut.flatMap(file => tagged(read(file), corpora.get(file)));
  }
  if (name !== "dev") return read(name);
  return [
    ...tagged(read("complete").filter(row => row.cat === "dev"), "Mutopia"),
    ...tagged(read("ranote-dev"), "RANOTE"),
    ...tagged(read("pdmx-dev"), "PDMX"),
  ];
}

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

// Expose every fourth printed finger and score only the remaining digits.
// With several editions, use the same primary reference for pins and scoring.
function evaluationInput(source) {
  if (!values.locks) return { example: source, slices: makeSlices(source) };
  let count = 0;
  const anchors = source.labels[0].map(f => f && ++count % 4 === 0 ? f : 0);
  const hidden = source.labels[0].map((f, i) => anchors[i] ? 0 : f);
  return { example: { ...source, labels: [hidden], anchors }, slices: makeSlices(source, anchors) };
}

// Compare all methods on the same annotated attacks. Use the primary
// edition so the grouping by reference finger stays independent of predictions.
function groupAttacks(groups, slices, { labels: [labels], edition }) {
  let i = 0;
  const attacks = [];
  for (const { notes, hand, heldNotes } of slices) {
    const kind = notes.length > 1 ? "chord" : heldNotes.length ? "over held notes" : "single";
    for (const note of notes) {
      const finger = labels[i++];
      if (!finger) continue;
      const names = [hand, kind, hand + " " + kind, "finger " + finger];
      if (edition) names.push(edition);
      const rows = names.map(name => {
        const row = groups[name] ??= { labels: 0 };
        row.labels++;
        return row;
      });
      attacks.push({ uid: note.noteUid, finger, rows });
    }
  }
  return attacks;
}

function count(stats, example, result) {
  const { notes, labels, sec, anchors } = example;
  const predicted = notes.map((_, i) => result.fingerByNoteUid["n" + i]);
  if (result.warnings) {
    for (const cue of result.warnings) {
      if (cue.severity === "danger") stats.danger++;
      else stats.warn++;
    }
    stats.repaired += result.repairedAnchorUids?.length ?? 0;
  } else {
    // Greedy predictions have no diagnostic pass.
    stats.warn = stats.danger = stats.repaired = null;
  }
  if (anchors) {
    stats.pinned = (stats.pinned ?? 0) + anchors.filter(Boolean).length;
    stats.retained = (stats.retained ?? 0) + anchors.filter((f, i) => f && f === predicted[i]).length;
  }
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

function baselineModel() {
  // a668c4d used Lumikey, 9bec883 used the first TCN.
  const module = join(baseline, "src/prior/temporal.ts");
  return existsSync(module)
    ? load(module).createTemporalPrior(readFileSync("public/models/temporal-v1.bin"))
    : loadLumikey(baseline);
}

function timeSolves(solve, makeTemporal, makeSequence, lumikey) {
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
    const previous = baselineModel();
    measure("Baseline default", () => assisted(old.solveFingering, previous));
  }
  const target = doc.noteEvents.find(n => !n.isTieStop && n.hand === "RH" && n.measureIndex >= 20);
  for (const [name, create] of [["Sequence", makeSequence], ["TCN", makeTemporal]]) {
    const priorModel = create();
    const initial = measure(name + " + solver", () => assisted(solve, priorModel));
    // Warm movement tables, fresh neural predictions on every iteration.
    measure(name + " + solver (fresh predictions)", () => assisted(solve, create()));
    const finger = initial.fingerByNoteUid[target.noteUid] === 5 ? 4 : 5;
    const override = { finger, mode: "phrase" };
    measure(name + " + local anchor edit", () => checked(localResolveFingering({
      onsetSlices: doc.onsetSlices, priorFingerByNoteUid: initial.fingerByNoteUid, priorModel,
      targetNoteUid: target.noteUid, override, anchors: { [target.noteUid]: override },
    })));
  }
  measure("Classic", () => solve(doc.onsetSlices));
  if (!values.compare) measure("Lumikey + solver", () => assisted(solve, lumikey));
}

function evaluate(solve) {
  const { buildPriorTableForSlices, argmax5 } = load("./src/prior/lumikeyAdapter.ts");
  const { createTemporalPrior } = load("./src/prior/temporal.ts");
  const { createSequencePrior } = load("./src/prior/sequence.ts");
  const weights = readFileSync(values.model ?? "public/models/temporal-v1.bin");
  const sequenceWeights = readFileSync(values.sequence ?? "public/models/sequence-v1.bin");
  const lumikey = values.compare ? null : loadLumikey(process.cwd());
  if (values.timing) return timeSolves(solve, () => createTemporalPrior(weights),
    () => createSequencePrior(sequenceWeights), lumikey);
  const temporal = createTemporalPrior(weights);
  let sequence = createSequencePrior(sequenceWeights);
  if (values.strength !== undefined) {
    const strength = Number(values.strength);
    if (!(strength > 0 && Number.isFinite(strength))) throw new Error("Expected --strength > 0");
    sequence = { ...sequence, defaultLambda: strength };
  }
  const greedy = model => slices => {
    const table = buildPriorTableForSlices(slices, model).noteLogProbsByUid;
    return { fingerByNoteUid: Object.fromEntries(Object.entries(table).map(([uid, row]) => [uid, argmax5(row)])) };
  };
  const constrained = (solver, priorModel) => slices => {
    const result = solver(slices, undefined, { priorModel });
    if (priorModel && !result.priorUsed) throw new Error(result.priorFallbackReason || "Missing prediction");
    return result;
  };
  const methods = {
    "TCN + solver": constrained(solve, temporal),
    "Sequence only": greedy(sequence),
    "Sequence + solver": constrained(solve, sequence),
  };
  if (values.locks) {
    // Same hard constraints in the solver. Remove just the evidence supplied to the CRF.
    methods["Locks in solver only"] = constrained(solve, {
      ...sequence,
      logProbs: (hand, notes) => sequence.logProbs(hand, notes.map(n => ({ ...n, anchorFinger: undefined }))),
    });
  }
  if (!values.compare) Object.assign(methods, {
    Classic: constrained(solve),
    "Lumikey only": greedy(lumikey),
    "TCN only": greedy(temporal),
    "Lumikey + solver": constrained(solve, lumikey),
  });
  if (baseline) {
    const old = load(join(baseline, "src/solver/solveFingering.ts"));
    if (!values.compare) methods["Baseline classic"] = constrained(old.solveFingering);
    methods["Baseline default"] = constrained(old.solveFingering, baselineModel());
  }
  const report = {};
  for (const [filename, name] of corpora) {
    if (values.set && values.set !== filename) continue;
    if (!values.set && !hasExport(filename) && !existsSync(join(directory, filename + ".json"))) continue;
    const groups = new Map([[name, {}]]);
    const breakdown = {};
    const sources = examplesFor(filename);
    if (!sources.length) throw new Error("No examples in " + filename);
    let progress = Date.now();
    for (const [index, source] of sources.entries()) {
      if (Date.now() - progress > 15000) {
        console.error(`${name} · ${index}/${sources.length} hands`);
        progress = Date.now();
      }
      const { example, slices } = evaluationInput(source);
      const attacks = values.breakdown ? groupAttacks(breakdown, slices, example) : [];
      const keys = [name];
      if (values["by-piece"] || values.json || filename === "holdout") {
        keys.push(example.name.replace(/-(LH|RH)$/, ""));
      }
      for (const [key, predict] of Object.entries(methods)) {
        const result = predict(slices);
        for (const { uid, finger, rows } of attacks) {
          const hit = Number(result.fingerByNoteUid[uid] === finger);
          for (const row of rows) row[key] = (row[key] ?? 0) + hit;
        }
        for (const group of keys) {
          if (!groups.has(group)) groups.set(group, {});
          const stats = groups.get(group);
          stats[key] ??= { hits: 0, labels: 0, whole: 0, sequences: 0, chordPairs: 0, quickReuse: 0, warn: 0, danger: 0, repaired: 0 };
          count(stats[key], example, result);
        }
      }
    }
    report[filename] = Object.fromEntries(groups);
    for (const [label, stats] of groups) {
      if (label !== name && !values["by-piece"]) continue;
      console.log(label);
      console.table(stats);
    }
    if (filename === "holdout") {
      const previous = baseline ? "Baseline default" : "TCN + solver";
      const current = "Sequence + solver";
      const totals = groups.get(name);
      const gain = totals[current].hits - totals[previous].hits;
      const changes = { improved: 0, worse: 0, tied: 0 };
      let before = 0, after = 0, pieces = 0;
      const excluded = [];
      for (const [label, stats] of groups) {
        if (label === name || !stats[current].labels) continue;
        const { hits, labels } = stats[current];
        const delta = hits - stats[previous].hits;
        changes[delta > 0 ? "improved" : delta < 0 ? "worse" : "tied"]++;
        before += stats[previous].hits / labels;
        after += hits / labels;
        pieces++;
        // Drop both hands of one score at a time. This checks whether a
        // single long, densely marked score accounts for the aggregate gain.
        const others = totals[current].labels - labels;
        if (others > 0) excluded.push(100 * (gain - delta) / others);
      }
      console.log("Scores vs " + previous, changes);
      const mean = sum => (100 * sum / pieces).toFixed(2) + "%";
      if (pieces) console.log("Equal-weight mean per score", mean(before), "->", mean(after));
      if (excluded.length) console.log("Gain excluding one score at a time (percentage points)",
        Math.min(...excluded).toFixed(2), "to", Math.max(...excluded).toFixed(2));
    }
    if (values.breakdown) {
      report[filename + "-breakdown"] = breakdown;
      console.log("Matched digits by source, hand, texture and printed finger (primary edition)");
      console.table(breakdown);
    }
  }
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
}

const { solveFingering } = load("./src/solver/solveFingering.ts");
if (values.prepare) prepare(solveFingering);
else evaluate(solveFingering);
