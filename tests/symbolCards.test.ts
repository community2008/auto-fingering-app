import { describe, it, expect } from "vitest";
import {
  CISHOON_SYMBOLS,
  SYMBOL_CATEGORIES,
  getSymbolCard,
} from "../src/content/cishoonSymbols";
import {
  buildSymbolContext,
  classifyNoteDuration,
  durationWords,
  resolveNoteSymbols,
} from "../src/explain/symbolCards";
import { parseExampleMusic } from "../src/explain/exampleMusic";
import type { NoteEvent, ScoreDocument } from "../src/domain/types";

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

function makeScore(notes: NoteEvent[], slices?: ScoreDocument["onsetSlices"]): ScoreDocument {
  return {
    title: "t",
    xmlDoc: null as unknown as Document,
    xmlDeclaration: "",
    noteElementsByUid: new Map(),
    noteEvents: notes,
    onsetSlices: slices ?? [],
    isSingleStaff: false,
    defaultSingleStaffHand: "RH",
    measureCount: 2,
    ticksPerQuarter: 480,
    tempoPoints: [],
    timeSignaturePoints: [],
    measureTimelines: [
      { measureIndex: 0, startTick: 0, endTick: 1920, startSec: 0, endSec: 2.4, timeBeats: 4, timeBeatType: 4, isPickup: false },
      { measureIndex: 1, startTick: 1920, endTick: 3840, startSec: 2.4, endSec: 4.8, timeBeats: 4, timeBeatType: 4, isPickup: false },
    ],
  } as unknown as ScoreDocument;
}

describe("embedded cishoon symbol texts", () => {
  it("contains all 68 crawled symbol cards in 11 categories", () => {
    expect(CISHOON_SYMBOLS.length).toBe(68);
    expect(SYMBOL_CATEGORIES.length).toBe(11);
    const ids = new Set(CISHOON_SYMBOLS.map((c) => c.id));
    expect(ids.size).toBe(68);
    for (const card of CISHOON_SYMBOLS) {
      expect(card.summary.length).toBeGreaterThan(4);
      expect(card.body.length).toBeGreaterThan(0);
      expect(SYMBOL_CATEGORIES.some((cat) => cat.id === card.category)).toBe(true);
      for (const ref of card.seeAlso ?? []) {
        expect(ids.has(ref)).toBe(true);
      }
    }
  });

  it("embeds the eighth-note intro text from the screenshot", () => {
    const card = getSymbolCard("note-eighth");
    expect(card).not.toBeNull();
    expect(card!.en).toBe("Eighth note");
    expect(card!.body.join("")).toContain("符尾");
    expect(card!.compare).toHaveLength(2);
    expect(card!.compare![0].label).toBe("四分音符");
    expect(card!.compare![0].caption).toContain("按住一整小节");
    expect(card!.seeAlso).toContain("note-quarter");
    expect(card!.seeAlso).toContain("triplet");
  });
});

describe("note -> symbol card resolution", () => {
  it("maps note values to their duration cards", () => {
    const score = makeScore([]);
    const cases: Array<[number, string]> = [
      [1920, "note-whole"],
      [960, "note-half"],
      [480, "note-quarter"],
      [240, "note-eighth"],
      [120, "note-16th"],
    ];
    for (const [durationTick, expected] of cases) {
      const refs = resolveNoteSymbols(makeNote({ durationTick }), { scoreDoc: score });
      expect(refs[0].cardId).toBe(expected);
      expect(refs[0].where).toBe("第 1 小节 右手");
    }
  });

  it("adds dot / triplet / chord / arpeggio / tie cards to the nearby chips", () => {
    const score = makeScore([]);
    const dotted = resolveNoteSymbols(makeNote({ durationTick: 360 }), { scoreDoc: score });
    expect(dotted.map((r) => r.cardId)).toEqual(["note-eighth", "dot"]);

    const triplet = resolveNoteSymbols(makeNote({ durationTick: 160 }), { scoreDoc: score });
    expect(triplet.map((r) => r.cardId)).toEqual(["note-eighth", "triplet"]);

    const grace = resolveNoteSymbols(makeNote({ isGrace: true, durationTick: 120 }), { scoreDoc: score });
    expect(grace.map((r) => r.cardId)).toEqual(["grace-note"]);

    const tie = resolveNoteSymbols(makeNote({ isTieStart: true }), { scoreDoc: score });
    expect(tie.map((r) => r.cardId)).toEqual(["tie", "note-quarter"]);

    const arp = resolveNoteSymbols(makeNote({ isArpeggiated: true }), { scoreDoc: score });
    expect(arp.map((r) => r.cardId)).toEqual(["note-quarter", "arpeggio"]);
  });

  it("detects chords from the onset slice", () => {
    const a = makeNote({ noteUid: "a", midi: 60 });
    const b = makeNote({ noteUid: "b", midi: 64, writtenPitch: "E4" });
    const slice = {
      sliceId: "s1",
      hand: "RH" as const,
      measureIndex: 0,
      onsetTick: 0,
      onsetSec: 0,
      isGrace: false,
      phraseId: 0,
      notes: [a, b],
      heldNotes: [],
    };
    const score = makeScore([a, b], [slice]);
    const refs = resolveNoteSymbols(a, { scoreDoc: score });
    expect(refs.map((r) => r.cardId)).toEqual(["note-quarter", "chord"]);
    const lines = buildSymbolContext("chord", { note: a, scoreDoc: score });
    expect(lines.join("")).toContain("同时按下");
    expect(lines.join("")).toContain("一共 2 个音");
  });

  it("classifies dotted and triplet durations", () => {
    const score = makeScore([]);
    expect(classifyNoteDuration(makeNote({ durationTick: 360 }), score)).toMatchObject({
      baseQuarters: 0.5,
      dotted: true,
      triplet: false,
    });
    expect(classifyNoteDuration(makeNote({ durationTick: 160 }), score)).toMatchObject({
      baseQuarters: 0.5,
      triplet: true,
    });
    expect(durationWords(0.5)).toBe("半拍");
    expect(durationWords(0.75)).toBe("四分之三拍");
    expect(durationWords(2)).toBe("2 拍");
  });
});

