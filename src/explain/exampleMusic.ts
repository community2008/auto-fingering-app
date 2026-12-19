/**
 * Parser for the tiny score shorthand used by the crawled "对比听一听" examples,
 * e.g. `C4/4:ac G4 G4 G4 | C4/4:ac G4 G4 G4` or `3{ C4/8 D4 E4 } ...`.
 *
 * Only what is needed for an audible preview is honored (pitches, durations,
 * rests, chords, arpeggios, grace notes, triplets, octave shifts, dynamics,
 * articulation and tempo). Structure/ornament markings are skipped.
 */
export interface ExampleMusicEvent {
  midi: number;
  startSec: number;
  durSec: number;
  velocity: number;
}

export interface ParsedExampleMusic {
  events: ExampleMusicEvent[];
  durationSec: number;
  bpm: number;
}

const PITCH_CLASS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** Dynamic mark -> MIDI velocity (0-127). */
export const EXAMPLE_DYNAMIC_VELOCITY: Record<string, number> = {
  ppp: 30,
  pp: 40,
  p: 56,
  mp: 72,
  mf: 86,
  f: 104,
  ff: 118,
  fff: 127,
};

const DEFAULT_VELOCITY = 86;
const DEFAULT_BPM = 96;

/** Parse a token like `C4`, `F#4`, `Bb4`, `Fn4` into a MIDI number. */
export function parseExamplePitch(token: string): number | null {
  const m = /^([A-G])([#b]{0,2}|n)?(-?\d+)$/.exec(token.trim());
  if (!m) return null;
  const base = PITCH_CLASS[m[1]];
  const accidental = m[2] ?? "";
  let alter = 0;
  if (accidental !== "n") {
    for (const ch of accidental) alter += ch === "#" ? 1 : -1;
  }
  const octave = Number(m[3]);
  return 12 * (octave + 1) + base + alter;
}

function isRestHead(head: string): boolean {
  return head === "r" || head === "R";
}

/**
 * Expand the shorthand into scheduled note events (seconds are relative to
 * the start of the example).
 */
export function parseExampleMusic(music: string, options: { bpm?: number } = {}): ParsedExampleMusic {
  // Volta brackets `[1 ... ]` / `[2 ... ]`: keep the inner notes for preview.
  let src = music.replace(/\[\s*[12]\s+([^\]]*)\]/g, " $1 ");
  // Chords `[C4 E4 G4]/2.` -> `C4+E4+G4/2.`
  src = src.replace(/\[([^\]]*)\]\s*(\/\S*)?/g, (_m, inner: string, tail?: string) => {
    const joined = inner.trim().split(/\s+/).join("+");
    return ` ${joined}${tail ?? ""} `;
  });

  const tokens = src.split(/\s+/).filter(Boolean);
  const events: ExampleMusicEvent[] = [];
  let bpm = options.bpm ?? DEFAULT_BPM;
  let timeBeats = 0; // cursor in quarter notes
  let lastDenom = 4;
  let velocity = DEFAULT_VELOCITY;
  let tripletDepth = 0;
  let octaveShift = 0;

  for (const raw of tokens) {
    if (/^[|:.]+$/.test(raw)) continue; // barlines, repeat signs, final bar
    if (raw === "3{") {
      tripletDepth += 1;
      continue;
    }
    if (raw === "}") {
      tripletDepth = Math.max(0, tripletDepth - 1);
      continue;
    }
    if (raw === "(" || raw === ")") continue;

    if (raw.startsWith("!")) {
      const body = raw.slice(1);
      if (body.startsWith("tempo:")) {
        const parts = body.split(":");
        const value = Number(parts[parts.length - 1]);
        if (Number.isFinite(value) && value > 0) bpm = value;
      } else if (body.startsWith("q=")) {
        const value = Number(body.slice(2));
        if (Number.isFinite(value) && value > 0) bpm = value;
      } else if (body === "8va(") octaveShift = 12;
      else if (body === "8va)") octaveShift = 0;
      else if (body === "8vb(") octaveShift = -12;
      else if (body === "8vb)") octaveShift = 0;
      else if (body in EXAMPLE_DYNAMIC_VELOCITY) velocity = EXAMPLE_DYNAMIC_VELOCITY[body];
      // wedges, pedals, rit./accel., repeats markers etc. are ignored for the preview
      continue;
    }

    let tok = raw;
    let grace = false;
    if (tok.startsWith("g:")) {
      grace = true;
      tok = tok.slice(2);
    }

    const colon = tok.indexOf(":");
    let flags: string[] = [];
    if (colon >= 0) {
      flags = tok.slice(colon + 1).split(":");
      tok = tok.slice(0, colon);
    }

    let head = tok;
    let durPart = "";
    const slash = tok.indexOf("/");
    if (slash >= 0) {
      head = tok.slice(0, slash);
      durPart = tok.slice(slash + 1);
    }
    let dotCount = 0;
    while (durPart.endsWith(".")) {
      dotCount += 1;
      durPart = durPart.slice(0, -1);
    }
    let denom = lastDenom;
    if (durPart) {
      const parsed = Number(durPart);
      if (Number.isFinite(parsed) && parsed > 0) {
        denom = parsed;
        lastDenom = parsed;
      }
    }

    const beatSec = 60 / bpm;
    const dotFactor = dotCount === 1 ? 1.5 : dotCount >= 2 ? 1.75 : 1;
    let quarters = (4 / denom) * dotFactor;
    if (tripletDepth > 0) quarters *= 2 / 3;
    const seconds = quarters * beatSec;

    if (isRestHead(head)) {
      if (!grace) timeBeats += quarters;
      continue;
    }

    const pitches = head
      .split("+")
      .map(parseExamplePitch)
      .filter((value): value is number => value !== null);
    if (pitches.length === 0) continue;

    const startSec = timeBeats * beatSec;

    if (grace) {
      for (const midi of pitches) {
        events.push({
          midi: midi + octaveShift,
          startSec,
          durSec: 0.09,
          velocity: Math.max(28, velocity - 18),
        });
      }
      continue; // grace notes do not consume the main beat in this preview
    }

    const isArpeggio = flags.includes("ar");
    const articulation = flags.find((flag) => ["st", "ac", "ma", "te", "fe"].includes(flag));
    let durFactor = 0.94;
    if (articulation === "st") durFactor = 0.5;
    else if (articulation === "fe") durFactor = 1.9;
    else if (articulation === "te") durFactor = 1.0;
    else if (articulation === "ac" || articulation === "ma") durFactor = 0.9;

    const noteDurSec = Math.max(0.05, seconds * durFactor);
    pitches.forEach((midi, index) => {
      const stagger = isArpeggio ? index * 0.045 : 0;
      events.push({
        midi: midi + octaveShift,
        startSec: startSec + stagger,
        durSec: Math.max(0.05, noteDurSec - stagger * 0.25),
        velocity: articulation === "ac" || articulation === "ma" ? Math.min(127, velocity + 14) : velocity,
      });
    });
    timeBeats += quarters;
  }

  return {
    events,
    durationSec: timeBeats * (60 / bpm) + 0.15,
    bpm,
  };
}
