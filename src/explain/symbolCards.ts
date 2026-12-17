import type { Finger, NoteEvent, ScoreDocument } from "../domain/types";
import { getSymbolCard, type CishoonSymbolCard } from "../content/cishoonSymbols";
import { midiToPitchLabel } from "../solver/keyboard";

/** A symbol card that can be shown for a tapped note ("点到的附近还有"). */
export interface SymbolCardRef {
  cardId: string;
  /** Short location hint, e.g. 第 12 小节 右手. */
  where?: string;
}

const FINGER_CN: Record<number, string> = {
  1: "大拇指",
  2: "食指",
  3: "中指",
  4: "无名指",
  5: "小指",
};

/** Note-value cards ordered from long to short. */
const DURATION_CARDS: Array<{ quarters: number; cardId: string }> = [
  { quarters: 4, cardId: "note-whole" },
  { quarters: 2, cardId: "note-half" },
  { quarters: 1, cardId: "note-quarter" },
  { quarters: 0.5, cardId: "note-eighth" },
  { quarters: 0.25, cardId: "note-16th" },
];

const DOTTED_BASES = [4, 2, 1, 0.5, 0.25];

function ticksPerQuarter(scoreDoc: ScoreDocument | null): number {
  return scoreDoc?.ticksPerQuarter || 480;
}

function quartersOf(note: NoteEvent, scoreDoc: ScoreDocument | null): number {
  return note.durationTick / ticksPerQuarter(scoreDoc);
}

interface DurationShape {
  /** Written note value before dots / tuplet scaling. */
  baseQuarters: number;
  dotted: boolean;
  triplet: boolean;
  quarters: number;
}

/** Classify a note's duration into base value + dot / triplet modifiers. */
export function classifyNoteDuration(note: NoteEvent, scoreDoc: ScoreDocument | null): DurationShape {
  const quarters = quartersOf(note, scoreDoc);
  // Plain (also dotted) note values we recognise directly.
  const looksSimple = (value: number) =>
    [4, 3, 2, 1.5, 1, 0.75, 0.5, 0.375, 0.25].some((candidate) => Math.abs(value - candidate) < 0.03);
  let baseQuarters = quarters;
  let triplet = false;
  // Triplet values are simple value * 2/3 (e.g. an eighth-note triplet is 1/3 beat).
  if (!looksSimple(quarters) && Math.abs(quarters * 3 - Math.round(quarters * 3)) < 0.03) {
    baseQuarters = quarters * 1.5;
    triplet = true;
  }
  let dotted = false;
  for (const base of DOTTED_BASES) {
    if (Math.abs(baseQuarters - base * 1.5) < 0.025) {
      baseQuarters = base;
      dotted = true;
      break;
    }
  }
  return { baseQuarters, dotted, triplet, quarters };
}

function durationCardFor(baseQuarters: number): string {
  let best = DURATION_CARDS[DURATION_CARDS.length - 1];
  let bestDiff = Infinity;
  for (const entry of DURATION_CARDS) {
    const diff = Math.abs(baseQuarters - entry.quarters);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = entry;
    }
  }
  return best.cardId;
}

function handLabel(note: NoteEvent): string {
  return note.hand === "RH" ? "右手" : "左手";
}

function chordNotesFor(note: NoteEvent, scoreDoc: ScoreDocument | null): NoteEvent[] {
  const slice = scoreDoc?.onsetSlices.find((s) => s.notes.some((n) => n.noteUid === note.noteUid));
  if (slice) {
    const notes = slice.notes.filter((n) => !n.isGrace);
    if (notes.length > 1) return [...notes].sort((a, b) => a.midi - b.midi);
  }
  return [note];
}

/**
 * Resolve which cishoon symbol cards describe a tapped note.
 * The first entry is the default card; the rest power the
 * "点到的附近还有" chips.
 */
