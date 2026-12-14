// Run from the repository root with the lockfile dependencies installed.
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const { values: { mode: onlyMode, continuous } } = parseArgs({
  options: { mode: { type: "string" }, continuous: { type: "boolean" } },
});

const root = resolve("package.json");
const load = createJiti(root, { fsCache: false, jsx: true });
const { solveFingering } = load("./src/solver/solveFingering.ts");
const { DEFAULT_HAND_SPAN_PROFILE: profile } = load("./src/domain/types.ts");
const cost = load("./src/solver/costModel.ts");
const { parseMusicXml } = load("./src/musicxml/parser.ts");
const { buildPracticeSteps } = load("./src/practice/waitingMode.ts");
const { contactBadges, upcomingLayout } = load("./src/components/PianoHands.tsx");
const { PianoMotion, scoreTracks } = load("./src/physics/trajectory.ts");
const { STEP, travel } = load("./src/physics/piano.ts");
const { buildHandPostureIndex, computeDualHandPostureFrameAtTime } =
  load("./src/components/handPostureModel.ts");
const { createLumikeyPrior, parseLumikeyWeightBinary } = load("./src/prior/lumikeyTransformer.ts");
const weights = side => parseLumikeyWeightBinary(readFileSync(`public/models/lumikey-prior-${side}.bin`));
const priorModel = createLumikeyPrior({ left: weights("left"), right: weights("right") });
const { createTemporalPrior } = load("./src/prior/temporal.ts");
const temporal = createTemporalPrior(readFileSync("public/models/temporal-v1.bin"));
const { createSequencePrior } = load("./src/prior/sequence.ts");
const sequence = createSequencePrior(readFileSync("public/models/sequence-v1.bin"));

const doc = parseMusicXml(readFileSync("test-corpus/05-realworld-wuchang.musicxml", "utf8"),
  { DOMParser: new JSDOM("").window.DOMParser });
const stepsByTime = new Map(buildPracticeSteps(doc, "both")
  .filter(step => !step.isGrace).map(step => [step.onsetSec, step]));

function fragment(chords, hand = "RH", dt = 0.125) {
  const ticks = Math.round(dt * 960);
  return chords.map((midis, i) => {
    const common = { onsetTick: i * ticks, onsetSec: i * dt, hand, isGrace: false, measureIndex: 0 };
    const notes = midis.map((midi, j) => ({
      ...common, noteUid: i + "-" + j, midi, durationTick: ticks, durationSec: dt,
      voice: "1", staff: hand === "RH" ? 1 : 2, isTieStart: false, isTieStop: false,
    }));
    return { ...common, sliceId: "s" + i, phraseId: 0, notes, heldNotes: [] };
  });
}

function solve(fn, slices, options, settings = profile) {
  const result = fn(slices, settings, options);
  if (options.priorModel) assert.ok(result.priorUsed, result.priorFallbackReason);
  return result;
}

function examples(fn, options) {
  function run(slices) {
    const r = solve(fn, slices, options);
    return {
      fingers: slices.map(s => s.notes.map(n => r.fingerByNoteUid[n.noteUid])),
      warnings: r.warnings.map(w => w.label), releases: Object.values(r.earlyReleasesByNoteUid ?? {}),
    };
  }
  let pinkyTwice = 0, sameFinger = 0, warnings = 0, total = 0;
  let example;
  for (const hand of ["RH", "LH"]) for (let root = 60; root < 72; root++) for (const third of [3, 4]) {
    const [a, b] = fragment([[root, root + third, root + 7], [hand === "RH" ? root + 9 : root - 2]], hand);
    const r = run([a, b]);
    const [f, g] = r.fingers;
    total++;
    if (f.includes(g[0])) sameFinger++;
    if (f.includes(5) && g[0] === 5) pinkyTwice++;
    if (r.warnings.length) warnings++;
    if (hand === "RH" && root === 60 && third === 4) {
      const vertical = (s, t) => cost.computeVerticalCost(s, t, new Map(), profile);
      const parts = [vertical(a, f), cost.computeHorizontalCost(a, f, b, g, profile), vertical(b, g)];
      example = { ...r, classicCost: parts.reduce((sum, part) => sum + part.cost, 0),
        unreachable: parts.some(p => p.hasUnreachableSpan) };
    }
  }
  const holds = [62, 69].map(midi => {
    const pair = fragment([[midi], [60, 64, 67]], "RH", .25);
    const note = pair[0].notes[0];
    Object.assign(note, { anchorFinger: midi === 62 ? 3 : 4, durationTick: 480, durationSec: .5, voice: "2" });
    pair[1].heldNotes = [{ noteUid: note.noteUid, midi, onsetTick: 0, endTick: 480 }];
    return { midi, ...run(pair) };
  });
  return { total, sameFinger, pinkyTwice, warnings, example, holds };
}

