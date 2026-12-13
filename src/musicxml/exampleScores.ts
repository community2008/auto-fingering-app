import melody from "../../test-corpus/01-single-staff-melody.musicxml?raw";
import chords from "../../test-corpus/02-grand-staff-arpeggio-chord.musicxml?raw";
import hanon from "../../test-corpus/03-partial-fingering-hanon.musicxml?raw";

export const exampleScores = [
  { title: "单手旋律", detail: "右手 · 4 小节", xml: melody },
  { title: "琶音与和弦", detail: "双手 · 2 小节", xml: chords },
  { title: "哈农练指", detail: "双手 · 2 小节", xml: hanon },
];

export type ExampleScore = (typeof exampleScores)[number];