export function resolveNoteSymbols(
  note: NoteEvent,
  params: { scoreDoc: ScoreDocument | null; finger?: Finger | null; allNotes?: NoteEvent[] },
): SymbolCardRef[] {
  const { scoreDoc } = params;
  const where = `第 ${note.measureIndex + 1} 小节 ${handLabel(note)}`;
  const shape = classifyNoteDuration(note, scoreDoc);
  const durationCard = durationCardFor(shape.baseQuarters);
  const chordNotes = chordNotesFor(note, scoreDoc);
  const isChord = chordNotes.length > 1;

  const refs: SymbolCardRef[] = [];
  const push = (cardId: string) => {
    if (!getSymbolCard(cardId)) return;
    if (refs.some((ref) => ref.cardId === cardId)) return;
    refs.push({ cardId, where });
  };

  if (note.isGrace) {
    push("grace-note");
  } else if (note.isTieStart || note.isTieStop) {
    push("tie");
    push(durationCard);
  } else {
    push(durationCard);
  }

  if (!note.isGrace) {
    if (shape.dotted) push("dot");
    if (shape.triplet) push("triplet");
    if (isChord) push("chord");
    if (note.isArpeggiated) push("arpeggio");
  }
  return refs;
}

/* ------------------------------------------------------------------ */
/* "在这首曲子里" context lines                                        */
/* ------------------------------------------------------------------ */

interface MeasureBeatInfo {
  startTick: number;
  beatTicks: number;
  totalBeats: number;
}

function measureBeatInfo(scoreDoc: ScoreDocument | null, measureIndex: number): MeasureBeatInfo {
  const tpq = ticksPerQuarter(scoreDoc);
  const timeline = scoreDoc?.measureTimelines?.[measureIndex];
  if (timeline) {
    return {
      startTick: timeline.startTick,
      beatTicks: (tpq * 4) / (timeline.timeBeatType || 4),
      totalBeats: timeline.timeBeats || 4,
    };
  }
  return { startTick: measureIndex * tpq * 4, beatTicks: tpq, totalBeats: 4 };
}

function measureText(measureIndex: number): string {
  return `第 ${measureIndex + 1} 小节`;
}

/** 第 N 拍 / 第 N 拍的后半拍 ... */
function beatPositionLabel(tick: number, measureIndex: number, scoreDoc: ScoreDocument | null): string {
  const info = measureBeatInfo(scoreDoc, measureIndex);
  const rel = (tick - info.startTick) / info.beatTicks;
  const n = Math.floor(rel + 1e-6);
  const frac = rel - n;
  if (frac < 0.001) return `第 ${n + 1} 拍`;
  if (Math.abs(frac - 0.5) < 0.001) return `第 ${n + 1} 拍的后半拍`;
  if (Math.abs(frac - 0.25) < 0.001) return `第 ${n + 1} 拍的第二个四分之一处`;
  if (Math.abs(frac - 0.75) < 0.001) return `第 ${n + 1} 拍的最后四分之一处`;
  return `第 ${n + 1} 拍中间`;
}

/** Counting-out-loud label: 「2」 / 「2 和」 / 下一小节的「1」 */
function countLabel(tick: number, measureIndex: number, scoreDoc: ScoreDocument | null): string {
  const info = measureBeatInfo(scoreDoc, measureIndex);
  const rel = (tick - info.startTick) / info.beatTicks;
  if (rel >= info.totalBeats - 1e-6) return "下一小节的「1」";
  const index = Math.floor(Math.max(0, rel) + 1e-6);
  const frac = rel - index;
  if (frac < 0.001) return `「${index + 1}」`;
  if (Math.abs(frac - 0.5) < 0.001) return `「${index + 1} 和」`;
  return `「${index + 1}」和「${index + 1} 和」之间`;
}

