import { getBpmAtTick } from "../../audio/metronome";
import { observedMeasures, targetBpm } from "../../practice/resumePractice";
import { useCallback, useRef } from "react";
import type { PlaybackClockAnchor, PlaybackEngine } from "../../audio/playbackEngine";
import type {
  ChunkJunction,
  MacroSection,
  MotorChunk,
  PassageCluster,
  PerformanceCue,
} from "../../chunking/types";
import type { PracticeMode, PracticeStep, ScoreDocument } from "../../domain/types";
import {
  analyzeAcousticProfile,
} from "../../guided/acousticProfile";
import { attributeContinuousBout } from "../../guided/boundedAttribution";
import {
  completeBridgeLinkedVerification,
  createEmpiricalJunctionTracker,
  recordBridgeWindowPass,
} from "../../guided/bridgeWindow";
import {
  buildColdStartProbeItems,
  isColdProbeLocallyUnlocked,
} from "../../guided/coldStartProbe";
import { createEhsController } from "../../guided/ehsController";
import { createPeekKeyExemptionPredicate } from "../../guided/fadingScaffolding";
import {
  computeAutoMidiGrade,
  roundSpeed,
  timestampToUtcDateKey,
  type MotorGrade,
} from "../../guided/motorFsrs";
import type { PlannedQueueItem } from "../../guided/sessionPlanner";
import type { MidiInputEvent } from "../../midi/webMidi";
import type { PieceProfile, PracticeEvent } from "../../persistence/storagePort";
import { useGuidedSessionStore } from "../../store/useGuidedSessionStore";
import {
  buildPracticeEventFromBout,
  evaluatePostBoutUpdates,
  resolveBoutExecutionConfig,
  resolveBoutSwitchPoint,
  resolveBridgeStateForBout,
  type ActiveBoutContext,
} from "./boutEvaluation";
import {
  resolveBoutSpanAndSteps,
  resolveDynamicNextItems,
} from "./guidedSessionHelpers";

export interface UseGuidedBoutRunnerOptions {
  onResumeEvent?: (event: PracticeEvent) => void;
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
  countInEnabled: boolean;
  activePieceProfile: PieceProfile | null;
  scoreFingerprint: string;
  onChangePlaybackSpeed?: (speed: number) => void;
  setMidiCaptureMode: (mode: "waiting" | "continuous") => void;
  resetMidiCapture: () => void;
  sliceContinuousMidiWindow?: (fromMs: number, toMs: number) => MidiInputEvent[];
  deviceNames?: readonly string[];
  nowMs: () => number;
  resolveTimezoneOffsetMin: (tsMs: number) => number;
  nextEventSeq: () => number;
  commitBoutEvent: (params: {
    newEvent: PracticeEvent;
    chunkId: string;
    autoGrade: MotorGrade;
    speedMultiplier: number;
    timestampMs: number;
    localDateKey: string;
  }) => void;
  clearPeekTimer: () => void;
  peekStrikeTimestampsRef: React.MutableRefObject<number[]>;
  peekExemptTimestampsRef: React.MutableRefObject<Set<number>>;
}

