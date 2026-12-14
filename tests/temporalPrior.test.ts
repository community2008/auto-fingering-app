import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Hand, OnsetSlice } from "../src/domain/types";
import { buildPriorTableForSlices, slicesToPriorNotes } from "../src/prior/lumikeyAdapter";
import { createSequencePrior, SEQUENCE_MODEL_BYTES } from "../src/prior/sequence";
import { scoreFeatures, SEQUENCE_INPUTS } from "../src/prior/scoreFeatures";
import { computeCandidatePriorCost } from "../src/prior/types";
import { createTemporalPrior } from "../src/prior/temporal";
import { solveFingering } from "../src/solver/solveFingering";
import { DEFAULT_HAND_SPAN_PROFILE } from "../src/domain/types";
import { handleWorkerRequestAsync } from "../src/workers/fingering.worker";

const file = readFileSync("public/models/temporal-v1.bin");
function excerpt(hand: Hand): OnsetSlice[] {
  const events = [
    [0, 4, 48], [0, 1, 52], [0, 1, 55], [1, 1, 59], [2, 2, 60],
    [3, 1, 58], [7, 1, 57], [8, 3, 64],
  ];
  const slices: OnsetSlice[] = [];
  for (const [i, [tick, durationTick, midi]] of events.entries()) {
    const onset = { hand, measureIndex: 0, onsetSec: tick * 0.16, onsetTick: tick, isGrace: false };
    if (slices.at(-1)?.onsetTick !== tick) {
      slices.push({ ...onset, phraseId: 0, notes: [], heldNotes: [], sliceId: "s" + tick });
    }
    slices.at(-1)!.notes.push({
      ...onset, midi, noteUid: "n" + i, durationTick, durationSec: durationTick * 0.16,
      staff: hand === "RH" ? 1 : 2, voice: "1", isTieStart: false, isTieStop: false,
    });
  }
  return slices;
}