/** 4 -> 4 拍, 0.5 -> 半拍, 0.75 -> 四分之三拍 ... */
export function durationWords(quarters: number): string {
  const rounded = Math.round(quarters * 1000) / 1000;
  const whole = Math.floor(rounded + 1e-6);
  const frac = rounded - whole;
  let extra = "";
  if (Math.abs(frac - 0.5) < 0.001) extra = "半";
  else if (Math.abs(frac - 0.25) < 0.001) extra = "又四分之一";
  else if (Math.abs(frac - 0.75) < 0.001) extra = "又四分之三";
  else if (Math.abs(frac - 1 / 3) < 0.001) extra = "又三分之一";
  else if (Math.abs(frac - 2 / 3) < 0.001) extra = "又三分之二";
  if (whole === 0) {
    if (extra === "半") return "半拍";
    if (Math.abs(frac - 0.25) < 0.001) return "四分之一拍";
    if (Math.abs(frac - 0.75) < 0.001) return "四分之三拍";
    if (Math.abs(frac - 1 / 3) < 0.001) return "三分之一拍";
    if (Math.abs(frac - 2 / 3) < 0.001) return "三分之二拍";
    return "0 拍";
  }
  if (extra) return extra === "半" ? `${whole} 拍半` : `${whole} 拍${extra}`;
  return `${whole} 拍`;
}

function pitchName(note: NoteEvent): string {
  return note.writtenPitch ?? midiToPitchLabel(note.midi);
}

function pitchWithGroup(note: NoteEvent): string {
  const group = Math.floor(note.midi / 12) - 1 - 4;
  const groupLabel =
    group === 0
      ? "中央 C 往上这一组"
      : group > 0
        ? `中央 C 往上第 ${group + 1} 组`
        : `中央 C 往下第 ${-group} 组`;
  return `${pitchName(note)}（${groupLabel}）`;
}

function fingerHint(finger: Finger | null | undefined): string {
  if (!finger || !FINGER_CN[finger]) return "";
  return `，用 ${finger} 指（${FINGER_CN[finger]}）`;
}

/** Follow the tie chain containing a note (sorted by onset). */
function tieChainFor(scoreDoc: ScoreDocument | null, note: NoteEvent): NoteEvent[] {
  if (!scoreDoc) return [note];
  const root = note.tieChainRootUid ?? note.noteUid;
  const chain = scoreDoc.noteEvents.filter((n) => n.noteUid === root || n.tieChainRootUid === root);
  if (!chain.some((n) => n.noteUid === note.noteUid)) chain.push(note);
  return chain.sort((a, b) => a.measureIndex - b.measureIndex || a.onsetTick - b.onsetTick);
}

/** "在「2」按下，按住 半拍，到「2 和」松开" (follows tie chains). */
function pressHoldSentence(note: NoteEvent, scoreDoc: ScoreDocument | null): string {
  const chain = tieChainFor(scoreDoc, note);
  const first = chain[0];
  const last = chain[chain.length - 1];
  const totalTicks = chain.reduce((sum, n) => sum + n.durationTick, 0);
  const totalQuarters = totalTicks / ticksPerQuarter(scoreDoc);
  const endTick = last.onsetTick + last.durationTick;
  const press = countLabel(first.onsetTick, first.measureIndex, scoreDoc);
  const release = countLabel(endTick, last.measureIndex, scoreDoc);
  return `在${press}按下，按住 ${durationWords(totalQuarters)}，到${release}松开`;
}

export interface SymbolContextInput {
  note: NoteEvent;
  scoreDoc: ScoreDocument | null;
  finger?: Finger | null;
}

/**
 * Build the "在这首曲子里" lines (contextual explanation of this symbol
 * inside the current score) for a symbol card. Wording mirrors cishoon.
 */
