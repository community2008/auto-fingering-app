import { useCallback, useEffect, useState } from "react";
import type { PlaybackEngine } from "../../audio/playbackEngine";
import type {
  ChunkJunction,
  MacroSection,
  MotorChunk,
  PassageCluster,
  PerformanceCue,
} from "../../chunking/types";
import type { PracticeMode, PracticeStep, ScoreDocument } from "../../domain/types";
import { skipBridgeWindow } from "../../guided/bridgeWindow";
import { buildColdStartProbeItems } from "../../guided/coldStartProbe";
import { timestampToUtcDateKey, type PiecePracticeState } from "../../guided/motorFsrs";
import {
  EARLY_MACRO_REST_DURATION_MS,
  createMotorSchedulerState,
  recordSchedulerStage0Graduated,
  skipCircuitBreaker,
} from "../../guided/motorScheduler";
import type { GuidedSessionPhase } from "../../guided/pianoCommandKeys";
import {
  planGuidedSession,
  planQuickTriageSession,
  type PlannedQueueItem,
} from "../../guided/sessionPlanner";
import {
  evaluateStage0Tick,
  recordStage0StepCompleted,
  recordStage0WrongNote,
  type Stage0State,
} from "../../guided/stage0Controller";
import {
  createMicroRestState,
  evaluateMicroRestTick,
  type AudiationInterruptReason,
} from "../../guided/transitionFlow";
import { useGuidedSessionStore } from "../../store/useGuidedSessionStore";
import {
  getStepsForChunk,
  resolveDynamicNextItems,
} from "./guidedSessionHelpers";

export interface UseGuidedSessionLifecycleOptions {
  scoreDoc: ScoreDocument | null;
  practiceSteps: PracticeStep[];
  motorChunks: MotorChunk[];
  macroSections: MacroSection[];
  chunkJunctions: ChunkJunction[];
  passageClusters: PassageCluster[];
  performanceCues: PerformanceCue[];
  effectivePracticeMode: PracticeMode;
  playbackSpeed: number;
  playbackEngineRef: React.RefObject<PlaybackEngine | null>;
  onChangePlaybackSpeed?: (speed: number) => void;
  setMidiCaptureMode: (mode: "waiting" | "continuous") => void;
  resetMidiCapture: () => void;
  syncWaitingToStep: (step: PracticeStep | null, state: "playing" | "paused" | "stopped") => void;
  resetWaitingCursor: (stepIndex?: number) => void;
  nowMs: () => number;
  resolveTimezoneOffsetMin: (tsMs: number) => number;
  nextEventSeq: () => number;
  studioMode: "free" | "guided";
  sessionPhase: GuidedSessionPhase;
  audiationImageryTimerEnabled: boolean;
  piecePracticeState: PiecePracticeState | null;
  overspeedProbeEnabled: boolean;
  sessionPlan: ReturnType<typeof planGuidedSession>;
  launchFilteredChunks: MotorChunk[];
  activeChunk: MotorChunk | null;
  startContinuousChunkPlay: (chunk: MotorChunk, plannedItem?: PlannedQueueItem | null) => void;
  clearActiveBout: () => void;
  resetSessionTracking: () => void;
  stopAudiationPreview: (reason?: AudiationInterruptReason) => void;
}