export function useGuidedBoutRunner({
  onResumeEvent,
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
  countInEnabled,
  activePieceProfile,
  scoreFingerprint,
  onChangePlaybackSpeed,
  setMidiCaptureMode,
  resetMidiCapture,
  sliceContinuousMidiWindow,
  deviceNames,
  nowMs,
  resolveTimezoneOffsetMin,
  nextEventSeq,
  commitBoutEvent,
  clearPeekTimer,
  peekStrikeTimestampsRef,
  peekExemptTimestampsRef,
}: UseGuidedBoutRunnerOptions) {
  const ehsControllerRef = useRef(createEhsController());
  const clockAnchorRef = useRef<PlaybackClockAnchor | null>(null);
  const empiricalTrackerRef = useRef(createEmpiricalJunctionTracker());
  const seenChunksInSessionRef = useRef<Set<string>>(new Set());
  const activeBoutCtxRef = useRef<ActiveBoutContext | null>(null);
  const startContinuousChunkPlayRef = useRef<
    (chunk: MotorChunk, plannedItem?: PlannedQueueItem | null) => void
  >(() => {});

  const clearActiveBout = useCallback(() => {
    activeBoutCtxRef.current = null;
  }, []);

  const resetSessionTracking = useCallback(() => {
    seenChunksInSessionRef.current = new Set();
  }, []);

  const finalizeContinuousBout = useCallback(() => {
    const cur = useGuidedSessionStore.getState();
    const ctx = activeBoutCtxRef.current;
    if (!ctx || cur.studioMode !== "guided" || cur.sessionPhase !== "playing" || !scoreDoc) {
      return;
    }
    activeBoutCtxRef.current = null;

    const anchor: PlaybackClockAnchor = ctx.anchor ?? {
      t0PerfMs: globalThis.performance?.now?.() ?? Date.now(),
      audioStartTimeSec: 0,
      startScoreSec: ctx.startScoreSec,
      endScoreSec: ctx.endScoreSec,
      speedMultiplier: ctx.speedMultiplier,
    };

    const segDurationMs =
      ((ctx.endScoreSec - ctx.startScoreSec) / Math.max(0.25, ctx.speedMultiplier)) * 1000;
    const midiEvents = sliceContinuousMidiWindow
      ? sliceContinuousMidiWindow(anchor.t0PerfMs - 300, anchor.t0PerfMs + segDurationMs + 2000)
      : [];
    resetMidiCapture();

    const switchPoint = resolveBoutSwitchPoint(passageClusters, scoreDoc, ctx);

    const peekTimestamps = peekStrikeTimestampsRef.current.splice(0);
    clearPeekTimer();
    const scaffoldingExempt = createPeekKeyExemptionPredicate(peekTimestamps);
    const isExemptPeekKey = (ev: MidiInputEvent) =>
      Boolean(scaffoldingExempt?.(ev)) ||
      (ev.type !== "sustain" &&
        ev.midi === 23 &&
        peekExemptTimestampsRef.current.has(ev.timeStampMs));

    const attr = attributeContinuousBout({
      clockAnchor: anchor,
      expectedSteps: ctx.expectedSteps,
      midiEvents,
      measureTimelines: scoreDoc.measureTimelines,
      practiceMode: ctx.practiceMode,
      junctionBoundaryCoord: ctx.plannedItem?.junction?.boundaryCoord,
      junctionStepIndex: ctx.plannedItem?.junction?.bridgeWindowSteps.junctionStepIndex,
      isExemptPeekKey,
      switchPoint,
      l3RelaxedDrift: ctx.l3RelaxedDrift,
    });

    const autoGrade = computeAutoMidiGrade({
      practiceMode: ctx.practiceMode,
      speedMultiplier: ctx.speedMultiplier,
      fluency: attr.fluency,
      measureFaultCounts: attr.measureFaultCounts,
    });

    const hasAcousticKeystrokes =
      ctx.expectedSteps.length > 0 &&
      midiEvents.some((ev) => ev.type === "noteon" && ev.velocity > 1);
    const acousticProfile = hasAcousticKeystrokes
      ? analyzeAcousticProfile({
          attribution: attr,
          midiEvents,
          speedMultiplier: anchor.speedMultiplier,
          practiceMode: ctx.practiceMode,
          measureTimelines: scoreDoc.measureTimelines,
          pedalIntervals: scoreDoc.pedalIntervals,
          expectedSteps: ctx.expectedSteps,
          deviceNames,
        })
      : undefined;

    const t = nowMs();
    const tz = resolveTimezoneOffsetMin(t);
    const localDateKey = timestampToUtcDateKey(t, tz);
    const prevUnit = cur.piecePracticeState?.chunkStates[ctx.chunk.chunkId];
    const isFirstChunkVisitInSession = !seenChunksInSessionRef.current.has(ctx.chunk.chunkId);
    seenChunksInSessionRef.current.add(ctx.chunk.chunkId);
    const activeBridgeState = cur.bridgeWindowState;

    const seq = nextEventSeq();
    const pieceId = activePieceProfile?.pieceId ?? "ephemeral";
    const { newEvent, boutKind, wasColdFirstPass, effectiveBoutEhsPreset } =
      buildPracticeEventFromBout({
        ctx,
        attr,
        autoGrade,
        acousticProfile,
        prevUnit,
        isFirstChunkVisitInSession,
        activeBridgeState,
        ehsEnabled: cur.ehsEnabled,
        storeEhsLookaheadPreset: cur.ehsLookaheadPreset,
        sessionId: cur.sessionId,
        pieceId,
        scoreFingerprint,
        timestampMs: t,
        localDateKey,
        timezoneOffsetMin: tz,
        seq,
      });

    const covered = observedMeasures(practiceSteps, ctx.expectedSteps, attr);
    if (covered.size) {
      newEvent.coveredMeasureBpms = Object.fromEntries(Array.from(covered.keys(), index => [
        index, targetBpm(getBpmAtTick(scoreDoc, scoreDoc.measureTimelines[index].startTick), ctx.speedMultiplier),
      ]));
      onResumeEvent?.(newEvent);
    }

    const commitEvent = () =>
      commitBoutEvent({
        newEvent,
        chunkId: ctx.chunk.chunkId,
        autoGrade,
        speedMultiplier: ctx.speedMultiplier,
        timestampMs: t,
        localDateKey,
      });

    // Bridge Window multi-pass loop -> automatic speed restoration & 1 linked verification pass
    if (boutKind === "bridge" && activeBridgeState) {
      if (activeBridgeState.phase === "bridging") {
        const nextBridge = recordBridgeWindowPass(activeBridgeState, {
          attribution: attr,
          nowMs: t,
        });
        commitEvent();
        cur.setLastPersistedEvent(newEvent);
        if (nextBridge.phase === "bridging") {
          cur.setBridgeWindowState(nextBridge);
          cur.setCommandNotice(
            nextBridge.lastSlipNotice ??
              `Bridge Window 顺畅通过 ${nextBridge.smoothPassesDone}/${nextBridge.requiredSmoothPasses}（2 拍 Count-In 继续）`,
          );
          startContinuousChunkPlayRef.current(ctx.chunk, ctx.plannedItem);
          return;
        }
        // Exited bridging -> restore originalSpeed & launch 1 full linked two-chunk verification pass
        if (playbackEngineRef.current) {
          playbackEngineRef.current.setSpeed(nextBridge.originalSpeed);
          onChangePlaybackSpeed?.(nextBridge.originalSpeed);
        }
        cur.setBridgeWindowState(nextBridge);
        cur.setCommandNotice("Bridge Window 达标退出 · 自动恢复原速进入双块联排检验");
        startContinuousChunkPlayRef.current(ctx.chunk, ctx.plannedItem);
        return;
      }

      if (activeBridgeState.phase === "linked-verify") {
        completeBridgeLinkedVerification(activeBridgeState);
        cur.setBridgeWindowState(null);
      }
    }

    const hasPlayedNotes = midiEvents.some((e) => e.type === "noteon");
    const postBout = evaluatePostBoutUpdates({
      ctx,
      boutKind,
      wasColdFirstPass,
      effectiveBoutEhsPreset,
      attr,
      autoGrade,
      clockAnchor: anchor,
      midiEvents,
      hasPlayedNotes,
      isExemptPeekKey,
      scoreDoc,
      motorChunks,
      chunkJunctions,
      schedulerState: cur.schedulerState,
      empiricalTracker: empiricalTrackerRef.current,
      ehsProgressionState: cur.ehsProgressionState,
      probeRetriesByItemId: cur.probeRetriesByItemId,
      timestampMs: t,
      seq,
    });
    empiricalTrackerRef.current = postBout.nextEmpiricalTracker;

    // Dynamic cold-start probe unlock once >=1 MacroSection or >=3 contiguous MotorChunks finish Stage 0 + clean linking
    if (boutKind === "chunk" && !cur.coldProbeSessionMode && autoGrade >= 3) {
      cur.markChunkCompletedInSession(ctx.chunk.chunkId);
      const afterCur = useGuidedSessionStore.getState();
      const hasProbesAlready =
        afterCur.pendingClosingProbes.length > 0 ||
        afterCur.plannedQueue.some((i) => i.boutKind === "cold-probe");
      const hasEnoughSessionContext =
        afterCur.chunkQueue.length >= 3 || macroSections.length >= 2;
      if (!hasProbesAlready && hasEnoughSessionContext) {
        const completedSet = new Set(afterCur.inSessionCompletedChunkIds);
        if (
          isColdProbeLocallyUnlocked({
            macroSections,
            motorChunks,
            piecePracticeState: afterCur.piecePracticeState,
            inSessionCompletedChunkIds: completedSet,
          })
        ) {
          const unlockedProbes = buildColdStartProbeItems({
            macroSections,
            motorChunks,
            performanceCues,
            passageClusters,
            piecePracticeState: afterCur.piecePracticeState,
            selectedMacroSectionId: afterCur.selectedMacroSectionId,
            inSessionCompletedChunkIds: completedSet,
            nowTimestampMs: t,
            nowLocalDateKey: localDateKey,
            count: afterCur.timeBoxMinutes === 15 ? 2 : 3,
            seed: t & 0xffffffff,
            manualMode: false,
          });
          if (unlockedProbes.length >= 2) {
            cur.appendClosingProbes(unlockedProbes);
          }
        }
      }
    }

    commitEvent();

    cur.setEhsProgression(postBout.ehsProgression.nextState, postBout.ehsProgression.prompt);
    clockAnchorRef.current = null;

    let nextScheduler = postBout.nextScheduler;
    let enterMacroRest = postBout.enterMacroRest;
    let appendQueueItems: PlannedQueueItem[] | undefined;
    let markClosingPhaseStarted = false;
    let clearPendingClosingProbes = false;
    const latestStoreForNext = useGuidedSessionStore.getState();
    if (
      !postBout.insertRescueItem &&
      !enterMacroRest &&
      !postBout.pauseForProbeFailure &&
      latestStoreForNext.currentQueueIndex + 1 >= latestStoreForNext.chunkQueue.length
    ) {
      const dyn = resolveDynamicNextItems({
        storeState: latestStoreForNext,
        scheduler: nextScheduler,
        nowMs: t,
        seq,
        allowMacroRest: true,
      });
      nextScheduler = dyn.nextScheduler;
      if (dyn.enterMacroRest) {
        enterMacroRest = true;
      } else {
        appendQueueItems = dyn.appendQueueItems;
        markClosingPhaseStarted = Boolean(dyn.markClosingPhaseStarted);
        clearPendingClosingProbes = Boolean(dyn.clearPendingClosingProbes);
      }
    }

    cur.completePlayingBout(t, {
      persistedEvent: newEvent,
      schedulerState: nextScheduler,
      enterMacroRest,
      insertRescueItem: postBout.insertRescueItem,
      appendQueueItems,
      markClosingPhaseStarted,
      clearPendingClosingProbes,
      lastProbeResult: postBout.lastProbeResult,
      pauseForProbeFailure: postBout.pauseForProbeFailure,
      summary: {
        boutKind,
        accuracy: attr.fluency.pitchAccuracy,
        speedMultiplier: roundSpeed(ctx.speedMultiplier),
        autoGrade,
        effectiveGrade: autoGrade,
        canMarkHard: autoGrade >= 3,
        markedHard: false,
        ...(acousticProfile ? { acousticProfile } : {}),
        headline: `${postBout.headlinePrefix}${hasPlayedNotes ? ` · 准确度 ${postBout.pct}% · ${postBout.gradeLabel}` : "回合结束"}`,
        detail:
          postBout.pauseForProbeFailure && postBout.lastProbeResult
            ? postBout.lastProbeResult.reasonSummary
            : enterMacroRest
              ? "已完成开场穿插轮次，进入前期离键大休息（Early Macro-Rest）"
              : "进入清醒微休息，静放双手以巩固动作记忆",
      },
    });
  }, [
    scoreDoc,
    practiceSteps,
    onResumeEvent,
    sliceContinuousMidiWindow,
    resetMidiCapture,
    passageClusters,
    deviceNames,
    nowMs,
    resolveTimezoneOffsetMin,
    activePieceProfile,
    scoreFingerprint,
    motorChunks,
    chunkJunctions,
    macroSections,
    performanceCues,
    playbackEngineRef,
    onChangePlaybackSpeed,
    clearPeekTimer,
    peekStrikeTimestampsRef,
    peekExemptTimestampsRef,
    nextEventSeq,
    commitBoutEvent,
  ]);

  const startContinuousChunkPlay = useCallback(
    (chunk: MotorChunk, plannedItem: PlannedQueueItem | null = null) => {
      if (!scoreDoc || !playbackEngineRef.current) return;
      clearPeekTimer();
      peekStrikeTimestampsRef.current = [];
      const store = useGuidedSessionStore.getState();

      const bridgeResolution = resolveBridgeStateForBout({
        scoreDoc,
        practiceSteps,
        motorChunks,
        schedulerState: store.schedulerState,
        currentBridgeState: store.bridgeWindowState,
        chunk,
        plannedItem,
        playbackSpeed,
        nowMs: nowMs(),
      });
      if (bridgeResolution.shouldPersistToStore) {
        store.setBridgeWindowState(bridgeResolution.activeBridge);
      }

      const resolved = resolveBoutSpanAndSteps({
        scoreDoc,
        practiceSteps,
        countInEnabled,
        motorChunks,
        performanceCues,
        passageClusters,
        bridgeWindowState: useGuidedSessionStore.getState().bridgeWindowState,
        chunk,
        plannedItem,
      });

      const execCfg = resolveBoutExecutionConfig({
        chunk,
        plannedItem,
        schedulerState: store.schedulerState,
        piecePracticeState: store.piecePracticeState,
        activeBridge: bridgeResolution.activeBridge,
        scaffoldingPreference: store.scaffoldingPreference,
        l3SilentBeatEnabled: store.l3SilentBeatEnabled,
        ehsEnabled: store.ehsEnabled,
        ehsLookaheadPreset: store.ehsLookaheadPreset,
        sessionStartedAtMs: store.sessionStartedAtMs,
        playbackSpeed,
        effectivePracticeMode,
        resolvedCountInBeats: resolved.countInBeats,
      });

      ehsControllerRef.current.resetForBout({ startScoreSec: resolved.startScoreSec });
      clockAnchorRef.current = null;

      if (Math.abs(execCfg.speedFromScheduler - playbackEngineRef.current.getSpeed()) > 1e-4) {
        playbackEngineRef.current.setSpeed(execCfg.speedFromScheduler);
        onChangePlaybackSpeed?.(execCfg.speedFromScheduler);
      }

      activeBoutCtxRef.current = {
        chunk,
        plannedItem,
        expectedSteps: resolved.expectedSteps,
        startScoreSec: resolved.startScoreSec,
        endScoreSec: resolved.endScoreSec,
        speedMultiplier: execCfg.speedFromScheduler,
        practiceMode: execCfg.boutPracticeMode,
        scaffoldingLevel: execCfg.boutScaffolding.level,
        ehsLookaheadPreset: execCfg.ehsPresetForBout,
        l3RelaxedDrift: execCfg.boutScaffolding.useRelaxedDriftAttribution,
        startedAtMs: nowMs(),
        anchor: null,
        isLinkedVerify: resolved.isLinkedVerify,
        switchPointSpec: resolved.switchPointSpec,
      };

      setMidiCaptureMode("continuous");
      void playbackEngineRef.current.playSegment(scoreDoc, {
        startScoreSec: resolved.startScoreSec,
        endScoreSec: resolved.endScoreSec,
        countInBeats: execCfg.countInBeats,
        muteTargetHand: true,
        practiceMode: execCfg.boutPracticeMode,
        metronomeMode: execCfg.metronomeMode,
        onClockAnchor: (anchor) => {
          clockAnchorRef.current = anchor;
          if (activeBoutCtxRef.current) {
            activeBoutCtxRef.current.anchor = anchor;
          }
        },
        onSegmentComplete: () => {
          finalizeContinuousBout();
        },
      });
    },
    [
      scoreDoc,
      playbackEngineRef,
      clearPeekTimer,
      peekStrikeTimestampsRef,
      practiceSteps,
      motorChunks,
      playbackSpeed,
      nowMs,
      countInEnabled,
      performanceCues,
      passageClusters,
      effectivePracticeMode,
      onChangePlaybackSpeed,
      setMidiCaptureMode,
      finalizeContinuousBout,
    ],
  );
  startContinuousChunkPlayRef.current = startContinuousChunkPlay;

  return {
    ehsControllerRef,
    clockAnchorRef,
    activeBoutCtxRef,
    startContinuousChunkPlay,
    clearActiveBout,
    resetSessionTracking,
  };
}
