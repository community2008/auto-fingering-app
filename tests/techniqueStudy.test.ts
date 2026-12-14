// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DEFAULT_HAND_SPAN_PROFILE } from "../src/domain/types";
import { createTemporalPrior } from "../src/prior/temporal";
import { createSequencePrior } from "../src/prior/sequence";
import { buildTechniqueStudy, STUDY_KEYS } from "../src/musicxml/techniqueStudy";
import { parseMusicXml } from "../src/musicxml/parser";
import { buildPracticeSteps } from "../src/practice/waitingMode";
import { solveFingering } from "../src/solver/solveFingering";

describe("built-in technique studies", () => {
  it.each(["temporal", "sequence"])("%s carries the same interior fingering from one octave to two for every hand size", mode => {
    const priorModel = mode === "sequence" ? createSequencePrior(readFileSync("public/models/sequence-v1.bin"))
      : createTemporalPrior(readFileSync("public/models/temporal-v1.bin"));
    for (const key of STUDY_KEYS) {
      for (const kind of ["scale", "arpeggio"] as const) {
        const scores = ([1, 2] as const).map(n => parseMusicXml(buildTechniqueStudy(key, kind, n).xml));
        for (const preset of ["S", "M", "L"] as const) {
          const paths = scores.map(doc => {
            const result = solveFingering(doc.onsetSlices, { ...DEFAULT_HAND_SPAN_PROFILE, preset }, { priorModel });
            expect(result.priorUsed).toBe(true);
            expect(result.warnings).toEqual([]);
            return (hand: string) => doc.noteEvents.filter(n => n.hand === hand)
              .map(n => result.fingerByNoteUid[n.noteUid]);
          });
          for (const hand of ["RH", "LH"]) {
            const label = [key.name, kind, preset, hand].join(" ");
            const [one, two] = paths.map(path => path(hand));
            for (const line of [one, two]) {
              expect(line, label).toEqual(line.slice().reverse());
              expect(line.some((f, i) => f === line[i - 1]), label).toBe(false);
            }
            const period = (one.length - 1) / 2;
            const inside = one.slice(1, period);
            expect(two.slice(1, period), label).toEqual(inside);
            expect(two.slice(period + 1, period * 2), label).toEqual(inside);
          }
        }
      }
    }
  });

  it("opens real grand-staff MusicXML in all twelve keys, with full bars and no baked-in fingerings", () => {
    const tonics = new Set<number>();
    for (const key of STUDY_KEYS) {
      for (const kind of ["scale", "arpeggio"] as const) {
        for (const octaves of [1, 2] as const) {
          const study = buildTechniqueStudy(key, kind, octaves);
          const doc = parseMusicXml(study.xml);
          const intervals = kind === "scale" ? [0, 2, 4, 5, 7, 9, 11] : [0, 4, 7];
          const up = octaves === 1
            ? [...intervals, 12]
            : [...intervals, ...intervals.map(i => i + 12), 24];
          const notes = [...up, ...up.slice(0, -1).reverse()];
          expect(doc.isSingleStaff).toBe(false);
          expect(doc.noteEvents.some(n => n.anchorFinger)).toBe(false);
          expect(doc.measureTimelines.every(m => m.endTick - m.startTick === 4 * doc.ticksPerQuarter)).toBe(true);
          const steps = buildPracticeSteps(doc, "both");
          expect(steps).toHaveLength(notes.length);
          const first = steps[0].expectedMidis;
          tonics.add(first[1] % 12);
          expect(first[1] % 12).toBe((key.fifths * 7 + 48) % 12);
          expect(steps.map(s => s.expectedMidis)).toEqual(notes.map(n => [first[0] + n, first[1] + n]));
          expect(buildPracticeSteps(doc, "lh-only").map(s => s.expectedMidis)).toEqual(notes.map(n => [first[0] + n]));
          const result = solveFingering(doc.onsetSlices);
          expect(result.warnings.filter(c => c.severity === "danger")).toEqual([]);
          for (const hand of ["LH", "RH"]) {
            const fingers = doc.noteEvents.filter(n => n.hand === hand).map(n => result.fingerByNoteUid[n.noteUid]);
            expect(fingers, study.title + hand).toEqual(fingers.slice().reverse());
          }
        }
      }
    }
    expect(tonics.size).toBe(12);
  });
});
