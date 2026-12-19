import type { PianoCommandBadge } from "../../components/UnifiedPiano88";
import type {
  MotorChunk,
  PassageCluster,
  PerformanceCue,
} from "../../chunking/types";
import { scoreCoordToSec, scoreCoordToTick } from "../../domain/scoreCoord";
import type { PracticeStep, ScoreDocument } from "../../domain/types";
import {
  buildLinkedVerificationSpan,
  deriveBridgeHandPositionPreview,
  resolveBridgeWindowSpan,
  type BridgeHandPositionPreview,
  type BridgeWindowState,
} from "../../guided/bridgeWindow";
import { computeColdProbeSpan } from "../../guided/coldStartProbe";
import type { SwitchPointSpec } from "../../guided/boundedAttribution";
import {
  advanceMotorScheduler,
  computeClosingReserveSec,
  directiveToPlannedQueueItem,
  skipEarlyMacroRest,
  type MotorSchedulerState,
} from "../../guided/motorScheduler";
import type { GuidedSessionPhase } from "../../guided/pianoCommandKeys";
import type { PlannedQueueItem } from "../../guided/sessionPlanner";
import type { PracticeMode, SolveResult } from "../../domain/types";
import type { useGuidedSessionStore } from "../../store/useGuidedSessionStore";

export function resolveChunkBounds(scoreDoc: ScoreDocument, chunk: MotorChunk) {
  const startTick = scoreCoordToTick(scoreDoc, chunk.startCoord);
  const endTick = scoreCoordToTick(scoreDoc, chunk.endCoord);
  const startScoreSec = scoreCoordToSec(scoreDoc, chunk.startCoord);
  const hasEndTimeline =
    chunk.endCoord.measureIndex >= scoreDoc.measureCount
      ? scoreDoc.measureTimelines.length > 0
      : Boolean(scoreDoc.measureTimelines[chunk.endCoord.measureIndex]);
  const endTl = scoreDoc.measureTimelines[chunk.endMeasureIndex];
  const rawEndScoreSec = hasEndTimeline
    ? scoreCoordToSec(scoreDoc, chunk.endCoord)
    : (endTl?.endSec ?? startScoreSec + 1);
  const endScoreSec = Math.max(startScoreSec + 0.05, rawEndScoreSec);
  return { startTick, endTick, startScoreSec, endScoreSec };
}

export function getStepsForChunk(
  scoreDoc: ScoreDocument | null,
  practiceSteps: PracticeStep[],
  chunk: MotorChunk | null,
): PracticeStep[] {
  if (!scoreDoc || !chunk) return [];
  const { startTick, endTick } = resolveChunkBounds(scoreDoc, chunk);
  const byTick = practiceSteps.filter(
    (s) => s.onsetTick >= startTick - 1e-6 && s.onsetTick < endTick - 1e-6,
  );
  if (byTick.length > 0) return byTick;
  return practiceSteps.filter(
    (s) => s.measureIndex >= chunk.startMeasureIndex && s.measureIndex <= chunk.endMeasureIndex,
  );
}

export function getMidisForChunk(
  scoreDoc: ScoreDocument | null,
  chunk: MotorChunk | null,
): number[] {
  if (!scoreDoc || !chunk) return [];
  const { startTick, endTick } = resolveChunkBounds(scoreDoc, chunk);
  const midis: number[] = [];
  for (const ev of scoreDoc.noteEvents) {
    if (ev.onsetTick >= startTick - 1e-6 && ev.onsetTick < endTick - 1e-6) {
      midis.push(ev.midi);
    }
  }
  if (midis.length > 0) return midis;
  return scoreDoc.noteEvents
    .filter(
      (ev) => ev.measureIndex >= chunk.startMeasureIndex && ev.measureIndex <= chunk.endMeasureIndex,
    )
    .map((ev) => ev.midi);
}