export function buildSymbolContext(cardId: string, input: SymbolContextInput): string[] {
  const { note, scoreDoc, finger } = input;
  const hand = handLabel(note);
  const measure = measureText(note.measureIndex);
  const shape = classifyNoteDuration(note, scoreDoc);
  const beatPos = beatPositionLabel(note.onsetTick, note.measureIndex, scoreDoc);

  const isDurationCard =
    cardId === "note-whole" ||
    cardId === "note-half" ||
    cardId === "note-quarter" ||
    cardId === "note-eighth" ||
    cardId === "note-16th";

  if (isDurationCard) {
    const card = getSymbolCard(cardId);
    const lines: string[] = [];
    if (note.isGrace) {
      lines.push(
        `${measure}，${beatPos}的倚音 ${pitchName(note)}：在后面那个主音之前很快地弹一下，几乎和主音连在一起，不占拍子。`,
      );
      return lines;
    }
    lines.push(`${measure}，${beatPos}，${hand}：${pitchWithGroup(note)}${fingerHint(finger)}。`);
    const cardName = card?.name ?? "音符";
    const valueText = shape.triplet
      ? `三连音里的${cardName}，三个合占两个的时间，这个音占 ${durationWords(shape.quarters)}`
      : `${shape.dotted ? "附点" : ""}${cardName}，占 ${durationWords(shape.quarters)}`;
    lines.push(`${valueText}。${pressHoldSentence(note, scoreDoc)}。`);
    if (note.isTieStart) {
      lines.push("它后面有连音线连着同一个音，后面那个不再弹，接着按住。");
    }
    if (note.isTieStop && !note.isTieStart) {
      lines.push("它是连音线的后半段：前面已经按下了，这里不要再弹，继续按住。");
    }
    return lines;
  }

  switch (cardId) {
    case "grace-note":
      return [
        `${measure}，${beatPos}的倚音 ${pitchName(note)}：在后面那个主音之前很快地弹一下，几乎和主音连在一起，不占拍子。`,
      ];
    case "dot": {
      if (!shape.dotted) return [];
      const baseCard = getSymbolCard(durationCardFor(shape.baseQuarters));
      const baseName = baseCard?.name ?? "音符";
      return [
        `${measure}的 ${pitchName(note)}：${baseName}本来 ${durationWords(shape.baseQuarters)}，附点再加它的一半（${durationWords(shape.baseQuarters / 2)}），一共 ${durationWords(shape.quarters)}。`,
        `${pressHoldSentence(note, scoreDoc)}。`,
      ];
    }
    case "chord": {
      const notes = chordNotesFor(note, scoreDoc);
      const items = notes
        .map((n) => `${pitchName(n)}${n.noteUid === note.noteUid && finger ? `（${finger} 指）` : ""}`)
        .join("、");
      return [`${measure}，${beatPos}：同时按下 ${items}，一共 ${notes.length} 个音，按住 ${durationWords(shape.quarters)}。`];
    }
    case "arpeggio": {
      const notes = chordNotesFor(note, scoreDoc);
      const items = notes.map((n) => `${pitchName(n)}`).join("、");
      return [
        `${measure}，${beatPos}：${items} 不是一起按，而是从最低的 ${pitchName(notes[0])} 开始，很快地依次往上弹，按下的音都按住不放。`,
      ];
    }
    case "tie": {
      const chain = tieChainFor(scoreDoc, note);
      const first = chain[0];
      const firstBeat = beatPositionLabel(first.onsetTick, first.measureIndex, scoreDoc);
      return [
        `${measureText(first.measureIndex)}${firstBeat}的 ${pitchName(first)}（${handLabel(first)}）用连音线连到后面同一个音：只弹一次，${pressHoldSentence(first, scoreDoc)}。`,
      ];
    }
    case "triplet":
      return [
        `${measure}，${beatPos}的三连音：三个音合起来占两个同样音符的时间，每个音占 ${durationWords(shape.quarters)}。三个音要弹得一样长、均匀。`,
      ];
    default:
      return [];
  }
}

/** Convenience helper used by UI: card lookup by id. */
export function symbolCardById(id: string): CishoonSymbolCard | null {
  return getSymbolCard(id);
}
