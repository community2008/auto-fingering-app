import { describe, it, expect } from "vitest";
import { buildNoteExplain } from "../src/explain/noteExplain";
import type { NoteEvent, ScoreDocument, SolveResult, TransitionCue } from "../src/domain/types";

function makeNote(overrides: Partial<NoteEvent> = {}): NoteEvent {
  return {
    noteUid: "n1",
    measureIndex: 0,
    onsetTick: 0,
    durationTick: 480,
    onsetSec: 0,
    durationSec: 0.5,
    midi: 60,
    writtenPitch: "C4",
    hand: "RH",
    voice: "1",
    staff: 1,
    isGrace: false,
    isTieStop: false,
    isTieStart: false,
    ...overrides,
  };
}

function makeScore(notes: NoteEvent[], cues: TransitionCue[] = []): {
  score: ScoreDocument;
  solve: SolveResult;
} {
  const slice = {
    sliceId: "s1",
    hand: "RH" as const,
    measureIndex: 0,
    onsetTick: 0,
    onsetSec: 0,
    isGrace: false,
    phraseId: 0,
    notes,
    heldNotes: [],
    durationTick: 480,
  };
  const score = {
    title: "t",
    xmlDoc: null as unknown as Document,
    xmlDeclaration: "",
    noteElementsByUid: new Map(),
    noteEvents: notes,
    onsetSlices: [slice],
    isSingleStaff: false,
    defaultSingleStaffHand: "RH" as const,
    measureCount: 1,
    ticksPerQuarter: 480,
    tempoPoints: [],
    timeSignaturePoints: [],
    measureTimelines: [],
  } as unknown as ScoreDocument;
  const solve = {
    fingerByNoteUid: {},
    handPositions: [],
    transitionCues: cues,
    warnings: [],
    repairedAnchorUids: [],
    solveTimeMs: 1,
  } as SolveResult;
  return { score, solve };
}

describe("buildNoteExplain", () => {
  it("explains pitch, hand, finger and note value", () => {
    const note = makeNote();
    const { score, solve } = makeScore([note]);
    solve.fingerByNoteUid = { n1: 1 };
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: solve.fingerByNoteUid,
      solveResult: solve,
    });
    expect(e.title).toContain("C4");
    expect(e.title).toContain("右手");
    expect(e.finger).toBe(1);
    expect(e.durationLabel).toBe("四分音符");
    // Nothing in the solver result explains *why* finger 1 was chosen, so no
    // generic reasoning prose is fabricated.
    expect(e.reasoning).toEqual([]);
  });

  it("states the real reason when the user locked the fingering", () => {
    const note = makeNote();
    const { score, solve } = makeScore([note]);
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: { n1: 1 },
      solveResult: solve,
      anchors: { n1: { finger: 1, noteUid: "n1" } as any },
    });
    expect(e.reasoning.join("")).toContain("手动锁定");
    expect(e.reasoning.join("")).toContain("拇指");
  });

  it("states the real reason when the score fingering anchor is kept", () => {
    const note = makeNote({ anchorFinger: 3 });
    const { score, solve } = makeScore([note]);
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: { n1: 3 },
      solveResult: solve,
    });
    expect(e.reasoning.join("")).toContain("保留了原谱标注的3（中指）");
  });

  it("explains a solver-repaired anchor instead of omitting it", () => {
    const note = makeNote({ anchorFinger: 5 });
    const { score, solve } = makeScore([note]);
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: { n1: 2 },
      solveResult: solve,
      repairedAnchorUids: ["n1"],
    });
    expect(e.reasoning.join("")).toContain("改判为2（食指）");
  });

  it("explains a thumb-under transition cue when present", () => {
    const note = makeNote();
    const cue: TransitionCue = {
      sliceId: "s1",
      hand: "RH",
      measureIndex: 0,
      type: "thumb-under",
      severity: "warn",
      cost: 1,
      label: "穿指",
    };
    const { score, solve } = makeScore([note], [cue]);
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: {},
      solveResult: solve,
    });
    expect(e.cueTitle).toContain("穿指");
    expect(e.cueDetail).toContain("拇指");
    expect(e.cueSeverity).toBe("warn");
  });

  it("reports tie-stop symbol facts and omits finger", () => {
    const note = makeNote({ isTieStop: true });
    const { score, solve } = makeScore([note]);
    solve.fingerByNoteUid = { n1: 3 };
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: solve.fingerByNoteUid,
      solveResult: solve,
    });
    expect(e.finger).toBeNull();
    expect(e.symbolFacts.join("")).toContain("延音线终点");
  });

  it("reports an original score fingering anchor", () => {
    const note = makeNote({ anchorFinger: 2 });
    const { score, solve } = makeScore([note]);
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: {},
      solveResult: solve,
    });
    expect(e.symbolFacts.join("")).toContain("原谱自带指法");
  });

  it("explains grace notes", () => {
    const note = makeNote({ isGrace: true });
    const { score, solve } = makeScore([note]);
    const e = buildNoteExplain({
      note,
      scoreDoc: score,
      fingerByNoteUid: {},
      solveResult: solve,
    });
    expect(e.symbolFacts.join("")).toContain("装饰音");
  });
});
