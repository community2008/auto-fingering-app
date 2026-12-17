import type {
  AnchorOverride,
  Finger,
  Hand,
  NoteEvent,
  OnsetSlice,
  ScoreDocument,
  SolveResult,
  TransitionCue,
} from "../domain/types";
import { midiToPitchLabel } from "../solver/keyboard";
import { buildSymbolContext, resolveNoteSymbols, type SymbolCardRef } from "./symbolCards";

/** Explanation for a single note, split into a symbol layer and a fingering layer. */
export interface NoteExplain {
  // --- symbol layer ---
  title: string;          // e.g. "E4 · 右手"
  measureLabel: string;   // e.g. "第 3 小节"
  pitch: string;
  handLabel: string;
  hand: Hand;
  finger: Finger | null;
  durationLabel: string;
  symbolFacts: string[];  // notation facts (grace / tie / arpeggio / source fingering ...)
  // --- fingering layer ---
  cueTitle: string | null;
  cueDetail: string | null;
  cueSeverity: "info" | "warn" | "danger" | null;
  handPosition: string | null;
  reasoning: string[];
  // --- embedded cishoon symbol intro layer ---
  /** Symbol cards describing this note; the first one is shown by default. */
  symbolCards: SymbolCardRef[];
  /** "在这首曲子里" context lines per symbol card id. */
  symbolContexts: Record<string, string[]>;
}

const FINGER_CN: Record<Finger, string> = {
  1: "拇指",
  2: "食指",
  3: "中指",
  4: "无名指",
  5: "小指",
};

function fingerLabel(f: Finger): string {
  return `${f}（${FINGER_CN[f]}）`;
}

function handLabel(hand: Hand): string {
  return hand === "RH" ? "右手" : "左手";
}

const DURATION_LABELS: Array<[number, string]> = [
  [4, "全音符"],
  [2, "二分音符"],
  [1, "四分音符"],
  [0.5, "八分音符"],
  [0.25, "十六分音符"],
  [0.125, "三十二分音符"],
];

function describeDuration(note: NoteEvent, ticksPerQuarter: number): string {
  const quarters = ticksPerQuarter > 0 ? note.durationTick / ticksPerQuarter : 1;
  let best = DURATION_LABELS[DURATION_LABELS.length - 1];
  let bestDiff = Infinity;
  for (const entry of DURATION_LABELS) {
    const diff = Math.abs(quarters - entry[0]);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = entry;
    }
  }
  const dotted = Math.abs(quarters - best[0] * 1.5) < 0.12;
  return dotted ? `附点${best[1]}` : best[1];
}

/** Plain-language explanation of why a transition cue appears at this note. */
function explainCue(cue: TransitionCue): { title: string; detail: string } {
  switch (cue.type) {
    case "thumb-under":
      return {
        title: "穿指（拇指从下方穿过）",
        detail:
          "音阶上行时，让拇指从其他手指下方穿过去弹下一个音，手型保持平稳、手腕放松，避免断裂。这样可以把手指接成一串，覆盖更宽的音域。",
      };
    case "cross-over":
      return {
        title: "跨指（其他手指越过拇指）",
        detail:
          "音阶下行时，让 2/3/4 指从拇指上方跨过去弹下一个音。拇指留在原位作支点，跨过去的手指要自然抬起、不要贴着琴键拖。",
      };
    case "position-shift":
      return {
        title: cue.severity === "info" ? "换把位" : "提前换把位",
        detail:
          "当前音和下一个音距离较远，需要在弹之前就把整只手平稳移动到新的位置。提前移位能让落键更从容，减少抢拍和错音。",
      };
    case "wide-stretch":
      return {
        title: "大跨度伸展",
        detail:
          "两个音之间的距离较大，手指需要张开。保持手掌自然打开、手腕放平，不要硬够；若实在够不到，可考虑拆分和弦或借助踏板。",
      };
    case "unreachable-span":
      return {
        title: "难以覆盖的跨度",
        detail:
          "这个跨度超出了舒适手型范围。建议拆成两手分担、改写指法，或使用踏板延音，避免为了够音而绷紧手型。",
      };
    case "anchor-conflict":
      return {
        title: "锁指冲突",
        detail:
          "这里同时存在手动锁定的指法与模型推荐，物理上可能冲突。检查锁指设置，或调整相邻音的指法使手型连贯。",
      };
  }
}

export interface BuildExplainInput {
  note: NoteEvent;
  scoreDoc: ScoreDocument | null;
  fingerByNoteUid: Record<string, Finger>;
  solveResult: SolveResult | null;
  anchors?: Record<string, AnchorOverride>;
  removedRawAnchorUids?: string[];
  repairedAnchorUids?: string[];
  ignoreExistingFingerings?: boolean;
}

/**
 * Build a structured explanation for a tapped note.
 * Pure function so it can be unit-tested and reused by the popover.
 */
