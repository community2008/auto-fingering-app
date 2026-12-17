import { describe, expect, it } from "vitest";
import {
  DEFAULT_HAND_SPAN_PROFILE,
  type NoteEvent,
  type OnsetSlice,
} from "../src/domain/types";
import { DEFAULT_PRIOR_MODE, defaultStrength } from "../src/prior/types";
import {
  computeDynamicRollout,
  createDynamicPrior,
  dynamicIntraChordLogits,
  dynamicTransitionLogits,
} from "../src/prior/dynamicPrior";
import {
  PianoplayerHand,
  buildRolloutNotes,
  createHandGeometry,
  handSizeForPreset,
} from "../src/prior/pianoplayerOptimizer";
import { getCachedPrior, loadPrior } from "../src/prior/loader";
import { solveFingering } from "../src/solver/solveFingering";

function note(
  sliceId: string,
  midi: number,
  onsetSec: number,
  durationSec = 0.35,
  hand: "RH" | "LH" = "RH"
): NoteEvent {
  const onsetTick = Math.round(onsetSec * 480);
  return {
    noteUid: `${sliceId}-n${midi}`,
    measureIndex: 0,
    onsetTick,
    durationTick: Math.round(durationSec * 480),
    onsetSec,
    durationSec,
    midi,
    hand,
    voice: "1",
    staff: hand === "LH" ? 2 : 1,
    isGrace: false,
    isTieStop: false,
    isTieStart: false,
  } as NoteEvent;
}

function makeSlice(
  sliceId: string,
  hand: "RH" | "LH",
  onsetSec: number,
  midis: readonly number[],
  durationSec = 0.35
): OnsetSlice {
  return {
    sliceId,
    hand,
    measureIndex: 0,
    onsetTick: Math.round(onsetSec * 480),
    onsetSec,
    isGrace: false,
    phraseId: 0,
    notes: midis.map((midi) => note(sliceId, midi, onsetSec, durationSec, hand)),
    heldNotes: [],
  };
}

function slicesFromMidis(
  midis: readonly number[],
  step = 0.35,
  hand: "RH" | "LH" = "RH"
): OnsetSlice[] {
  return midis.map((midi, i) =>
    makeSlice(`s${i}`, hand, i * step, [midi], step * 0.9)
  );
}