describe("in-this-piece context lines", () => {
  it("builds the cishoon-style beat / press-hold hints for an eighth note", () => {
    const note = makeNote({ onsetTick: 480, durationTick: 240 });
    const score = makeScore([note]);
    const lines = buildSymbolContext("note-eighth", { note, scoreDoc: score, finger: 2 });
    expect(lines[0]).toBe("第 1 小节，第 2 拍，右手：C4（中央 C 往上这一组），用 2 指（食指）。");
    expect(lines[1]).toContain("八分音符，占 半拍");
    expect(lines[1]).toContain("在「2」按下");
    expect(lines[1]).toContain("到「2 和」松开");
  });

  it("describes dotted notes, ties and grace notes", () => {
    const score = makeScore([]);
    const dotted = makeNote({ durationTick: 360 });
    expect(buildSymbolContext("dot", { note: dotted, scoreDoc: score }).join("")).toContain("附点再加它的一半");

    const tieStart = makeNote({ noteUid: "t1", onsetTick: 1440, durationTick: 480, isTieStart: true });
    const tieStop = makeNote({ noteUid: "t2", measureIndex: 1, onsetTick: 1920, durationTick: 480, isTieStop: true, tieChainRootUid: "t1" });
    const tieScore = makeScore([tieStart, tieStop]);
    const tieLines = buildSymbolContext("tie", { note: tieStart, scoreDoc: tieScore }).join("");
    expect(tieLines).toContain("用连音线连到后面同一个音：只弹一次");
    expect(tieLines).toContain("按住 2 拍");
    expect(tieLines).toContain("到「2」松开");

    const grace = makeNote({ isGrace: true, writtenPitch: "D4", midi: 62 });
    expect(buildSymbolContext("grace-note", { note: grace, scoreDoc: score }).join("")).toContain("倚音 D4");
  });
});

describe("example music parser for 对比听一听", () => {
  it("parses pitches, inherited durations, chords, triplets, rests and dynamics", () => {
    const simple = parseExampleMusic("C4/4 D4 E4 F4 | G4/1");
    expect(simple.events.map((e) => e.midi)).toEqual([60, 62, 64, 65, 67]);
    // D4/E4/F4 inherit the eighth? no: inherit /4 from C4/4
    expect(simple.events[1].durSec).toBeCloseTo(simple.events[0].durSec, 5);
    expect(simple.events[4].durSec).toBeGreaterThan(simple.events[0].durSec * 3.5);

    const chord = parseExampleMusic("[C4 E4 G4]/2 r/4 | !pp [F4 A4 C5]/2.");
    expect(chord.events.slice(0, 3).map((e) => e.midi)).toEqual([60, 64, 67]);
    expect(chord.events[3].velocity).toBeLessThan(chord.events[0].velocity);

    const triplet = parseExampleMusic("3{ C4/8 D4 E4 }");
    expect(triplet.events).toHaveLength(3);
    // three triplet eighths take one quarter-note beat at 96 bpm
    expect(triplet.events[0].startSec).toBeCloseTo(0, 6);
    expect(triplet.events[1].startSec).toBeCloseTo(60 / 96 / 3, 4);
    expect(triplet.events[2].startSec).toBeCloseTo((2 * 60) / 96 / 3, 4);

    const grace = parseExampleMusic("C4/4 D4/4 g:F4/8 E4/2");
    expect(grace.events.map((e) => e.midi)).toEqual([60, 62, 65, 64]);
    // grace does not steal beat time in this preview
    expect(grace.events[3].startSec).toBeCloseTo(grace.events[2].startSec, 5);

    const octave = parseExampleMusic("!8va( C5/4 B4 !8va) C5/4");
    expect(octave.events[0].midi).toBe(84);
    expect(octave.events[2].midi).toBe(72);

    const tempo = parseExampleMusic("!q=120 C4/4 D4/4");
    expect(tempo.events[0].durSec).toBeCloseTo(0.5 * 0.94, 4);
  });

  it("can preview every crawled compare example", () => {
    let total = 0;
    for (const card of CISHOON_SYMBOLS) {
      for (const example of card.compare ?? []) {
        const parsed = parseExampleMusic(example.music);
        total += 1;
        expect(parsed.events.length, `${card.id}: ${example.music}`).toBeGreaterThan(0);
        expect(parsed.durationSec, `${card.id}: ${example.music}`).toBeGreaterThan(0);
        for (const ev of parsed.events) {
          expect(ev.midi).toBeGreaterThanOrEqual(21);
          expect(ev.midi).toBeLessThanOrEqual(108);
          expect(Number.isFinite(ev.startSec)).toBe(true);
          expect(ev.durSec).toBeGreaterThan(0);
        }
      }
    }
    expect(total).toBeGreaterThan(100);
  });
});