export function resolveDynamicNextItems(params: {
  storeState: ReturnType<typeof useGuidedSessionStore.getState>;
  scheduler: MotorSchedulerState | null;
  nowMs: number;
  seq: number;
  allowMacroRest?: boolean;
}): {
  appendQueueItems?: PlannedQueueItem[];
  markClosingPhaseStarted?: boolean;
  clearPendingClosingProbes?: boolean;
  enterMacroRest?: boolean;
  nextScheduler: MotorSchedulerState | null;
} {
  const { storeState, scheduler, nowMs, seq, allowMacroRest = true } = params;
  if (storeState.sessionMode !== "standard" || storeState.coldProbeSessionMode) {
    return { nextScheduler: scheduler };
  }

  const elapsedSec =
    storeState.sessionStartedAtMs !== null
      ? Math.max(0, (nowMs - storeState.sessionStartedAtMs) / 1000)
      : 0;
  const closingReserveSec = computeClosingReserveSec(
    storeState.timeBoxMinutes,
    storeState.closingBudgetSec,
    storeState.pendingClosingProbes.length > 0,
  );
  const middleDeadlineSec = storeState.timeBoxMinutes * 60 - closingReserveSec;

  if (
    !storeState.closingPhaseStarted &&
    elapsedSec < middleDeadlineSec &&
    scheduler &&
    scheduler.activePool.length > 0
  ) {
    let advanced = advanceMotorScheduler({ ...scheduler, remainingPlannedItems: [] }, nowMs);
    if (advanced.currentDirective.kind === "macro-rest") {
      if (allowMacroRest) {
        return { enterMacroRest: true, nextScheduler: advanced };
      }
      advanced = skipEarlyMacroRest(advanced, nowMs);
    }
    const item = directiveToPlannedQueueItem(
      advanced.currentDirective,
      `dyn-${seq}-${advanced.roundNumber}`,
    );
    if (item) {
      return {
        appendQueueItems: [item],
        nextScheduler: advanced,
      };
    }
    return { nextScheduler: advanced };
  }

  if (!storeState.closingPhaseStarted && storeState.pendingClosingProbes.length > 0) {
    return {
      appendQueueItems: storeState.pendingClosingProbes,
      markClosingPhaseStarted: true,
      clearPendingClosingProbes: true,
      nextScheduler: scheduler,
    };
  }

  return { nextScheduler: scheduler };
}