describe("local fingering models in the worker", () => {
  it.each(["temporal", "sequence"] as const)("retries bad %s data and reuses the model for edits", async priorMode => {
    const url = `/models/${priorMode}-v1.bin`;
    const bytes = readFileSync("public" + url);
    const fetchWeights = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array(10)))
      .mockResolvedValueOnce(new Response(Uint8Array.from(bytes)));
    vi.stubGlobal("fetch", fetchWeights);
    const request = {
      requestId: 1, priorMode, profile: DEFAULT_HAND_SPAN_PROFILE,
      onsetSlices: excerpt("LH"), customModelBaseUrl: "https://unused.example/models",
    };
    try {
      const failed = await handleWorkerRequestAsync(request);
      expect(failed).toMatchObject({ ok: true, result: { priorUsed: false, priorFallbackReason: expect.any(String) } });
      const progress = vi.fn();
      const [a, b] = await Promise.all([
        handleWorkerRequestAsync(request, progress), handleWorkerRequestAsync({ ...request, requestId: 2 }),
      ]);
      expect(progress).toHaveBeenLastCalledWith({
        requestId: 1, type: "prior-progress", loadedBytes: bytes.length, totalBytes: bytes.length,
      });
      for (const response of [a, b]) expect(response).toMatchObject({ ok: true, result: { priorUsed: true } });
      if (!("result" in a)) throw new Error("No result");
      const edited = await handleWorkerRequestAsync({
        ...request, type: "local-resolve", requestId: 3, priorFingerByNoteUid: a.result.fingerByNoteUid,
        targetNoteUid: "n4", override: { finger: 3, mode: "phrase" }, anchors: { n4: { finger: 3, mode: "phrase" } },
      });
      expect(edited).toMatchObject({ ok: true, result: { priorUsed: true, fingerByNoteUid: { n4: 3 } } });
      expect(fetchWeights.mock.calls).toEqual([[url], [url]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("local temporal fingering model", () => {
  it("matches the PyTorch log-probabilities, including a left-hand chord and zero-padded edges", () => {
    const model = createTemporalPrior(file);
    const reference = {
      LH: [[-4.44829, -5.27826, -4.5126, -2.88746, -0.08718], [-0.22454, -1.87479, -3.30201, -5.23106, -5.1904]],
      RH: [[-0.03627, -4.41931, -5.29518, -5.19806, -4.34027], [-3.53286, -5.06588, -1.43907, -1.02399, -0.99923]],
    };
    for (const hand of ["LH", "RH"] as const) {
      const notes = slicesToPriorNotes(excerpt(hand), hand);
      const output = model.logProbs(hand, notes);
      for (const [i, note] of [0, 4].entries()) {
        const actual = output.subarray(note * 5, (note + 1) * 5);
        for (let f = 0; f < 5; f++) expect(actual[f]).toBeCloseTo(reference[hand][i][f], 4);
      }
      expect(model.logProbs(hand, [])).toHaveLength(0);
    }
  });

  it("rejects truncated, incompatible or corrupt weights", () => {
    expect(() => createTemporalPrior(file.subarray(16))).toThrow();
    for (const i of [0, 8, 100]) {
      const damaged = Uint8Array.from(file);
      damaged[i] ^= 1;
      expect(() => createTemporalPrior(damaged)).toThrow();
    }
  });

  it("falls back to classic if an inference returns an invalid probability table", () => {
    const slices = excerpt("RH");
    const expected = solveFingering(slices).fingerByNoteUid;
    for (const output of [new Float32Array(39), new Float32Array(40).fill(NaN)]) {
      const priorModel = { scoreOnly: true, logProbs: () => output };
      const result = solveFingering(slices, undefined, { priorModel });
      expect(result.priorUsed).toBeUndefined();
      expect(result.priorFallbackReason).toBeTruthy();
      expect(result.fingerByNoteUid).toEqual(expected);
    }
  });

  it("keeps predictions isolated by hand, note order, pitch, timing and duration across edits", () => {
    const prior = createTemporalPrior(file);
    const notes = slicesToPriorNotes(excerpt("RH"), "RH");
    const original = prior.logProbs("RH", notes);
    prior.logProbs("RH", notes).fill(0);
    expect(prior.logProbs("RH", structuredClone(notes))).toEqual(original);
    for (const field of ["midi", "timeMs", "durationMs"] as const) {
      notes[3][field] += field === "midi" ? 1 : 50;
      const fresh = createTemporalPrior(file);
      for (const hand of ["RH", "LH"] as const) {
        expect(prior.logProbs(hand, notes)).toEqual(fresh.logProbs(hand, notes));
      }
    }
    [notes[0], notes[1]] = [notes[1], notes[0]];
    expect(prior.logProbs("RH", notes)).toEqual(createTemporalPrior(file).logProbs("RH", notes));
  });

  it("predicts the whole sequence once and leaves chord and anchor constraints to the solver", () => {
    const prior = createTemporalPrior(file);
    const predict = vi.spyOn(prior, "logProbs");
    const slices = excerpt("RH");
    slices[1].notes[0].anchorFinger = 2;
    const result = solveFingering(slices, undefined, { priorModel: prior });
    expect(predict).toHaveBeenCalledTimes(1);
    expect(result.priorUsed).toBe(true);
    expect(result.fingerByNoteUid.n3).toBe(2);
    expect(new Set(slices[0].notes.map(n => result.fingerByNoteUid[n.noteUid])).size).toBe(3);
  });

  it("balances a shorter context at the start against later copies of the same octave", () => {
    const prior = createTemporalPrior(file);
    for (const hand of ["LH", "RH"] as const) {
      const template = excerpt(hand)[1];
      for (let tonic = 48; tonic < 60; tonic++) {
        const slices = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24].map((semitones, i) => {
          const onset = { onsetTick: i, onsetSec: i / 4 };
          return {
            ...template, ...onset, sliceId: "s" + i,
            notes: [{ ...template.notes[0], ...onset, midi: tonic + semitones, noteUid: "n" + i, durationSec: 0.25 }],
          };
        });
        const result = solveFingering(slices, undefined, { priorModel: prior, priorLambda: 1.25 });
        const path = slices.map(s => result.fingerByNoteUid[s.notes[0].noteUid]);
        expect(path.slice(1, 7), hand + tonic).toEqual(path.slice(8, 14));
      }
    }
  });
});

describe("bidirectional sequence model", () => {
  const weights = readFileSync("public/models/sequence-v1.bin");

  it("uses the Python five-slot held range for a long bass or melody over moving notes", () => {
    const [first] = slicesToPriorNotes(excerpt("RH"), "RH");
    const notes = [60, 62, 64, 65, 67, 69].map((midi, i) => ({
      ...first, midi, timeMs: 125 * i, durationMs: 900, noteUid: "sustain" + i,
    }));
    const { x } = scoreFeatures("RH", notes, "keyboard");
    const field = (i: number, column: number) => x[SEQUENCE_INPUTS * i + column];
    // All five slots overlap in the first and last examples. The second
    // attack has only four future neighbours, plus a zero-padded slot.
    expect(field(0, 85)).toBeCloseTo(2 / 14, 6);
    expect(field(0, 86)).toBeCloseTo(10 / 14, 6);
    expect(field(1, 85)).toBe(0);
    expect(field(1, 86)).toBeCloseTo(8 / 14, 6);
    expect(field(5, 71)).toBeCloseTo(-10 / 14, 6);
    expect(field(5, 72)).toBeCloseTo(-2 / 14, 6);
  });

  it("has identical accelerated and TypeScript predictions when SIMD compilation is blocked", () => {
    const instance = vi.spyOn(WebAssembly, "Instance");
    try {
      const fast = createSequencePrior(weights);
      expect(instance).toHaveBeenCalledTimes(2);
      instance.mockRestore();
      vi.stubGlobal("WebAssembly", {
        Module: class { constructor() { throw new Error("Blocked by content security policy"); } },
      });
      const plain = createSequencePrior(weights);
      for (const hand of ["RH", "LH"] as const) {
        const group = slicesToPriorNotes(excerpt(hand), hand);
        const notes = Array.from({ length: 96 }, (_, i) => ({
          ...group[i % 8], timeMs: Math.floor(i / 8) * 1600 + group[i % 8].timeMs,
          noteUid: "test" + i, midi: group[i % 8].midi + Math.floor(i / 8),
        }));
        notes[12].anchorFinger = 3;
        expect(fast.logProbs(hand, notes)).toEqual(plain.logProbs(hand, notes));
      }
    } finally {
      instance.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("matches independent quantized PyTorch outputs before and after adding a lock", () => {
    const model = createSequencePrior(weights);
    const reference = {
      LH0: [[-6.211705, -7.229753, -4.970813, -4.194312, -0.025061], [-0.76598, -0.687537, -3.582883, -5.643751, -6.933907], [-0.184329, -2.041618, -3.775179, -4.687267, -5.055377]],
      LH2: [[-6.357815, -6.664209, -5.138646, -4.531608, -0.019833], [-0.051773, -3.332258, -4.346768, -6.572738, -7.832969], [-0.161972, -2.200814, -3.877733, -4.56602, -4.8633]],
      RH0: [[-0.241757, -2.240844, -2.906213, -3.113887, -4.680522], [-6.832336, -6.042322, -3.405243, -1.654238, -0.258629], [-4.530393, -3.751298, -1.857629, -1.261187, -0.641738]],
      RH2: [[-0.179689, -1.961593, -4.24145, -4.900505, -6.211431], [-7.355417, -6.833887, -0.440674, -1.484546, -2.055128], [-4.746375, -3.565768, -1.629231, -1.103778, -0.831615]],
    };
    for (const hand of ["LH", "RH"] as const) {
      const notes = slicesToPriorNotes(excerpt(hand), hand);
      for (const lock of [0, 2, 0] as const) {
        notes[3].anchorFinger = lock || undefined;
        const logp = model.logProbs(hand, notes);
        const values = reference[`${hand}${lock}`];
        for (const [i, index] of [0, 4, 7].entries()) {
          for (let j = 0; j < 5; j++) expect(logp[index * 5 + j]).toBeCloseTo(values[i][j], 4);
        }
        logp.fill(NaN);
      }
    }
  });

  it("returns finite normalized marginals for a long chain and invalidates stale inputs", () => {
    const model = createSequencePrior(weights);
    expect(model.logProbs("LH", [])).toHaveLength(0);
    const group = slicesToPriorNotes(excerpt("LH"), "LH");
    const notes = Array.from({ length: 384 }, (_, i) => ({
      ...group[i % 8], timeMs: 120 * i, noteUid: "n" + i,
    }));
    const before = model.logProbs("LH", notes);
    for (let i = 0; i < before.length; i += 5) {
      const row = before.subarray(i, i + 5);
      expect(row.every(Number.isFinite)).toBe(true);
      expect(Array.from(row).reduce((s, p) => s + Math.exp(p), 0)).toBeCloseTo(1, 5);
    }
    notes[0].midi += 3;
    const updated = model.logProbs("LH", notes);
    expect(updated).not.toEqual(before);
    expect(updated).toEqual(createSequencePrior(weights).logProbs("LH", notes));
  });

  it("rejects a wrong size, architecture or damaged payload before inference", () => {
    expect(weights.length).toBe(SEQUENCE_MODEL_BYTES);
    expect(() => createSequencePrior(weights.subarray(1))).toThrow();
    for (const i of [0, 8, 12, 16, 20, weights.length - 1]) {
      const copy = Uint8Array.from(weights);
      copy[i] ^= 1;
      expect(() => createSequencePrior(copy)).toThrow();
    }
  });

  it("uses bounded expected mismatch, sharing the vote for an exact repeated position", () => {
    const slice = excerpt("RH")[1];
    const model = createSequencePrior(weights);
    const table = buildPriorTableForSlices([slice], model, { lambda: 8 });
    table.noteLogProbsByUid[slice.notes[0].noteUid] = Float32Array.from([0.75, 0.25, 0, 0, 0], Math.log);
    expect(computeCandidatePriorCost(slice, [1], table)).toBeCloseTo(2);
    expect(computeCandidatePriorCost(slice, [5], table)).toBeCloseTo(8);
    expect(computeCandidatePriorCost(slice, [1], table, 2)).toBeCloseTo(5);
    expect(computeCandidatePriorCost(slice, [2], table, 2)).toBeCloseTo(3);
  });
});
