// Evaluate v2 structured potentials inside the TypeScript solver + calibrate weights.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { createJiti } from "jiti";

const load = createJiti(resolve("package.json"), { fsCache: false });
const { solveFingering } = load("./src/solver/solveFingering.ts");
const { DEFAULT_HAND_SPAN_PROFILE } = load("./src/domain/types.ts");

const { values } = parseArgs({
  options: {
    "data-json": { type: "string" },
    "potentials-json": { type: "string" },
    unary: { type: "string", default: "1.0" },
    transition: { type: "string", default: "1.0" },
    "intra-chord": { type: "string", default: "0.7" },
    ergonomic: { type: "string", default: "0.5" },
    locks: { type: "boolean", default: false },
    breakdown: { type: "boolean", default: false },
    calibrate: { type: "boolean", default: false },
    "use-marginals": { type: "boolean", default: false },
  },
});

const rows = JSON.parse(readFileSync(values["data-json"], "utf8"));
const potentials = JSON.parse(readFileSync(values["potentials-json"], "utf8"));

function makeSlices(row, anchors) {
  const { notes, hand, sec } = row;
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
  for (const s of slices) s.notes.sort((a, b) => a.midi - b.midi);
  return slices;
}

function buildPriorTable(row, pred, sw) {
  const unaryLogitsByUid = {};
  const noteLogProbsByUid = {};
  const uSource = values["use-marginals"] ? pred.marg_log_probs : pred.unary;
  uSource.forEach((vec, i) => {
    unaryLogitsByUid["n" + i] = Float32Array.from(vec);
  });
  pred.marg_log_probs.forEach((vec, i) => {
    noteLogProbsByUid["n" + i] = Float32Array.from(vec);
  });
  const transitionLogitsByPair = new Map();
  for (const [u, v, mat] of pred.voice_pairs) {
    transitionLogitsByPair.set(`n${u}->n${v}`, Float32Array.from(mat));
  }
  const intraChordLogitsByPair = new Map();
  for (const [u, v, mat] of pred.intra_pairs) {
    intraChordLogitsByPair.set(`n${u}->n${v}`, Float32Array.from(mat));
  }
  return {
    noteLogProbsByUid,
    lambda: 1.0,
    perNoteCap: 6.0,
    unaryLogitsByUid,
    transitionLogitsByPair,
    intraChordLogitsByPair,
    structuredWeights: {
      unary: sw.unary,
      transition: sw.transition,
      intraChord: sw.intraChord,
      chordTuple: 0.0,
      ergonomic: sw.ergonomic,
    },
  };
}

function runEval(sw) {
  let hits = 0, total = 0, whole = 0, chordPairs = 0, quickReuse = 0, warn = 0, danger = 0;
  const byGroup = {};
  const addGroup = (k, hit) => {
    byGroup[k] ??= { hits: 0, total: 0 };
    byGroup[k].total++;
    byGroup[k].hits += hit;
  };
  for (const row of rows) {
    const pred = potentials[row.name];
    if (!pred) throw new Error("Missing prediction for " + row.name);
    let anchors = null;
    let evalLabels = row.labels[0];
    if (values.locks) {
      let c = 0;
      anchors = evalLabels.map(f => (f && ++c % 4 === 0 ? f : 0));
      evalLabels = evalLabels.map((f, i) => (anchors[i] ? 0 : f));
    }
    const slices = makeSlices(row, anchors);
    const prior = buildPriorTable(row, pred, sw);
    const res = solveFingering(slices, DEFAULT_HAND_SPAN_PROFILE, { prior });
    warn += res.warnings.filter(w => w.severity === "warn").length;
    danger += res.warnings.filter(w => w.severity === "danger").length;

    const predicted = row.notes.map((_, i) => res.fingerByNoteUid["n" + i]);
    const slots = evalLabels.filter(Boolean).length;
    let rowHits = 0;
    for (const slice of slices) {
      const kind = slice.notes.length > 1 ? "chord" : slice.heldNotes.length ? "over held" : "single";
      for (const n of slice.notes) {
        const idx = Number(n.noteUid.slice(1));
        const gt = evalLabels[idx];
        if (!gt) continue;
        const h = Number(predicted[idx] === gt);
        rowHits += h;
        if (values.breakdown) {
          addGroup(row.hand, h);
          addGroup(kind, h);
          addGroup(`${row.hand} ${kind}`, h);
          addGroup(`finger ${gt}`, h);
          if (row.source) addGroup(row.source, h);
        }
      }
    }
    hits += rowHits;
    total += slots;
    if (rowHits === slots) whole++;
    for (let i = 1; i < row.notes.length; i++) {
      const [tick, , pitch] = row.notes[i];
      const [prev, , prevPitch] = row.notes[i - 1];
      for (let j = i - 1; j >= 0 && row.notes[j][0] === tick; j--) {
        if (predicted[i] === predicted[j]) chordPairs++;
      }
      if (prev !== tick && pitch !== prevPitch && (tick - prev) * row.sec <= 0.35 &&
          predicted[i] === predicted[i - 1] && row.notes[i - 2]?.[0] !== prev && row.notes[i + 1]?.[0] !== tick) {
        quickReuse++;
      }
    }
  }
  return { hits, total, match: hits / Math.max(1, total), whole, chordPairs, quickReuse, warn, danger, byGroup };
}

if (values.calibrate) {
  let best = null;
  for (const ergonomic of [0.02, 0.05, 0.12, 0.25, 0.45]) {
    for (const transition of [0.0, 0.25, 0.6, 1.0]) {
      for (const intraChord of [0.25, 0.6, 1.0]) {
        const sw = { unary: 1.0, transition, intraChord, ergonomic };
        const r = runEval(sw);
        const line = { ...sw, match: +(r.match * 100).toFixed(2), hits: r.hits, total: r.total, chordPairs: r.chordPairs, quickReuse: r.quickReuse, danger: r.danger };
        console.log(JSON.stringify(line));
        if (!best || (r.chordPairs === 0 && r.hits > best.r.hits)) {
          best = { sw, r };
        }
      }
    }
  }
  console.log("BEST:", JSON.stringify({ ...best.sw, match: +(best.r.match * 100).toFixed(2), hits: best.r.hits, total: best.r.total }));
} else {
  const sw = {
    unary: Number(values.unary),
    transition: Number(values.transition),
    intraChord: Number(values["intra-chord"]),
    ergonomic: Number(values.ergonomic),
  };
  const r = runEval(sw);
  console.log(JSON.stringify({ ...sw, hits: r.hits, total: r.total, match: +(r.match * 100).toFixed(2), whole: r.whole, chordPairs: r.chordPairs, quickReuse: r.quickReuse, warn: r.warn, danger: r.danger }));
  if (values.breakdown) console.table(r.byGroup);
}
