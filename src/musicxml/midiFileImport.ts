/**
 * MIDI file (.mid/.midi) import for on-device follow-along practice.
 *
 * A MIDI file is converted to a portable MusicXML score so the existing
 * parser, fingering solver, renderer and lossless export all keep working
 * unchanged. The conversion keeps note onsets, durations, pitch spelling,
 * velocity and the original hand split (pitch < C4 -> lower staff).
 */
import { Midi } from "@tonejs/midi";

/** Divisions per quarter note in the generated MusicXML. */
export const MIDI_IMPORT_DIVISIONS = 480;

const STEP_NAMES = ["C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B"];
const ALTERS = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0];

export interface ImportedMidiNote {
  midi: number;
  startTick: number;
  durationTick: number;
  velocity: number;
}

export interface ParsedMidiFile {
  notes: ImportedMidiNote[];
  bpm: number;
  beatsPerMeasure: number;
  beatType: number;
  ppq: number;
}

export function isMidiBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x4d && bytes[1] === 0x54 &&
    bytes[2] === 0x68 && bytes[3] === 0x64; // "MThd"
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function pitchXml(midi: number): string {
  const pitch = Math.max(0, Math.min(127, Math.round(midi)));
  const pitchClass = pitch % 12;
  const octave = Math.floor(pitch / 12) - 1;
  const step = STEP_NAMES[pitchClass];
  const alter = ALTERS[pitchClass];
  return `<pitch><step>${step}</step>${alter ? `<alter>${alter}</alter>` : ""}<octave>${octave}</octave></pitch>`;
}

function noteType(ticks: number): string {
  const perWhole = MIDI_IMPORT_DIVISIONS * 4;
  if (ticks >= perWhole) return "whole";
  if (ticks >= perWhole / 2) return "half";
  if (ticks >= perWhole / 4) return "quarter";
  if (ticks >= perWhole / 8) return "eighth";
  return "16th";
}

/** Read a MIDI file into a normalised note list. Drum tracks are ignored. */
export function parseMidiFile(bytes: Uint8Array | ArrayBuffer): ParsedMidiFile {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (!isMidiBytes(view)) throw new Error("不是有效的 MIDI 文件（缺少 MThd 文件头）");
  const midi = new Midi(view);
  const ppq = midi.header.ppq > 0 ? midi.header.ppq : 480;
  const bpm = midi.header.tempos[0]?.bpm || 120;
  const signature = midi.header.timeSignatures[0]?.timeSignature ?? [4, 4];
  const notes: ImportedMidiNote[] = [];

  for (const track of midi.tracks) {
    if (track.channel === 9) continue; // percussion
    for (const note of track.notes) {
      const startTick = Math.max(0, Math.round((note.ticks * MIDI_IMPORT_DIVISIONS) / ppq));
      const durationTick = Math.max(1, Math.round((note.durationTicks * MIDI_IMPORT_DIVISIONS) / ppq));
      notes.push({
        midi: Math.round(note.midi),
        startTick,
        durationTick,
        velocity: Math.max(1, Math.min(127, Math.round(note.velocity * 127))),
      });
    }
  }
  notes.sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);
  if (notes.length === 0) throw new Error("MIDI 文件中没有可导入的音符");
  return {
    notes,
    bpm,
    beatsPerMeasure: Math.max(1, Math.round(signature[0] || 4)),
    beatType: Math.max(1, Math.round(signature[1] || 4)),
    ppq,
  };
}

/**
 * Convert an imported MIDI file to MusicXML text. Notes that cross a barline
 * are split with ties so measure indices and follow-along timing stay aligned.
 */
export function midiToMusicXml(bytes: Uint8Array | ArrayBuffer, fileName = "导入的 MIDI"): string {
  const parsed = parseMidiFile(bytes);
  const measureTicks = MIDI_IMPORT_DIVISIONS * 4 * parsed.beatsPerMeasure / parsed.beatType;
  type Segment = { note: ImportedMidiNote; start: number; duration: number; tieStart: boolean; tieStop: boolean };
  const segmentsByMeasure = new Map<number, Segment[]>();
  for (const note of parsed.notes) {
    const end = note.startTick + Math.max(1, note.durationTick);
    let cursor = note.startTick;
    while (cursor < end) {
      const measureIndex = Math.floor(cursor / measureTicks);
      const barEnd = (measureIndex + 1) * measureTicks;
      const segmentEnd = Math.min(end, barEnd);
      const segments = segmentsByMeasure.get(measureIndex) ?? [];
      segments.push({
        note,
        start: cursor,
        duration: Math.max(1, segmentEnd - cursor),
        tieStart: end > segmentEnd,
        tieStop: cursor > note.startTick,
      });
      segmentsByMeasure.set(measureIndex, segments);
      cursor = segmentEnd;
    }
  }
  const measureNumbers = [...segmentsByMeasure.keys()].sort((a, b) => a - b);
  const title = xmlEscape(fileName.replace(/\.(mid|midi)$/i, "") || "导入的 MIDI");

  const body: string[] = [];
  for (const measureNumber of measureNumbers) {
    const entries = (segmentsByMeasure.get(measureNumber) ?? [])
      .sort((a, b) => a.start - b.start || a.note.midi - b.note.midi);

    const noteXml = entries.map(({ note, duration, tieStart, tieStop }) => {
      const staff = note.midi < 60 ? 2 : 1;
      const voice = staff === 1 ? 1 : 5;
      const ties = `${tieStop ? '<tie type="stop"/>' : ""}${tieStart ? '<tie type="start"/>' : ""}`;
      const notations = tieStop || tieStart
        ? `<notations>${tieStop ? '<tied type="stop"/>' : ""}${tieStart ? '<tied type="start"/>' : ""}</notations>`
        : "";
      const dynamic = note.velocity >= 100 ? "f" : note.velocity >= 70 ? "mf" : "p";
      return `<note>${ties}${pitchXml(note.midi)}<duration>${duration}</duration>` +
        `<voice>${voice}</voice><type>${noteType(duration)}</type>` +
        `<staff>${staff}</staff>${notations}<direction placement="below">` +
        `<direction-type><dynamics><${dynamic}/></dynamics></direction-type></direction></note>`;
    }).join("");

    const attributes = measureNumber === 0
      ? `<attributes><divisions>${MIDI_IMPORT_DIVISIONS}</divisions>` +
        `<key><fifths>0</fifths></key>` +
        `<time><beats>${parsed.beatsPerMeasure}</beats><beat-type>${parsed.beatType}</beat-type></time>` +
        `<staves>2</staves>` +
        `<clef number="1"><sign>G</sign><line>2</line></clef>` +
        `<clef number="2"><sign>F</sign><line>4</line></clef></attributes>` +
        `<direction placement="above"><direction-type><metronome>` +
        `<beat-unit>quarter</beat-unit><per-minute>${Math.round(parsed.bpm)}</per-minute>` +
        `</metronome></direction-type><sound tempo="${parsed.bpm.toFixed(2)}"/></direction>`
      : "";
    body.push(`<measure number="${measureNumber + 1}">${attributes}${noteXml}</measure>`);
  }

  return `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n` +
    `<score-partwise version="4.0"><work><work-title>${title}</work-title></work>` +
    `<part-list><score-part id="P1"><part-name>Piano</part-name>` +
    `<score-instrument id="I1"><instrument-name>Piano</instrument-name></score-instrument>` +
    `<midi-instrument id="I1"><midi-channel>1</midi-channel><midi-program>1</midi-program></midi-instrument>` +
    `</score-part></part-list><part id="P1">${body.join("")}</part></score-partwise>`;
}