export function resolveBoutSpanAndSteps(params: {
  scoreDoc: ScoreDocument | null;
  practiceSteps: PracticeStep[];
  countInEnabled: boolean;
  motorChunks: MotorChunk[];
  performanceCues: PerformanceCue[];
  passageClusters: PassageCluster[];
  bridgeWindowState: BridgeWindowState | null;
  chunk: MotorChunk;
  plannedItem: PlannedQueueItem | null;
}): {
  expectedSteps: PracticeStep[];
  startScoreSec: number;
  endScoreSec: number;
  countInBeats: number | undefined;
  switchPointSpec: SwitchPointSpec | undefined;
  isLinkedVerify: boolean;
} {
  const {
    scoreDoc,
    practiceSteps,
    countInEnabled,
    motorChunks,
    performanceCues,
    passageClusters,
    bridgeWindowState,
    chunk,
    plannedItem,
  } = params;

  if (!scoreDoc) {
    return {
      expectedSteps: [] as PracticeStep[],
      startScoreSec: 0,
      endScoreSec: 1,
      countInBeats: countInEnabled ? undefined : 0,
      switchPointSpec: undefined as SwitchPointSpec | undefined,
      isLinkedVerify: false,
    };
  }

  if (
    plannedItem?.boutKind === "bridge" &&
    bridgeWindowState &&
    bridgeWindowState.phase === "linked-verify"
  ) {
    const linked = buildLinkedVerificationSpan(
      scoreDoc,
      practiceSteps,
      bridgeWindowState.leftChunk,
      bridgeWindowState.rightChunk,
    );
    return {
      expectedSteps: linked.steps,
      startScoreSec: linked.startScoreSec,
      endScoreSec: linked.endScoreSec,
      countInBeats: countInEnabled ? undefined : 0,
      switchPointSpec: undefined as SwitchPointSpec | undefined,
      isLinkedVerify: true,
    };
  }

  if (plannedItem?.boutKind === "bridge" && plannedItem.junction) {
    const leftChunk =
      motorChunks.find((c) => c.chunkId === plannedItem.junction!.leftChunkId) ?? chunk;
    const rightChunk =
      motorChunks.find((c) => c.chunkId === plannedItem.junction!.rightChunkId) ?? chunk;
    const span = resolveBridgeWindowSpan({
      scoreDoc,
      practiceSteps,
      junction: plannedItem.junction,
      leftChunk,
      rightChunk,
    });
    return {
      expectedSteps: span.steps.length > 0 ? span.steps : getStepsForChunk(scoreDoc, practiceSteps, chunk),
      startScoreSec: span.startScoreSec,
      endScoreSec: span.endScoreSec,
      countInBeats: span.countInBeats,
      switchPointSpec: undefined as SwitchPointSpec | undefined,
      isLinkedVerify: false,
    };
  }

  if (plannedItem?.boutKind === "cold-probe" && plannedItem.cue) {
    const probeSpan = computeColdProbeSpan({
      cue: plannedItem.cue,
      allCues: performanceCues,
      motorChunks,
      passageClusters,
      scoreDoc,
      practiceSteps,
    });
    const steps =
      probeSpan.expectedSteps.length > 0
        ? probeSpan.expectedSteps
        : getStepsForChunk(scoreDoc, practiceSteps, chunk);
    return {
      expectedSteps: steps,
      startScoreSec: probeSpan.startScoreSec,
      endScoreSec: probeSpan.endScoreSec,
      countInBeats: probeSpan.countInBeats,
      switchPointSpec: probeSpan.switchPointSpec,
      isLinkedVerify: false,
    };
  }

  const steps = getStepsForChunk(scoreDoc, practiceSteps, chunk);
  const { startScoreSec, endScoreSec } = resolveChunkBounds(scoreDoc, chunk);
  const firstStep = steps[0] ?? null;
  const playStartSec = firstStep ? Math.min(startScoreSec, firstStep.onsetSec) : startScoreSec;
  const safeEndSec = Math.max(playStartSec + 0.05, endScoreSec);
  return {
    expectedSteps: steps,
    startScoreSec: playStartSec,
    endScoreSec: safeEndSec,
    countInBeats: countInEnabled ? undefined : 0,
    switchPointSpec: undefined as SwitchPointSpec | undefined,
    isLinkedVerify: false,
  };
}

export function buildCommandKeyBadges(params: {
  studioMode: "free" | "guided";
  sessionPhase: GuidedSessionPhase;
  dualPitchDisabled: boolean;
  bottomSlotView: "piano" | "feedback";
  cuesObscured: boolean;
  b0PeekDisabled: boolean;
  peekActive: boolean;
}): Partial<Record<21 | 22 | 23 | 108, PianoCommandBadge>> | undefined {
  const {
    studioMode,
    sessionPhase,
    dualPitchDisabled,
    bottomSlotView,
    cuesObscured,
    b0PeekDisabled,
    peekActive,
  } = params;

  if (studioMode !== "guided" || sessionPhase === "idle" || sessionPhase === "suspended") {
    return undefined;
  }
  if (sessionPhase === "stage0" || sessionPhase === "playing") {
    return {
      21: {
        label: dualPitchDisabled ? "禁用" : "A0+",
        disabled: dualPitchDisabled,
        title: dualPitchDisabled
          ? "当前块包含 A0+A#0，已自动禁用双键紧急暂停"
          : "同时按下 A0+A#0 触发紧急暂停",
      },
      22: {
        label: dualPitchDisabled ? "禁用" : "暂停",
        disabled: dualPitchDisabled,
        title: dualPitchDisabled
          ? "当前块包含 A0+A#0，已自动禁用双键紧急暂停"
          : "同时按下 A0+A#0 触发紧急暂停",
      },
      ...(sessionPhase === "playing" && cuesObscured
        ? {
            23: b0PeekDisabled
              ? {
                  label: "禁用",
                  disabled: true,
                  title: "当前块包含 B0，已自动禁用演奏态 B0 偷看，请使用 F 键或触控按钮",
                }
              : {
                  label: peekActive ? "显影" : "偷看",
                  title: "B0 / F: 瞬时显示全指法与 88 键 1.5 s",
                },
          }
        : {}),
    };
  }
  return {
    21: { label: "重练", title: "A0: 重练当前块" },
    23: {
      label: bottomSlotView === "piano" ? "反馈" : "指法",
      title: "B0: 切换指法与 88 键 / 延迟反馈",
    },
    108: {
      label:
        sessionPhase === "micro-rest" || sessionPhase === "macro-rest" ? "跳过" : "继续",
      title: "C8: 继续 / 下一块",
    },
  };
}