export function buildNoteExplain(input: BuildExplainInput): NoteExplain {
  const { note, scoreDoc, fingerByNoteUid, solveResult } = input;
  const pitch = note.writtenPitch ?? midiToPitchLabel(note.midi);
  const hand = note.hand;
  const finger = note.isTieStop ? null : fingerByNoteUid[note.noteUid] ?? null;
  const ticksPerQuarter = scoreDoc?.ticksPerQuarter ?? 480;
  const durationLabel = describeDuration(note, ticksPerQuarter);

  const symbolFacts: string[] = [];
  if (note.isGrace) {
    symbolFacts.push("装饰音（倚音）：时值很短，快速带过，不占主要拍位。");
  }
  if (note.isTieStart) {
    symbolFacts.push("延音线起点：与后面的同音连成一体，只弹一次并保持时值。");
  }
  if (note.isTieStop) {
    symbolFacts.push("延音线终点：这个音由前面的音延续而来，不再重新弹奏，因此不标指法。");
  }
  if (note.isArpeggiated) {
    symbolFacts.push(
      `琶音：和弦音要${note.arpeggioDirection === "down" ? "从高到低" : "从低到高"}依次快速弹奏。`,
    );
  }

  const removedRaw = new Set(input.removedRawAnchorUids ?? []);
  const repaired = new Set(input.repairedAnchorUids ?? []);
  const userAnchor = input.anchors?.[note.noteUid];
  const keepsOriginalAnchor =
    !userAnchor &&
    note.anchorFinger !== undefined &&
    !removedRaw.has(note.noteUid) &&
    !(input.ignoreExistingFingerings && note.anchorRawPreserved);
  if (userAnchor) {
    symbolFacts.push(
      `手动锁定指法 ${fingerLabel(userAnchor.finger)}，会作为锚点影响附近音的推导。`,
    );
  } else if (keepsOriginalAnchor) {
    symbolFacts.push(`原谱自带指法 ${fingerLabel(note.anchorFinger as Finger)}。`);
  }
  if (repaired.has(note.noteUid)) {
    symbolFacts.push("该处原指法存在冲突，已由求解器自动修正。");
  }

  // --- fingering reasoning via transition cues ---
  let cueTitle: string | null = null;
  let cueDetail: string | null = null;
  let cueSeverity: NoteExplain["cueSeverity"] = null;

  const cues = solveResult?.transitionCues ?? [];
  const sliceForNote = scoreDoc?.onsetSlices.find((s: OnsetSlice) =>
    s.notes.some((n) => n.noteUid === note.noteUid),
  );
  const related =
    (sliceForNote ? cues.filter((c) => c.sliceId === sliceForNote.sliceId && c.hand === hand) : []) ||
    [];
  const pick =
    related.find((c) => c.severity === "danger") ||
    related.find((c) => c.severity === "warn") ||
    related[0];

  if (pick) {
    const text = explainCue(pick);
    cueTitle = text.title;
    cueDetail = text.detail;
    cueSeverity = pick.severity;
  }

  // Only state reasons that are actually backed by solver inputs/results.
  // Generic "the model considered direction/comfort/span" prose is deliberately
  // omitted: when nothing concrete can be derived, the popover hides the
  // "why this fingering" block instead of showing boilerplate.
  const reasoning: string[] = [];
  if (userAnchor) {
    reasoning.push(
      `你手动锁定了${fingerLabel(userAnchor.finger)}，求解器以这个锁定指法为锚点，不再自行更改。`,
    );
  } else if (keepsOriginalAnchor && note.anchorFinger !== undefined) {
    reasoning.push(
      `这里保留了原谱标注的${fingerLabel(note.anchorFinger)}，求解器将它作为固定指法沿用。`,
    );
  }
  if (repaired.has(note.noteUid) && finger !== null) {
    reasoning.push(
      `原谱指法与相邻音的手型或跨度约束冲突，求解器已自动改判为${fingerLabel(finger)}。`,
    );
  }

  let handPosition: string | null = null;
  if (solveResult && sliceForNote) {
    const pos = solveResult.handPositions.find(
      (p) => p.hand === hand && sliceForNote.sliceId >= p.startSliceId && sliceForNote.sliceId <= p.endSliceId,
    );
    if (pos) {
      // Only report facts directly present in the solver result. The former
      // "以拇指附近为轴心" clause was generic prose, not derivable from
      // handPositions, so it was removed.
      handPosition = `手位覆盖 ${midiToPitchLabel(pos.minMidi)}–${midiToPitchLabel(pos.maxMidi)}。`;
    }
  }

  const symbolCards = resolveNoteSymbols(note, { scoreDoc, finger });
  const symbolContexts: Record<string, string[]> = {};
  for (const ref of symbolCards) {
    symbolContexts[ref.cardId] = buildSymbolContext(ref.cardId, { note, scoreDoc, finger });
  }

  return {
    title: `${pitch} · ${handLabel(hand)}`,
    measureLabel: `第 ${note.measureIndex + 1} 小节`,
    pitch,
    handLabel: handLabel(hand),
    hand,
    finger,
    durationLabel,
    symbolFacts,
    cueTitle,
    cueDetail,
    cueSeverity,
    handPosition,
    reasoning,
    symbolCards,
    symbolContexts,
  };
}
