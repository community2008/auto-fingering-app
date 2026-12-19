import melody from "./examples/01-single-staff-melody.musicxml?raw";
import chords from "./examples/02-grand-staff-arpeggio-chord.musicxml?raw";
import hanon from "./examples/03-partial-fingering-hanon.musicxml?raw";
import type { ScoreCategoryId, ScoreSectionId } from "../../shared/scoreLibrary";

export interface ExampleScore {
  title: string;
  detail: string;
  xml: string;
  /** Merges built-in examples into the online score library's category taxonomy. */
  category: ScoreCategoryId;
  section: ScoreSectionId;
}

export const exampleScores: ExampleScore[] = [
  { title: "单手旋律", detail: "右手 · 4 小节", xml: melody, category: "etude", section: "human" },
  { title: "琶音与和弦", detail: "双手 · 2 小节", xml: chords, category: "etude", section: "human" },
  { title: "哈农练指", detail: "双手 · 2 小节", xml: hanon, category: "etude", section: "human" },
];
