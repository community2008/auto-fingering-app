import type { Hand, OnsetSlice, PracticeStep, TransitionCue } from "../domain/types";

export function movementHint(cue: TransitionCue): string {
  switch (cue.type) {
    case "anchor-conflict": return "检查锁指";
    case "thumb-under": return "穿指";
    case "cross-over": return "跨指";
    case "position-shift": return cue.severity === "info" ? "移位" : "提前移位";
    case "wide-stretch":
    case "unreachable-span":
      if (cue.spanContext === "release") return "提前松键";
      if (cue.spanContext === "held") return "检查持音";
      if (cue.type === "wide-stretch") return "留意跨度";
      return cue.spanContext === "successive" ? "提前移位" : "拆分和弦";
  }
}

/** Include both hands of a chord even though a step has only one primary slice. */
export function warningsInPracticeRange(
  warnings: TransitionCue[], slices: OnsetSlice[], steps: PracticeStep[], first: number, last: number
) {
  if (!warnings.length) return warnings;
  const notes = new Set<string>();
  for (let i = first; i <= last; i++) {
    for (const note of steps[i].expectedNotes) notes.add(note.noteUid);
  }
  const ids = new Set(slices.filter(s => s.notes.some(n => notes.has(n.noteUid))).map(s => s.sliceId));
  return warnings.filter(cue => ids.has(cue.sliceId));
}

const SEVERITY_ORDER: Record<"danger" | "warn", number> = {
  danger: 0,
  warn: 1,
};

const HAND_ORDER: Record<Hand, number> = {
  RH: 0,
  LH: 1,
};

/**
 * Filter TransitionCues to warn/danger severities and sort chronologically by
 * measureIndex and slice onsetTick.
 */
export function sortWarningsForNavigation(
  warnings: TransitionCue[],
  onsetSlices: OnsetSlice[]
): TransitionCue[] {
  const onsetBySliceId = new Map<string, number>();
  for (const slice of onsetSlices) {
    onsetBySliceId.set(slice.sliceId, slice.onsetTick);
  }

  return warnings
    .filter((cue) => cue.severity === "warn" || cue.severity === "danger")
    .slice()
    .sort((a, b) => {
      if (a.measureIndex !== b.measureIndex) {
        return a.measureIndex - b.measureIndex;
      }
      const tickA = onsetBySliceId.get(a.sliceId) ?? 0;
      const tickB = onsetBySliceId.get(b.sliceId) ?? 0;
      if (tickA !== tickB) {
        return tickA - tickB;
      }
      if (a.hand !== b.hand) {
        return HAND_ORDER[a.hand] - HAND_ORDER[b.hand];
      }
      const sevDiff =
        SEVERITY_ORDER[a.severity as "danger" | "warn"] -
        SEVERITY_ORDER[b.severity as "danger" | "warn"];
      if (sevDiff !== 0) return sevDiff;
      return b.cost - a.cost;
    });
}
