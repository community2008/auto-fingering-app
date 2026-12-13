import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Hand, OnsetSlice } from "../src/domain/types";
import { slicesToPriorNotes } from "../src/prior/lumikeyAdapter";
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

describe("local temporal fingering model", () => {
  it("loads just the local network, retries bad data, and keeps it cached for anchor edits", async () => {
    const fetchWeights = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array(10)))
      .mockResolvedValueOnce(new Response(Uint8Array.from(file)));
    vi.stubGlobal("fetch", fetchWeights);
    const request = {
      requestId: 1, priorMode: "temporal" as const, profile: DEFAULT_HAND_SPAN_PROFILE,
      onsetSlices: excerpt("LH"), customModelBaseUrl: "https://unused.example/models",
    };
    try {
      const failed = await handleWorkerRequestAsync(request);
      expect(failed).toMatchObject({ ok: true, result: { priorUsed: false, priorFallbackReason: expect.any(String) } });
      const [a, b] = await Promise.all([
        handleWorkerRequestAsync(request), handleWorkerRequestAsync({ ...request, requestId: 2 }),
      ]);
      for (const response of [a, b]) expect(response).toMatchObject({ ok: true, result: { priorUsed: true } });
      if (!("result" in a)) throw new Error("No result");
      const edited = await handleWorkerRequestAsync({
        ...request, type: "local-resolve", requestId: 3, priorFingerByNoteUid: a.result.fingerByNoteUid,
        targetNoteUid: "n4", override: { finger: 3, mode: "phrase" }, anchors: { n4: { finger: 3, mode: "phrase" } },
      });
      expect(edited).toMatchObject({ ok: true, result: { priorUsed: true, fingerByNoteUid: { n4: 3 } } });
      expect(fetchWeights.mock.calls).toEqual([["/models/temporal-v1.bin"], ["/models/temporal-v1.bin"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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
