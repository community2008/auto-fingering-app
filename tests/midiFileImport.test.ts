// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Midi } from "@tonejs/midi";
import {
  isMidiBytes,
  midiToMusicXml,
  parseMidiFile,
} from "../src/musicxml/midiFileImport";
import { loadScoreInput } from "../src/musicxml/scoreSession";
import { DEFAULT_HAND_SPAN_PROFILE } from "../src/domain/types";
import { createDynamicPrior } from "../src/prior/dynamicPrior";
import { solveFingering } from "../src/solver/solveFingering";

function makeMidiBytes(): Uint8Array {
  const midi = new Midi();
  midi.header.setTempo(120);
  const track = midi.addTrack();
  // One bar of C major, with a chord on the first beat and a LH note.
  track.addNote({ midi: 60, ticks: 0, durationTicks: 480, velocity: 0.8 });
  track.addNote({ midi: 64, ticks: 0, durationTicks: 480, velocity: 0.8 });
  track.addNote({ midi: 48, ticks: 0, durationTicks: 480, velocity: 0.6 });
  track.addNote({ midi: 67, ticks: 480, durationTicks: 480, velocity: 0.75 });
  track.addNote({ midi: 72, ticks: 960, durationTicks: 960, velocity: 0.7 });
  return new Uint8Array(midi.toArray());
}

describe("MIDI file import for follow-along practice", () => {
  it("detects MIDI magic bytes and parses pitches/timing", () => {
    const bytes = makeMidiBytes();
    expect(isMidiBytes(bytes)).toBe(true);
    expect(isMidiBytes(new TextEncoder().encode("<score-partwise/>"))).toBe(false);
    const parsed = parseMidiFile(bytes);
    expect(parsed.notes).toHaveLength(5);
    expect(parsed.bpm).toBe(120);
    expect(parsed.notes[0].midi).toBe(48);
    expect(parsed.notes.some(n => n.midi === 64 && n.startTick === 0)).toBe(true);
    expect(parsed.notes.find(n => n.midi === 72)?.durationTick).toBe(960);
  });

  it("converts MIDI to a playable score with the existing parser and solver", async () => {
    const xml = midiToMusicXml(makeMidiBytes(), "test.mid");
    expect(xml).toContain("<score-partwise");
    expect(xml).toContain("<divisions>480</divisions>");
    expect(xml).toContain("<step>C</step>");

    const session = await loadScoreInput({ fileName: "test.musicxml", text: xml });
    const midis = session.scoreDoc.noteEvents.map(n => n.midi).sort((a, b) => a - b);
    expect(midis).toEqual([48, 60, 64, 67, 72]);
    expect(session.scoreDoc.onsetSlices.length).toBeGreaterThan(0);

    const result = solveFingering(session.scoreDoc.onsetSlices, DEFAULT_HAND_SPAN_PROFILE, {
      priorModel: createDynamicPrior(),
      priorLambda: 1,
    });
    expect(Object.keys(result.fingerByNoteUid).length).toBe(session.scoreDoc.noteEvents.length);
  });

  it("splits notes across barlines with ties", () => {
    const midi = new Midi();
    midi.header.setTempo(120);
    const track = midi.addTrack();
    // Starts in bar 1 and ends in bar 2 (one quarter before the barline).
    track.addNote({ midi: 60, ticks: 1440, durationTicks: 960 });
    const xml = midiToMusicXml(new Uint8Array(midi.toArray()));
    expect(xml).toContain('<tie type="start"/>');
    expect(xml).toContain('<tie type="stop"/>');
    expect(xml).toContain('<measure number="2">');
  });
});