export function deriveSpotlightChunk(params: {
  studioMode: "free" | "guided";
  sessionPhase: GuidedSessionPhase;
  activeChunk: MotorChunk | null;
  nextChunk: MotorChunk | null;
}): { chunkId: string; startMeasureIndex: number; endMeasureIndex: number } | null {
  const { studioMode, sessionPhase, activeChunk, nextChunk } = params;
  if (
    studioMode !== "guided" ||
    sessionPhase === "idle" ||
    sessionPhase === "launch" ||
    sessionPhase === "suspended"
  ) {
    return null;
  }
  const target = sessionPhase === "audiation" ? nextChunk : activeChunk;
  if (!target) return null;
  return {
    chunkId: target.chunkId,
    startMeasureIndex: target.startMeasureIndex,
    endMeasureIndex: target.endMeasureIndex,
  };
}

export function deriveBridgeHandPreview(params: {
  studioMode: "free" | "guided";
  scoreDoc: ScoreDocument | null;
  sessionPhase: GuidedSessionPhase;
  bridgeWindowState: BridgeWindowState | null;
  solveResult: SolveResult | null;
  effectivePracticeMode: PracticeMode;
  activePlannedItem: PlannedQueueItem | null;
  motorChunks: MotorChunk[];
  activeChunk: MotorChunk | null;
  practiceSteps: PracticeStep[];
}): BridgeHandPositionPreview | null {
  const {
    studioMode,
    scoreDoc,
    sessionPhase,
    bridgeWindowState,
    solveResult,
    effectivePracticeMode,
    activePlannedItem,
    motorChunks,
    activeChunk,
    practiceSteps,
  } = params;

  if (
    studioMode !== "guided" ||
    !scoreDoc ||
    (sessionPhase !== "playing" && sessionPhase !== "paused" && sessionPhase !== "audiation")
  ) {
    return null;
  }
  const targetBridge =
    bridgeWindowState &&
    (bridgeWindowState.phase === "bridging" || bridgeWindowState.phase === "linked-verify")
      ? bridgeWindowState
      : null;
  if (targetBridge) {
    return deriveBridgeHandPositionPreview({
      scoreDoc,
      solveResult,
      span: targetBridge.span,
      practiceMode: effectivePracticeMode,
    });
  }
  if (activePlannedItem?.boutKind === "bridge" && activePlannedItem.junction) {
    const j = activePlannedItem.junction;
    const leftChunk = motorChunks.find((c) => c.chunkId === j.leftChunkId) ?? activeChunk;
    const rightChunk = motorChunks.find((c) => c.chunkId === j.rightChunkId) ?? activeChunk;
    if (!leftChunk || !rightChunk) return null;
    const span = resolveBridgeWindowSpan({
      scoreDoc,
      practiceSteps,
      junction: j,
      leftChunk,
      rightChunk,
    });
    return deriveBridgeHandPositionPreview({
      scoreDoc,
      solveResult,
      span,
      practiceMode: effectivePracticeMode,
    });
  }
  return null;
}