// Sample the production controller and the actual badge positions. A failed
// hand remains a failure even though the UI can display its target keys.
function geometry(result, settings) {
  const index = buildHandPostureIndex(doc, result, settings);
  const play = new PianoMotion(scoreTracks(index), settings.preset);
  const times = [...new Set(doc.onsetSlices.map(s => s.onsetSec))];
  const stats = {frames: times.length, ok: 0, oneFailed: 0, bothFailed: 0, ambiguous: 0,
    missing: 0, extra: 0, overlap: 0, labelCollisions: 0, previewCollisions: 0};
  const stills = { total: 0, ok: 0, adjusted: 0, collisions: 0 };
  // Cover every physics step, including lifts and transfers. Interleave the
  // existing attack samples so this pass never needs a second simulation.
  const steps = { frames: 0, ok: 0, missing: 0, extra: 0, overlap: 0, ambiguous: 0, hidden: 0 };
  // A pad can regain pressure before the action has reset. Count physical
  // threshold crossings separately from matching a contact during its window.
  const lastUp = new Map();
  const observed = new Map();
  const tracks = Object.values(play.tracks);
  for (const onset of times) {
    const t = onset + .04;
    if (continuous) while (steps.frames * STEP <= t) {
      const sec = steps.frames++ * STEP;
      const world = play.at(sec);
      const check = play.check(sec, world);
      if (!check.invalidHands.size) steps.ok++;
      if (check.hiddenHands.size) steps.hidden++;
      if (check.missing.length) steps.missing++;
      if (check.extra.length) steps.extra++;
      if (check.overlap > 5) steps.overlap++;
      if (check.ambiguous) steps.ambiguous++;
      for (const k of world.keys) if (k.depth < 0.6 * travel(k.black)) lastUp.set(k.midi, sec);
      for (const track of tracks) {
        for (const note of track.poses[track.at(sec)].down.values()) {
          if (!observed.has(note)) observed.set(note, null);
          if (observed.get(note) === null && !check.missing.includes(note)) {
            observed.set(note, lastUp.get(note.midi) ?? -Infinity);
          }
        }
      }
    }
    const world = play.at(t);
    const c = play.check(t,world);
    const f = computeDualHandPostureFrameAtTime(index,t);
    if (c.invalidHands.size === 0) stats.ok++;
    else if(c.invalidHands.size === 1) stats.oneFailed++;
    else stats.bothFailed++;
    if (c.ambiguous) stats.ambiguous++;
    if (c.missing.length) stats.missing++;
    if (c.extra.length) stats.extra++;
    if (c.overlap > 5) stats.overlap++;
    const current = contactBadges(f,world,c.invalidHands);
    const next = upcomingLayout(f);
    function collide(list, threshold) {
      return list.some((a,i) => list.slice(0,i).some(b => Math.hypot(a.x-b.x,a.y-b.y)<threshold-1e-6));
    }
    if (collide(current,22)) stats.labelCollisions++;
    if (collide(next,14)) stats.previewCollisions++;
    const step = stepsByTime.get(onset);
    if (!continuous && step) {
      const duration = Math.min(step.expectedDurationSec, ...step.expectedNotes.map(n => n.durationSec));
      const still = play.practiceFrame(onset, duration);
      const pose = computeDualHandPostureFrameAtTime(index, still.time);
      stills.total++;
      if (still.check.invalidHands.size === 0) stills.ok++;
      if (still.time < onset + Math.min(.04, duration / 2)) stills.adjusted++;
      if (collide(contactBadges(pose, still.world, still.check.invalidHands), 22)) stills.collisions++;
    }
  }
  if (!continuous) return { ...stats, stills };
  const notes = { observed: observed.size, neverPressed: 0, repeats: 0, reattacked: 0 };
  for (const depression of observed.values()) if (depression === null) notes.neverPressed++;
  for (const { poses } of tracks) {
    for (let i = 1; i < poses.length; i++) {
      for (const n of poses[i].down.values()) {
        if (n.start !== poses[i].time || n.substitution || !observed.has(n)) continue;
        const prev = [...poses[i - 1].down.values()].find(p => p.midi === n.midi && p.end === n.start);
        if (!prev) continue;
        notes.repeats++;
        const a = observed.get(prev), b = observed.get(n);
        if (a != null && b != null && b > a) notes.reattacked++;
      }
    }
  }
  return { ...stats, steps, notes };
}