export function useGuidedSessionLifecycle({
  scoreDoc,
  practiceSteps,
  motorChunks,
  macroSections,
  chunkJunctions,
  passageClusters,
  performanceCues,
  effectivePracticeMode,
  playbackSpeed,
  playbackEngineRef,
  onChangePlaybackSpeed,
  setMidiCaptureMode,
  resetMidiCapture,
  syncWaitingToStep,
  resetWaitingCursor,
  nowMs,
  resolveTimezoneOffsetMin,
  nextEventSeq,
  studioMode,
  sessionPhase,
  audiationImageryTimerEnabled,
  piecePracticeState,
  overspeedProbeEnabled,
  sessionPlan,
  launchFilteredChunks,
  activeChunk,
  startContinuousChunkPlay,
  clearActiveBout,
  resetSessionTracking,
  stopAudiationPreview,
}: UseGuidedSessionLifecycleOptions) {
  const [, setTransitionTickMs] = useState<number>(() => nowMs());

  const beginChunkStage0 = useCallback(
    (chunk: MotorChunk, steps: PracticeStep[], plannedItem: PlannedQueueItem | null = null) => {
      playbackEngineRef.current?.stop();
      if (plannedItem?.skipStage0 || steps.length === 0) {
        if (steps.length === 0) {
          useGuidedSessionStore.getState().graduateStage0ToPlaying(nowMs());
        }
        startContinuousChunkPlay(chunk, plannedItem);
        return;
      }
      setMidiCaptureMode("waiting");
      resetWaitingCursor(0);
      syncWaitingToStep(steps[0] ?? null, "playing");
    },
    [
      playbackEngineRef,
      setMidiCaptureMode,
      resetWaitingCursor,
      syncWaitingToStep,
      nowMs,
      startContinuousChunkPlay,
    ],
  );

  const launchFromPlan = useCallback(
    (plan: ReturnType<typeof planGuidedSession>) => {
      if (plan.items.length === 0) return;
      const store = useGuidedSessionStore.getState();
      const t = nowMs();
      resetSessionTracking();

      const isStandard = plan.mode === "standard";
      const openingAndMiddle = isStandard
        ? [...plan.openingReviews, ...plan.middleItems]
        : plan.items;
      const initialItems = openingAndMiddle.length > 0 ? openingAndMiddle : plan.items;
      const pendingClosingProbes =
        isStandard && openingAndMiddle.length > 0 ? [...plan.closingProbes] : [];
      const schedulerPlan =
        isStandard && openingAndMiddle.length > 0 ? { ...plan, items: initialItems } : plan;

      const scheduler = createMotorSchedulerState({
        plan: schedulerPlan,
        chunks: motorChunks,
        junctions: chunkJunctions,
        passageClusters,
        piecePracticeState: store.piecePracticeState,
        manualPracticeMode: effectivePracticeMode,
        overspeedProbeEnabled: store.overspeedProbeEnabled,
        startedAtMs: t,
      });

      const firstItem = initialItems[0];
      const firstChunk = firstItem.chunk;
      const firstSteps = getStepsForChunk(scoreDoc, practiceSteps, firstChunk);
      const chunks = initialItems.map((item) => item.chunk);

      playbackEngineRef.current?.stop();
      useGuidedSessionStore.getState().startSession({
        chunks,
        plannedItems: initialItems,
        pendingClosingProbes,
        closingBudgetSec: isStandard ? plan.budgetBreakdown.closingBudgetSec : 0,
        sessionMode: isStandard ? "standard" : "quick-triage",
        schedulerState: scheduler,
        firstChunkSteps: firstSteps,
        speedMultiplier: playbackSpeed,
        nowMs: t,
        startInStage0: !firstItem.skipStage0,
      });

      if (!firstItem.skipStage0 && firstSteps.length > 0) {
        setMidiCaptureMode("waiting");
        resetWaitingCursor(0);
        syncWaitingToStep(firstSteps[0] ?? null, "playing");
      } else {
        startContinuousChunkPlay(firstChunk, firstItem);
      }
    },
    [
      nowMs,
      resetSessionTracking,
      motorChunks,
      chunkJunctions,
      passageClusters,
      piecePracticeState,
      effectivePracticeMode,
      overspeedProbeEnabled,
      scoreDoc,
      practiceSteps,
      playbackEngineRef,
      playbackSpeed,
      setMidiCaptureMode,
      resetWaitingCursor,
      syncWaitingToStep,
      startContinuousChunkPlay,
    ],
  );

  const handleStartSession = useCallback(() => {
    const store = useGuidedSessionStore.getState();
    const t = nowMs();
    const tz = resolveTimezoneOffsetMin(t);
    const localDateKey = timestampToUtcDateKey(t, tz);
    const livePlan =
      sessionPlan.timeBoxMinutes === store.timeBoxMinutes &&
      sessionPlan.items.length > 0
        ? sessionPlan
        : planGuidedSession({
            timeBoxMinutes: store.timeBoxMinutes,
            macroSections,
            motorChunks,
            chunkJunctions,
            passageClusters,
            performanceCues,
            piecePracticeState: store.piecePracticeState,
            selectedMacroSectionId: store.selectedMacroSectionId,
            practiceMode: effectivePracticeMode,
            nowTimestampMs: t,
            nowLocalDateKey: localDateKey,
          });
    if (livePlan.items.length > 0) {
      launchFromPlan(livePlan);
      return;
    }
    if (launchFilteredChunks.length === 0) return;
    const firstChunk = launchFilteredChunks[0];
    const firstSteps = getStepsForChunk(scoreDoc, practiceSteps, firstChunk);
    playbackEngineRef.current?.stop();
    useGuidedSessionStore.getState().startSession({
      chunks: launchFilteredChunks,
      firstChunkSteps: firstSteps,
      speedMultiplier: playbackSpeed,
      nowMs: t,
      startInStage0: true,
    });
    if (firstSteps.length > 0) {
      setMidiCaptureMode("waiting");
      resetWaitingCursor(0);
      syncWaitingToStep(firstSteps[0] ?? null, "playing");
    } else {
      startContinuousChunkPlay(firstChunk, null);
    }
  }, [
    nowMs,
    resolveTimezoneOffsetMin,
    sessionPlan,
    macroSections,
    motorChunks,
    chunkJunctions,
    passageClusters,
    performanceCues,
    effectivePracticeMode,
    launchFromPlan,
    launchFilteredChunks,
    scoreDoc,
    practiceSteps,
    playbackEngineRef,
    playbackSpeed,
    setMidiCaptureMode,
    resetWaitingCursor,
    syncWaitingToStep,
    startContinuousChunkPlay,
  ]);

  const handleStartQuickTriage = useCallback(() => {
    const store = useGuidedSessionStore.getState();
    const t = nowMs();
    const tz = resolveTimezoneOffsetMin(t);
    const localDateKey = timestampToUtcDateKey(t, tz);
    const triagePlan = planQuickTriageSession({
      timeBoxMinutes: store.timeBoxMinutes,
      macroSections,
      motorChunks,
      chunkJunctions,
      passageClusters,
      performanceCues,
      piecePracticeState: store.piecePracticeState,
      selectedMacroSectionId: null,
      practiceMode: effectivePracticeMode,
      nowTimestampMs: t,
      nowLocalDateKey: localDateKey,
      quickTriage: true,
    });
    launchFromPlan(triagePlan);
  }, [
    nowMs,
    resolveTimezoneOffsetMin,
    macroSections,
    motorChunks,
    chunkJunctions,
    passageClusters,
    performanceCues,
    effectivePracticeMode,
    launchFromPlan,
  ]);

  const handleStartColdProbeDrill = useCallback(() => {
    const store = useGuidedSessionStore.getState();
    const t = nowMs();
    const tz = resolveTimezoneOffsetMin(t);
    const localDateKey = timestampToUtcDateKey(t, tz);
    const probeItems = buildColdStartProbeItems({
      macroSections,
      motorChunks,
      performanceCues,
      passageClusters,
      piecePracticeState: store.piecePracticeState,
      selectedMacroSectionId: store.selectedMacroSectionId,
      nowTimestampMs: t,
      nowLocalDateKey: localDateKey,
      count: 3,
      seed: t & 0xffffffff,
      manualMode: true,
    });
    if (probeItems.length === 0) return;

    resetSessionTracking();
    const firstItem = probeItems[0];
    const firstChunk = firstItem.chunk;
    const firstSteps = getStepsForChunk(scoreDoc, practiceSteps, firstChunk);
    playbackEngineRef.current?.stop();
    store.startSession({
      chunks: probeItems.map((i) => i.chunk),
      plannedItems: probeItems,
      pendingClosingProbes: [],
      closingBudgetSec: 0,
      sessionMode: "cold-probe",
      schedulerState: null,
      firstChunkSteps: firstSteps,
      speedMultiplier: firstItem.targetSpeed,
      nowMs: t,
      startInStage0: false,
      coldProbeSessionMode: true,
    });
    startContinuousChunkPlay(firstChunk, firstItem);
  }, [
    nowMs,
    resolveTimezoneOffsetMin,
    resetSessionTracking,
    macroSections,
    motorChunks,
    performanceCues,
    passageClusters,
    scoreDoc,
    practiceSteps,
    playbackEngineRef,
    startContinuousChunkPlay,
  ]);

  const advanceToQueuedChunkOrEnd = useCallback(
    (speedOverride?: number, onQueueExhausted?: () => void) => {
      let store = useGuidedSessionStore.getState();
      const nextIdx = store.currentQueueIndex + 1;
      const effectiveSpeed = speedOverride ?? playbackSpeed;
      const t = nowMs();
      if (nextIdx >= store.chunkQueue.length && !onQueueExhausted && store.sessionPhase !== "summary") {
        const seq = nextEventSeq();
        const dyn = resolveDynamicNextItems({
          storeState: store,
          scheduler: store.schedulerState,
          nowMs: t,
          seq,
          allowMacroRest: false,
        });
        if (dyn.appendQueueItems && dyn.appendQueueItems.length > 0) {
          store.queueNextItems(dyn.appendQueueItems, {
            markClosingPhaseStarted: dyn.markClosingPhaseStarted,
            clearPendingClosingProbes: dyn.clearPendingClosingProbes,
            schedulerState: dyn.nextScheduler,
          });
          store = useGuidedSessionStore.getState();
        }
      }
      if (nextIdx >= store.chunkQueue.length) {
        if (onQueueExhausted) {
          onQueueExhausted();
        } else {
          store.advanceToNextChunk([], effectiveSpeed, t);
        }
        return;
      }
      const next = store.chunkQueue[nextIdx];
      const nextPlanned = store.plannedQueue[nextIdx] ?? null;
      const nextSteps = getStepsForChunk(scoreDoc, practiceSteps, next);
      store.advanceToNextChunk(nextSteps, effectiveSpeed, t);
      beginChunkStage0(next, nextSteps, nextPlanned);
    },
    [scoreDoc, practiceSteps, playbackSpeed, nowMs, nextEventSeq, beginChunkStage0],
  );

  const handleSkipBridgeWindow = useCallback(() => {
    const store = useGuidedSessionStore.getState();
    const bState = store.bridgeWindowState;
    if (!bState) return;
    const skipped = skipBridgeWindow(bState);
    playbackEngineRef.current?.stop();
    clearActiveBout();
    resetMidiCapture();

    if (Math.abs(skipped.originalSpeed - (playbackEngineRef.current?.getSpeed() ?? skipped.originalSpeed)) > 1e-4) {
      playbackEngineRef.current?.setSpeed(skipped.originalSpeed);
      onChangePlaybackSpeed?.(skipped.originalSpeed);
    }

    if (store.schedulerState) {
      const nextSched = skipCircuitBreaker(
        store.schedulerState,
        bState.leftChunk.chunkId,
        nowMs(),
      );
      store.setSchedulerState(nextSched);
    }

    store.setBridgeWindowState(null);
    store.setCommandNotice("已跳过当前 Bridge Window 接缝桥接");

    advanceToQueuedChunkOrEnd(skipped.originalSpeed);
  }, [
    playbackEngineRef,
    clearActiveBout,
    resetMidiCapture,
    onChangePlaybackSpeed,
    nowMs,
    advanceToQueuedChunkOrEnd,
  ]);

  const handleSkipCircuitBreaker = useCallback(() => {
    const store = useGuidedSessionStore.getState();
    if (!store.schedulerState || !activeChunk) return;
    const next = skipCircuitBreaker(store.schedulerState, activeChunk.chunkId, nowMs());
    store.setSchedulerState(next);
  }, [activeChunk, nowMs]);

  const graduateToPlaying = useCallback(
    (graduatedState: Stage0State) => {
      const store = useGuidedSessionStore.getState();
      const t = nowMs();
      store.setStage0State(graduatedState);
      if (store.schedulerState) {
        store.setSchedulerState(
          recordSchedulerStage0Graduated(store.schedulerState, graduatedState.chunkId, t),
        );
      }
      store.graduateStage0ToPlaying(t);
      resetWaitingCursor(0);
      syncWaitingToStep(null, "stopped");
      const chunk = store.chunkQueue[store.currentQueueIndex];
      const plannedItem = store.plannedQueue[store.currentQueueIndex] ?? null;
      if (chunk) {
        startContinuousChunkPlay(chunk, plannedItem);
      }
    },
    [nowMs, resetWaitingCursor, syncWaitingToStep, startContinuousChunkPlay],
  );

  const handleStage0WrongNote = useCallback(
    (midi: number) => {
      const store = useGuidedSessionStore.getState();
      if (store.studioMode !== "guided" || store.sessionPhase !== "stage0" || !store.stage0State) {
        return;
      }
      const next = recordStage0WrongNote(store.stage0State, midi, nowMs());
      if (next.graduated) {
        graduateToPlaying(next);
      } else {
        store.setStage0State(next);
      }
    },
    [nowMs, graduateToPlaying],
  );

  const handleStage0StepCompleted = useCallback(
    (completedRelativeStepIndex: number) => {
      const store = useGuidedSessionStore.getState();
      if (store.studioMode !== "guided" || store.sessionPhase !== "stage0" || !store.stage0State) {
        return;
      }
      const next = recordStage0StepCompleted(
        store.stage0State,
        completedRelativeStepIndex,
        nowMs(),
      );
      if (next.graduated) {
        graduateToPlaying(next);
      } else {
        store.setStage0State(next);
      }
    },
    [nowMs, graduateToPlaying],
  );

  // Periodic Stage 0 2-minute cap, Micro-Rest / Macro-Rest countdown, and optional Audiation imagery timer watcher
  useEffect(() => {
    if (studioMode !== "guided") return;
    const watchAudiationTimer = sessionPhase === "audiation" && audiationImageryTimerEnabled;
    if (
      sessionPhase !== "stage0" &&
      sessionPhase !== "micro-rest" &&
      sessionPhase !== "macro-rest" &&
      !watchAudiationTimer
    ) {
      return;
    }

    const timer = globalThis.setInterval(() => {
      const store = useGuidedSessionStore.getState();
      if (store.studioMode !== "guided") return;
      const t = nowMs();
      if (store.sessionPhase === "stage0" && store.stage0State) {
        const next = evaluateStage0Tick(store.stage0State, t);
        if (next.graduated) {
          graduateToPlaying(next);
        } else if (next !== store.stage0State) {
          store.setStage0State(next);
        }
      } else if (store.sessionPhase === "micro-rest") {
        const mrState =
          store.microRestState ??
          createMicroRestState({
            startedAtMs: store.microRestStartedAtMs ?? t,
            durationSec: store.microRestDurationSec,
          });
        const tick = evaluateMicroRestTick(mrState, t);
        if (tick.completed) {
          store.finishMicroRest(t);
        } else {
          setTransitionTickMs(t);
        }
      } else if (store.sessionPhase === "macro-rest") {
        const startAt = store.macroRestStartedAtMs ?? t;
        const duration = store.macroRestDurationMs || EARLY_MACRO_REST_DURATION_MS;
        if (t - startAt >= duration) {
          store.finishMacroRest(t);
        } else {
          setTransitionTickMs(t);
        }
      } else if (store.sessionPhase === "audiation" && store.audiationImageryTimerEnabled) {
        setTransitionTickMs(t);
      }
    }, 250);

    return () => {
      globalThis.clearInterval(timer);
    };
  }, [studioMode, sessionPhase, audiationImageryTimerEnabled, nowMs, graduateToPlaying]);

  const handleSuspendForFingering = useCallback(() => {
    stopAudiationPreview("manual-stop");
    playbackEngineRef.current?.stop();
    resetMidiCapture();
    syncWaitingToStep(null, "stopped");
    useGuidedSessionStore.getState().suspendForFingering(nowMs());
  }, [stopAudiationPreview, playbackEngineRef, resetMidiCapture, syncWaitingToStep, nowMs]);

  const handleResumeSuspendedSession = useCallback(() => {
    const store = useGuidedSessionStore.getState();
    if (!store.suspendedSnapshot) return;
    store.resumeSuspendedSession(motorChunks, nowMs());
    const after = useGuidedSessionStore.getState();
    const chunk = after.chunkQueue[after.currentQueueIndex] ?? null;
    if (after.sessionPhase === "stage0" && chunk) {
      const steps = getStepsForChunk(scoreDoc, practiceSteps, chunk);
      const curIdx = after.stage0State?.currentStepIndex ?? 0;
      setMidiCaptureMode("waiting");
      resetWaitingCursor(curIdx);
      syncWaitingToStep(steps[curIdx] ?? steps[0] ?? null, "playing");
    }
  }, [
    motorChunks,
    nowMs,
    scoreDoc,
    practiceSteps,
    setMidiCaptureMode,
    resetWaitingCursor,
    syncWaitingToStep,
  ]);

  const handleEndSession = useCallback(() => {
    stopAudiationPreview("manual-stop");
    playbackEngineRef.current?.stop();
    resetMidiCapture();
    syncWaitingToStep(null, "stopped");
    const store = useGuidedSessionStore.getState();
    if (
      store.studioMode === "guided" &&
      store.sessionPhase !== "launch" &&
      store.sessionPhase !== "summary" &&
      store.sessionPhase !== "idle" &&
      store.completedBoutCount > 0
    ) {
      store.enterSummaryEarly();
      return;
    }
    store.endSession();
  }, [stopAudiationPreview, playbackEngineRef, resetMidiCapture, syncWaitingToStep]);

  return {
    beginChunkStage0,
    handleStartSession,
    handleStartQuickTriage,
    handleStartColdProbeDrill,
    advanceToQueuedChunkOrEnd,
    handleSkipBridgeWindow,
    handleSkipCircuitBreaker,
    handleStage0WrongNote,
    handleStage0StepCompleted,
    handleSuspendForFingering,
    handleResumeSuspendedSession,
    handleEndSession,
  };
}