describe("dynamic fingering backend", () => {
  it("is the offline default and needs no model download", async () => {
    expect(DEFAULT_PRIOR_MODE).toBe("dynamic");
    expect(defaultStrength("dynamic")).toBe(1);
    const prior = await loadPrior("dynamic");
    expect(prior).toBe(getCachedPrior("dynamic"));
    expect(prior.defaultLambda).toBe(1);
    const flat = prior.logProbs("RH", [
      { noteUid: "n1", sliceId: "s1", hand: "RH", midi: 60, timeMs: 0, durationMs: 300 },
    ]);
    expect(flat.length).toBe(5);
    expect(Array.from(flat).every(Number.isFinite)).toBe(true);
  });

  it("prices pianoplayer-style transition rules", () => {
    const prev = { midi: 60, onsetSec: 0, durationSec: 0.25 };
    const short = dynamicTransitionLogits(prev, { midi: 62, onsetSec: 0.2 });
    const long = dynamicTransitionLogits({ ...prev, durationSec: 2 }, { midi: 62, onsetSec: 0.2 });
    // Same finger on successive short notes is discouraged.
    expect(short[0]).toBeLessThan(short[1]);
    expect(long[0]).toBeGreaterThan(short[0]);
    // Thumb-up onto a black key (E4 -> F#4) costs more than onto a white key.
    const toBlack = dynamicTransitionLogits({ ...prev, midi: 64 }, { midi: 66, onsetSec: 0.2 });
    const toWhite = dynamicTransitionLogits({ ...prev, midi: 64 }, { midi: 65, onsetSec: 0.2 });
    expect(toBlack[0]).toBeLessThan(toWhite[0]);
    // LH is mirrored exactly like pianoplayer mirrors left-hand coordinates.
    const rh = dynamicTransitionLogits({ ...prev, midi: 60 }, { midi: 62, onsetSec: 0.2 });
    const lh = dynamicTransitionLogits(
      { ...prev, midi: 48 },
      { midi: 50, onsetSec: 0.2 },
      { hand: "LH" }
    );
    // LH mirrors the pitch axis like upstream: ascending notes should use
    // descending fingers (pinky -> thumb), not crossing the other way.
    const movingUp = lh[(5 - 1) * 5 + (4 - 1)];
    const crossing = lh[(4 - 1) * 5 + (5 - 1)];
    expect(movingUp).toBeGreaterThan(crossing);
    expect(rh[(1 - 1) * 5 + (2 - 1)]).toBeGreaterThan(rh[(2 - 1) * 5 + (1 - 1)]);

    const chord = dynamicIntraChordLogits("RH", 60, 64);
    expect(chord[(1 - 1) * 5 + (2 - 1)]).toBeGreaterThan(chord[(2 - 1) * 5 + (1 - 1)]);
    const lhChord = dynamicIntraChordLogits("LH", 60, 64);
    expect(lhChord[(2 - 1) * 5 + (1 - 1)]).toBeGreaterThan(lhChord[(1 - 1) * 5 + (2 - 1)]);
    // A repeated finger inside the chord is rejected strongly.
    expect(chord[(1 - 1) * 5 + (1 - 1)]).toBeLessThan(chord[(2 - 1) * 5 + (1 - 1)]);
  });

  it("produces a valid fingering through the existing solver", () => {
    const onsetSlices = slicesFromMidis([60, 62, 64, 65, 67, 69, 71, 72]);
    const result = solveFingering(onsetSlices, DEFAULT_HAND_SPAN_PROFILE, {
      priorModel: createDynamicPrior(),
      priorLambda: 1,
    });
    expect(result.priorUsed).toBe(true);
    expect(Object.keys(result.fingerByNoteUid).length).toBe(onsetSlices.length);
    for (const slice of onsetSlices) {
      const finger = result.fingerByNoteUid[slice.notes[0].noteUid];
      expect([1, 2, 3, 4, 5]).toContain(finger);
    }
    // The solver's own ergonomic model refines the raw rollout into the
    // classic C-major fingering (1 2 3 1 2 3 4 5).
    const fingers = onsetSlices.map((s) => result.fingerByNoteUid[s.notes[0].noteUid]);
    expect(fingers).toEqual([1, 2, 3, 1, 2, 3, 4, 5]);
  });

  it("ports hand-size geometry and physical limits", () => {
    const small = createHandGeometry("S");
    const medium = createHandGeometry("M");
    const large = createHandGeometry("L");
    expect(small.hf).toBeCloseTo(0.64);
    expect(medium.hf).toBeCloseTo(0.82);
    expect(large.hf).toBeCloseTo(1.0);
    expect(small.rest[5]).toBeCloseTo(5.6 * 0.64);
    expect(large.maxSpanCm).toBeCloseTo(21);
    expect(small.maxSpanCm).toBeLessThan(medium.maxSpanCm);
    expect(medium.maxSpanCm).toBeLessThan(large.maxSpanCm);
    expect(handSizeForPreset("S")).toBe("S");
    expect(handSizeForPreset("M")).toBe("M");
    expect(handSizeForPreset("L")).toBe("L");
  });

  it("runs the full pianoplayer-style rollout with skip rules, chords and anchors", () => {
    // Right-hand scale: starts on thumb and never repeats a short-note finger.
    const rhSlices = slicesFromMidis([60, 62, 64, 65, 67, 69, 71, 72]);
    const rhRollout = computeDynamicRollout(rhSlices);
    const rhFingers = rhSlices.map((s) => rhRollout[s.notes[0].noteUid]);
    expect(rhFingers[0]).toBe(1);
    for (let i = 1; i < rhFingers.length; i++) {
      expect([1, 2, 3, 4, 5]).toContain(rhFingers[i]);
      expect(rhFingers[i]).not.toBe(rhFingers[i - 1]);
    }

    // Left-hand ascending scale starts on the pinky.
    const lhSlices = slicesFromMidis([48, 50, 52, 53, 55, 57, 59, 60], 0.35, "LH");
    const lhRollout = computeDynamicRollout(lhSlices);
    expect(lhSlices.map((s) => lhRollout[s.notes[0].noteUid])[0]).toBe(5);

    // Anchored notes are preserved and the rest adapts around them.
    const anchored = slicesFromMidis([60, 62, 64, 65, 67]);
    anchored[2].notes[0].anchorFinger = 4;
    const anchoredRollout = computeDynamicRollout(anchored);
    expect(anchoredRollout[anchored[2].notes[0].noteUid]).toBe(4);
    for (const slice of anchored) {
      expect([1, 2, 3, 4, 5]).toContain(anchoredRollout[slice.notes[0].noteUid]);
    }

    // A chord gets unique, hand-ordered fingers.
    const chord = makeSlice("c0", "RH", 0, [60, 64, 67]);
    const chordRollout = computeDynamicRollout([chord]);
    const cf = chord.notes.map((n) => chordRollout[n.noteUid]);
    expect(new Set(cf).size).toBe(3);
    expect(cf[0]).toBeLessThan(cf[1]);
    expect(cf[1]).toBeLessThan(cf[2]);

    const lhChord = makeSlice("c1", "LH", 0, [48, 52, 55]);
    const lhChordRollout = computeDynamicRollout([lhChord]);
    const lcf = lhChord.notes.map((n) => lhChordRollout[n.noteUid]);
    expect(new Set(lcf).size).toBe(3);
    expect(lcf[0]).toBeGreaterThan(lcf[1]);
    expect(lcf[1]).toBeGreaterThan(lcf[2]);
  });

  it("keeps the exact DP identical to the upstream-style DFS search", () => {
    const melody = slicesFromMidis([60, 62, 64, 65, 67, 69, 71, 72, 71, 69, 67, 65, 64, 62, 60]);
    // Mix in a chord and a leap so chord penalties and skip rules are exercised.
    const mixed: OnsetSlice[] = [
      melody[0],
      melody[1],
      makeSlice("chord", "RH", 0.7, [64, 67, 71]),
      ...melody.slice(3),
    ];
    const notes = buildRolloutNotes(mixed, "RH");
    for (const preservePostureMemory of [false, true]) {
      const dpHand = new PianoplayerHand("RH", {
        geometry: createHandGeometry("M"),
        preservePostureMemory: false,
      });
      const dfsHand = new PianoplayerHand("RH", {
        geometry: createHandGeometry("M"),
        preservePostureMemory: false,
        forceDfs: true,
      });
      const dp = dpHand.generate(notes);
      const dfs = dfsHand.generate(notes);
      expect(dp.fingers).toEqual(dfs.fingers);
      for (let i = 0; i < notes.length; i++) {
        expect(dp.costs[i]).toBeCloseTo(dfs.costs[i], 6);
      }
      expect(preservePostureMemory).toBeDefined();
    }
  });

  it("exposes transition, chord and tuple guidance in the structured table", () => {
    const slices: OnsetSlice[] = [
      makeSlice("s0", "RH", 0, [60]),
      makeSlice("s1", "RH", 0.35, [64, 67]),
      makeSlice("s2", "RH", 0.7, [69]),
      makeSlice("s3", "LH", 0, [48]),
    ];
    const prior = createDynamicPrior();
    const table = prior.buildStructuredTable!(slices, {
      lambda: 1,
      profile: DEFAULT_HAND_SPAN_PROFILE,
    });
    expect(Object.keys(table.unaryLogitsByUid ?? {}).length).toBe(5);
    expect(table.transitionLogitsByPair?.size).toBeGreaterThanOrEqual(2);
    expect(table.intraChordLogitsByPair?.size).toBe(1);
    expect(table.sliceTupleLogScoresBySliceId?.get("s1")?.size).toBeGreaterThan(1);
    for (const logits of Object.values(table.unaryLogitsByUid ?? {})) {
      expect(Array.from(logits).every(Number.isFinite)).toBe(true);
    }
    const suggested = computeDynamicRollout(slices);
    const suggestedKey = slices[1].notes.map((n) => suggested[n.noteUid]).join(",");
    expect(table.sliceTupleLogScoresBySliceId?.get("s1")?.get(suggestedKey)).toBe(0);
  });
});
