import type { ExampleScore } from "./exampleScores";

export const STUDY_KEYS = [
  { name: "C", fifths: 0 }, { name: "G", fifths: 1 }, { name: "D", fifths: 2 },
  { name: "A", fifths: 3 }, { name: "E", fifths: 4 }, { name: "B", fifths: 5 },
  { name: "F", fifths: -1 }, { name: "B♭", fifths: -2 }, { name: "E♭", fifths: -3 },
  { name: "A♭", fifths: -4 }, { name: "D♭", fifths: -5 }, { name: "G♭", fifths: -6 },
] as const;

export type StudyKey = (typeof STUDY_KEYS)[number];
export type StudyKind = "scale" | "arpeggio";

const letters = "CDEFGAB";
const beatsPerBar = 4;
const divisions = 2;
const bar = divisions * beatsPerBar;

/** Preserve scale-degree spelling, including C-flat in G-flat major. */
export function studyDegrees(key: StudyKey, kind: StudyKind) {
  const root = letters.indexOf(key.name[0]);
  const altered = (key.fifths < 0 ? "BEADGCF" : "FCGDAEB").slice(0, Math.abs(key.fifths));
  return (kind === "scale" ? [0, 1, 2, 3, 4, 5, 6] : [0, 2, 4]).map(degree => {
    const step = letters[(root + degree) % 7];
    const alter = altered.includes(step) ? Math.sign(key.fifths) : 0;
    return {
      step, alter,
      label: step + (alter === 1 ? "♯" : alter === -1 ? "♭" : ""),
      octave: (root >= 5 ? 3 : 4) + Math.floor((root + degree) / 7),
    };
  });
}

/** Generate ordinary notes so the same solver, editing, practice and export paths apply. */
export function buildTechniqueStudy(key: StudyKey, kind: StudyKind, octaves: 1 | 2): ExampleScore {
  const name = kind === "scale" ? "音阶" : "琶音";
  const title = `${key.name} 大调${name} · ${octaves} 个八度`;
  const degrees = studyDegrees(key, kind);
  const top = degrees.length * octaves;
  const steps = Array.from({ length: 2 * top + 1 }, (_, i) => Math.min(i, 2 * top - i));
  const measures = [];
  for (let offset = 0; offset < steps.length; offset += bar) {
    const group = steps.slice(offset, offset + bar);
    const staffNotes = (staff: 1 | 2) => group.map((index, j) => {
      const pitch = degrees[index % degrees.length];
      const octave = pitch.octave + Math.floor(index / degrees.length) - (staff === 2 ? octaves : 0);
      const duration = offset + j === steps.length - 1 ? bar - j : 1;
      const type = duration === 1 ? "eighth" : duration === 2 ? "quarter" : "half";
      const beam = duration === 1 ? `<beam number="1">${j % 2 ? "end" : "begin"}</beam>` : "";
      return `<note><pitch><step>${pitch.step}</step><alter>${pitch.alter}</alter><octave>${octave}</octave></pitch>
        <duration>${duration}</duration><voice>${staff}</voice><type>${type}</type><staff>${staff}</staff>${beam}</note>`;
    }).join("");
    const intro = offset === 0 ? `
      <attributes><divisions>${divisions}</divisions><key><fifths>${key.fifths}</fifths></key>
        <time><beats>${beatsPerBar}</beats><beat-type>4</beat-type></time><staves>2</staves>
        <clef number="1"><sign>G</sign><line>2</line></clef>
        <clef number="2"><sign>F</sign><line>4</line></clef></attributes>
      <direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>72</per-minute>
        </metronome></direction-type><sound tempo="72"/></direction>` : "";
    measures.push(`<measure number="${measures.length + 1}">${intro}
      ${staffNotes(1)}<backup><duration>${bar}</duration></backup>${staffNotes(2)}</measure>`);
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <score-partwise version="4.0"><work><work-title>${title}</work-title></work>
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1">${measures.join("")}</part></score-partwise>`;
  return { title, detail: `双手 · ${measures.length} 小节`, xml, category: "etude" as const, section: "human" as const };
}