const modes = [
  ["sequence", { priorModel: sequence }],
  ["temporal", { priorModel: temporal }],
  ["classic", {}],
  ["assist", { priorModel, priorLambda: .85 }],
];
if (onlyMode && !modes.some(([mode]) => mode === onlyMode)) throw new Error("Unknown mode " + onlyMode);
for (const [mode, options] of modes) {
  if (onlyMode && mode !== onlyMode) continue;
  const cases = examples(solveFingering, options);
  console.log(JSON.stringify({mode,...cases}));
  assert.equal(cases.sameFinger, 0);
  assert.ok(cases.holds.every(h => h.releases.length === 0));
  for (const preset of ["M","S","L"]) {
    const settings = { ...profile, preset };
    const result = solve(solveFingering, doc.onsetSlices, options, settings);
    const releases = Object.values(result.earlyReleasesByNoteUid ?? {});
    const stats = geometry(result,settings);
    console.log(JSON.stringify({ mode, preset, warnings: result.warnings.length,
      danger: result.warnings.filter(c => c.severity === "danger").length,
      early: releases.filter(r => r.reason !== "pedal").length, ...stats }));
    assert.equal(stats.labelCollisions + stats.previewCollisions, 0);
    if (stats.stills) assert.equal(stats.stills.collisions, 0);
  }
}

// Additional checks for the shared key-contact decision, classic M.
const { localResolveFingering } = load("./src/solver/localResolve.ts");
const classic = solveFingering(doc.onsetSlices, profile);
const first = doc.onsetSlices.find(s => s.hand === "LH").notes[0].noteUid;
const right = doc.noteEvents.filter(n => n.hand === "RH");
const releases = r => right.filter(n => r.earlyReleasesByNoteUid?.[n.noteUid]).length;
for (const mode of ["phrase", "pinOnly"]) {
  const override = { mode, finger: 4 };
  const edited = localResolveFingering({
    onsetSlices: doc.onsetSlices, priorFingerByNoteUid: classic.fingerByNoteUid,
    priorReleases: classic.earlyReleasesByNoteUid,
    targetNoteUid: first, override, anchors: { [first]: override }, profile,
  });
  const changed = right.filter(n => classic.fingerByNoteUid[n.noteUid] !== edited.fingerByNoteUid[n.noteUid]);
  console.log(JSON.stringify({ mode, first, rightChanged: changed.length,
    rightReleases: [releases(classic), releases(edited)] }));
}
const index = buildHandPostureIndex(doc, classic, profile);
const note = doc.noteEvents.find(n => n.measureIndex === 35 && n.hand === "RH" && n.midi === 65);
const release = classic.earlyReleasesByNoteUid[note.noteUid];
const tick = release.releaseTick + 3;
const sec = release.releaseSec + 3 * 60 / (73 * 24); // 73 BPM, 24 ticks per quarter in this measure
const frame = computeDualHandPostureFrameAtTime(index, sec);
console.log(JSON.stringify({ note: note.noteUid, release, tick,
  pedalDown: doc.pedalIntervals.some(p => p.startTick <= tick && tick < p.endTick),
  nextPedal: doc.pedalIntervals.find(p => p.startTick > tick),
  display: frame.activeKeyHighlights.get(note.midi) }));
